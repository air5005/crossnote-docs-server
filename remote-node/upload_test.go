package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestUploadNewRemoteFile(t *testing.T) {
	dir := t.TempDir()
	nested := filepath.Join(dir, "assets")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	roots, err := openRoots([]rootConfig{{ID: "write", Path: dir, Writable: true}, {ID: "read", Path: dir}})
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: roots}
	t.Cleanup(func() { registry.replace(nil) })
	handler := newHandler(registry, "upload-token")
	request := func(mount, path string, body io.Reader, length int64) *http.Request {
		query := url.Values{"root": {mount}, "path": {path}}
		req := httptest.NewRequest("POST", "/v1/upload?"+query.Encode(), body)
		req.ContentLength = length
		req.Header.Set("Authorization", "Bearer upload-token")
		req.Header.Set("Content-Type", "application/octet-stream")
		if length >= 0 {
			req.Header.Set("Content-Length", strconv.FormatInt(length, 10))
		}
		return req
	}
	call := func(req *http.Request, expected int) *httptest.ResponseRecorder {
		t.Helper()
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		if recorder.Code != expected {
			t.Fatalf("%s: status %d, want %d: %s", req.URL, recorder.Code, expected, recorder.Body)
		}
		return recorder
	}
	call(request("read", "denied.dat", strings.NewReader("x"), 1), 403)
	call(request("write", "missing/denied.dat", strings.NewReader("x"), 1), 404)
	call(request("write", "../denied.dat", strings.NewReader("x"), 1), 400)
	call(request("write", "no-length.dat", strings.NewReader("x"), -1), 411)
	// A large declared length should hit the exact-length check, not the edit limit.
	call(request("write", "truncated.dat", strings.NewReader("x"), 512*1024*1024), 400)
	call(request("write", "overlong.dat", strings.NewReader("extra"), 1), 400)
	badMedia := request("write", "wrong-type.dat", strings.NewReader("x"), 1)
	badMedia.Header.Set("Content-Type", "text/plain")
	call(badMedia, 415)
	if err := os.Symlink(t.TempDir(), filepath.Join(dir, "escape")); err == nil {
		call(request("write", "escape/outside.dat", strings.NewReader("x"), 1), 404)
	}

	contents := []byte{0, 2, 0xff, 0x3b}
	const relative = "assets/图 文件.dat"
	resp := call(request("write", relative, bytes.NewReader(contents), int64(len(contents))), 200)
	var result struct{ Size int64 }
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil || result.Size != int64(len(contents)) {
		t.Fatalf("invalid upload response: %#v, %v", result, err)
	}
	call(request("write", relative, strings.NewReader("x"), 1), 409)
	path := filepath.Join(dir, filepath.FromSlash(relative))
	saved, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(saved, contents) {
		t.Fatalf("invalid saved bytes: %q, %v", saved, err)
	}
	call(request("write", "empty.dat", strings.NewReader(""), 0), 200)
	info, err := os.Stat(filepath.Join(dir, "empty.dat"))
	if err != nil || info.Size() != 0 {
		t.Fatalf("invalid empty file: %v, %v", info, err)
	}

	query := url.Values{"root": {"read"}, "path": {relative}}
	download := httptest.NewRequest("GET", "/v1/download?"+query.Encode(), nil)
	download.Header.Set("Authorization", "Bearer upload-token")
	download.Header.Set("Range", "bytes=1-2")
	part := call(download, 206)
	if !bytes.Equal(part.Body.Bytes(), contents[1:3]) || part.Header().Get("Content-Range") != "bytes 1-2/4" {
		t.Fatalf("invalid range download: %v, %v", part.Body.Bytes(), part.Header())
	}

	reader, writer := io.Pipe()
	defer writer.Close()
	completed := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request("write", "assets/race.dat", reader, 2))
		completed <- recorder
	}()
	sent := make(chan error, 1)
	go func() { _, err := writer.Write([]byte("a")); sent <- err }()
	select {
	case err := <-sent:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not consume the first chunk")
	}
	racing := filepath.Join(nested, "race.dat")
	if err := os.WriteFile(racing, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	go func() {
		writer.Write([]byte("b"))
		writer.Close()
	}()
	select {
	case resp := <-completed:
		if resp.Code != 409 {
			t.Fatalf("upload racing with existing file returned %d: %s", resp.Code, resp.Body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not finish")
	}
	saved, err = os.ReadFile(racing)
	if err != nil || string(saved) != "existing" {
		t.Fatalf("concurrent file was overwritten: %q, %v", saved, err)
	}
	matches, err := filepath.Glob(filepath.Join(nested, ".crossnote-upload-*"))
	if err != nil || len(matches) != 0 {
		t.Fatalf("temporary uploads remained: %v, %v", matches, err)
	}
}
