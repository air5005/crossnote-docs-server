package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestReadOnlySource(t *testing.T) {
	dir := t.TempDir()
	for name, text := range map[string]string{
		"Notes/readme.MD": "example", "Notes/budget.XLSX": "data", "Notes/plain.txt": "ignore", "Notes/chart.PNG": "png",
		".private/note.md": "hidden", "node_modules/note.md": "hidden",
	} {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	server := httptest.NewServer(newHandler(root, "sample-token"))
	defer server.Close()

	request := func(method, path, token, partial string, status int) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if partial != "" {
			req.Header.Set("Range", partial)
		}
		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { response.Body.Close() })
		if response.StatusCode != status {
			t.Fatalf("%s %s gave %d, want %d", method, path, response.StatusCode, status)
		}
		return response
	}
	request("GET", "/v1/info", "", "", 401)
	request("GET", "/v1/info", "wrong", "", 401)
	var info struct{ Protocol int }
	if err := json.NewDecoder(request("GET", "/v1/info", "sample-token", "", 200).Body).Decode(&info); err != nil || info.Protocol != 1 {
		t.Fatalf("invalid protocol response: %#v, %v", info, err)
	}
	var listing struct{ Entries []entry }
	response := request("GET", "/v1/tree?path=", "sample-token", "", 200)
	if err := json.NewDecoder(response.Body).Decode(&listing); err != nil || !reflect.DeepEqual(listing.Entries, []entry{{"Notes", "Notes", "directory"}}) {
		t.Fatalf("invalid root tree: %#v, %v", listing, err)
	}
	response = request("GET", "/v1/search?q=budget", "sample-token", "", 200)
	if err := json.NewDecoder(response.Body).Decode(&listing); err != nil || !reflect.DeepEqual(listing.Entries, []entry{{"budget.XLSX", "Notes/budget.XLSX", "xlsx"}}) {
		t.Fatalf("invalid search results: %#v, %v", listing, err)
	}
	response = request("GET", "/v1/file?path=Notes/readme.MD", "sample-token", "bytes=1-3", 206)
	bytes, err := io.ReadAll(response.Body)
	if err != nil || string(bytes) != "xam" || response.Header.Get("Content-Range") != "bytes 1-3/7" {
		t.Fatalf("invalid range: %q [%s], %v", bytes, response.Header.Get("Content-Range"), err)
	}
	response = request("HEAD", "/v1/file?path=Notes/budget.XLSX", "sample-token", "", 200)
	if response.Header.Get("Content-Type") != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" {
		t.Fatal("xlsx MIME is missing")
	}
	request("POST", "/v1/file?path=Notes/readme.MD", "sample-token", "", 405)
	request("GET", "/v1/file?path=Notes/../Notes/readme.MD", "sample-token", "", 400)
	request("GET", "/v1/file?path=.private/note.md", "sample-token", "", 404)
	request("GET", "/v1/file?path=Notes/plain.txt", "sample-token", "", 404)
	response = request("GET", "/v1/file?path=Notes/chart.PNG", "sample-token", "", 200)
	if response.Header.Get("Content-Type") != "image/png" {
		t.Fatal("PNG attachment MIME is missing")
	}
	response = request("GET", "/v1/search?q=chart", "sample-token", "", 200)
	if err := json.NewDecoder(response.Body).Decode(&listing); err != nil || len(listing.Entries) != 0 {
		t.Fatalf("raster attachments must not be indexed: %#v, %v", listing, err)
	}
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "escape.md")); err == nil {
		request("GET", "/v1/file?path=escape.md", "sample-token", "", 404)
	}
}

func TestSessionLifecycle(t *testing.T) {
	input, config := io.Pipe()
	defer config.Close()
	output, stdout := io.Pipe()
	defer output.Close()
	exit := make(chan error, 1)
	go func() {
		defer stdout.Close()
		exit <- run(input, stdout)
	}()

	if err := json.NewEncoder(config).Encode(map[string]string{"directory": t.TempDir(), "token": "session-token"}); err != nil {
		t.Fatal(err)
	}
	ready := make(chan struct {
		event string
		port  int
		err   error
	}, 1)
	go func() {
		var result struct {
			Event string
			Port  int
		}
		err := json.NewDecoder(output).Decode(&result)
		ready <- struct {
			event string
			port  int
			err   error
		}{result.Event, result.Port, err}
	}()

	select {
	case result := <-ready:
		if result.err != nil || result.event != "listening" || result.port < 1 {
			t.Fatalf("invalid listening event: %+v", result)
		}
		request, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/v1/info", result.port), nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer session-token")
		client := http.Client{Timeout: 5 * time.Second}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("listening endpoint replied %d", response.StatusCode)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for the listening event")
	}

	config.Close()
	select {
	case err := <-exit:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the node did not stop when its stdin closed")
	}
}
