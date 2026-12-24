package main

import (
	"encoding/binary"
	"errors"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const pinnedShare = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
const mutableShare = pinnedShare | windows.FILE_SHARE_DELETE

type pinnedObject struct {
	Handle    windows.Handle
	Path      string
	Directory bool
	Created   bool
	Identity  windows.ByHandleFileInformation
}

func (object *pinnedObject) close() {
	if object != nil && object.Handle != 0 {
		_ = windows.CloseHandle(object.Handle)
		object.Handle = 0
	}
}

func openRelative(parent windows.Handle, name string, access, share, disposition uint32, directory bool, descriptor *windows.SECURITY_DESCRIPTOR, writeThrough bool) (*pinnedObject, error) {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, unsafePath()
	}
	attributes := windows.OBJECT_ATTRIBUTES{
		RootDirectory: parent, ObjectName: objectName,
		Attributes:         windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
		SecurityDescriptor: descriptor,
	}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	options := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
	if directory {
		options |= windows.FILE_DIRECTORY_FILE
	} else {
		options |= windows.FILE_NON_DIRECTORY_FILE
	}
	if writeThrough {
		options |= windows.FILE_WRITE_THROUGH
	}
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, access|windows.SYNCHRONIZE|windows.FILE_READ_ATTRIBUTES, &attributes, &status, nil,
		windows.FILE_ATTRIBUTE_NORMAL, share, disposition, options, 0, 0)
	runtime.KeepAlive(descriptor)
	runtime.KeepAlive(objectName)
	if err != nil {
		return nil, err
	}
	object := &pinnedObject{Handle: handle, Directory: directory, Created: status.Information == 2}
	if err := object.inspect(); err != nil {
		object.close()
		return nil, err
	}
	return object, nil
}

func (object *pinnedObject) inspect() error {
	fileType, err := windows.GetFileType(object.Handle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return unsafePath()
	}
	var information windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(object.Handle, &information); err != nil {
		return unsafePath()
	}
	if information.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DEVICE) != 0 ||
		(information.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != object.Directory ||
		(!object.Directory && information.NumberOfLinks != 1) {
		return unsafePath()
	}
	if object.Directory {
		var caseSensitive uint32
		if err := windows.GetFileInformationByHandleEx(object.Handle, windows.FileCaseSensitiveInfo,
			(*byte)(unsafe.Pointer(&caseSensitive)), uint32(unsafe.Sizeof(caseSensitive))); err != nil || caseSensitive != 0 {
			return unsafePath()
		}
	}
	object.Identity = information
	return nil
}

func sameFile(first, second windows.ByHandleFileInformation) bool {
	return first.VolumeSerialNumber == second.VolumeSerialNumber && first.FileIndexHigh == second.FileIndexHigh && first.FileIndexLow == second.FileIndexLow
}

type fileStandardInformation struct {
	AllocationSize int64
	EndOfFile      int64
	NumberOfLinks  uint32
	DeletePending  byte
	Directory      byte
}

func (object *pinnedObject) isDiscarded() (bool, error) {
	var information fileStandardInformation
	if err := windows.GetFileInformationByHandleEx(object.Handle, windows.FileStandardInfo,
		(*byte)(unsafe.Pointer(&information)), uint32(unsafe.Sizeof(information))); err != nil {
		if errors.Is(err, windows.ERROR_DELETE_PENDING) {
			return true, nil
		}
		return false, unsafePath()
	}
	return information.DeletePending != 0 || information.NumberOfLinks == 0, nil
}

type pinnedPath struct {
	Objects []*pinnedObject
}

func (path *pinnedPath) close() {
	for index := len(path.Objects) - 1; index >= 0; index-- {
		path.Objects[index].close()
	}
}

func (path *pinnedPath) leaf() *pinnedObject { return path.Objects[len(path.Objects)-1] }

