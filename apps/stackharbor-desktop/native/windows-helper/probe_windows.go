package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func verifySandboxToken(token windows.Token, sid *windows.SID, network bool) error {
	for _, class := range []uint32{tokenIsAppContainer, tokenIsLPAC} {
		flag, err := queryTokenFlag(token, class)
		if err != nil || flag != 1 {
			return unsafePath()
		}
	}
	elevation, err := queryTokenFlag(token, windows.TokenElevation)
	if err != nil || elevation != 0 {
		return unsafePath()
	}
	packageInformation, err := queryTokenBytes(token, tokenAppContainerSID)
	if err != nil || len(packageInformation) < int(unsafe.Sizeof(uintptr(0))) {
		return unsafePath()
	}
	packageSID := *(**windows.SID)(unsafe.Pointer(&packageInformation[0]))
	if packageSID == nil || !packageSID.IsValid() || !windows.EqualSid(packageSID, sid) {
		return unsafePath()
	}
	runtime.KeepAlive(packageInformation)
	groups, err := token.GetTokenGroups()
	if err != nil {
		return unsafePath()
	}
	allApplications, err := windows.CreateWellKnownSid(windows.WinBuiltinAnyPackageSid)
	if err != nil {
		return unsafePath()
	}
	for _, group := range groups.AllGroups() {
		if windows.EqualSid(group.Sid, allApplications) && group.Attributes&windows.SE_GROUP_ENABLED != 0 {
			return unsafePath()
		}
	}
	capabilityInformation, err := queryTokenBytes(token, tokenCapabilities)
	if err != nil || len(capabilityInformation) < int(unsafe.Offsetof(windows.Tokengroups{}.Groups)) {
		return unsafePath()
	}
	capabilities := (*windows.Tokengroups)(unsafe.Pointer(&capabilityInformation[0]))
	expectedCount := uint32(0)
	if network {
		expectedCount = 1
	}
	if capabilities.GroupCount != expectedCount || len(capabilityInformation) < int(unsafe.Offsetof(capabilities.Groups))+int(expectedCount)*int(unsafe.Sizeof(windows.SIDAndAttributes{})) {
		return unsafePath()
	}
	if network {
		internet, err := windows.CreateWellKnownSid(windows.WinCapabilityInternetClientSid)
		if err != nil || !windows.EqualSid(capabilities.Groups[0].Sid, internet) || capabilities.Groups[0].Attributes&windows.SE_GROUP_ENABLED == 0 {
			return unsafePath()
		}
	}
	runtime.KeepAlive(capabilityInformation)
	labelInformation, err := queryTokenBytes(token, windows.TokenIntegrityLevel)
	if err != nil || len(labelInformation) < int(unsafe.Sizeof(windows.Tokenmandatorylabel{})) {
		return unsafePath()
	}
	label := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&labelInformation[0]))
	const mandatoryLowIntegrity = 0x1000
	if label.Label.Sid == nil || !label.Label.Sid.IsValid() || label.Label.Sid.SubAuthorityCount() != 1 || label.Label.Sid.SubAuthority(0) > mandatoryLowIntegrity {
		return unsafePath()
	}
	runtime.KeepAlive(labelInformation)
	return nil
}

