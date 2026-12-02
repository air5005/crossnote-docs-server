//go:build !linux && !darwin

package main

import "os"

func renameExclusive(_ *os.File, _, _ string) error {
	return errExclusiveRenameUnavailable
}
