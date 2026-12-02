package main

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
)

var errExclusiveRenameUnavailable = errors.New("This filesystem does not support exclusive rename")

func (registry *rootRegistry) fileMutation(mutate func(*os.Root, string, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, request *http.Request) {
		registry.writes.Lock()
		defer registry.writes.Unlock()

		root, release, err := registry.acquireRoot(request, true)
		if err != nil {
			replyError(w, err)
			return
		}
		defer release()

		parent, name, closeParent, err := fileDirectory(root, request)
		if err != nil {
			replyError(w, err)
			return
		}
		defer closeParent()
		if request.Context().Err() != nil {
			return
		}
		if err := verifyRootLocation(root); err != nil {
			if errors.Is(err, errFileConflict) {
				http.Error(w, "The document root has moved or changed", http.StatusPreconditionFailed)
			} else {
				replyFileError(w, err)
			}
			return
		}
		switch err := mutate(parent, name, request); {
		case err == nil:
			w.WriteHeader(http.StatusNoContent)
		case errors.Is(err, fs.ErrExist):
			http.Error(w, "An entry with this name already exists", http.StatusConflict)
		case errors.Is(err, errExclusiveRenameUnavailable):
			http.Error(w, err.Error(), http.StatusNotImplemented)
		default:
			replyFileError(w, err)
		}
	}
}

func makeRemoteDirectory(parent *os.Root, name string, _ *http.Request) error {
	err := parent.Mkdir(name, 0700)
	if !errors.Is(err, fs.ErrExist) {
		return err
	}
	existing, statErr := parent.Lstat(name)
	if statErr != nil {
		return statErr
	}
	if !existing.IsDir() {
		return fs.ErrExist
	}
	return nil
}

func renameRemoteEntry(parent *os.Root, name string, request *http.Request) error {
	names := request.URL.Query()["name"]
	if len(names) != 1 || !validName(names[0]) || !visibleName(names[0]) {
		return fs.ErrInvalid
	}
	source, err := parent.Lstat(name)
	if err != nil {
		return err
	}
	if !source.IsDir() && !source.Mode().IsRegular() {
		return fs.ErrNotExist
	}
	if name == names[0] {
		return nil
	}
	directory, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer directory.Close()
	return renameExclusive(directory, name, names[0])
}
