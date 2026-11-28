//go:build linux || darwin

package main

import "syscall"

const readOnlyFlags = syscall.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOFOLLOW
