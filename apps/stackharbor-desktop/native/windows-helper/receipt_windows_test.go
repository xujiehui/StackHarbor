package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func newReceiptFixture(t *testing.T) runRequest {
	t.Helper()
	parent, _ := createTestStorage(t)
	input := filepath.Join(t.TempDir(), "original-metadata")
	if err := os.WriteFile(input, []byte("synthetic-original-contents"), 0600); err != nil {
		t.Fatal(err)
	}
	request := testRunRequest()
	request.ACLReceipt = &aclReceiptRequest{Path: filepath.Join(parent, "receipt.json"), Nonce: testACLReceiptRequest().Nonce, Inputs: []string{input}}
	return request
}

func prepareReceiptFixture(t *testing.T, request runRequest) *pendingACLReceipt {
	t.Helper()
	receipt, err := prepareACLReceipt(request)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(receipt.close)
	return receipt
}

func markTestReceiptLifecycle(receipt *pendingACLReceipt) {
	// Unit tests exercise the publisher's invariants; the separate native CLI
	// integration test establishes these flags through real process cleanup.
	receipt.Verified, receipt.JobDrained, receipt.ACLRestored, receipt.ProfileDeleted = true, true, true, true
}

func assertNoReceipt(t *testing.T, request runRequest) {
	t.Helper()
	if _, err := os.Stat(request.ACLReceipt.Path); !os.IsNotExist(err) {
		t.Fatal("a failed or unfinished operation left a receipt")
	}
}

