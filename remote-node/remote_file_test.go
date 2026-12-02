package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRemoteGenericFiles(t *testing.T) {
	dir := t.TempDir()
	filename := filepath.Join(dir, "program.dat")
	original := []byte{0xff, 0x00, 0x31}
	if err := os.WriteFile(filename, original, 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.ini"), []byte("key = old\r\n"), 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "null.bin"), []byte{'a', 0, 'b'}, 0600); err != nil {
		t.Fatal(err)
	}
	roots, err := openRoots([]rootConfig{{ID: "write", Path: dir, Writable: true}, {ID: "read", Path: dir}})
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: roots}
	t.Cleanup(func() { registry.replace(nil) })
	handler := newHandler(registry, "file-token")
	call := func(method, route string, query url.Values, media string, data []byte, expected int) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(method, "/v1/"+route+"?"+query.Encode(), bytes.NewReader(data))
		request.Header.Set("Authorization", "Bearer file-token")
		request.Header.Set("Content-Type", media)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != expected {
			t.Fatalf("%s %s: status %d, want %d: %s", method, route, response.Code, expected, response.Body)
		}
		return response
	}
	defaultTree := call("GET", "tree", url.Values{"root": {"read"}}, "", nil, 200)
	if strings.Contains(defaultTree.Body.String(), "program.dat") {
		t.Fatalf("a legacy client received a generic file: %s", defaultTree.Body)
	}
	tree := call("GET", "tree", url.Values{"root": {"read"}, "files": {"1"}}, "", nil, 200)
	if !strings.Contains(tree.Body.String(), `"path":"program.dat","type":"file"`) {
		t.Fatalf("binary file is absent from the tree: %s", tree.Body)
	}
	defaultSearch := call("GET", "search", url.Values{"root": {"read"}, "q": {"program"}}, "", nil, 200)
	if strings.Contains(defaultSearch.Body.String(), "program.dat") {
		t.Fatalf("a legacy search received a generic file: %s", defaultSearch.Body)
	}
	search := call("GET", "search", url.Values{"root": {"read"}, "q": {"program"}, "files": {"1"}}, "", nil, 200)
	if !strings.Contains(search.Body.String(), `"path":"program.dat","type":"file"`) {
		t.Fatalf("binary file is absent from search: %s", search.Body)
	}
	query := url.Values{"root": {"read"}, "path": {"program.dat"}}
	download := call("GET", "download", query, "", nil, 200)
	if got := download.Header().Get("Content-Disposition"); !strings.HasPrefix(got, "attachment;") || !bytes.Equal(download.Body.Bytes(), original) {
		t.Fatalf("invalid download: %q, %v", got, download.Body.Bytes())
	}
	call("GET", "file-version", query, "", nil, 403)
	query.Set("root", "write")
	call("GET", "text", query, "", nil, 415)
	call("GET", "text", url.Values{"root": {"write"}, "path": {"null.bin"}}, "", nil, 415)
	version := call("GET", "file-version", query, "", nil, 200)
	var got struct {
		Revision string
		Size     int64
	}
	digest := sha256.Sum256(original)
	if err := json.NewDecoder(version.Body).Decode(&got); err != nil || got.Revision != hex.EncodeToString(digest[:]) || got.Size != int64(len(original)) {
		t.Fatalf("invalid version response: %#v, %v", got, err)
	}
	query.Set("revision", got.Revision)
	content := []byte{0, 0x42, 0xfe, 0xfd}
	call("POST", "file-replace", query, "text/plain", content, 415)
	query.Set("root", "read")
	call("POST", "file-replace", query, "application/octet-stream", content, 403)
	query.Set("root", "write")
	query.Set("path", "missing.dat")
	call("POST", "file-replace", query, "application/octet-stream", content, 404)
	query.Set("path", "program.dat")
	saved := call("POST", "file-replace", query, "application/octet-stream", content, 200)
	digest = sha256.Sum256(content)
	if err := json.NewDecoder(saved.Body).Decode(&got); err != nil || got.Revision != hex.EncodeToString(digest[:]) || got.Size != int64(len(content)) {
		t.Fatalf("invalid save response: %#v, %v", got, err)
	}
	call("POST", "file-replace", query, "application/octet-stream", []byte("stale"), 409)
	data, err := os.ReadFile(filename)
	if err != nil || !bytes.Equal(data, content) {
		t.Fatalf("invalid file bytes: %q, %v", data, err)
	}
	query.Set("revision", got.Revision)
	limit := httptest.NewRequest("POST", "/v1/file-replace?"+query.Encode(), strings.NewReader(""))
	limit.Header.Set("Authorization", "Bearer file-token")
	limit.Header.Set("Content-Type", "application/octet-stream")
	limit.ContentLength = maxReplaceBytes + 1
	rejected := httptest.NewRecorder()
	handler.ServeHTTP(rejected, limit)
	if rejected.Code != 413 {
		t.Fatalf("oversized upload status %d, want 413", rejected.Code)
	}
	query.Set("path", "notes.ini")
	editable := call("GET", "text", query, "", nil, 200)
	var source struct{ Text, Revision string }
	if err := json.NewDecoder(editable.Body).Decode(&source); err != nil || source.Text != "key = old\n" || len(source.Revision) != 64 {
		t.Fatalf("invalid plain text: %#v, %v", source, err)
	}
	body, err := json.Marshal(map[string]string{"text": "key = new\n", "revision": source.Revision})
	if err != nil {
		t.Fatal(err)
	}
	call("POST", "text", query, "application/json", body, 200)
	data, err = os.ReadFile(filepath.Join(dir, "notes.ini"))
	if err != nil || string(data) != "key = new\r\n" {
		t.Fatalf("invalid updated text bytes: %q, %v", data, err)
	}

	reader, writer := io.Pipe()
	defer writer.Close()
	query.Set("path", "program.dat")
	upload := httptest.NewRequest("POST", "/v1/file-replace?"+query.Encode(), reader)
	upload.Header.Set("Authorization", "Bearer file-token")
	upload.Header.Set("Content-Type", "application/octet-stream")
	interrupted := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, upload)
		interrupted <- recorder
	}()
	writing := make(chan error, 1)
	go func() {
		_, err := writer.Write([]byte("uploading"))
		writing <- err
	}()
	select {
	case err := <-writing:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not start")
	}
	disabled, err := openRoots([]rootConfig{{ID: "write", Path: dir}})
	if err != nil || !registry.replace(disabled) {
		t.Fatalf("could not disable writes: %v", err)
	}
	writer.Close()
	select {
	case response := <-interrupted:
		if response.Code != 403 {
			t.Fatalf("revoked upload status %d, want 403", response.Code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("revoked upload did not finish")
	}
	data, err = os.ReadFile(filename)
	if err != nil || !bytes.Equal(data, content) {
		t.Fatalf("revoked upload modified original bytes: %q, %v", data, err)
	}
	temps, err := filepath.Glob(filepath.Join(dir, ".crossnote-edit-*"))
	if err != nil || len(temps) != 0 {
		t.Fatalf("temporary replacements were left behind: %v, %v", temps, err)
	}
}
