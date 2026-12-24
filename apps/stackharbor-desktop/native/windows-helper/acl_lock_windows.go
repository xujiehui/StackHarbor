package main

import (
	"errors"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

func lockACLChanges() (func(), error) {
	user, err := currentUserSID()
	if err != nil {
		return nil, err
	}
	descriptor, err := windows.SecurityDescriptorFromString("O:" + user.String() + "D:P(A;;GA;;;" + user.String() + ")(A;;GA;;;SY)(A;;GA;;;BA)")
	if err != nil {
		return nil, unsafePath()
	}
	name, err := windows.UTF16PtrFromString(`Global\StackHarbor.NativeHelper.ACL.` + user.String())
	if err != nil {
		return nil, unsafePath()
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: descriptor}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	mutex, err := windows.CreateMutex(&attributes, false, name)
	if err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return nil, unsafePath()
	}
	if err := validatePrivateSecurity(mutex, windows.SE_KERNEL_OBJECT, user); err != nil {
		windows.CloseHandle(mutex)
		return nil, err
	}
	// Windows mutex ownership belongs to the OS thread, not the goroutine.
	runtime.LockOSThread()
	status, err := windows.WaitForSingleObject(mutex, 5000)
	if err != nil || (status != windows.WAIT_OBJECT_0 && status != windows.WAIT_ABANDONED) {
		runtime.UnlockOSThread()
		windows.CloseHandle(mutex)
		return nil, busy()
	}
	return func() {
		_ = windows.ReleaseMutex(mutex)
		_ = windows.CloseHandle(mutex)
		runtime.UnlockOSThread()
	}, nil
}
