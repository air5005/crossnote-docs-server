package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const searchLimit = 100

type entry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Type string `json:"type"`
}

type listing struct {
	Entries []entry `json:"entries"`
}

type searchResult struct {
	Entries []entry `json:"entries"`
	HasMore bool    `json:"hasMore"`
}

type format struct{ kind, mediaType string }

var formats = map[string]format{
	".md":       {"markdown", "text/markdown; charset=utf-8"},
	".markdown": {"markdown", "text/markdown; charset=utf-8"},
	".mdx":      {"markdown", "text/markdown; charset=utf-8"},
	".pdf":      {"pdf", "application/pdf"},
	".docx":     {"docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
	".xlsx":     {"xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
	".json":     {"json", "application/json; charset=utf-8"},
	".jsonl":    {"jsonl", "application/x-ndjson; charset=utf-8"},
	".xmind":    {"xmind", "application/vnd.xmind.workbook"},
}

var imageTypes = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".ico":  "image/x-icon",
	".svg":  "image/svg+xml",
}

func visibleName(name string) bool {
	return !strings.HasPrefix(name, ".") && !strings.EqualFold(name, "node_modules")
}

func validName(name string) bool {
	return name != "" && utf8.ValidString(name) && strings.IndexFunc(name, func(r rune) bool {
		return r < 32 || r == ':' || r == '\\' || r == '/'
	}) < 0
}

func pathSegments(request *http.Request, allowRoot bool) ([]string, error) {
	query, err := url.ParseQuery(request.URL.RawQuery)
	if err != nil || len(query["path"]) > 1 {
		return nil, fs.ErrInvalid
	}
	relative := query.Get("path")
	if relative == "" && allowRoot {
		return nil, nil
	}
	segments := strings.Split(relative, "/")
	for _, segment := range segments {
		if !validName(segment) || segment == "." || segment == ".." {
			return nil, fs.ErrInvalid
		}
		if !visibleName(segment) {
			return nil, fs.ErrNotExist
		}
	}
	return segments, nil
}

// Open one component without accepting a symlink substituted after Lstat.
func childDirectory(parent *os.Root, name string) (*os.Root, error) {
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, fs.ErrNotExist
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := child.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		child.Close()
		return nil, fs.ErrNotExist
	}
	return child, nil
}

func openDirectory(root *os.Root, segments []string) (*os.Root, func(), error) {
	current := root
	for _, segment := range segments {
		next, err := childDirectory(current, segment)
		if current != root {
			current.Close()
		}
		if err != nil {
			return nil, nil, err
		}
		current = next
	}
	return current, func() {
		if current != root {
			current.Close()
		}
	}, nil
}

func directoryEntries(ctx context.Context, root *os.Root, relative string, includeFiles bool) ([]entry, error) {
	children, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, err
	}
	entries := make([]entry, 0, len(children))
	for _, child := range children {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name := child.Name()
		if !validName(name) || !visibleName(name) {
			continue
		}
		kind := ""
		if child.IsDir() {
			kind = "directory"
		} else if child.Type().IsRegular() {
			kind = formats[strings.ToLower(path.Ext(name))].kind
			if kind == "" && includeFiles {
				kind = "file"
			}
		}
		if kind != "" {
			entries = append(entries, entry{name, path.Join(relative, name), kind})
		}
	}
	sort.SliceStable(entries, func(i, j int) bool {
		left, right := entries[i], entries[j]
		if (left.Type == "directory") != (right.Type == "directory") {
			return left.Type == "directory"
		}
		return strings.ToLower(left.Name) < strings.ToLower(right.Name)
	})
	return entries, nil
}

func search(root *os.Root, request *http.Request) (searchResult, error) {
	query, err := url.ParseQuery(request.URL.RawQuery)
	result := searchResult{Entries: []entry{}}
	if err != nil {
		return result, fs.ErrInvalid
	}
	terms := strings.Fields(strings.ToLower(strings.ReplaceAll(query.Get("q"), "\\", "/")))
	if len(terms) == 0 {
		return result, nil
	}
	includeFiles := query.Get("files") == "1"
	match := func(source string) bool {
		source = strings.ToLower(source)
		for _, term := range terms {
			if !strings.Contains(source, term) {
				return false
			}
		}
		return true
	}
	pathMatches := make([]entry, 0, searchLimit)
	total := 0
	var walk func(*os.Root, string) error
	walk = func(directory *os.Root, base string) error {
		if err := request.Context().Err(); err != nil {
			return err
		}
		entries, err := directoryEntries(request.Context(), directory, base, includeFiles)
		if err != nil {
			return err
		}
		for _, item := range entries {
			if err := request.Context().Err(); err != nil {
				return err
			}
			if result.HasMore && len(result.Entries) == searchLimit {
				break
			}
			if item.Type == "directory" {
				child, err := childDirectory(directory, item.Name)
				if err == nil {
					err = walk(child, item.Path)
					child.Close()
				}
				if err != nil && !errors.Is(err, fs.ErrPermission) && !errors.Is(err, fs.ErrNotExist) {
					return err
				}
				continue
			}
			if !match(item.Path) {
				continue
			}
			total++
			result.HasMore = total > searchLimit
			if match(item.Name) {
				if len(result.Entries) < searchLimit {
					result.Entries = append(result.Entries, item)
				}
			} else if len(pathMatches) < searchLimit {
				pathMatches = append(pathMatches, item)
			}
		}
		return nil
	}
	if err := walk(root, ""); err != nil {
		return result, err
	}
	result.Entries = append(result.Entries, pathMatches[:min(len(pathMatches), searchLimit-len(result.Entries))]...)
	return result, nil
}

