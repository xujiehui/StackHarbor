package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func requireCommitted(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		return
	}
	var failure *helperError
	if !errors.As(err, &failure) || failure.Code != "TEAM_DURABILITY_UNCERTAIN" || failure.Committed == nil || !*failure.Committed {
		t.Fatalf("operation failed before a confirmed commit: %v", err)
	}
	// Do not retry: tests read back the committed state below.
	t.Log("durability barrier was not confirmed; verifying the committed state without retrying")
}

func createTestStorage(t *testing.T) (string, []byte) {
	t.Helper()
	directory := filepath.Join(t.TempDir(), "private")
	contents := []byte("synthetic-test-value")
	_, err := performStorage(storageOperation{Operation: "write", Directory: directory, Name: "codex.enc", Data: contents})
	requireCommitted(t, err)
	return directory, contents
}

func TestStorageNativeReadCASAndDelete(t *testing.T) {
	directory, contents := createTestStorage(t)
	response, err := performStorage(storageOperation{Operation: "read", Directory: directory, Name: "codex.enc"})
	if err != nil {
		t.Fatal(err)
	}
	value := response.(storageResponse).Data
	if value == nil || *value != base64.StdEncoding.EncodeToString(contents) {
		t.Fatal("stored contents did not round trip")
	}
	_, err = performStorage(storageOperation{Operation: "delete", Directory: directory, Name: "codex.enc", Exists: true, Expected: []byte("stale")})
	assertErrorCode(t, err, "TEAM_CONFLICT")
	_, err = performStorage(storageOperation{Operation: "write", Directory: directory, Name: "codex.enc", Exists: true, Expected: []byte("stale"), Data: []byte("replacement")})
	assertErrorCode(t, err, "TEAM_CONFLICT")
	replacement := []byte("replacement")
	_, err = performStorage(storageOperation{Operation: "write", Directory: directory, Name: "codex.enc", Exists: true, Expected: contents, Data: replacement})
	requireCommitted(t, err)
	actual, err := os.ReadFile(filepath.Join(directory, "codex.enc"))
	if err != nil || !bytes.Equal(actual, replacement) {
		t.Fatal("CAS replacement did not publish the new file")
	}
	_, err = performStorage(storageOperation{Operation: "delete", Directory: directory, Name: "codex.enc", Exists: true, Expected: replacement})
	requireCommitted(t, err)
	response, err = performStorage(storageOperation{Operation: "read", Directory: directory, Name: "codex.enc"})
	if err != nil || response.(storageResponse).Data != nil {
		t.Fatal("CAS deletion was not visible")
	}
}

