package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"
)

const maxReplaceBytes = 256 * 1024 * 1024

type fileVersion struct {
	Revision string `json:"revision"`
	Size     int64  `json:"size"`
}

func fileDirectory(root *os.Root, request *http.Request) (*os.Root, string, func(), error) {
	segments, err := pathSegments(request, false)
	if err != nil {
		return nil, "", nil, err
	}
	parent, release, err := openDirectory(root, segments[:len(segments)-1])
	return parent, segments[len(segments)-1], release, err
}

func validRevision(revision string) bool {
	return len(revision) == 2*sha256.Size && !strings.ContainsFunc(revision, func(r rune) bool {
		return (r < '0' || r > '9') && (r < 'a' || r > 'f')
	})
}

type contextReader struct {
	ctx context.Context
	src io.Reader
}

func (reader contextReader) Read(data []byte) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	return reader.src.Read(data)
}

func copyVersion(ctx context.Context, destination io.Writer, source io.Reader, maxSize int64) (fileVersion, error) {
	digest := sha256.New()
	var output io.Writer = digest
	if destination != nil {
		output = io.MultiWriter(destination, digest)
	}
	size, err := io.Copy(output, io.LimitReader(contextReader{ctx, source}, maxSize+1))
	if err != nil {
		return fileVersion{}, err
	}
	if size > maxSize {
		return fileVersion{}, errFileTooLarge
	}
	return fileVersion{Revision: hex.EncodeToString(digest.Sum(nil)), Size: size}, nil
}

func sameSnapshot(before, later fs.FileInfo) bool {
	return os.SameFile(before, later) && before.Size() == later.Size() &&
		before.Mode() == later.Mode() && before.ModTime().Equal(later.ModTime()) && sameFileOwnership(before, later)
}

func versionOfFile(ctx context.Context, parent *os.Root, name string) (fileVersion, fs.FileInfo, error) {
	file, original, err := openRegularFile(parent, name, readOnlyFlags)
	if err != nil {
		return fileVersion{}, nil, err
	}
	defer file.Close()
	if original.Size() > maxReplaceBytes {
		return fileVersion{}, nil, errFileTooLarge
	}
	version, err := copyVersion(ctx, nil, file, maxReplaceBytes)
	if err != nil {
		return fileVersion{}, nil, err
	}
	latest, err := parent.Lstat(name)
	if err != nil || !sameSnapshot(original, latest) || version.Size != original.Size() {
		return fileVersion{}, nil, errFileConflict
	}
	return version, original, nil
}

func checkWritableFile(parent *os.Root, name string) (fs.FileInfo, error) {
	// Renaming requires permission in the parent directory as well as permission on the file.
	file, info, err := openRegularFile(parent, name, readOnlyFlags|os.O_WRONLY)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
		return nil, fs.ErrPermission
	}
	return info, nil
}

func stageReplacement(ctx context.Context, parent *os.Root, info fs.FileInfo, body io.Reader, maxSize int64) (string, fileVersion, error) {
	tempName := ".crossnote-edit-" + rand.Text()
	temp, err := parent.OpenFile(tempName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", fileVersion{}, err
	}
	if err := copyFileOwnership(temp, info); err != nil {
		temp.Close()
		parent.Remove(tempName)
		return "", fileVersion{}, err
	}
	version, err := copyVersion(ctx, temp, body, maxSize)
	if err == nil {
		err = temp.Chmod(info.Mode().Perm())
	}
	if err == nil {
		err = temp.Sync()
	}
	if err = errors.Join(err, temp.Close()); err != nil {
		parent.Remove(tempName)
		return "", fileVersion{}, err
	}
	return tempName, version, nil
}

func readFileVersion(root *os.Root, response http.ResponseWriter, request *http.Request) {
	parent, name, closeDirectory, err := fileDirectory(root, request)
	if err != nil {
		replyFileError(response, err)
		return
	}
	defer closeDirectory()
	version, _, err := versionOfFile(request.Context(), parent, name)
	if err != nil {
		replyFileError(response, err)
		return
	}
	replyJSON(response, version)
}

func (registry *rootRegistry) saveFile(response http.ResponseWriter, request *http.Request) {
	query, err := url.ParseQuery(request.URL.RawQuery)
	revision := query.Get("revision")
	if err != nil || len(query["revision"]) != 1 || !validRevision(revision) {
		replyError(response, fs.ErrInvalid)
		return
	}
	media, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if media != "application/octet-stream" {
		http.Error(response, "Expected application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	if request.ContentLength > maxReplaceBytes {
		replyFileError(response, errFileTooLarge)
		return
	}
	result, err := registry.replaceFile(request, revision)
	if err != nil {
		replyFileError(response, err)
		return
	}
	replyJSON(response, result)
}

func (registry *rootRegistry) replaceFile(request *http.Request, revision string) (fileVersion, error) {
	root, release, err := registry.acquireRoot(request, true)
	if err != nil {
		return fileVersion{}, err
	}
	defer release()
	parent, name, closeDirectory, err := fileDirectory(root, request)
	if err != nil {
		return fileVersion{}, err
	}
	defer closeDirectory()
	original, err := checkWritableFile(parent, name)
	if err != nil {
		return fileVersion{}, err
	}
	if original.Size() > maxReplaceBytes {
		return fileVersion{}, errFileTooLarge
	}
	ctx := request.Context()
	tempName, replacement, err := stageReplacement(ctx, parent, original, request.Body, maxReplaceBytes)
	if err != nil {
		return fileVersion{}, err
	}
	defer parent.Remove(tempName)
	if request.ContentLength >= 0 && request.ContentLength != replacement.Size {
		return fileVersion{}, fs.ErrInvalid
	}
	registry.writes.Lock()
	defer registry.writes.Unlock()
	// An upload can take time. Verify that its mount is still active and writable before publishing.
	current, releaseCurrent, err := registry.acquireRoot(request, true)
	if err != nil {
		return fileVersion{}, err
	}
	defer releaseCurrent()
	if root != current {
		return fileVersion{}, errFileConflict
	}
	latest, latestInfo, err := versionOfFile(ctx, parent, name)
	if err != nil || !sameSnapshot(original, latestInfo) || latest.Revision != revision {
		return fileVersion{}, errFileConflict
	}
	writable, err := checkWritableFile(parent, name)
	if err != nil {
		return fileVersion{}, err
	}
	if !sameSnapshot(latestInfo, writable) {
		return fileVersion{}, errFileConflict
	}
	if err := ctx.Err(); err != nil {
		return fileVersion{}, err
	}
	if err := parent.Rename(tempName, name); err != nil {
		return fileVersion{}, err
	}
	return replacement, nil
}
