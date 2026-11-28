//go:build !linux && !darwin

package main

import "os"

const readOnlyFlags = os.O_RDONLY
