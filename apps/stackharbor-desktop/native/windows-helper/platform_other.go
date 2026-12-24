//go:build !windows

package main

func runSandbox(request runRequest) (int, error) {
	return 1, unsafePath()
}

func performStorage(operation storageOperation) (any, error) {
	return nil, unsafePath()
}
