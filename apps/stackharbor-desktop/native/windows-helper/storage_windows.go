package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"

	"golang.org/x/sys/windows"
)

const storageLockName = ".stackharbor-helper.lock"

func performStorage(operation storageOperation) (any, error) {
	user, err := currentUserSID()
	if err != nil {
		return nil, err
	}
	descriptor, err := privateDescriptor(user)
	if err != nil {
		return nil, unsafePath()
	}
	directory, err := pinPath(operation.Directory, true, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE,
		pinnedShare, operation.Operation == "write", descriptor)
	if err != nil {
		if isMissing(err) && operation.Operation != "write" {
			if operation.Operation == "read" {
				return storageResponse{}, nil
			}
			if operation.Exists {
				return nil, conflict()
			}
			return successResponse{OK: true}, nil
		}
		return nil, classifyFileError(err)
	}
	defer directory.close()
	for _, object := range directory.Objects {
		if object.Created {
			if err := validatePrivate(object, user); err != nil {
				return nil, err
			}
		}
	}
	if err := validatePrivate(directory.leaf(), user); err != nil {
		return nil, err
	}
	lock, err := openRelative(directory.leaf().Handle, storageLockName, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.READ_CONTROL,
		0, windows.FILE_OPEN_IF, false, descriptor, true)
	if err != nil {
		return nil, classifyFileError(err)
	}
	defer lock.close()
	if err := validatePrivate(lock, user); err != nil {
		return nil, err
	}
	var overlapped windows.Overlapped
	if err := windows.LockFileEx(lock.Handle, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlapped); err != nil {
		return nil, busy()
	}
	defer windows.UnlockFileEx(lock.Handle, 0, 1, 0, &overlapped)

	access := uint32(windows.FILE_GENERIC_READ | windows.READ_CONTROL)
	share := uint32(windows.FILE_SHARE_READ)
	if operation.Operation == "write" {
		share |= windows.FILE_SHARE_DELETE
	}
	if operation.Operation == "delete" {
		access |= windows.DELETE
		share = 0
	}
	file, err := openRelative(directory.leaf().Handle, operation.Name, access, share, windows.FILE_OPEN, false, nil, false)
	exists := err == nil
	if err != nil && !isMissing(err) {
		return nil, classifyFileError(err)
	}
	var contents []byte
	if exists {
		defer file.close()
		if err := validatePrivate(file, user); err != nil {
			return nil, err
		}
		contents, err = readBoundedFile(file)
		if err != nil {
			return nil, err
		}
	}
	if operation.Operation == "read" {
		var encoded *string
		if exists {
			value := base64.StdEncoding.EncodeToString(contents)
			encoded = &value
		}
		return storageResponse{Data: encoded}, nil
	}
	if exists != operation.Exists || (exists && !bytes.Equal(contents, operation.Expected)) {
		return nil, conflict()
	}
	if operation.Operation == "delete" {
		if !exists {
			return successResponse{OK: true}, nil
		}
		if err := markForDeletion(file.Handle); err != nil {
			return nil, mutationUncertain()
		}
		file.close()
		if err := windows.FlushFileBuffers(directory.leaf().Handle); err != nil {
			return nil, durabilityUncertain()
		}
		return successResponse{OK: true}, nil
	}
	return writeStorageFile(directory.leaf(), file, operation, descriptor, user)
}

func readBoundedFile(file *pinnedObject) ([]byte, error) {
	if err := file.inspect(); err != nil {
		return nil, err
	}
	if file.Identity.FileSizeHigh != 0 || file.Identity.FileSizeLow > maximumFileBytes {
		return nil, unsafePath()
	}
	if _, err := windows.SetFilePointer(file.Handle, 0, nil, windows.FILE_BEGIN); err != nil {
		return nil, unsafePath()
	}
	contents := make([]byte, 0, int(file.Identity.FileSizeLow))
	buffer := make([]byte, 64*1024)
	for {
		var read uint32
		err := windows.ReadFile(file.Handle, buffer, &read, nil)
		if errors.Is(err, windows.ERROR_HANDLE_EOF) {
			break
		}
		if err != nil || len(contents)+int(read) > maximumFileBytes {
			return nil, unsafePath()
		}
		if read == 0 {
			break
		}
		contents = append(contents, buffer[:read]...)
	}
	return contents, nil
}

