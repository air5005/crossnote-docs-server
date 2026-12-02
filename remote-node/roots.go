package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	defaultRootID  = "default"
	maxRoots       = 64
	maxRootPath    = 4096
	maxControlLine = 1024 * 1024
)

type rootConfig struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Writable bool   `json:"writable,omitempty"`
}

type rootHandle struct {
	root     *os.Root
	writable bool
	users    int
	retired  bool
}

type rootRegistry struct {
	// A save and a change to the writable mounts must not overlap.
	writes sync.Mutex
	mu     sync.Mutex
	roots  map[string]*rootHandle
}

func validRootID(id string) bool {
	return id != "" && len(id) <= 128 && utf8.ValidString(id) && strings.IndexFunc(id, func(r rune) bool {
		return r < 32 || r == 127
	}) < 0
}

func openRoots(config []rootConfig) (map[string]*rootHandle, error) {
	if len(config) > maxRoots {
		return nil, fmt.Errorf("at most %d roots are supported", maxRoots)
	}
	opened := make(map[string]*rootHandle, len(config))
	closeOnError := func(err error) (map[string]*rootHandle, error) {
		for _, handle := range opened {
			handle.root.Close()
		}
		return nil, err
	}
	for _, entry := range config {
		if !validRootID(entry.ID) {
			return closeOnError(errors.New("invalid document root ID"))
		}
		if _, duplicate := opened[entry.ID]; duplicate {
			return closeOnError(fmt.Errorf("duplicate document root ID %q", entry.ID))
		}
		if len(entry.Path) > maxRootPath || !filepath.IsAbs(entry.Path) {
			return closeOnError(fmt.Errorf("document root %q requires an absolute path of at most %d bytes", entry.ID, maxRootPath))
		}
		root, err := os.OpenRoot(entry.Path)
		if err != nil {
			// Paths can contain escaped control characters. Keep the acknowledgement
			// bounded even when the rejected path nearly fills its input limit.
			var pathError *fs.PathError
			for errors.As(err, &pathError) {
				err = pathError.Err
			}
			return closeOnError(fmt.Errorf("cannot open document root %q: %w", entry.ID, err))
		}
		opened[entry.ID] = &rootHandle{root: root, writable: entry.Writable}
	}
	return opened, nil
}

func (registry *rootRegistry) replace(next map[string]*rootHandle) bool {
	registry.writes.Lock()
	defer registry.writes.Unlock()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if registry.roots == nil {
		for _, handle := range next {
			handle.root.Close()
		}
		return false
	}
	for _, handle := range registry.roots {
		handle.retired = true
		if handle.users == 0 {
			handle.root.Close()
		}
	}
	registry.roots = next
	return true
}

func (registry *rootRegistry) withRoot(serve func(*os.Root, http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return registry.withMount(false, serve)
}

func (registry *rootRegistry) withMount(writable bool, serve func(*os.Root, http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		root, release, err := registry.acquireRoot(request, writable)
		if err != nil {
			replyError(w, err)
			return
		}
		defer release()
		serve(root, w, request)
	}
}

func (registry *rootRegistry) acquireRoot(request *http.Request, writable bool) (*os.Root, func(), error) {
	query, err := url.ParseQuery(request.URL.RawQuery)
	if err != nil || len(query["root"]) > 1 {
		return nil, nil, fs.ErrInvalid
	}
	id := defaultRootID
	if query.Has("root") {
		id = query.Get("root")
	}
	registry.mu.Lock()
	handle := registry.roots[id]
	if handle == nil {
		registry.mu.Unlock()
		return nil, nil, fs.ErrNotExist
	}
	if writable && !handle.writable {
		registry.mu.Unlock()
		return nil, nil, fs.ErrPermission
	}
	handle.users++
	registry.mu.Unlock()

	// A removed root stays open until every request with a lease ends.
	return handle.root, func() {
		registry.mu.Lock()
		defer registry.mu.Unlock()
		handle.users--
		if handle.retired && handle.users == 0 {
			handle.root.Close()
		}
	}, nil
}

// A root handle stays open even if the configured directory is moved elsewhere.
func verifyRootLocation(root *os.Root) error {
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	active, err := os.Stat(root.Name())
	if err != nil || !os.SameFile(opened, active) {
		return errFileConflict
	}
	return nil
}

type rootUpdate struct {
	Action    string        `json:"action"`
	RequestID string        `json:"requestId"`
	Roots     *[]rootConfig `json:"roots"`
}

type rootUpdateEvent struct {
	Event     string `json:"event"`
	RequestID string `json:"requestId"`
	OK        bool   `json:"ok"`
	Error     string `json:"error,omitempty"`
}

func applyRootUpdate(line []byte, registry *rootRegistry) rootUpdateEvent {
	var update rootUpdate
	event := rootUpdateEvent{Event: "roots"}
	decodeError := json.Unmarshal(line, &update)
	if decodeError != nil || update.Action != "roots" || update.Roots == nil || !validRootID(update.RequestID) {
		event.Error = "expected roots action, requestId and roots array"
		return event
	}
	event.RequestID = update.RequestID
	next, err := openRoots(*update.Roots)
	if err != nil {
		event.Error = err.Error()
		return event
	}
	event.OK = registry.replace(next)
	if !event.OK {
		event.Error = "document root registry is closed"
	}
	return event
}

func readRootUpdates(input *bufio.Reader, stdout *json.Encoder, registry *rootRegistry) {
	for {
		line, err := input.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			for errors.Is(err, bufio.ErrBufferFull) {
				_, err = input.ReadSlice('\n')
			}
			if err != nil || stdout.Encode(rootUpdateEvent{Event: "roots", Error: "root update exceeds 1 MiB"}) != nil {
				return
			}
			continue
		}
		if err != nil || stdout.Encode(applyRootUpdate(line, registry)) != nil {
			return
		}
	}
}
