package main

import (
	"errors"
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

func renameExclusive(directory *os.File, oldName, newName string) error {
	fd := int(directory.Fd())
	err := unix.RenameatxNp(fd, oldName, fd, newName, unix.RENAME_EXCL)
	runtime.KeepAlive(directory)
	if errors.Is(err, unix.ENOTSUP) {
		return errExclusiveRenameUnavailable
	}
	return err
}