func pinPath(path string, finalDirectory bool, finalAccess, share uint32, createDirectories bool, descriptor *windows.SECURITY_DESCRIPTOR) (*pinnedPath, error) {
	components, err := splitLocalPath(path)
	if err != nil {
		return nil, err
	}
	rootName, err := windows.UTF16PtrFromString(components[0])
	if err != nil || windows.GetDriveType(rootName) != windows.DRIVE_FIXED {
		return nil, unsafePath()
	}
	pinned := &pinnedPath{}
	parent := windows.Handle(0)
	currentPath := strings.TrimSuffix(components[0], `\`)
	for index, component := range components {
		isFinal := index == len(components)-1
		isDirectory := !isFinal || finalDirectory
		access := uint32(windows.FILE_TRAVERSE | windows.READ_CONTROL)
		objectShare := uint32(pinnedShare)
		disposition := uint32(windows.FILE_OPEN)
		var creationDescriptor *windows.SECURITY_DESCRIPTOR
		name := component
		if index == 0 {
			currentPath += `\`
		} else {
			currentPath = strings.TrimSuffix(currentPath, `\`) + `\` + component
			if createDirectories && isDirectory {
				disposition = windows.FILE_OPEN_IF
				creationDescriptor = descriptor
			}
		}
		if isFinal {
			access = finalAccess
			objectShare = share
		}
		var object *pinnedObject
		if index == 0 {
			if !isDirectory {
				return nil, unsafePath()
			}
			object, err = openVolumeRoot(component, access, objectShare)
		} else {
			object, err = openRelative(parent, name, access, objectShare, disposition, isDirectory, creationDescriptor, false)
		}
		if err != nil {
			pinned.close()
			return nil, err
		}
		object.Path = currentPath
		pinned.Objects = append(pinned.Objects, object)
		if err := verifyCanonical(object); err != nil {
			pinned.close()
			return nil, err
		}
		if index == 0 {
			if err := requireNTFS(object.Handle); err != nil {
				pinned.close()
				return nil, err
			}
		}
		parent = object.Handle
	}
	return pinned, nil
}

func openVolumeRoot(root string, access, share uint32) (*pinnedObject, error) {
	// Resolve the DOS drive exactly once. Reparse checks and the final-path check
	// apply to the root; every filesystem component below it is opened relative.
	name, err := windows.UTF16PtrFromString(`\\?\` + root)
	if err != nil {
		return nil, unsafePath()
	}
	handle, err := windows.CreateFile(name, access|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE, share, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	object := &pinnedObject{Handle: handle, Directory: true}
	if err := object.inspect(); err != nil {
		object.close()
		return nil, err
	}
	return object, nil
}

var getVolumeInformationByHandle = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetVolumeInformationByHandleW")

func requireNTFS(handle windows.Handle) error {
	if err := getVolumeInformationByHandle.Find(); err != nil {
		return unsafePath()
	}
	var fileSystem [32]uint16
	result, _, _ := getVolumeInformationByHandle.Call(uintptr(handle), 0, 0, 0, 0, 0,
		uintptr(unsafe.Pointer(&fileSystem[0])), uintptr(len(fileSystem)))
	if result == 0 || windows.UTF16ToString(fileSystem[:]) != "NTFS" {
		return unsafePath()
	}
	return nil
}

func classifyFileError(err error) error {
	if errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.STATUS_SHARING_VIOLATION) || errors.Is(err, windows.STATUS_FILE_LOCK_CONFLICT) {
		return busy()
	}
	return unsafePath()
}

func isMissing(err error) bool {
	return errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) || errors.Is(err, windows.STATUS_OBJECT_PATH_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}

func listDirectory(directory *pinnedObject) ([]string, error) {
	buffer := make([]byte, 64*1024)
	class := uint32(windows.FileFullDirectoryRestartInfo)
	var names []string
	for {
		err := windows.GetFileInformationByHandleEx(directory.Handle, class, &buffer[0], uint32(len(buffer)))
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			return names, nil
		}
		if err != nil {
			return nil, unsafePath()
		}
		class = windows.FileFullDirectoryInfo
		for offset := 0; ; {
			// FILE_FULL_DIR_INFO: fixed fields occupy 68 bytes, then UTF-16 name.
			if offset+68 > len(buffer) {
				return nil, unsafePath()
			}
			next := int(binary.LittleEndian.Uint32(buffer[offset:]))
			nameBytes := int(binary.LittleEndian.Uint32(buffer[offset+60:]))
			if nameBytes%2 != 0 || nameBytes == 0 || offset+68+nameBytes > len(buffer) || (next != 0 && (next < 68+nameBytes || offset+next >= len(buffer))) {
				return nil, unsafePath()
			}
			characters := make([]uint16, nameBytes/2)
			for index := range characters {
				characters[index] = binary.LittleEndian.Uint16(buffer[offset+68+index*2:])
			}
			name := windows.UTF16ToString(characters)
			if name != "." && name != ".." {
				if _, err := splitLocalPath(`C:\` + name); err != nil || strings.ContainsRune(name, '\\') {
					return nil, unsafePath()
				}
				names = append(names, name)
				if len(names) > maximumTreeObjects {
					return nil, unsafePath()
				}
			}
			if next == 0 {
				break
			}
			offset += next
		}
	}
}

func markForDeletion(handle windows.Handle) error {
	var disposition byte = 1
	return windows.SetFileInformationByHandle(handle, windows.FileDispositionInfo, &disposition, 1)
}
