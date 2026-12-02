package main

import (
	"errors"
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

func renameExclusive(directory *os.File, oldName, newName string) error {
	fd := int(directory.Fd())
	err := unix.Renameat2(fd, oldName, fd, newName, unix.RENAME_NOREPLACE)
	runtime.KeepAlive(directory)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EINVAL) {
		return errExclusiveRenameUnavailable
	}
	return err
}