func TestReceiptCapturesNativeChangeTimeAndHashesWithoutContents(t *testing.T) {
	request := newReceiptFixture(t)
	input := request.ACLReceipt.Inputs[0]
	pinned, err := pinPath(input, false, windows.FILE_GENERIC_READ|windows.FILE_WRITE_ATTRIBUTES, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	oldCreation := fileBasicInformation{CreationTime: 132000000000000000}
	err = windows.SetFileInformationByHandle(pinned.leaf().Handle, windows.FileBasicInfo,
		(*byte)(unsafe.Pointer(&oldCreation)), uint32(unsafe.Sizeof(oldCreation)))
	pinned.close()
	if err != nil {
		t.Fatal(err)
	}
	receipt := prepareReceiptFixture(t, request)
	before := receipt.Before[0]
	if before.Metadata.Basic.CreationTime == before.Metadata.Basic.ChangeTime ||
		before.State.ChangeTime != strconv.FormatInt(before.Metadata.Basic.ChangeTime, 10) ||
		before.State.LastWriteTime != strconv.FormatInt(before.Metadata.Basic.LastWriteTime, 10) {
		t.Fatal("receipt used CreationTime or rounded the native FILETIME fields")
	}
	digest := sha256.Sum256([]byte("synthetic-original-contents"))
	if before.State.ContentHash != hex.EncodeToString(digest[:]) || len(before.State.ACLHash) != 64 {
		t.Fatal("receipt did not capture stable SHA256 hashes")
	}
	name, err := windows.UTF16PtrFromString(input)
	if err != nil {
		t.Fatal(err)
	}
	writer, err := windows.CreateFile(name, windows.FILE_WRITE_DATA, mutableShare, nil, windows.OPEN_EXISTING, 0, 0)
	if err == nil {
		windows.CloseHandle(writer)
		t.Fatal("preflight snapshot handle shared WRITE")
	}
	if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatal("could not confirm snapshot write locking")
	}
	assertNoReceipt(t, request)
	receipt.releaseBeforeLocks()
	editable, err := pinPath(input, false, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := windows.StringToSid("S-1-15-2-700-701-702-703-704-705-706")
	if err != nil {
		editable.close()
		t.Fatal(err)
	}
	identity := objectIdentity(editable.leaf())
	if err := changeContainerACL(editable.leaf(), sid, readAccess, dataMutationAccess, false); err != nil {
		editable.close()
		t.Fatal(err)
	}
	if err := changeContainerACL(editable.leaf(), sid, 0, 0, true); err != nil {
		editable.close()
		t.Fatal(err)
	}
	editable.close()
	receipt.ChangedIdentities[identity] = true
	markTestReceiptLifecycle(receipt)
	if err := receipt.publish(); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(request.ACLReceipt.Path)
	if err != nil {
		t.Fatal(err)
	}
	var document aclReceiptDocument
	if json.Unmarshal(contents, &document) != nil || document.Nonce != request.ACLReceipt.Nonce || len(document.Files) != 1 ||
		!document.Files[0].ReadOnly || document.Files[0].Before.ACLHash != document.Files[0].After.ACLHash ||
		document.Files[0].Before.ContentHash != document.Files[0].After.ContentHash {
		t.Fatal("ACL-only changes were not bound to the original snapshot")
	}
	pinnedReceipt, err := pinPath(request.ACLReceipt.Path, false, windows.READ_CONTROL, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer pinnedReceipt.close()
	if err := validatePrivate(pinnedReceipt.leaf(), receipt.User); err != nil {
		t.Fatal("sidecar was not created with a private DACL and user ownership")
	}
	if err := receipt.writeDocument(document); err == nil {
		t.Fatal("receipt creation overwrote an existing target")
	}
}

func TestReceiptRequiresEveryCleanupPhase(t *testing.T) {
	for _, phase := range []string{"verified", "job", "acl", "profile"} {
		t.Run(phase, func(t *testing.T) {
			request := newReceiptFixture(t)
			receipt := prepareReceiptFixture(t, request)
			markTestReceiptLifecycle(receipt)
			switch phase {
			case "verified":
				receipt.Verified = false
			case "job":
				receipt.JobDrained = false
			case "acl":
				receipt.ACLRestored = false
			case "profile":
				receipt.ProfileDeleted = false
			}
			assertErrorCode(t, receipt.publish(), "TEAM_UNSAFE_PATH")
			assertNoReceipt(t, request)
		})
	}
}

func TestReceiptAcceptsSafeInheritedParentButCreatesProtectedFile(t *testing.T) {
	request := newReceiptFixture(t)
	inheritedParent := filepath.Join(receiptParentPath(request.ACLReceipt.Path), "inherited-child")
	if err := os.Mkdir(inheritedParent, 0700); err != nil {
		t.Fatal(err)
	}
	request.ACLReceipt.Path = filepath.Join(inheritedParent, "receipt.json")
	receipt := prepareReceiptFixture(t, request)
	descriptor, err := windows.GetSecurityInfo(receipt.Parent.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	control, _, err := descriptor.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED != 0 {
		t.Fatal("fixture did not inherit a safe unprotected directory DACL")
	}
	receipt.releaseBeforeLocks()
	markTestReceiptLifecycle(receipt)
	if err := receipt.publish(); err != nil {
		t.Fatal(err)
	}
	file, err := pinPath(request.ACLReceipt.Path, false, windows.READ_CONTROL, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer file.close()
	descriptor, err = windows.GetSecurityInfo(file.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	control, _, err = descriptor.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		t.Fatal("receipt file silently inherited its DACL instead of using the explicit private descriptor")
	}
}

func TestReceiptRejectsUnattributedChangeTime(t *testing.T) {
	request := newReceiptFixture(t)
	receipt := prepareReceiptFixture(t, request)
	receipt.releaseBeforeLocks()
	markTestReceiptLifecycle(receipt)
	name, err := windows.UTF16PtrFromString(request.ACLReceipt.Inputs[0])
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(25 * time.Millisecond)
	originalAttributes := receipt.Before[0].Metadata.Basic.FileAttributes
	if windows.SetFileAttributes(name, originalAttributes|windows.FILE_ATTRIBUTE_HIDDEN) != nil || windows.SetFileAttributes(name, originalAttributes) != nil {
		t.Fatal("could not construct an unrelated ChangeTime-only update")
	}
	assertErrorCode(t, receipt.publish(), "TEAM_CONFLICT")
	assertNoReceipt(t, request)
}

func TestReceiptRejectsConcurrentInputChangesWithoutRepair(t *testing.T) {
	for _, change := range []string{"contents", "mtime", "identity", "acl", "attributes", "ads"} {
		t.Run(change, func(t *testing.T) {
			request := newReceiptFixture(t)
			receipt := prepareReceiptFixture(t, request)
			receipt.releaseBeforeLocks()
			markTestReceiptLifecycle(receipt)
			before := receipt.Before[0].Metadata.Identity
			receipt.ChangedIdentities[[3]uint32{before.VolumeSerialNumber, before.FileIndexHigh, before.FileIndexLow}] = true
			input := request.ACLReceipt.Inputs[0]
			switch change {
			case "contents":
				if err := os.WriteFile(input, []byte("synthetic-concurrent-edit"), 0600); err != nil {
					t.Fatal(err)
				}
			case "mtime":
				changedTime := time.Unix(1600000000, 123400000)
				if err := os.Chtimes(input, changedTime, changedTime); err != nil {
					t.Fatal(err)
				}
			case "identity":
				replacement := input + ".new"
				if err := os.WriteFile(replacement, []byte("synthetic-original-contents"), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(replacement, input); err != nil {
					t.Fatal(err)
				}
			case "acl":
				editable, err := pinPath(input, false, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
				if err != nil {
					t.Fatal(err)
				}
				everyone, err := windows.CreateWellKnownSid(windows.WinWorldSid)
				if err != nil {
					editable.close()
					t.Fatal(err)
				}
				err = changeContainerACL(editable.leaf(), everyone, readAccess, 0, false)
				editable.close()
				if err != nil {
					t.Fatal(err)
				}
			case "attributes":
				name, err := windows.UTF16PtrFromString(input)
				if err != nil || windows.SetFileAttributes(name, windows.FILE_ATTRIBUTE_HIDDEN) != nil {
					t.Fatal("could not construct the changed attribute fixture")
				}
			case "ads":
				if err := os.WriteFile(input+":hidden", []byte("synthetic-stream"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			changedDACL := readTestDACL(t, input)
			if err := receipt.publish(); err == nil {
				t.Fatal("input mutation was accepted as an ACL-only timestamp change")
			}
			assertNoReceipt(t, request)
			if readTestDACL(t, input) != changedDACL {
				t.Fatal("receipt failure repaired or reverted another writer's ACL")
			}
		})
	}
}

func TestReceiptRejectsUnsafeInputsAndExistingTarget(t *testing.T) {
	for _, unsafeCase := range []string{"invalid nonce", "writable target", "existing target", "target hardlink", "input hardlink", "input ADS", "input directory", "oversized input", "invalid pointer", "unsafe parent"} {
		t.Run(unsafeCase, func(t *testing.T) {
			request := newReceiptFixture(t)
			input := request.ACLReceipt.Inputs[0]
			switch unsafeCase {
			case "invalid nonce":
				request.ACLReceipt.Nonce = "not-a-uuid"
			case "writable target":
				request.WritePaths = []string{receiptParentPath(request.ACLReceipt.Path)}
			case "existing target":
				if err := os.WriteFile(request.ACLReceipt.Path, []byte("host-owned-existing-file"), 0600); err != nil {
					t.Fatal(err)
				}
			case "target hardlink":
				if err := os.Link(input, request.ACLReceipt.Path); err != nil {
					t.Fatal(err)
				}
			case "input hardlink":
				if err := os.Link(input, input+"-alias"); err != nil {
					t.Fatal(err)
				}
			case "input ADS":
				if err := os.WriteFile(input+":hidden", []byte("stream"), 0600); err != nil {
					t.Fatal(err)
				}
			case "input directory":
				request.ACLReceipt.Inputs = []string{filepath.Dir(input)}
			case "oversized input":
				if err := os.Truncate(input, maximumReceiptFileBytes+1); err != nil {
					t.Fatal(err)
				}
			case "invalid pointer":
				pointer := filepath.Join(filepath.Dir(input), ".git")
				if err := os.WriteFile(pointer, []byte("not-a-git-pointer"), 0600); err != nil {
					t.Fatal(err)
				}
				request.WritePaths = []string{filepath.Dir(input)}
				request.ACLReceipt.Inputs = []string{pointer}
			case "unsafe parent":
				parent, err := pinPath(receiptParentPath(request.ACLReceipt.Path), true, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
				if err != nil {
					t.Fatal(err)
				}
				user, err := currentUserSID()
				if err != nil {
					parent.close()
					t.Fatal(err)
				}
				everyone, err := windows.CreateWellKnownSid(windows.WinWorldSid)
				if err != nil {
					parent.close()
					t.Fatal(err)
				}
				err = setACL(parent.leaf().Handle, []rawACE{makeACE(user, denyAccess, false, true), makeACE(everyone, readAccess, false, true)}, 2)
				parent.close()
				if err != nil {
					t.Fatal(err)
				}
			}
			receipt, err := prepareACLReceipt(request)
			if receipt != nil {
				receipt.close()
			}
			if err == nil {
				t.Fatal("unsafe receipt path or input was accepted")
			}
		})
	}
}

func TestReceiptRejectsReparseTargetAndInput(t *testing.T) {
	for _, target := range []bool{false, true} {
		request := newReceiptFixture(t)
		link := request.ACLReceipt.Path
		if !target {
			link = request.ACLReceipt.Inputs[0] + "-link"
		}
		if err := os.Symlink(request.ACLReceipt.Inputs[0], link); err != nil {
			t.Skip("Windows symbolic-link privilege or developer mode is required for this fixture")
		}
		if !target {
			request.ACLReceipt.Inputs = []string{link}
		}
		receipt, err := prepareACLReceipt(request)
		if receipt != nil {
			receipt.close()
		}
		if err == nil {
			t.Fatal("receipt followed a reparse target or input")
		}
	}
}

func TestReceiptEnforcesRemainingBatchBudget(t *testing.T) {
	request := newReceiptFixture(t)
	_, err := captureReceiptInput(request, request.ACLReceipt.Inputs[0], 1)
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}

func TestReceiptSetupFailureNeverPublishes(t *testing.T) {
	request := newReceiptFixture(t)
	if windows.GetCurrentProcessToken().IsElevated() {
		t.Fatal("run native receipt lifecycle tests as a non-elevated Windows user")
	}
	request.Command = filepath.Join(filepath.Dir(request.ACLReceipt.Inputs[0]), "not-native.exe")
	if err := os.WriteFile(request.Command, []byte("not-a-PE"), 0600); err != nil {
		t.Fatal(err)
	}
	request.Cwd = filepath.Dir(request.Command)
	request.ReadPaths = []string{request.Cwd}
	request.WritePaths, request.DenyReadPaths = nil, nil
	if _, err := runSandbox(request); err == nil {
		t.Fatal("non-native setup unexpectedly succeeded")
	}
	assertNoReceipt(t, request)
}
