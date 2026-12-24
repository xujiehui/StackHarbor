package main

import (
	"regexp"
	"strings"
)

const (
	maximumReceiptInputs           = 30000
	maximumReceiptFileBytes  int64 = 64 * 1024 * 1024
	maximumReceiptTotalBytes int64 = 256 * 1024 * 1024
)

type aclReceiptRequest struct {
	Path   string   `json:"path"`
	Nonce  string   `json:"nonce"`
	Inputs []string `json:"inputs"`
}

type aclReceiptState struct {
	ChangeTime    string `json:"changeTime"`
	LastWriteTime string `json:"lastWriteTime"`
	Size          int64  `json:"size"`
	ContentHash   string `json:"contentHash"`
	ACLHash       string `json:"aclHash"`
}

type aclReceiptFile struct {
	Path     string          `json:"path"`
	Volume   string          `json:"volume"`
	FileID   string          `json:"fileId"`
	Before   aclReceiptState `json:"before"`
	After    aclReceiptState `json:"after"`
	ReadOnly bool            `json:"readOnly"`
}

type aclReceiptDocument struct {
	Version     int              `json:"version"`
	Nonce       string           `json:"nonce"`
	Verified    bool             `json:"verified"`
	JobDrained  bool             `json:"jobDrained"`
	ACLRestored bool             `json:"aclRestored"`
	Files       []aclReceiptFile `json:"files"`
}

var receiptNoncePattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func (receipt aclReceiptRequest) validate(request runRequest) error {
	components, err := splitLocalPath(receipt.Path)
	if err != nil || len(components) < 3 || components[len(components)-1] != "receipt.json" ||
		!receiptNoncePattern.MatchString(receipt.Nonce) || receipt.Inputs == nil || len(receipt.Inputs) > maximumReceiptInputs {
		return unsafePath()
	}
	parent := receiptParentPath(receipt.Path)
	for _, root := range request.WritePaths {
		if isWithinPath(receipt.Path, root) || isWithinPath(parent, root) {
			return unsafePath()
		}
	}
	seen := make(map[string]bool, len(receipt.Inputs))
	for _, path := range receipt.Inputs {
		if _, err := splitLocalPath(path); err != nil || strings.EqualFold(path, receipt.Path) || seen[strings.ToUpper(path)] {
			return unsafePath()
		}
		seen[strings.ToUpper(path)] = true
		if _, err := receiptInputReadOnly(request, path); err != nil {
			return err
		}
	}
	return nil
}

func receiptParentPath(path string) string {
	return path[:strings.LastIndex(path, `\`)]
}

func receiptInputReadOnly(request runRequest, path string) (bool, error) {
	for _, root := range request.WritePaths {
		if isWithinPath(path, root) && !strings.EqualFold(path[strings.LastIndex(path, `\`)+1:], ".git") {
			return false, unsafePath()
		}
	}
	return !request.isWritablePath(path), nil
}
