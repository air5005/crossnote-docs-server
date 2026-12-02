package main

import (
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"strconv"
)

func (registry *rootRegistry) uploadFile(response http.ResponseWriter, request *http.Request) {
	media, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if media != "application/octet-stream" {
		http.Error(response, "Expected application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	contentLength := request.Header.Get("Content-Length")
	if contentLength == "" || request.ContentLength < 0 || len(request.TransferEncoding) != 0 {
		http.Error(response, "Upload requires Content-Length", http.StatusLengthRequired)
		return
	}
	size, err := strconv.ParseInt(contentLength, 10, 64)
	if err != nil || size < 0 || size != request.ContentLength {
		replyError(response, fs.ErrInvalid)
		return
	}
	if err := registry.writeNewFile(request, size); err != nil {
		if errors.Is(err, fs.ErrExist) {
			http.Error(response, "A file with this name already exists", http.StatusConflict)
		} else {
			replyFileError(response, err)
		}
		return
	}
	replyJSON(response, map[string]int64{"size": size})
}

func (registry *rootRegistry) writeNewFile(request *http.Request, size int64) error {
	root, release, err := registry.acquireRoot(request, true)
	if err != nil {
		return err
	}
	defer release()
	parent, name, closeParent, err := fileDirectory(root, request)
	if err != nil {
		return err
	}
	defer closeParent()
	parentInfo, err := parent.Stat(".")
	if err != nil {
		return err
	}
	if _, err := parent.Lstat(name); !errors.Is(err, fs.ErrNotExist) {
		if err == nil {
			return fs.ErrExist
		}
		return err
	}
	tempName := ".crossnote-upload-" + rand.Text()
	temp, err := parent.OpenFile(tempName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer parent.Remove(tempName)
	staged, err := stageUpload(temp, request, size)
	if err = errors.Join(err, temp.Close()); err != nil {
		return err
	}

	registry.writes.Lock()
	defer registry.writes.Unlock()
	current, releaseCurrent, err := registry.acquireRoot(request, true)
	if err != nil {
		return err
	}
	defer releaseCurrent()
	if current != root {
		return errFileConflict
	}
	if err := verifyRootLocation(root); err != nil {
		return err
	}
	destination, _, closeDestination, err := fileDirectory(current, request)
	if err != nil {
		return errFileConflict
	}
	defer closeDestination()
	currentParent, err := destination.Stat(".")
	if err != nil || !os.SameFile(parentInfo, currentParent) {
		return errFileConflict
	}
	currentStage, err := destination.Lstat(tempName)
	if err != nil || !currentStage.Mode().IsRegular() || !sameSnapshot(staged, currentStage) {
		return errFileConflict
	}
	if err := request.Context().Err(); err != nil {
		return err
	}
	// Linking is atomic and will not replace an existing destination.
	return destination.Link(tempName, name)
}

func stageUpload(temp *os.File, request *http.Request, size int64) (fs.FileInfo, error) {
	source := contextReader{request.Context(), request.Body}
	if _, err := io.CopyN(temp, source, size); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, fs.ErrInvalid
		}
		return nil, err
	}
	var extra [1]byte
	if _, err := io.ReadFull(source, extra[:]); err == nil {
		return nil, fs.ErrInvalid
	} else if !errors.Is(err, io.EOF) {
		return nil, err
	}
	if err := temp.Sync(); err != nil {
		return nil, err
	}
	return temp.Stat()
}
