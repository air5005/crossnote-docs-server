package main

import (
	"archive/zip"
	"context"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
)

func serveDirectoryArchive(root *os.Root, w http.ResponseWriter, request *http.Request) {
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

	name, downloadName := "", "documents.zip"
	if len(segments) != 0 {
		name = segments[len(segments)-1]
		downloadName = name + ".zip"
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": downloadName}))
	if request.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	archive := zip.NewWriter(w)
	err = addArchiveDirectory(request.Context(), archive, directory, name)
	if err == nil {
		err = archive.Close()
	}
	if err != nil {
		// Closing a partly written archive would mark an incomplete download as valid.
		panic(http.ErrAbortHandler)
	}
}

func addArchiveDirectory(ctx context.Context, archive *zip.Writer, directory *os.Root, name string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	handle, err := directory.Open(".")
	if err != nil {
		return err
	}
	defer handle.Close()
	if name != "" {
		info, err := handle.Stat()
		if err != nil {
			return err
		}
		if _, err := addArchiveEntry(archive, info, name+"/"); err != nil {
			return err
		}
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		children, err := handle.ReadDir(128)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		for _, child := range children {
			if err := ctx.Err(); err != nil {
				return err
			}
			if !visibleName(child.Name()) || !validName(child.Name()) {
				continue
			}
			entryName := path.Join(name, child.Name())
			switch {
			case child.IsDir():
				subdirectory, err := childDirectory(directory, child.Name())
				if err != nil {
					return err
				}
				err = addArchiveDirectory(ctx, archive, subdirectory, entryName)
				subdirectory.Close()
				if err != nil {
					return err
				}
			case child.Type().IsRegular():
				if err := addArchiveFile(ctx, archive, directory, child.Name(), entryName); err != nil {
					return err
				}
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
	}
}

func addArchiveFile(ctx context.Context, archive *zip.Writer, directory *os.Root, file, name string) error {
	source, info, err := openRegularFile(directory, file, readOnlyFlags)
	if err != nil {
		return err
	}
	defer source.Close()
	entry, err := addArchiveEntry(archive, info, name)
	if err != nil {
		return err
	}
	// Only copy the original file size so a live append cannot keep the archive open.
	_, err = io.CopyN(entry, contextReader{ctx, source}, info.Size())
	return err
}

func addArchiveEntry(archive *zip.Writer, info fs.FileInfo, name string) (io.Writer, error) {
	header, err := zip.FileInfoHeader(info)
	if err != nil {
		return nil, err
	}
	header.Name = name
	// Store entries without compression to keep large transfers inexpensive on the node.
	header.Method = zip.Store
	header.SetMode(info.Mode().Perm() | info.Mode().Type())
	return archive.CreateHeader(header)
}
