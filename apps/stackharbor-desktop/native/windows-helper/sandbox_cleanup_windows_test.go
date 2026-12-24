package main

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestCleanupRefusesNewHardlinkAliasWithoutChangingSourceDACL(t *testing.T) {
	workspace, _ := createTestStorage(t)
	sourceDirectory := t.TempDir()
	source := filepath.Join(sourceDirectory, "source.bin")
	if err := os.WriteFile(source, []byte("synthetic-source"), 0600); err != nil {
		t.Fatal(err)
	}
	sid, err := windows.StringToSid("S-1-15-2-300-301-302-303-304-305-306")
	if err != nil {
		t.Fatal(err)
	}
	files, err := newSandboxFiles(sid)
	if err != nil {
		t.Fatal(err)
	}
	cleaned := false
	defer func() {
		if !cleaned {
			_ = files.cleanup()
		}
	}()
	request := runRequest{Command: source, Cwd: workspace, ReadPaths: []string{sourceDirectory}, WritePaths: []string{workspace}}
	if err := files.configure(request); err != nil {
		t.Fatal(err)
	}
	if err := files.addPath(sourceDirectory, readAccess, 0, false); err != nil {
		t.Fatal(err)
	}
	if err := files.addPath(workspace, writeAccess, 0, false); err != nil {
		t.Fatal(err)
	}
	if err := files.grant(); err != nil {
		t.Fatal(err)
	}
	// The host constructs an adversarial post-launch state. The real LPAC child
	// is separately tested to lack the right to link a protected source.
	alias := filepath.Join(workspace, "new-alias.bin")
	if err := os.Link(source, alias); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(alias)
	before := readTestDACL(t, source)
	err = files.cleanup()
	cleaned = true
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
	if after := readTestDACL(t, source); after != before {
		t.Fatal("cleanup followed a new hardlink and changed the source DACL")
	}
}

func readTestDACL(t *testing.T, path string) string {
	t.Helper()
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(name, windows.READ_CONTROL, mutableShare, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	descriptor, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return descriptor.String()
}