func writeStorageFile(directory, original *pinnedObject, operation storageOperation, descriptor *windows.SECURITY_DESCRIPTOR, user *windows.SID) (any, error) {
	randomName := make([]byte, 16)
	if _, err := rand.Read(randomName); err != nil {
		return nil, unsafePath()
	}
	temporaryName := ".stackharbor-" + hex.EncodeToString(randomName) + ".tmp"
	temporary, err := openRelative(directory.Handle, temporaryName,
		windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE|windows.DELETE|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, windows.FILE_CREATE, false, descriptor, true)
	if err != nil {
		return nil, classifyFileError(err)
	}
	preserveFile := false
	defer func() {
		if !preserveFile {
			_ = markForDeletion(temporary.Handle)
		}
		temporary.close()
	}()
	if err := validatePrivate(temporary, user); err != nil {
		return nil, err
	}
	remaining := operation.Data
	for len(remaining) > 0 {
		var written uint32
		if err := windows.WriteFile(temporary.Handle, remaining, &written, nil); err != nil || written == 0 {
			return nil, unsafePath()
		}
		remaining = remaining[written:]
	}
	if err := windows.FlushFileBuffers(temporary.Handle); err != nil {
		return nil, unsafePath()
	}
	if err := validatePrivate(directory, user); err != nil {
		return nil, err
	}
	if err := verifyCanonical(directory); err != nil {
		return nil, err
	}
	sourceName, err := windows.UTF16PtrFromString(`\\?\` + strings.TrimSuffix(directory.Path, `\`) + `\` + temporaryName)
	if err != nil {
		return nil, unsafePath()
	}
	targetName, err := windows.UTF16PtrFromString(`\\?\` + strings.TrimSuffix(directory.Path, `\`) + `\` + operation.Name)
	if err != nil {
		return nil, unsafePath()
	}
	// The private directory and all ancestors remain pinned. Only a write's
	// destination shares DELETE (never WRITE), so an atomic replacement can
	// proceed while the checked bytes stay protected from in-place writers.
	checked, err := recheckStorageTarget(directory, original, operation, user)
	if err != nil {
		return nil, err
	}
	if checked != nil {
		defer checked.close()
	}
	flags := uint32(windows.MOVEFILE_WRITE_THROUGH)
	if original != nil {
		flags |= windows.MOVEFILE_REPLACE_EXISTING
	}
	moveError := windows.MoveFileEx(sourceName, targetName, flags)
	if moveError != nil {
		if errors.Is(moveError, windows.ERROR_ALREADY_EXISTS) || errors.Is(moveError, windows.ERROR_FILE_EXISTS) {
			return nil, conflict()
		}
		// A failed native mutation can still have committed before an I/O error.
		// Never delete via the source handle until the namespace is reconciled.
		preserveFile = true
		committed, unchanged := reconcileStorageWrite(directory, original, temporary, operation, user)
		if committed {
			return nil, durabilityUncertain()
		}
		if !unchanged {
			return nil, mutationUncertain()
		}
		preserveFile = false
		return nil, classifyFileError(moveError)
	}
	preserveFile = true
	committed, _ := reconcileStorageWrite(directory, original, temporary, operation, user)
	if !committed {
		return nil, durabilityUncertain()
	}
	if err := windows.FlushFileBuffers(temporary.Handle); err != nil {
		return nil, durabilityUncertain()
	}
	// MoveFileEx's write-through result covers the same-volume rename; do not
	// replace it with ReplaceFile, which can preserve the old DACL or streams.
	return successResponse{OK: true}, nil
}

func recheckStorageTarget(directory, original *pinnedObject, operation storageOperation, user *windows.SID) (*pinnedObject, error) {
	current, err := openRelative(directory.Handle, operation.Name, windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, windows.FILE_OPEN, false, nil, false)
	if isMissing(err) {
		if original == nil {
			return nil, nil
		}
		return nil, conflict()
	}
	if err != nil {
		return nil, classifyFileError(err)
	}
	if err := validatePrivate(current, user); err != nil {
		current.close()
		return nil, err
	}
	if original == nil || !sameFile(current.Identity, original.Identity) {
		current.close()
		return nil, conflict()
	}
	contents, err := readBoundedFile(current)
	if err != nil {
		current.close()
		return nil, err
	}
	if !bytes.Equal(contents, operation.Expected) {
		current.close()
		return nil, conflict()
	}
	return current, nil
}

func reconcileStorageWrite(directory, original, temporary *pinnedObject, operation storageOperation, user *windows.SID) (committed, unchanged bool) {
	current, err := openRelative(directory.Handle, operation.Name, windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		pinnedShare|windows.FILE_SHARE_DELETE, windows.FILE_OPEN, false, nil, false)
	if isMissing(err) {
		return false, original == nil
	}
	if err != nil {
		return false, false
	}
	defer current.close()
	if validatePrivate(current, user) != nil {
		return false, false
	}
	contents, err := readBoundedFile(current)
	if err != nil {
		return false, false
	}
	if sameFile(current.Identity, temporary.Identity) && bytes.Equal(contents, operation.Data) {
		return true, false
	}
	return false, original != nil && sameFile(current.Identity, original.Identity) && bytes.Equal(contents, operation.Expected)
}
