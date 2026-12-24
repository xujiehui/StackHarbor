package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsABILayout(t *testing.T) {
	if unsafe.Sizeof(securityCapabilities{}) != 24 || unsafe.Sizeof(fileStandardInformation{}) != 24 || unsafe.Sizeof(jobAccounting{}) != 48 ||
		unsafe.Sizeof(fileBasicInformation{}) != 40 || unsafe.Offsetof(fileBasicInformation{}.ChangeTime) != 24 {
		t.Fatal("Windows amd64/arm64 ABI layout changed")
	}
}

func TestNativeExecutableRejectsRenamedScript(t *testing.T) {
	path := filepath.Join(t.TempDir(), "not-native.exe")
	if err := os.WriteFile(path, []byte("@echo off\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := pinNativeExecutable(path)
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}

func TestNativeLPACIOIsolationCapabilitiesAndDescendantKill(t *testing.T) {
	if windows.GetCurrentProcessToken().IsElevated() {
		t.Fatal("run native security tests as a non-elevated Windows user")
	}
	root := t.TempDir()
	installation := filepath.Join(root, "installation")
	if err := os.Mkdir(installation, 0700); err != nil {
		t.Fatal(err)
	}
	helper := filepath.Join(root, "helper.exe")
	fixture := filepath.Join(installation, "probe.exe")
	for _, build := range []struct {
		Output  string
		Package string
	}{{helper, "."}, {fixture, "./testdata/probe"}} {
		command := exec.Command("go", "build", "-o", build.Output, build.Package)
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("build synthetic fixture: %v\n%s", err, output)
		}
	}
	skill := filepath.Join(installation, "SKILL.md")
	if err := os.WriteFile(skill, []byte("synthetic installation instruction"), 0600); err != nil {
		t.Fatal(err)
	}
	readOnly := filepath.Join(installation, "readonly.txt")
	if err := os.WriteFile(readOnly, []byte("synthetic read-only contents"), 0600); err != nil {
		t.Fatal(err)
	}
	pinnedReadOnly, err := pinPath(readOnly, false, windows.READ_CONTROL|windows.WRITE_DAC, pinnedShare, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	user, err := currentUserSID()
	if err != nil {
		pinnedReadOnly.close()
		t.Fatal(err)
	}
	restrictedApplications, err := windows.StringToSid("S-1-15-2-2")
	if err != nil {
		pinnedReadOnly.close()
		t.Fatal(err)
	}
	// A pre-existing broad LPAC grant must not make an explicit read scope writable.
	err = setACL(pinnedReadOnly.leaf().Handle, []rawACE{makeACE(user, denyAccess, false, false), makeACE(restrictedApplications, writeAccess, false, false)}, 2)
	pinnedReadOnly.close()
	if err != nil {
		t.Fatal(err)
	}
	denied := filepath.Join(root, "original-private.txt")
	if err := os.WriteFile(denied, []byte("synthetic original contents"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, network := range []bool{false, true} {
		t.Run(strconv.FormatBool(network), func(t *testing.T) {
			workspace := filepath.Join(root, "workspace-"+strconv.FormatBool(network))
			descriptor, err := privateDescriptor(user)
			if err != nil {
				t.Fatal(err)
			}
			privateRoot, err := pinPath(workspace, true, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE,
				pinnedShare, true, descriptor)
			if err != nil {
				t.Fatal(err)
			}
			privateRoot.close()
			for _, relative := range []string{`.git`, `rename-from`, `codex/skills`} {
				if err := os.MkdirAll(filepath.Join(workspace, filepath.FromSlash(relative)), 0700); err != nil {
					t.Fatal(err)
				}
			}
			for _, relative := range []string{`.git/index`, `result.txt`, `remove-me.txt`, `rename-from/existing.txt`, `codex/skills/secret.txt`} {
				if err := os.WriteFile(filepath.Join(workspace, filepath.FromSlash(relative)), []byte("synthetic-old-value"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			// This fixture uses .git as a directory for Git-style index writes.
			// Use a separate taskworktree root for the receipt's .git pointer.
			taskWorktree := filepath.Join(workspace, "task-worktree")
			if err := os.Mkdir(taskWorktree, 0700); err != nil {
				t.Fatal(err)
			}
			pointer := filepath.Join(taskWorktree, ".git")
			if err := os.WriteFile(pointer, []byte("gitdir: ../.git/worktrees/task\n"), 0600); err != nil {
				t.Fatal(err)
			}
			receiptParent := filepath.Join(root, "receipt-"+strconv.FormatBool(network))
			privateReceiptParent, err := pinPath(receiptParent, true, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE,
				pinnedShare, true, descriptor)
			if err != nil {
				t.Fatal(err)
			}
			privateReceiptParent.close()
			capabilityCount := "0"
			if network {
				capabilityCount = "1"
			}
			request := runRequest{Command: fixture, Args: []string{denied, skill, workspace, capabilityCount}, Cwd: workspace,
				ReadPaths: []string{installation}, WritePaths: []string{workspace},
				DenyReadPaths: []string{denied, filepath.Join(workspace, "codex", "skills"), filepath.Join(workspace, "claude", "skills")}, Network: network,
				ACLReceipt: &aclReceiptRequest{Path: filepath.Join(receiptParent, "receipt.json"), Nonce: testACLReceiptRequest().Nonce,
					Inputs: []string{denied, readOnly, skill, pointer}}}
			contents, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			deadline, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			command := exec.CommandContext(deadline, helper, "run", base64.StdEncoding.EncodeToString(contents))
			command.Stdin = strings.NewReader("fixture-input")
			var output, diagnostics bytes.Buffer
			command.Stdout, command.Stderr = &output, &diagnostics
			err = command.Run()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 17 {
				t.Fatalf("native LPAC fixture did not complete: %v; safe diagnostics: %s", err, diagnostics.String())
			}
			if diagnostics.String() != "fixture-stderr" {
				t.Fatal("stderr was not inherited unchanged")
			}
			var result struct {
				Echo          string `json:"echo"`
				DescendantPID uint32 `json:"descendantPID"`
				ContainerSID  string `json:"containerSID"`
			}
			if json.Unmarshal(output.Bytes(), &result) != nil || result.Echo != "fixture-input" || result.DescendantPID == 0 {
				t.Fatal("stdin/stdout inheritance was not confirmed")
			}
			process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, result.DescendantPID)
			if err == nil {
				defer windows.CloseHandle(process)
				status, err := windows.WaitForSingleObject(process, 1000)
				if err != nil || status != windows.WAIT_OBJECT_0 {
					t.Fatal("descendant survived root process exit")
				}
			} else if !errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
				t.Fatal("could not confirm descendant termination")
			}
			actual, err := os.ReadFile(filepath.Join(workspace, "result.txt"))
			if err != nil || string(actual) != "synthetic-result" {
				t.Fatal("writable scope did not work")
			}
			actual, err = os.ReadFile(filepath.Join(workspace, ".git", "index"))
			if err != nil || string(actual) != "synthetic-index" {
				t.Fatal("Git-style lockfile replacement failed")
			}
			actual, err = os.ReadFile(filepath.Join(workspace, "renamed", "new-child.txt"))
			if err != nil || string(actual) != "synthetic-new-child" {
				t.Fatal("ordinary internal directory rename failed")
			}
			assertTreeHasNoSID(t, workspace, result.ContainerSID)
			receiptContents, err := os.ReadFile(request.ACLReceipt.Path)
			if err != nil {
				t.Fatal("successful native run did not create a receipt")
			}
			var receipt aclReceiptDocument
			if json.Unmarshal(receiptContents, &receipt) != nil || receipt.Version != 1 || receipt.Nonce != request.ACLReceipt.Nonce ||
				!receipt.Verified || !receipt.JobDrained || !receipt.ACLRestored || len(receipt.Files) != len(request.ACLReceipt.Inputs) {
				t.Fatal("completed native run returned an invalid receipt")
			}
			for index, file := range receipt.Files {
				if file.Path != request.ACLReceipt.Inputs[index] || file.ReadOnly != (index != 3) ||
					file.Before.ACLHash != file.After.ACLHash || file.Before.ContentHash != file.After.ContentHash ||
					file.Before.Size != file.After.Size || file.Before.LastWriteTime != file.After.LastWriteTime {
					t.Fatal("receipt authorized more than ACL-only ChangeTime accounting")
				}
			}
		})
	}
}

func assertTreeHasNoSID(t *testing.T, root, sidString string) {
	t.Helper()
	sid, err := windows.StringToSid(sidString)
	if err != nil {
		t.Fatal("fixture did not report its container SID")
	}
	err = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkError error) error {
		if walkError != nil {
			return walkError
		}
		pinned, err := pinPath(path, entry.IsDir(), windows.READ_CONTROL, pinnedShare, false, nil)
		if err != nil {
			return err
		}
		defer pinned.close()
		descriptor, err := windows.GetSecurityInfo(pinned.leaf().Handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
		if err != nil {
			return err
		}
		entries, _, err := readACL(descriptor)
		if err != nil {
			return err
		}
		for _, access := range entries {
			if bytes.Equal(access.sidBytes(), sidBytes(sid)) {
				t.Fatal("run SID remained on a current or renamed workspace object")
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