func TestStorageReplacementPublishesPrivateFileWithoutOldStreams(t *testing.T) {
	directory, contents := createTestStorage(t)
	path := filepath.Join(directory, "codex.enc")
	if err := os.WriteFile(path+":old-stream", []byte("synthetic-old-stream"), 0600); err != nil {
		t.Fatal(err)
	}
	parent, err := pinPath(directory, true, windows.FILE_GENERIC_READ, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.close()
	original, err := openRelative(parent.leaf().Handle, "codex.enc", windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	defer original.close()
	replacement := []byte("new-private-file")
	_, err = performStorage(storageOperation{Operation: "write", Directory: directory, Name: "codex.enc", Exists: true, Expected: contents, Data: replacement})
	requireCommitted(t, err)
	oldContents := make([]byte, len(contents))
	var read uint32
	if err := windows.ReadFile(original.Handle, oldContents, &read, nil); err != nil || int(read) != len(contents) || !bytes.Equal(oldContents, contents) {
		t.Fatal("replacement overwrote the old file in place")
	}
	current, err := openRelative(parent.leaf().Handle, "codex.enc", windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		windows.FILE_SHARE_READ, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	defer current.close()
	if sameFile(original.Identity, current.Identity) {
		t.Fatal("replacement retained the old file identity")
	}
	user, err := currentUserSID()
	if err != nil || validatePrivate(current, user) != nil {
		t.Fatal("replacement is not private and owned by the current user")
	}
	if _, err := os.ReadFile(path + ":old-stream"); !os.IsNotExist(err) {
		t.Fatal("replacement retained the old alternate stream")
	}
}

func TestStorageFinalCASChecksIdentityAndContents(t *testing.T) {
	directory, contents := createTestStorage(t)
	parent, err := pinPath(directory, true, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.close()
	original, err := openRelative(parent.leaf().Handle, "codex.enc", windows.FILE_GENERIC_READ|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_DELETE, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	defer original.close()
	user, err := currentUserSID()
	if err != nil {
		t.Fatal(err)
	}
	operation := storageOperation{Operation: "write", Directory: directory, Name: "codex.enc", Exists: true, Expected: []byte("stale")}
	_, err = recheckStorageTarget(parent.leaf(), original, operation, user)
	assertErrorCode(t, err, "TEAM_CONFLICT")
	_, err = performStorage(storageOperation{Operation: "write", Directory: directory, Name: "claude.enc", Data: contents})
	requireCommitted(t, err)
	source, err := windows.UTF16PtrFromString(filepath.Join(directory, "claude.enc"))
	if err != nil {
		t.Fatal(err)
	}
	target, err := windows.UTF16PtrFromString(filepath.Join(directory, "codex.enc"))
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.MoveFileEx(source, target, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		t.Fatal(err)
	}
	operation.Expected = contents
	_, err = recheckStorageTarget(parent.leaf(), original, operation, user)
	assertErrorCode(t, err, "TEAM_CONFLICT")
}

func TestStorageRejectsHardlinksAndUnsafeDACLWithoutRepair(t *testing.T) {
	t.Run("hardlink", func(t *testing.T) {
		directory, _ := createTestStorage(t)
		if err := os.Link(filepath.Join(directory, "codex.enc"), filepath.Join(directory, "claude.enc")); err != nil {
			t.Fatal(err)
		}
		_, err := performStorage(storageOperation{Operation: "read", Directory: directory, Name: "codex.enc"})
		assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
	})
	t.Run("unsafe ACL", func(t *testing.T) {
		directory, _ := createTestStorage(t)
		pinned, err := pinPath(directory, true, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer pinned.close()
		user, err := currentUserSID()
		if err != nil {
			t.Fatal(err)
		}
		everyone, err := windows.CreateWellKnownSid(windows.WinWorldSid)
		if err != nil {
			t.Fatal(err)
		}
		entries := []rawACE{makeACE(user, denyAccess, false, true), makeACE(everyone, readAccess, false, true)}
		if err := setACL(pinned.leaf().Handle, entries, 2); err != nil {
			t.Fatal(err)
		}
		before, err := windows.GetSecurityInfo(pinned.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
		if err != nil {
			t.Fatal(err)
		}
		_, err = performStorage(storageOperation{Operation: "read", Directory: directory, Name: "codex.enc"})
		assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
		after, err := windows.GetSecurityInfo(pinned.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
		if err != nil || before.String() != after.String() {
			t.Fatal("unsafe existing DACL was modified")
		}
	})
}

func TestStorageLockAndPinsRejectConcurrentMutation(t *testing.T) {
	directory, contents := createTestStorage(t)
	pinned, err := pinPath(directory, true, windows.FILE_GENERIC_READ, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.close()
	lock, err := openRelative(pinned.leaf().Handle, storageLockName, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE,
		0, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	_, err = performStorage(storageOperation{Operation: "delete", Directory: directory, Name: "codex.enc", Exists: true, Expected: contents})
	assertErrorCode(t, err, "TEAM_BUSY")
	lock.close()
	if err := os.Rename(directory, directory+"-moved"); err == nil {
		t.Fatal("pinned directory was renamed")
	}
	file, err := openRelative(pinned.leaf().Handle, "codex.enc", windows.FILE_GENERIC_READ, windows.FILE_SHARE_READ, windows.FILE_OPEN, false, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	defer file.close()
	if err := os.Rename(filepath.Join(directory, "codex.enc"), filepath.Join(directory, "mcp-renamed.enc")); err == nil {
		t.Fatal("pinned file was renamed")
	}
}

func TestStorageRejectsReparseDirectory(t *testing.T) {
	directory, _ := createTestStorage(t)
	link := filepath.Join(t.TempDir(), "junction")
	if err := os.Symlink(directory, link); err != nil {
		t.Skip("Windows symbolic-link privilege or developer mode is required for this fixture")
	}
	_, err := performStorage(storageOperation{Operation: "read", Directory: link, Name: "codex.enc"})
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}

func TestContainerACLCleanupPreservesOtherSIDEntries(t *testing.T) {
	directory, _ := createTestStorage(t)
	pinned, err := pinPath(filepath.Join(directory, "codex.enc"), false, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.close()
	firstSID, err := windows.StringToSid("S-1-15-2-100-101-102-103-104-105-106")
	if err != nil {
		t.Fatal(err)
	}
	secondSID, err := windows.StringToSid("S-1-15-2-200-201-202-203-204-205-206")
	if err != nil {
		t.Fatal(err)
	}
	if err := changeContainerACL(pinned.leaf(), firstSID, readAccess, 0, false); err != nil {
		t.Fatal(err)
	}
	if err := changeContainerACL(pinned.leaf(), secondSID, readAccess, 0, false); err != nil {
		t.Fatal(err)
	}
	if err := changeContainerACL(pinned.leaf(), firstSID, 0, 0, true); err != nil {
		t.Fatal(err)
	}
	descriptor, err := windows.GetSecurityInfo(pinned.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	entries, _, err := readACL(descriptor)
	if err != nil {
		t.Fatal(err)
	}
	secondCount := 0
	for _, entry := range entries {
		if bytes.Equal(entry.sidBytes(), sidBytes(firstSID)) {
			t.Fatal("cleaned SID was retained")
		}
		if bytes.Equal(entry.sidBytes(), sidBytes(secondSID)) {
			secondCount++
		}
	}
	if secondCount != 2 {
		t.Fatal("cleanup changed another SID's grant or deny")
	}
}
