// Package execenv defines the daemon's working-directory isolation contract.
package execenv

import (
	"context"
	"errors"
	"regexp"
	"strings"
)

type WorkDirMode string

const (
	WorkDirManaged       WorkDirMode = "managed"
	WorkDirLocalInPlace  WorkDirMode = "local_inplace"
	WorkDirLocalWorktree WorkDirMode = "local_worktree"
)

type PrepareRequest struct {
	WorkspacesRoot string
	WorkspaceID    string
	TaskID         string
	Mode           WorkDirMode
	LocalPath      string
	BranchHint     string
	Instructions   string
}

type PreparedEnv struct {
	EnvRoot string
	WorkDir string
	Cleanup func(context.Context) error
}

type Preparer interface {
	Prepare(context.Context, PrepareRequest) (*PreparedEnv, error)
}

var uuidV7 = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// TaskKeyFromUUID returns a filesystem-safe key from the random UUIDv7 suffix.
func TaskKeyFromUUID(taskID string) (string, error) {
	if !uuidV7.MatchString(taskID) {
		return "", errors.New("task ID must be a canonical UUIDv7")
	}
	return strings.ToLower(taskID[24:]), nil
}
