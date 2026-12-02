package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestReadOnlySource(t *testing.T) {
	dir := t.TempDir()
	const diagram = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="5"/></svg>`
	for name, text := range map[string]string{
		"Notes/readme.MD": "example", "Notes/budget.XLSX": "data", "Notes/plain.txt": "ignore", "Notes/chart.PNG": "png",
		"Notes/chart-vector.SVG": diagram,
		".private/note.md":       "hidden", "node_modules/note.md": "hidden",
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
	server := httptest.NewServer(newHandler(&rootRegistry{roots: map[string]*rootHandle{defaultRootID: {root: root}}}, "sample-token"))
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
	response = request("GET", "/v1/file?path=Notes/chart-vector.SVG", "sample-token", "", 200)
	if body, err := io.ReadAll(response.Body); err != nil || string(body) != diagram || response.Header.Get("Content-Type") != "image/svg+xml" {
		t.Fatalf("invalid SVG attachment: MIME %q, body %q, error %v", response.Header.Get("Content-Type"), body, err)
	}
	response = request("GET", "/v1/search?q=chart", "sample-token", "", 200)
	if err := json.NewDecoder(response.Body).Decode(&listing); err != nil || len(listing.Entries) != 0 {
		t.Fatalf("image attachments require explicit file listing support: %#v, %v", listing, err)
	}
	response = request("GET", "/v1/search?q=chart&files=1", "sample-token", "", 200)
	if err := json.NewDecoder(response.Body).Decode(&listing); err != nil || !reflect.DeepEqual(listing.Entries, []entry{
		{"chart-vector.SVG", "Notes/chart-vector.SVG", "file"}, {"chart.PNG", "Notes/chart.PNG", "file"},
	}) {
		t.Fatalf("image attachments must be listed as ordinary files: %#v, %v", listing, err)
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

func TestMultiRootSession(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	for directory, value := range map[string]string{first: "first", second: "second"} {
		if err := os.WriteFile(filepath.Join(directory, "shared.md"), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	input, command := io.Pipe()
	defer command.Close()
	output, reply := io.Pipe()
	defer output.Close()
	done := make(chan error, 1)
	go func() {
		defer reply.Close()
		done <- run(input, reply)
	}()
	write := json.NewEncoder(command)
	read := json.NewDecoder(output)
	if err := write.Encode(map[string]any{
		"token": "test-token", "directory": first,
		"roots": []map[string]string{{"id": "first", "path": first}, {"id": "second", "path": second}},
	}); err != nil {
		t.Fatal(err)
	}
	var ready struct {
		Event string
		Port  int
	}
	if err := read.Decode(&ready); err != nil || ready.Event != "listening" {
		t.Fatalf("invalid readiness: %#v, %v", ready, err)
	}
	client := http.Client{Timeout: 5 * time.Second}
	get := func(route string, status int) string {
		t.Helper()
		req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d%s", ready.Port, route), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer test-token")
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != status {
			t.Fatalf("%s: %d %s, %v", route, response.StatusCode, body, err)
		}
		return string(body)
	}
	update := func(id string, roots []map[string]string, ok bool) {
		t.Helper()
		if err := write.Encode(map[string]any{"action": "roots", "requestId": id, "roots": roots}); err != nil {
			t.Fatal(err)
		}
		var event struct {
			Event, RequestID, Error string
			OK                      bool
		}
		if err := read.Decode(&event); err != nil || event.Event != "roots" || event.RequestID != id || event.OK != ok ||
			(ok && event.Error != "") || (!ok && event.Error == "") {
			t.Fatalf("wrong update result: %#v, %v", event, err)
		}
	}
	get("/v1/file?path=shared.md", 404)
	get("/v1/tree?root=first", 200)
	get("/v1/search?root=second&q=sha", 200)
	if get("/v1/file?root=first&path=shared.md", 200) != "first" ||
		get("/v1/file?root=second&path=shared.md", 200) != "second" {
		t.Fatal("roots did not keep duplicate paths distinct")
	}
	update("invalid", []map[string]string{{"id": "first", "path": second}, {"id": "bad", "path": filepath.Join(second, "missing")}}, false)
	if get("/v1/file?root=first&path=shared.md", 200) != "first" {
		t.Fatal("failed update changed prior roots")
	}
	update("empty", []map[string]string{}, true)
	get("/v1/tree?root=first", 404)
	update("restore", []map[string]string{{"id": "default", "path": second}}, true)
	if get("/v1/file?path=shared.md", 200) != "second" {
		t.Fatal("explicit default root was not selected")
	}
	command.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for shutdown")
	}
}

func TestReplacingRootsPreservesActiveLease(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	initial, err := openRoots([]rootConfig{{ID: "visible", Path: first}})
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: initial}
	defer registry.replace(nil)
	acquired := make(chan *os.Root, 1)
	continueRead := make(chan struct{})
	completed := make(chan error, 1)
	request := httptest.NewRequest("GET", "/v1/file?root=visible", nil)
	go registry.withRoot(func(root *os.Root, _ http.ResponseWriter, _ *http.Request) {
		acquired <- root
		<-continueRead
		_, err := root.Stat(".")
		completed <- err
	})(httptest.NewRecorder(), request)

	old := <-acquired
	next, err := openRoots([]rootConfig{{ID: "visible", Path: second}})
	if err != nil {
		t.Fatal(err)
	}
	if !registry.replace(next) {
		t.Fatal("failed to replace roots")
	}
	registry.withRoot(func(root *os.Root, _ http.ResponseWriter, _ *http.Request) {
		if root == old {
			t.Error("new request acquired old root")
		}
	})(httptest.NewRecorder(), request)
	close(continueRead)
	if err := <-completed; err != nil {
		t.Fatalf("active lease lost its root before finishing: %v", err)
	}
}

func TestRootUpdateLimits(t *testing.T) {
	root := t.TempDir()
	opened, err := openRoots([]rootConfig{{ID: "default", Path: root}})
	if err != nil {
		t.Fatal(err)
	}
	registry := &rootRegistry{roots: opened}
	defer registry.replace(nil)
	var stdout bytes.Buffer
	line := strings.Repeat(" ", maxControlLine+1) + "\n" +
		"{\"action\":\"roots\",\"requestId\":\"after-limit\",\"roots\":[]}\n"
	readRootUpdates(bufio.NewReaderSize(strings.NewReader(line), maxControlLine), json.NewEncoder(&stdout), registry)
	read := json.NewDecoder(&stdout)
	var errorEvent, success rootUpdateEvent
	if err := read.Decode(&errorEvent); err != nil || errorEvent.OK || !strings.Contains(errorEvent.Error, "1 MiB") {
		t.Fatalf("missing oversized update rejection: %#v, %v", errorEvent, err)
	}
	if err := read.Decode(&success); err != nil || !success.OK || success.RequestID != "after-limit" {
		t.Fatalf("update after oversized input failed: %#v, %v", success, err)
	}
	if _, err := openRoots(make([]rootConfig, maxRoots+1)); err == nil {
		t.Fatal("too many roots accepted")
	}
	if _, err := openRoots([]rootConfig{{ID: "too-long", Path: strings.Repeat("/", maxRootPath+1)}}); err == nil {
		t.Fatal("too-long path accepted")
	}
}

func TestRootRejectionDoesNotEchoLongPath(t *testing.T) {
	root := t.TempDir()
	tooLong := filepath.Join(root, strings.Repeat("\x01", maxRootPath-len(root)-1))
	registry := &rootRegistry{roots: make(map[string]*rootHandle)}
	defer registry.replace(nil)
	update := []rootConfig{{ID: "bad", Path: tooLong}}
	line, err := json.Marshal(rootUpdate{Action: "roots", RequestID: "bounded", Roots: &update})
	if err != nil {
		t.Fatal(err)
	}
	event := applyRootUpdate(line, registry)
	output, err := json.Marshal(event)
	if err != nil || event.OK || !strings.Contains(event.Error, "cannot open document root") {
		t.Fatalf("unexpected root update response: %#v, %v", event, err)
	}
	if len(output) > 2048 || strings.Contains(event.Error, root) || strings.Contains(event.Error, "\x01") {
		t.Fatalf("root update echoed the rejected path in a %d-byte response", len(output))
	}
}
