//go:build !windows

package main

import "testing"

func TestNonWindowsNeverFallsBackToHostExecution(t *testing.T) {
	status, err := runSandbox(testRunRequest())
	if status == 0 {
		t.Fatal("non-Windows sandbox reported success")
	}
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
	_, err = performStorage(storageOperation{Operation: "read", Directory: `C:\Private`, Name: "codex.enc"})
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}
