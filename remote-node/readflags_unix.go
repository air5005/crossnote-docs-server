//go:build linux || darwin

package main

import (
	"io/fs"
	"os"
	"syscall"
)

const readOnlyFlags = syscall.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOFOLLOW

func copyFileOwnership(file *os.File, original fs.FileInfo) error {
	owner := original.Sys().(*syscall.Stat_t)
	// An atomic rename would detach this filename from its other hard links.
	if owner.Nlink != 1 {
		return fs.ErrPermission
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	actual := info.Sys().(*syscall.Stat_t)
	if owner.Uid == actual.Uid && owner.Gid == actual.Gid {
		return nil
	}
	return file.Chown(int(owner.Uid), int(owner.Gid))
}

func sameFileOwnership(before, later fs.FileInfo) bool {
	left := before.Sys().(*syscall.Stat_t)
	right := later.Sys().(*syscall.Stat_t)
	return left.Uid == right.Uid && left.Gid == right.Gid && left.Nlink == right.Nlink
}
