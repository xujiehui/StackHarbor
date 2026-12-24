package main

import (
	"debug/pe"
	"errors"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const maximumTreeObjects = 50000

const readAccess = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE
const fileDeleteChild = 0x00000040
const dataMutationAccess = windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | windows.FILE_WRITE_EA | windows.FILE_WRITE_ATTRIBUTES | windows.DELETE | fileDeleteChild
const writeAccess = readAccess | windows.FILE_GENERIC_WRITE | windows.DELETE
const denyAccess = windows.STANDARD_RIGHTS_REQUIRED | windows.SYNCHRONIZE | 0x000001ff

type sandboxFile struct {
	Object  *pinnedObject
	Allow   uint32
	Deny    uint32
	System  bool
	Changed bool
}

type sandboxFiles struct {
	SID            *windows.SID
	Windows        string
	Paths          []*pinnedPath
	Objects        []*sandboxFile
	ByIdentity     map[[3]uint32]*sandboxFile
	Changed        bool
	Request        runRequest
	WriteRoots     []*pinnedObject
	ProtectedPaths []string
}

func newSandboxFiles(sid *windows.SID) (*sandboxFiles, error) {
	windowsDirectory, err := windows.GetWindowsDirectory()
	if err != nil {
		return nil, unsafePath()
	}
	return &sandboxFiles{SID: sid, Windows: windowsDirectory, ByIdentity: make(map[[3]uint32]*sandboxFile)}, nil
}

func pinExisting(path string, access uint32) (*pinnedPath, error) {
	pinned, err := pinPath(path, true, access, pinnedShare, false, nil)
	if errors.Is(err, windows.STATUS_NOT_A_DIRECTORY) {
		return pinPath(path, false, access, pinnedShare, false, nil)
	}
	return pinned, err
}

func openExistingChild(parent *pinnedObject, name string, access uint32) (*pinnedObject, error) {
	return openExistingChildShared(parent, name, access, pinnedShare)
}

func openExistingChildShared(parent *pinnedObject, name string, access, share uint32) (*pinnedObject, error) {
	object, err := openRelative(parent.Handle, name, access, share, windows.FILE_OPEN, true, nil, false)
	if errors.Is(err, windows.STATUS_NOT_A_DIRECTORY) {
		object, err = openRelative(parent.Handle, name, access, share, windows.FILE_OPEN, false, nil, false)
	}
	if err != nil {
		return nil, err
	}
	object.Path = strings.TrimSuffix(parent.Path, `\`) + `\` + name
	if err := verifyCanonical(object); err != nil {
		object.close()
		return nil, err
	}
	return object, nil
}

func (files *sandboxFiles) configure(request runRequest) error {
	files.Request = request
	user, err := currentUserSID()
	if err != nil {
		return err
	}
	descriptor, err := privateDescriptor(user)
	if err != nil {
		return unsafePath()
	}
	for _, root := range request.WritePaths {
		pinned, err := pinPath(root, true, windows.READ_CONTROL|windows.WRITE_DAC|windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE,
			pinnedShare, false, nil)
		if err != nil {
			return classifyFileError(err)
		}
		files.Paths = append(files.Paths, pinned)
		if err := validatePrivate(pinned.leaf(), user); err != nil {
			return err
		}
		files.WriteRoots = append(files.WriteRoots, pinned.leaf())
	}
	for _, denied := range request.DenyReadPaths {
		for _, root := range request.WritePaths {
			if !isWithinPath(denied, root) {
				continue
			}
			// An absent nested deny must not inherit a writable grant later. Only
			// within a checked private write root, materialize an empty anchor.
			pinned, err := pinExisting(denied, windows.READ_CONTROL|windows.WRITE_DAC|windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE)
			if isMissing(err) {
				pinned, err = pinPath(denied, true, windows.READ_CONTROL|windows.WRITE_DAC|windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE,
					pinnedShare, true, descriptor)
			}
			if err != nil {
				return classifyFileError(err)
			}
			files.Paths = append(files.Paths, pinned)
			break
		}
	}
	return nil
}

func (files *sandboxFiles) isAnchor(path string) bool {
	if files.Request.isAnchorPath(path) {
		return true
	}
	for _, protected := range files.ProtectedPaths {
		if isWithinPath(protected, path) {
			return true
		}
	}
	return false
}

func objectIdentity(object *pinnedObject) [3]uint32 {
	return [3]uint32{object.Identity.VolumeSerialNumber, object.Identity.FileIndexHigh, object.Identity.FileIndexLow}
}

func (files *sandboxFiles) addPath(path string, allow, deny uint32, optional bool) error {
	access := uint32(windows.READ_CONTROL | windows.WRITE_DAC | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE)
	if isWithinPath(path, files.Windows) {
		if deny != 0 || allow&windows.FILE_GENERIC_WRITE == windows.FILE_GENERIC_WRITE {
			return unsafePath()
		}
		access = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE
	}
	pinned, err := pinExisting(path, access)
	if err != nil {
		if optional && isMissing(err) {
			return nil
		}
		if errors.Is(err, windows.STATUS_ACCESS_DENIED) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return &helperError{Code: "TEAM_UNSAFE_PATH", Message: "A user-owned runtime or scope copy with manageable permissions is required."}
		}
		return classifyFileError(err)
	}
	files.Paths = append(files.Paths, pinned)
	return files.addTree(pinned.leaf(), allow, deny, 0, true)
}

func (files *sandboxFiles) addTree(object *pinnedObject, allow, deny uint32, depth int, retainedByPath bool) error {
	if depth > 128 || len(files.Objects) >= maximumTreeObjects {
		return unsafePath()
	}
	if files.Request.isDeniedPath(object.Path) {
		allow, deny = 0, denyAccess
	} else if files.Request.isWritablePath(object.Path) {
		allow, deny = writeAccess, 0
	} else {
		allow, deny = readAccess, 0
	}
	identity := objectIdentity(object)
	if previous, exists := files.ByIdentity[identity]; exists {
		previous.Allow, previous.Deny = allow, deny
		if object != previous.Object && !retainedByPath {
			object.close()
		}
		// Descendants may need a stronger grant for an overlapping write root.
		if previous.Object.Directory && !previous.System {
			return files.addChildren(previous.Object, allow, deny, depth)
		}
		return nil
	}
	baseName := object.Path[strings.LastIndex(object.Path, `\`)+1:]
	if strings.EqualFold(baseName, "SKILL.md") {
		deny = denyAccess
		allow = 0
		anchor, err := pinPath(object.Path, object.Directory, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
		if err != nil {
			return classifyFileError(err)
		}
		files.Paths = append(files.Paths, anchor)
		files.ProtectedPaths = append(files.ProtectedPaths, object.Path)
	}
	entry := &sandboxFile{Object: object, Allow: allow, Deny: deny, System: isWithinPath(object.Path, files.Windows)}
	files.Objects = append(files.Objects, entry)
	files.ByIdentity[identity] = entry
	if entry.System {
		if deny != 0 || allow&windows.FILE_GENERIC_WRITE == windows.FILE_GENERIC_WRITE {
			return unsafePath()
		}
		return nil
	}
	if object.Directory {
		return files.addChildren(object, allow, deny, depth)
	}
	return nil
}

func (files *sandboxFiles) addChildren(directory *pinnedObject, allow, deny uint32, depth int) error {
	names, err := listDirectory(directory)
	if err != nil {
		return err
	}
	for _, name := range names {
		path := strings.TrimSuffix(directory.Path, `\`) + `\` + name
		access := uint32(windows.READ_CONTROL | windows.WRITE_DAC | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE)
		if isWithinPath(path, files.Windows) {
			access = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE
		}
		share := uint32(pinnedShare)
		if files.Request.isMutablePath(path) && !files.isAnchor(path) {
			share = mutableShare
		}
		child, err := openExistingChildShared(directory, name, access, share)
		if err != nil {
			return classifyFileError(err)
		}
		if err := files.addTree(child, allow, deny, depth+1, false); err != nil {
			child.close()
			return err
		}
	}
	return nil
}

func (files *sandboxFiles) grant() error {
	for _, entry := range files.Objects {
		if entry.System {
			continue
		}
		// Mark before attempting a mutation so a partial failure is cleaned up.
		files.Changed = true
		entry.Changed = true
		denied := entry.Deny | fileDeleteChild
		if entry.Allow&windows.FILE_GENERIC_WRITE != windows.FILE_GENERIC_WRITE {
			denied |= dataMutationAccess
		}
		localDeny := uint32(0)
		if files.isAnchor(entry.Object.Path) {
			localDeny = windows.DELETE
		}
		if err := updateContainerACL(entry.Object, files.SID, entry.Allow, denied, localDeny, false); err != nil {
			return err
		}
	}
	return nil
}

func (files *sandboxFiles) cleanup() error {
	var failure error
	if files.Changed {
		// Remove inheritable ACEs on parents before visiting any new children.
		for _, entry := range files.Objects {
			if entry.System || !entry.Changed {
				continue
			}
			discarded, err := entry.Object.isDiscarded()
			if err != nil {
				failure = err
				continue
			}
			if discarded {
				continue
			}
			if err := entry.Object.inspect(); err != nil {
				failure = err
				continue
			}
			// Original identities are cleaned through their retained handles,
			// not their now-stale names after a permitted rename/replacement.
			if err := changeContainerACL(entry.Object, files.SID, 0, 0, true); err != nil {
				failure = err
			}
		}
		visited := make(map[[3]uint32]bool)
		for _, root := range files.WriteRoots {
			if err := root.inspect(); err != nil {
				failure = err
				continue
			}
			if err := files.cleanupNewChildren(root, 0, visited); err != nil {
				failure = err
			}
		}
	}
	for _, entry := range files.Objects {
		entry.Object.close()
	}
	for _, path := range files.Paths {
		path.close()
	}
	return failure
}

func (files *sandboxFiles) cleanupNewChildren(directory *pinnedObject, depth int, visited map[[3]uint32]bool) error {
	if depth > 128 || len(visited) >= maximumTreeObjects {
		return unsafePath()
	}
	identity := objectIdentity(directory)
	if visited[identity] {
		return nil
	}
	visited[identity] = true
	names, err := listDirectory(directory)
	if err != nil {
		return err
	}
	var failure error
	for _, name := range names {
		if len(visited) >= maximumTreeObjects {
			return unsafePath()
		}
		object, err := openExistingChild(directory, name, windows.READ_CONTROL|windows.WRITE_DAC|windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE)
		if err != nil {
			failure = unsafePath()
			continue
		}
		if _, known := files.ByIdentity[objectIdentity(object)]; !known {
			if err := changeContainerACL(object, files.SID, 0, 0, true); err != nil {
				failure = err
			}
		}
		// A known directory may have new files even if its identity survived.
		if object.Directory {
			if err := files.cleanupNewChildren(object, depth+1, visited); err != nil {
				failure = err
			}
		} else {
			visited[objectIdentity(object)] = true
		}
		object.close()
	}
	return failure
}

func pinNativeExecutable(path string) (*pinnedPath, error) {
	pinned, err := pinPath(path, false, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_EXECUTE, windows.FILE_SHARE_READ, false, nil)
	if err != nil {
		return nil, classifyFileError(err)
	}
	var duplicate windows.Handle
	if err := windows.DuplicateHandle(windows.CurrentProcess(), pinned.leaf().Handle, windows.CurrentProcess(), &duplicate, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
		pinned.close()
		return nil, unsafePath()
	}
	file := os.NewFile(uintptr(duplicate), "native-executable")
	defer file.Close()
	image, err := pe.NewFile(file)
	if err != nil {
		pinned.close()
		return nil, unsafePath()
	}
	defer image.Close()
	optional, valid := image.OptionalHeader.(*pe.OptionalHeader64)
	machine := uint16(pe.IMAGE_FILE_MACHINE_AMD64)
	if runtime.GOARCH == "arm64" {
		machine = pe.IMAGE_FILE_MACHINE_ARM64
	}
	if !valid || image.Machine != machine || image.Characteristics&pe.IMAGE_FILE_EXECUTABLE_IMAGE == 0 ||
		image.Characteristics&pe.IMAGE_FILE_DLL != 0 || optional.DataDirectory[14].Size != 0 ||
		(optional.Subsystem != pe.IMAGE_SUBSYSTEM_WINDOWS_CUI && optional.Subsystem != pe.IMAGE_SUBSYSTEM_WINDOWS_GUI) {
		pinned.close()
		return nil, unsafePath()
	}
	return pinned, nil
}

func canonicalPath(handle windows.Handle) (string, error) {
	buffer := make([]uint16, 32768)
	length, err := windows.GetFinalPathNameByHandle(handle, &buffer[0], uint32(len(buffer)), 0)
	if err != nil || length >= uint32(len(buffer)) {
		return "", unsafePath()
	}
	return strings.TrimPrefix(windows.UTF16ToString(buffer[:length]), `\\?\`), nil
}

func verifyCanonical(object *pinnedObject) error {
	resolved, err := canonicalPath(object.Handle)
	if err != nil || !strings.EqualFold(strings.TrimSuffix(resolved, `\`), strings.TrimSuffix(object.Path, `\`)) {
		return unsafePath()
	}
	return nil
}

func queryTokenBytes(token windows.Token, class uint32) ([]byte, error) {
	var size uint32
	err := windows.GetTokenInformation(token, class, nil, 0, &size)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size == 0 || size > 65536 {
		return nil, unsafePath()
	}
	contents := make([]byte, size)
	if err := windows.GetTokenInformation(token, class, &contents[0], size, &size); err != nil {
		return nil, unsafePath()
	}
	return contents, nil
}

func queryTokenFlag(token windows.Token, class uint32) (uint32, error) {
	var value uint32
	var size uint32
	if err := windows.GetTokenInformation(token, class, (*byte)(unsafe.Pointer(&value)), 4, &size); err != nil || size != 4 {
		return 0, unsafePath()
	}
	return value, nil
}