func probeSandbox(token windows.Token, files *sandboxFiles, executable, currentDirectory *pinnedObject, receipt *pendingACLReceipt) error {
	var impersonation windows.Token
	if err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY|windows.TOKEN_IMPERSONATE, nil,
		windows.SecurityImpersonation, windows.TokenImpersonation, &impersonation); err != nil {
		return unsafePath()
	}
	defer impersonation.Close()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.SetThreadToken(nil, impersonation); err != nil {
		return unsafePath()
	}
	defer func() {
		if windows.RevertToSelf() != nil {
			// An impersonated thread must never return to the Go scheduler.
			_ = windows.TerminateProcess(windows.CurrentProcess(), 1)
			os.Exit(1)
		}
	}()
	for _, entry := range files.Objects {
		if entry.Deny != 0 {
			for _, access := range []uint32{windows.FILE_READ_DATA, windows.FILE_READ_EA, windows.FILE_READ_ATTRIBUTES, windows.FILE_EXECUTE} {
				if err := probeDenied(entry.Object, access); err != nil {
					return err
				}
			}
			continue
		}
		if err := probeAllowed(entry.Object, readAccess); err != nil {
			return err
		}
		if !entry.System {
			if err := probeDenied(entry.Object, windows.WRITE_DAC); err != nil {
				return err
			}
			if err := probeDenied(entry.Object, windows.WRITE_OWNER); err != nil {
				return err
			}
			if entry.Object.Directory {
				if err := probeDenied(entry.Object, fileDeleteChild); err != nil {
					return err
				}
			}
		}
		if entry.Allow&windows.FILE_GENERIC_WRITE == windows.FILE_GENERIC_WRITE {
			if receipt.hasLockedInput(entry.Object) {
				// The only writable receipt input is an unchanged .git pointer.
				// Probe its write permission after releasing snapshot locks below.
				continue
			}
			if err := probeAllowed(entry.Object, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE); err != nil {
				return err
			}
			if entry.Object.Directory {
				if err := probeWritableDirectory(entry.Object); err != nil {
					return err
				}
			}
		} else if !entry.System {
			for _, access := range []uint32{windows.FILE_WRITE_DATA, windows.FILE_APPEND_DATA, windows.FILE_WRITE_EA, windows.FILE_WRITE_ATTRIBUTES} {
				if err := probeDenied(entry.Object, access); err != nil {
					return err
				}
			}
		}
	}
	if err := probeAllowed(executable, readAccess); err != nil {
		return err
	}
	if err := probeAllowed(currentDirectory, readAccess); err != nil {
		return err
	}
	systemDirectory, err := windows.GetSystemDirectory()
	if err != nil {
		return unsafePath()
	}
	// These use only the OS's existing LPAC permissions: never grant Windows,
	// System32, or registry-read capabilities to make a failing runtime work.
	for _, library := range []string{"ntdll.dll", "kernel32.dll", "KernelBase.dll"} {
		path := strings.TrimSuffix(systemDirectory, `\`) + `\` + library
		name, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return unsafePath()
		}
		handle, err := windows.CreateFile(name, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_EXECUTE, pinnedShare, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
		if err != nil {
			return unsafePath()
		}
		var information windows.ByHandleFileInformation
		err = windows.GetFileInformationByHandle(handle, &information)
		windows.CloseHandle(handle)
		if err != nil || information.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return unsafePath()
		}
	}
	if receipt != nil {
		// Keep snapshot read locks until every scope probe above has completed.
		// Then remove those locks before testing token permissions, so a sharing
		// violation cannot masquerade as a policy-enforced read-only input.
		receipt.releaseBeforeLocks()
		if err := receipt.probeInputPolicy(); err != nil {
			return err
		}
	}
	return nil
}

func openProbe(object *pinnedObject, access uint32) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(object.Path)
	if err != nil {
		return 0, unsafePath()
	}
	flags := uint32(windows.FILE_FLAG_OPEN_REPARSE_POINT)
	if object.Directory {
		flags |= windows.FILE_FLAG_BACKUP_SEMANTICS
	}
	return windows.CreateFile(name, access, pinnedShare, nil, windows.OPEN_EXISTING, flags, 0)
}

func probeAllowed(object *pinnedObject, access uint32) error {
	handle, err := openProbe(object, access)
	if err != nil {
		return unsafePath()
	}
	defer windows.CloseHandle(handle)
	var information windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &information); err != nil || !sameFile(information, object.Identity) || information.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return unsafePath()
	}
	return nil
}

func probeDenied(object *pinnedObject, access uint32) error {
	handle, err := openProbe(object, access)
	if err == nil {
		windows.CloseHandle(handle)
		return unsafePath()
	}
	if !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return unsafePath()
	}
	return nil
}

func probeWritableDirectory(directory *pinnedObject) error {
	randomName := make([]byte, 16)
	if _, err := rand.Read(randomName); err != nil {
		return unsafePath()
	}
	name := ".stackharbor-probe-" + hex.EncodeToString(randomName)
	probe, err := openRelative(directory.Handle, name, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE,
		pinnedShare, windows.FILE_CREATE, false, nil, true)
	if err != nil {
		return unsafePath()
	}
	probe.Path = strings.TrimSuffix(directory.Path, `\`) + `\` + name
	probeFailure := probeDenied(probe, windows.WRITE_DAC)
	if probeFailure == nil {
		probeFailure = probeDenied(probe, windows.WRITE_OWNER)
	}
	probe.close()
	deletion, err := openRelative(directory.Handle, name, windows.DELETE, 0, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		return unsafePath()
	}
	defer deletion.close()
	if err := markForDeletion(deletion.Handle); err != nil {
		return unsafePath()
	}
	return probeFailure
}
