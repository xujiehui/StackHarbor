package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == "descendant" {
		if os.WriteFile(os.Args[2], []byte("ready"), 0600) != nil {
			os.Exit(41)
		}
		for {
			time.Sleep(time.Second)
		}
	}
	if len(os.Args) != 5 {
		os.Exit(42)
	}
	var isLPAC uint32
	var returned uint32
	if windows.GetTokenInformation(windows.GetCurrentProcessToken(), 46, (*byte)(unsafe.Pointer(&isLPAC)), 4, &returned) != nil || isLPAC != 1 {
		os.Exit(43)
	}
	expectedCapabilities, err := strconv.Atoi(os.Args[4])
	if err != nil {
		os.Exit(44)
	}
	var capabilitySize uint32
	windows.GetTokenInformation(windows.GetCurrentProcessToken(), 30, nil, 0, &capabilitySize)
	if capabilitySize < 4 || capabilitySize > 65536 {
		os.Exit(45)
	}
	capabilities := make([]byte, capabilitySize)
	if windows.GetTokenInformation(windows.GetCurrentProcessToken(), 30, &capabilities[0], capabilitySize, &returned) != nil ||
		int(*(*uint32)(unsafe.Pointer(&capabilities[0]))) != expectedCapabilities {
		os.Exit(46)
	}
	for _, denied := range os.Args[1:3] {
		if _, err := os.ReadFile(denied); err == nil {
			os.Exit(47)
		}
	}
	readOnly := filepath.Join(filepath.Dir(os.Args[2]), "readonly.txt")
	if contents, err := os.ReadFile(readOnly); err != nil || string(contents) != "synthetic read-only contents" {
		os.Exit(53)
	}
	if os.WriteFile(readOnly, []byte("must-not-write"), 0600) == nil {
		os.Exit(54)
	}
	workspace := os.Args[3]
	if os.Link(os.Args[1], filepath.Join(workspace, "escape-link")) == nil {
		os.Exit(48)
	}
	for _, protected := range []string{filepath.Join(workspace, "codex", "skills"), filepath.Join(workspace, "claude", "skills")} {
		if _, err := os.ReadDir(protected); err == nil {
			os.Exit(55)
		}
		if os.Rename(protected, protected+"-moved") == nil || os.Remove(protected) == nil {
			os.Exit(56)
		}
		if os.WriteFile(filepath.Join(protected, "must-not-create"), []byte("blocked"), 0600) == nil {
			os.Exit(57)
		}
	}
	if os.Rename(filepath.Join(workspace, "codex"), filepath.Join(workspace, "codex-moved")) == nil {
		os.Exit(58)
	}
	for _, update := range []struct{ Name, Contents string }{{"result.txt", "synthetic-result"}, {filepath.Join(".git", "index"), "synthetic-index"}} {
		target := filepath.Join(workspace, update.Name)
		if os.WriteFile(target+".lock", []byte(update.Contents), 0600) != nil || os.Rename(target+".lock", target) != nil {
			os.Exit(49)
		}
	}
	if os.Remove(filepath.Join(workspace, "remove-me.txt")) != nil {
		os.Exit(59)
	}
	if os.Rename(filepath.Join(workspace, "rename-from"), filepath.Join(workspace, "renamed")) != nil ||
		os.WriteFile(filepath.Join(workspace, "renamed", "new-child.txt"), []byte("synthetic-new-child"), 0600) != nil {
		os.Exit(60)
	}
	var packageSize uint32
	windows.GetTokenInformation(windows.GetCurrentProcessToken(), 31, nil, 0, &packageSize)
	if packageSize < uint32(unsafe.Sizeof(uintptr(0))) || packageSize > 65536 {
		os.Exit(61)
	}
	packageInformation := make([]byte, packageSize)
	if windows.GetTokenInformation(windows.GetCurrentProcessToken(), 31, &packageInformation[0], packageSize, &returned) != nil {
		os.Exit(62)
	}
	containerSID := *(**windows.SID)(unsafe.Pointer(&packageInformation[0]))
	if containerSID == nil || !containerSID.IsValid() {
		os.Exit(63)
	}
	containerSIDString := containerSID.String()
	if len(containerSIDString) == 0 {
		os.Exit(49)
	}
	input, err := io.ReadAll(io.LimitReader(os.Stdin, 1024))
	if err != nil || string(input) != "fixture-input" {
		os.Exit(50)
	}
	marker := filepath.Join(workspace, "descendant-ready")
	descendant := exec.Command(os.Args[0], "descendant", marker)
	descendant.Stdin, descendant.Stdout, descendant.Stderr = os.Stdin, os.Stdout, os.Stderr
	if descendant.Start() != nil {
		os.Exit(51)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.ReadFile(marker); err == nil {
			break
		}
		if time.Now().After(deadline) {
			os.Exit(52)
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = json.NewEncoder(os.Stdout).Encode(struct {
		Echo          string `json:"echo"`
		DescendantPID int    `json:"descendantPID"`
		ContainerSID  string `json:"containerSID"`
	}{Echo: string(input), DescendantPID: descendant.Process.Pid, ContainerSID: containerSIDString})
	_, _ = io.WriteString(os.Stderr, "fixture-stderr")
	os.Exit(17)
}