func serveFile(root *os.Root, w http.ResponseWriter, request *http.Request) error {
	parent, name, closeDirectory, err := fileDirectory(root, request)
	if err != nil {
		return err
	}
	defer closeDirectory()
	extension := strings.ToLower(path.Ext(name))
	mediaType := "application/octet-stream"
	download := request.URL.Path == "/v1/download"
	if !download {
		mediaType = formats[extension].mediaType
		if mediaType == "" {
			mediaType = imageTypes[extension]
		}
		if mediaType == "" {
			return fs.ErrNotExist
		}
	}
	file, opened, err := openRegularFile(parent, name, readOnlyFlags)
	if err != nil {
		return err
	}
	defer file.Close()
	if download {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	}
	w.Header().Set("Content-Type", mediaType)
	http.ServeContent(w, request, name, opened.ModTime(), file)
	return nil
}

func openRegularFile(parent *os.Root, name string, flags int) (*os.File, fs.FileInfo, error) {
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, fs.ErrNotExist
	}
	file, err := parent.OpenFile(name, flags, 0)
	if err != nil {
		return nil, nil, err
	}
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(before, opened) {
		file.Close()
		return nil, nil, fs.ErrNotExist
	}
	return file, opened, nil
}

func replyJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(value)
}

func replyError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	switch {
	case errors.Is(err, fs.ErrInvalid):
		status = http.StatusBadRequest
	case errors.Is(err, fs.ErrPermission):
		status = http.StatusForbidden
	case errors.Is(err, fs.ErrNotExist):
		status = http.StatusNotFound
	}
	http.Error(w, http.StatusText(status), status)
}

func newHandler(registry *rootRegistry, token string) http.Handler {
	expected := sha256.Sum256([]byte("Bearer " + token))
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/info", func(w http.ResponseWriter, _ *http.Request) {
		replyJSON(w, map[string]any{"protocol": 1, "multiRoot": true, "markdownWrite": true, "fileWrite": true, "fileUpload": true, "fileManage": true})
	})
	mux.HandleFunc("GET /v1/markdown", registry.withMount(true, readTextSource))
	mux.HandleFunc("POST /v1/markdown", registry.saveTextSource)
	mux.HandleFunc("GET /v1/text", registry.withMount(true, readTextSource))
	mux.HandleFunc("POST /v1/text", registry.saveTextSource)
	mux.HandleFunc("GET /v1/file-version", registry.withMount(true, readFileVersion))
	mux.HandleFunc("POST /v1/file-replace", registry.saveFile)
	mux.HandleFunc("POST /v1/upload", registry.uploadFile)
	mux.HandleFunc("POST /v1/mkdir", registry.fileMutation(makeRemoteDirectory))
	mux.HandleFunc("POST /v1/rename", registry.fileMutation(renameRemoteEntry))
	mux.HandleFunc("GET /v1/archive", registry.withRoot(serveDirectoryArchive))
	mux.HandleFunc("GET /v1/tree", registry.withRoot(func(root *os.Root, w http.ResponseWriter, request *http.Request) {
		segments, err := pathSegments(request, true)
		if err != nil {
			replyError(w, err)
			return
		}
		directory, closeDirectory, err := openDirectory(root, segments)
		if err != nil {
			replyError(w, err)
			return
		}
		defer closeDirectory()
		entries, err := directoryEntries(request.Context(), directory, strings.Join(segments, "/"), request.URL.Query().Get("files") == "1")
		if err != nil {
			replyError(w, err)
			return
		}
		replyJSON(w, listing{Entries: entries})
	}))
	mux.HandleFunc("GET /v1/search", registry.withRoot(func(root *os.Root, w http.ResponseWriter, request *http.Request) {
		result, err := search(root, request)
		if err != nil {
			replyError(w, err)
			return
		}
		replyJSON(w, result)
	}))
	file := registry.withRoot(func(root *os.Root, w http.ResponseWriter, request *http.Request) {
		if err := serveFile(root, w, request); err != nil {
			replyError(w, err)
		}
	})
	mux.HandleFunc("GET /v1/file", file)
	mux.HandleFunc("GET /v1/download", file)
	return http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		provided := sha256.Sum256([]byte(request.Header.Get("Authorization")))
		if subtle.ConstantTimeCompare(provided[:], expected[:]) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, request)
	})
}

func run(stdin io.Reader, stdout io.Writer) error {
	input := bufio.NewReaderSize(stdin, maxControlLine)
	line, err := input.ReadSlice('\n')
	if err != nil {
		return errors.New("expected one newline-terminated configuration JSON on stdin")
	}
	var config struct {
		Directory string
		Token     string
		Roots     *[]rootConfig
	}
	if err := json.Unmarshal(line, &config); err != nil || config.Token == "" ||
		strings.ContainsAny(config.Token, " \t\r\n") {
		return errors.New("expected a nonempty bearer token")
	}
	var configured []rootConfig
	switch {
	case config.Roots != nil:
		configured = *config.Roots
	case config.Roots == nil && config.Directory != "":
		configured = []rootConfig{{ID: defaultRootID, Path: config.Directory}}
	default:
		return errors.New("expected a document directory or roots array")
	}
	roots, err := openRoots(configured)
	if err != nil {
		return err
	}
	registry := &rootRegistry{roots: roots}
	defer registry.replace(nil)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	server := &http.Server{
		Handler:           newHandler(registry, config.Token),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 * 1024,
	}
	events := json.NewEncoder(stdout)
	if err := events.Encode(map[string]any{
		"event": "listening", "port": listener.Addr().(*net.TCPAddr).Port,
	}); err != nil {
		return err
	}
	go func() {
		readRootUpdates(input, events, registry)
		server.Close()
	}()
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "Crossnote node:", err)
		os.Exit(1)
	}
}
