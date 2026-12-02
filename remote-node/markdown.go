package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"
	"syscall"
	"unicode/utf8"
)

const maxMarkdownBytes = 8 * 1024 * 1024

var (
	errFileTooLarge = errors.New("source exceeds the edit size limit")
	errTextEncoding = errors.New("source must be UTF-8 text")
	errFileConflict = errors.New("source file was modified")
)

type markdownSource struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
	bom      bool
	newline  string
}

func markdownRevision(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func normalizeNewline(text string) string {
	return strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
}

func textDirectory(root *os.Root, request *http.Request) (*os.Root, string, func(), error) {
	parent, name, closeDirectory, err := fileDirectory(root, request)
	if err != nil {
		return nil, "", nil, err
	}
	if request.URL.Path == "/v1/markdown" && formats[strings.ToLower(path.Ext(name))].kind != "markdown" {
		closeDirectory()
		return nil, "", nil, fs.ErrNotExist
	}
	return parent, name, closeDirectory, nil
}

func loadMarkdown(parent *os.Root, name string) (markdownSource, fs.FileInfo, error) {
	file, info, err := openRegularFile(parent, name, readOnlyFlags)
	if err != nil {
		return markdownSource{}, nil, err
	}
	defer file.Close()
	if info.Size() > maxMarkdownBytes {
		return markdownSource{}, nil, errFileTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(file, maxMarkdownBytes+1))
	if err != nil {
		return markdownSource{}, nil, err
	}
	if len(data) > maxMarkdownBytes {
		return markdownSource{}, nil, errFileTooLarge
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return markdownSource{}, nil, errTextEncoding
	}
	raw := string(data)
	source := strings.TrimPrefix(raw, "\ufeff")
	newline := "\n"
	if offset := strings.IndexAny(source, "\r\n"); offset >= 0 && source[offset] == '\r' {
		newline = "\r"
		if strings.HasPrefix(source[offset:], "\r\n") {
			newline = "\r\n"
		}
	}
	return markdownSource{
		Text: normalizeNewline(source), Revision: markdownRevision(data), bom: len(raw) != len(source), newline: newline,
	}, info, nil
}

func replyFileError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errTextEncoding):
		http.Error(w, errTextEncoding.Error(), http.StatusUnsupportedMediaType)
	case errors.Is(err, errFileTooLarge):
		http.Error(w, errFileTooLarge.Error(), http.StatusRequestEntityTooLarge)
	case errors.Is(err, errFileConflict):
		http.Error(w, errFileConflict.Error(), http.StatusConflict)
	case errors.Is(err, syscall.EROFS):
		replyError(w, fs.ErrPermission)
	default:
		replyError(w, err)
	}
}

func readTextSource(root *os.Root, response http.ResponseWriter, request *http.Request) {
	parent, name, closeDirectory, err := textDirectory(root, request)
	if err != nil {
		replyFileError(response, err)
		return
	}
	defer closeDirectory()
	source, _, err := loadMarkdown(parent, name)
	if err != nil {
		replyFileError(response, err)
		return
	}
	replyJSON(response, source)
}

func replaceMarkdown(parent *os.Root, name, text, revision string, request *http.Request) (markdownSource, error) {
	original, info, err := loadMarkdown(parent, name)
	if err != nil {
		return markdownSource{}, err
	}
	if original.Revision != revision {
		return markdownSource{}, errFileConflict
	}
	writableInfo, err := checkWritableFile(parent, name)
	if err != nil {
		return markdownSource{}, err
	}
	if !os.SameFile(info, writableInfo) {
		return markdownSource{}, errFileConflict
	}
	if original.Text == text {
		return original, nil
	}
	output := strings.ReplaceAll(text, "\n", original.newline)
	if original.bom {
		output = "\ufeff" + output
	}
	if len(output) > maxMarkdownBytes {
		return markdownSource{}, errFileTooLarge
	}
	tempName, newVersion, err := stageReplacement(request.Context(), parent, info, strings.NewReader(output), maxMarkdownBytes)
	if err != nil {
		return markdownSource{}, err
	}
	defer parent.Remove(tempName)
	latest, latestInfo, err := loadMarkdown(parent, name)
	if err != nil || !sameSnapshot(info, latestInfo) || revision != latest.Revision {
		return markdownSource{}, errFileConflict
	}
	if err := request.Context().Err(); err != nil {
		return markdownSource{}, err
	}
	if err := parent.Rename(tempName, name); err != nil {
		return markdownSource{}, err
	}
	return markdownSource{Text: text, Revision: newVersion.Revision}, nil
}

func (registry *rootRegistry) saveTextSource(response http.ResponseWriter, request *http.Request) {
	media, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if media != "application/json" {
		replyFileError(response, errTextEncoding)
		return
	}
	// JSON escaping can use six bytes for each byte of source.
	body, err := io.ReadAll(http.MaxBytesReader(response, request.Body, 6*maxMarkdownBytes+1024))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		replyFileError(response, errFileTooLarge)
		return
	}
	var edit struct {
		Text     *string `json:"text"`
		Revision string  `json:"revision"`
	}
	if err != nil || !utf8.Valid(body) || json.Unmarshal(body, &edit) != nil || edit.Text == nil ||
		!validRevision(edit.Revision) {
		replyError(response, fs.ErrInvalid)
		return
	}
	if strings.IndexByte(*edit.Text, 0) >= 0 {
		replyFileError(response, errTextEncoding)
		return
	}
	if len(*edit.Text) > maxMarkdownBytes {
		replyFileError(response, errFileTooLarge)
		return
	}
	source, err := registry.writeMarkdown(request, normalizeNewline(*edit.Text), edit.Revision)
	if err != nil {
		replyFileError(response, err)
		return
	}
	replyJSON(response, source)
}

func (registry *rootRegistry) writeMarkdown(request *http.Request, text, revision string) (markdownSource, error) {
	registry.writes.Lock()
	defer registry.writes.Unlock()
	if err := request.Context().Err(); err != nil {
		return markdownSource{}, err
	}
	root, release, err := registry.acquireRoot(request, true)
	if err != nil {
		return markdownSource{}, err
	}
	defer release()
	parent, name, closeDirectory, err := textDirectory(root, request)
	if err != nil {
		return markdownSource{}, err
	}
	defer closeDirectory()
	return replaceMarkdown(parent, name, text, revision, request)
}
