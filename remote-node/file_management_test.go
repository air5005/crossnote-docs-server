package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

func fileManagementFixture(t *testing.T) (string, func(string, string, string, string, string) *httptest.ResponseRecorder) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "exported")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	roots, err := openRoots([]rootConfig{{ID: "write", Path: dir, Writable: true}, {ID: "read", Path: dir}})
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: roots}
	t.Cleanup(func() { registry.replace(nil) })
	handler := newHandler(registry, "manage-token")
	return dir, func(method, action, root, path, newName string) *httptest.ResponseRecorder {
		query := url.Values{"root": {root}, "path": {path}}
		if newName != "" {
			query.Set("name", newName)
		}
		req := httptest.NewRequest(method, "/v1/"+action+"?"+query.Encode(), nil)
		req.Header.Set("Authorization", "Bearer manage-token")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
}

func assertManagementStatus(t *testing.T, w *httptest.ResponseRecorder, expected int) {
	t.Helper()
	if w.Code != expected {
		t.Fatalf("got status %d, want %d: %s", w.Code, expected, w.Body)
	}
}

func TestRemoteDirectoryArchive(t *testing.T) {
	dir, call := fileManagementFixture(t)
	nodeInfo := call(http.MethodGet, "info", "read", "", "")
	var info struct{ FileManage bool }
	if err := json.NewDecoder(nodeInfo.Body).Decode(&info); err != nil || !info.FileManage {
		t.Fatalf("missing file management capability: %+v, %v", info, err)
	}
	for _, name := range []string{"测试 docs/nested/empty", "测试 docs/node_modules"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(name)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"测试 docs/nested/图.bin", "测试 docs/.private", "测试 docs/node_modules/private", "outside.txt"} {
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(name)), []byte{0, 0xff, 1}, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(dir, "outside.txt"), filepath.Join(dir, "测试 docs", "linked.txt")); err == nil {
		if err := os.Symlink(filepath.Join(dir, "测试 docs"), filepath.Join(dir, "linked")); err == nil {
			assertManagementStatus(t, call(http.MethodGet, "archive", "read", "linked", ""), http.StatusNotFound)
		}
	}
	assertManagementStatus(t, call(http.MethodGet, "archive", "read", "../测试 docs", ""), http.StatusBadRequest)
	assertManagementStatus(t, call(http.MethodGet, "archive", "read", "outside.txt", ""), http.StatusNotFound)
	head := call(http.MethodHead, "archive", "read", "测试 docs", "")
	assertManagementStatus(t, head, http.StatusOK)
	if head.Body.Len() != 0 || head.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("unexpected archive metadata: %v %d", head.Header(), head.Body.Len())
	}
	resp := call(http.MethodGet, "archive", "read", "测试 docs", "")
	assertManagementStatus(t, resp, http.StatusOK)
	archive, err := zip.NewReader(bytes.NewReader(resp.Body.Bytes()), int64(resp.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	entries := map[string][]byte{}
	for _, file := range archive.File {
		body, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(body)
		body.Close()
		if err != nil {
			t.Fatal(err)
		}
		entries[file.Name] = content
	}
	want := map[string][]byte{
		"测试 docs/":              {},
		"测试 docs/nested/":       {},
		"测试 docs/nested/empty/": {},
		"测试 docs/nested/图.bin":  {0, 0xff, 1},
	}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("ZIP entries = %v, want %v", entries, want)
	}
	full := call(http.MethodGet, "archive", "read", "", "")
	assertManagementStatus(t, full, http.StatusOK)
	mountZIP, err := zip.NewReader(bytes.NewReader(full.Body.Bytes()), int64(full.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	file, err := mountZIP.Open("outside.txt")
	if err != nil {
		t.Fatalf("mount root child missing: %v", err)
	}
	file.Close()
}

func TestRemoteMkdir(t *testing.T) {
	dir, call := fileManagementFixture(t)
	for _, test := range []struct {
		root, path string
		status     int
	}{
		{"read", "denied", http.StatusForbidden},
		{"write", "", http.StatusBadRequest},
		{"write", "../denied", http.StatusBadRequest},
		{"write", "missing/child", http.StatusNotFound},
		{"write", "已有", http.StatusNoContent},
		{"write", "已有", http.StatusNoContent},
		{"write", "已有/子目录", http.StatusNoContent},
	} {
		assertManagementStatus(t, call(http.MethodPost, "mkdir", test.root, test.path, ""), test.status)
	}
	if info, err := os.Stat(filepath.Join(dir, "已有", "子目录")); err != nil || !info.IsDir() {
		t.Fatalf("missing nested directory: %v, %v", info, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "existing.txt"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	assertManagementStatus(t, call(http.MethodPost, "mkdir", "write", "existing.txt", ""), http.StatusConflict)
	if err := os.Symlink(filepath.Join(dir, "已有"), filepath.Join(dir, "linked")); err == nil {
		assertManagementStatus(t, call(http.MethodPost, "mkdir", "write", "linked", ""), http.StatusConflict)
		assertManagementStatus(t, call(http.MethodPost, "mkdir", "write", "linked/new", ""), http.StatusNotFound)
	}
}

func TestRemoteMutationRejectsReplacedMount(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows keeps the mounted directory open without sharing delete access")
	}
	dir, call := fileManagementFixture(t)
	old := filepath.Join(filepath.Dir(dir), "moved-export")
	if err := os.Rename(dir, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	w := call(http.MethodPost, "mkdir", "write", "test", "")
	assertManagementStatus(t, w, http.StatusPreconditionFailed)
	for _, root := range []string{old, dir} {
		if _, err := os.Stat(filepath.Join(root, "test")); !os.IsNotExist(err) {
			t.Fatalf("stale mount modified %q: %v", root, err)
		}
	}
}

func TestRemoteRenameDoesNotOverwrite(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("rename is supported by the Linux and macOS remote nodes")
	}
	dir, call := fileManagementFixture(t)
	for _, folder := range []string{"source dir", "existing dir"} {
		if err := os.Mkdir(filepath.Join(dir, folder), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for name, content := range map[string]string{"source dir/a.txt": "keep a", "source dir/b.txt": "keep b", "source dir/existing.txt": "existing"} {
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(name)), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, test := range []struct {
		root, path, name string
		status           int
	}{
		{"read", "source dir/a.txt", "denied", http.StatusForbidden},
		{"write", "", "denied", http.StatusBadRequest},
		{"write", "source dir/a.txt", "../denied", http.StatusBadRequest},
		{"write", "source dir/a.txt", ".hidden", http.StatusBadRequest},
		{"write", "source dir", "existing dir", http.StatusConflict},
		{"write", "source dir/a.txt", "existing.txt", http.StatusConflict},
		{"write", "source dir/a.txt", "a.txt", http.StatusNoContent},
		{"write", "source dir/a.txt", "重命名 图.txt", http.StatusNoContent},
		{"write", "source dir", "target dir", http.StatusNoContent},
	} {
		assertManagementStatus(t, call(http.MethodPost, "rename", test.root, test.path, test.name), test.status)
	}
	if err := os.Symlink(filepath.Join(dir, "target dir", "b.txt"), filepath.Join(dir, "link.txt")); err == nil {
		assertManagementStatus(t, call(http.MethodPost, "rename", "write", "link.txt", "new.txt"), http.StatusNotFound)
		assertManagementStatus(t, call(http.MethodPost, "rename", "write", "target dir", "link.txt"), http.StatusConflict)
	}
	for name, want := range map[string]string{"target dir/重命名 图.txt": "keep a", "target dir/existing.txt": "existing"} {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil || string(data) != want {
			t.Fatalf("%s = %q, %v", name, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "source dir")); !os.IsNotExist(err) {
		t.Fatalf("old directory still exists: %v", err)
	}
}
