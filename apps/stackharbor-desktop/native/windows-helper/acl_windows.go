package main

import (
	"bytes"
	"encoding/binary"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

type rawACE struct {
	Contents []byte
}

var ntSetSecurityObject = windows.NewLazySystemDLL("ntdll.dll").NewProc("NtSetSecurityObject")

func readACL(descriptor *windows.SECURITY_DESCRIPTOR) ([]rawACE, byte, error) {
	acl, _, err := descriptor.DACL()
	if err != nil || acl == nil {
		return nil, 0, unsafePath()
	}
	header := unsafe.Slice((*byte)(unsafe.Pointer(acl)), 8)
	size := int(binary.LittleEndian.Uint16(header[2:]))
	if size < 8 || (header[0] != 2 && header[0] != 4) {
		return nil, 0, unsafePath()
	}
	contents := unsafe.Slice((*byte)(unsafe.Pointer(acl)), size)
	entries := make([]rawACE, 0, acl.AceCount)
	offset := 8
	for index := 0; index < int(acl.AceCount); index++ {
		if offset+4 > size {
			return nil, 0, unsafePath()
		}
		entrySize := int(binary.LittleEndian.Uint16(contents[offset+2:]))
		if entrySize < 4 || entrySize%4 != 0 || offset+entrySize > size {
			return nil, 0, unsafePath()
		}
		entries = append(entries, rawACE{Contents: append([]byte{}, contents[offset:offset+entrySize]...)})
		offset += entrySize
	}
	runtime.KeepAlive(descriptor)
	return entries, header[0], nil
}

func (entry rawACE) sidBytes() []byte {
	if len(entry.Contents) < 16 || (entry.Contents[0] != windows.ACCESS_ALLOWED_ACE_TYPE && entry.Contents[0] != windows.ACCESS_DENIED_ACE_TYPE) {
		return nil
	}
	size := 8 + 4*int(entry.Contents[9])
	if 8+size != len(entry.Contents) || entry.Contents[8] != 1 {
		return nil
	}
	return entry.Contents[8:]
}

func sidBytes(sid *windows.SID) []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(sid)), sid.Len())
}

func makeACE(sid *windows.SID, mask uint32, denied, directory bool) rawACE {
	contents := make([]byte, 8+sid.Len())
	if denied {
		contents[0] = windows.ACCESS_DENIED_ACE_TYPE
	}
	if directory {
		contents[1] = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
	}
	binary.LittleEndian.PutUint16(contents[2:], uint16(len(contents)))
	binary.LittleEndian.PutUint32(contents[4:], mask)
	copy(contents[8:], sidBytes(sid))
	return rawACE{Contents: contents}
}

func setACL(handle windows.Handle, entries []rawACE, revision byte) error {
	size := 8
	for _, entry := range entries {
		size += len(entry.Contents)
	}
	if size > 65535 || len(entries) > 65535 {
		return unsafePath()
	}
	contents := make([]byte, size)
	contents[0] = revision
	binary.LittleEndian.PutUint16(contents[2:], uint16(size))
	binary.LittleEndian.PutUint16(contents[4:], uint16(len(entries)))
	offset := 8
	for _, entry := range entries {
		copy(contents[offset:], entry.Contents)
		offset += len(entry.Contents)
	}
	descriptor, err := windows.NewSecurityDescriptor()
	if err != nil {
		return unsafePath()
	}
	if err := descriptor.SetDACL((*windows.ACL)(unsafe.Pointer(&contents[0])), true, false); err != nil {
		return unsafePath()
	}
	previous, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return unsafePath()
	}
	control, _, err := previous.Control()
	if err != nil || descriptor.SetControl(windows.SE_DACL_PROTECTED|windows.SE_DACL_AUTO_INHERITED,
		control&(windows.SE_DACL_PROTECTED|windows.SE_DACL_AUTO_INHERITED)) != nil {
		return unsafePath()
	}
	// NtSetSecurityObject changes this pinned object only, without the recursive
	// path-based inheritance propagation performed by SetSecurityInfo.
	if err := ntSetSecurityObject.Find(); err != nil {
		return unsafePath()
	}
	status, _, _ := ntSetSecurityObject.Call(uintptr(handle), uintptr(windows.DACL_SECURITY_INFORMATION), uintptr(unsafe.Pointer(descriptor)))
	runtime.KeepAlive(contents)
	runtime.KeepAlive(descriptor)
	if int32(status) < 0 {
		return unsafePath()
	}
	return nil
}

