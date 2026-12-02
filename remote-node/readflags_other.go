//go:build !linux && !darwin

package main

import (
	"io/fs"
	"os"
)

const readOnlyFlags = os.O_RDONLY

func copyFileOwnership(*os.File, fs.FileInfo) error {
	return nil
}

func sameFileOwnership(fs.FileInfo, fs.FileInfo) bool {
	return true
}
