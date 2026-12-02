package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestRemoteMarkdownEditing(t *testing.T) {
	dir := t.TempDir()
	const original = "\ufeff# 中文\r\n原文\r\n"
	name := filepath.Join(dir, "带 空格.MD")
	if err := os.WriteFile(name, []byte(original), 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "document.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "legacy.md"), []byte{0xff}, 0600); err != nil {
		t.Fatal(err)
	}
	// Expose the same directory twice to exercise the permission on the mount
	// selected by the caller, including mounts loaded from an older config.
	settings, err := json.Marshal([]map[string]any{
		{"id": "read", "path": dir},
		{"id": "write", "path": dir, "writable": true},
	})
	if err != nil {
		t.Fatal(err)
	}
	var config []rootConfig
	if err := json.Unmarshal(settings, &config); err != nil {
		t.Fatal(err)
	}
	roots, err := openRoots(config)
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: roots}
	t.Cleanup(func() { registry.replace(nil) })
	handler := newHandler(registry, "test-token")
	send := func(method, mount, path, token string, payload any, expected int) *httptest.ResponseRecorder {
		t.Helper()
		var body []byte
		if payload != nil {
			body, err = json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
		}
		query := url.Values{"root": {mount}, "path": {path}}
		req := httptest.NewRequest(method, "/v1/markdown?"+query.Encode(), bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		if recorder.Code != expected {
			t.Fatalf("%s %s/%s: status %d, want %d: %s", method, mount, path, recorder.Code, expected, recorder.Body)
		}
		return recorder
	}
	file := filepath.Base(name)
	send("GET", "write", file, "wrong", nil, 401)
	send("GET", "read", file, "test-token", nil, 403)
	send("GET", "write", "legacy.md", "test-token", nil, 415)
	loaded := send("GET", "write", file, "test-token", nil, 200)
	var source struct{ Text, Revision string }
	if err := json.NewDecoder(loaded.Body).Decode(&source); err != nil || source.Text != "# 中文\n原文\n" || len(source.Revision) != 64 {
		t.Fatalf("invalid Markdown source: %#v, %v", source, err)
	}
	edit := map[string]string{"text": "# 中文\n新正文\n", "revision": source.Revision}
	send("POST", "read", file, "test-token", edit, 403)
	send("POST", "write", "document.json", "test-token", edit, 404)
	send("POST", "write", "../escape.md", "test-token", edit, 400)
	send("POST", "write", "missing.md", "test-token", edit, 404)
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "symlink.md")); err == nil {
		send("POST", "write", "symlink.md", "test-token", edit, 404)
	}
	if runtime.GOOS == "linux" || runtime.GOOS == "darwin" {
		alias := filepath.Join(dir, "alias.md")
		if err := os.Link(name, alias); err != nil {
			t.Fatal(err)
		}
		send("POST", "write", file, "test-token", edit, 403)
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	saved := send("POST", "write", file, "test-token", edit, 200)
	var result struct{ Text, Revision string }
	if err := json.NewDecoder(saved.Body).Decode(&result); err != nil || result.Text != edit["text"] || result.Revision == source.Revision || len(result.Revision) != 64 {
		t.Fatalf("invalid save result: %#v, %v", result, err)
	}
	send("POST", "write", file, "test-token", edit, 409)
	bytes, err := os.ReadFile(name)
	if err != nil || string(bytes) != "\ufeff# 中文\r\n新正文\r\n" {
		t.Fatalf("saved data changed: %q, %v", bytes, err)
	}
	after, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	if after.Mode().Perm() != info.Mode().Perm() {
		t.Fatalf("permissions changed from %v to %v", info.Mode().Perm(), after.Mode().Perm())
	}
	const externalEdit = "# A different editor saved changes\n"
	if err := os.WriteFile(name, []byte(externalEdit), 0640); err != nil {
		t.Fatal(err)
	}
	edit["revision"] = result.Revision
	send("POST", "write", file, "test-token", edit, 409)
	bytes, err = os.ReadFile(name)
	if err != nil || string(bytes) != externalEdit {
		t.Fatalf("external edit was lost: %q, %v", bytes, err)
	}
}