func changeContainerACL(object *pinnedObject, sid *windows.SID, allow uint32, deny uint32, removeOnly bool) error {
	return updateContainerACL(object, sid, allow, deny, 0, removeOnly)
}

func updateContainerACL(object *pinnedObject, sid *windows.SID, allow, deny, localDeny uint32, removeOnly bool) error {
	unlock, err := lockACLChanges()
	if err != nil {
		return err
	}
	defer unlock()
	descriptor, err := windows.GetSecurityInfo(object.Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return unsafePath()
	}
	entries, revision, err := readACL(descriptor)
	if err != nil {
		return err
	}
	retained := make([]rawACE, 0, len(entries)+2)
	removed := false
	for _, entry := range entries {
		trustee := entry.sidBytes()
		if trustee == nil {
			return unsafePath()
		}
		if bytes.Equal(trustee, sidBytes(sid)) {
			removed = true
			continue
		}
		retained = append(retained, entry)
	}
	if removeOnly {
		if !removed {
			return nil
		}
		return setACL(object.Handle, retained, revision)
	}
	if allow&(windows.WRITE_DAC|windows.WRITE_OWNER|windows.GENERIC_ALL) != 0 {
		return unsafePath()
	}
	// Place the new deny first and the new allow last. No existing deny may be
	// bypassed by the temporary grant, and other entries keep their exact order.
	updated := []rawACE{makeACE(sid, deny|windows.WRITE_DAC|windows.WRITE_OWNER, true, object.Directory)}
	if localDeny != 0 {
		updated = append(updated, makeACE(sid, localDeny, true, false))
	}
	updated = append(updated, retained...)
	if allow != 0 {
		updated = append(updated, makeACE(sid, allow, false, object.Directory))
	}
	return setACL(object.Handle, updated, revision)
}

func currentUserSID() (*windows.SID, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user.User.Sid == nil || !user.User.Sid.IsValid() {
		return nil, unsafePath()
	}
	return user.User.Sid.Copy()
}

func privateDescriptor(user *windows.SID) (*windows.SECURITY_DESCRIPTOR, error) {
	return windows.SecurityDescriptorFromString("O:" + user.String() + "D:P(A;OICI;FA;;;" + user.String() + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
}

func validatePrivate(object *pinnedObject, user *windows.SID) error {
	if err := object.inspect(); err != nil {
		return err
	}
	return validatePrivateSecurity(object.Handle, windows.SE_FILE_OBJECT, user)
}

func validatePrivateSecurity(handle windows.Handle, objectType windows.SE_OBJECT_TYPE, user *windows.SID) error {
	descriptor, err := windows.GetSecurityInfo(handle, objectType, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return unsafePath()
	}
	owner, _, err := descriptor.Owner()
	if err != nil || owner == nil || !windows.EqualSid(owner, user) {
		return unsafePath()
	}
	entries, _, err := readACL(descriptor)
	if err != nil || len(entries) == 0 {
		return unsafePath()
	}
	system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return unsafePath()
	}
	administrators, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return unsafePath()
	}
	for _, entry := range entries {
		trustee := entry.sidBytes()
		if trustee == nil || (!bytes.Equal(trustee, sidBytes(user)) && !bytes.Equal(trustee, sidBytes(system)) && !bytes.Equal(trustee, sidBytes(administrators))) {
			return unsafePath()
		}
	}
	return nil
}
