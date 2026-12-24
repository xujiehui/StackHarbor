package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"
	"unicode/utf16"
)

const (
	maximumFileBytes = 8 * 1024 * 1024
	maximumRunBytes  = 1024 * 1024
	maximumWireBytes = 24 * 1024 * 1024
)

type helperError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Committed *bool  `json:"committed,omitempty"`
}

func (failure *helperError) Error() string { return failure.Message }

func unsafePath() *helperError {
	return &helperError{Code: "TEAM_UNSAFE_PATH", Message: "The requested operation could not be performed safely."}
}

func busy() *helperError {
	return &helperError{Code: "TEAM_BUSY", Message: "The protected resource is busy or cannot be locked safely."}
}

func conflict() *helperError {
	return &helperError{Code: "TEAM_CONFLICT", Message: "The protected contents no longer match the expected value."}
}

func durabilityUncertain() *helperError {
	committed := true
	return &helperError{Code: "TEAM_DURABILITY_UNCERTAIN", Message: "The change was committed but its durability could not be confirmed.", Committed: &committed}
}

func mutationUncertain() *helperError {
	return &helperError{Code: "TEAM_DURABILITY_UNCERTAIN", Message: "The operation's final state could not be confirmed."}
}

type runRequest struct {
	Command       string             `json:"command"`
	Args          []string           `json:"args"`
	Cwd           string             `json:"cwd"`
	ReadPaths     []string           `json:"readPaths"`
	WritePaths    []string           `json:"writePaths"`
	DenyReadPaths []string           `json:"denyReadPaths"`
	Network       bool               `json:"network"`
	ACLReceipt    *aclReceiptRequest `json:"aclReceipt,omitempty"`
}

type storageRequest struct {
	Operation string          `json:"operation"`
	Directory string          `json:"directory"`
	Name      string          `json:"name"`
	Expected  json.RawMessage `json:"expected"`
	Data      *string         `json:"data,omitempty"`
}

type storageOperation struct {
	Operation string
	Directory string
	Name      string
	Expected  []byte
	Exists    bool
	Data      []byte
}

type storageResponse struct {
	Data *string `json:"data"`
}

type successResponse struct {
	OK bool `json:"ok"`
}

var allowedStorageName = regexp.MustCompile(`^(ai-team\.json|codex\.enc|claude\.enc|mcp-[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.enc)$`)

func decodeJSON(reader io.Reader, target any, maximumBytes int64) error {
	contents, err := io.ReadAll(io.LimitReader(reader, maximumBytes+1))
	if err != nil || int64(len(contents)) > maximumBytes {
		return unsafePath()
	}
	decoder := json.NewDecoder(bytes.NewReader(contents))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return unsafePath()
	}
	var trailing any
	if !errors.Is(decoder.Decode(&trailing), io.EOF) {
		return unsafePath()
	}
	return nil
}

func decodeRunRequest(encoded string) (runRequest, error) {
	var request runRequest
	if len(encoded) > base64.StdEncoding.EncodedLen(maximumRunBytes) {
		return request, unsafePath()
	}
	contents, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(contents) > maximumRunBytes {
		return request, unsafePath()
	}
	if err := decodeJSON(bytes.NewReader(contents), &request, maximumRunBytes); err != nil {
		return request, err
	}
	if err := request.validate(); err != nil {
		return request, err
	}
	return request, nil
}

func (request runRequest) validate() error {
	if !strings.HasSuffix(strings.ToLower(request.Command), ".exe") || len(request.Args) > 4096 {
		return unsafePath()
	}
	paths := append([]string{request.Command, request.Cwd}, request.ReadPaths...)
	paths = append(paths, request.WritePaths...)
	paths = append(paths, request.DenyReadPaths...)
	if len(paths) > 256 {
		return unsafePath()
	}
	for _, path := range paths {
		if _, err := splitLocalPath(path); err != nil {
			return err
		}
	}
	commandLength := len(utf16.Encode([]rune(request.Command))) + 3
	for _, argument := range request.Args {
		if strings.ContainsRune(argument, 0) {
			return unsafePath()
		}
		// Escaping can double backslashes and quotes before CreateProcessW.
		commandLength += 2*len(utf16.Encode([]rune(argument))) + 3
	}
	if commandLength >= 32767 || !isExplicitlyCovered(request.Command, request) || !isExplicitlyCovered(request.Cwd, request) {
		return unsafePath()
	}
	for _, denied := range request.DenyReadPaths {
		for _, writable := range request.WritePaths {
			// A nested deny is enforced by pinned ancestors and no DELETE_CHILD.
			// A writable root wholly inside a deny remains contradictory.
			if isWithinPath(writable, denied) {
				return unsafePath()
			}
		}
		if isWithinPath(request.Command, denied) || isWithinPath(request.Cwd, denied) {
			return unsafePath()
		}
	}
	if request.isDeniedPath(request.Command) || request.isDeniedPath(request.Cwd) {
		return unsafePath()
	}
	if request.ACLReceipt != nil {
		if err := request.ACLReceipt.validate(request); err != nil {
			return err
		}
	}
	return nil
}

func isExplicitlyCovered(path string, request runRequest) bool {
	for _, allowed := range append(append([]string{}, request.ReadPaths...), request.WritePaths...) {
		if isWithinPath(path, allowed) {
			return true
		}
	}
	return false
}

func isWithinPath(path, parent string) bool {
	path = strings.ToUpper(strings.TrimSuffix(path, `\`))
	parent = strings.ToUpper(strings.TrimSuffix(parent, `\`))
	return path == parent || strings.HasPrefix(path, parent+`\`)
}

func splitLocalPath(path string) ([]string, error) {
	if len(path) < 3 || len(path) > 30000 || path[1] != ':' || path[2] != '\\' || !isDriveLetter(path[0]) {
		return nil, unsafePath()
	}
	if strings.ContainsAny(path, "/\x00\r\n") {
		return nil, unsafePath()
	}
	components := []string{strings.ToUpper(path[:2]) + `\`}
	if len(path) == 3 {
		return components, nil
	}
	for _, component := range strings.Split(path[3:], `\`) {
		if component == "" || component == "." || component == ".." || strings.TrimRight(component, ". ") != component || strings.ContainsAny(component, `:<>"|?*`) {
			return nil, unsafePath()
		}
		for _, character := range component {
			if character < 32 {
				return nil, unsafePath()
			}
		}
		baseName := strings.ToUpper(strings.SplitN(component, ".", 2)[0])
		if baseName == "CON" || baseName == "PRN" || baseName == "AUX" || baseName == "NUL" || isNumberedDevice(baseName) {
			return nil, unsafePath()
		}
		components = append(components, component)
	}
	return components, nil
}

func isDriveLetter(character byte) bool {
	return character >= 'A' && character <= 'Z' || character >= 'a' && character <= 'z'
}

func isNumberedDevice(name string) bool {
	return len(name) == 4 && (strings.HasPrefix(name, "COM") || strings.HasPrefix(name, "LPT")) && name[3] >= '0' && name[3] <= '9'
}

func (request storageRequest) validate() (storageOperation, error) {
	operation := storageOperation{Operation: request.Operation, Directory: request.Directory, Name: request.Name}
	components, err := splitLocalPath(request.Directory)
	if err != nil || len(components) < 2 || !allowedStorageName.MatchString(request.Name) || len(request.Expected) == 0 {
		return operation, unsafePath()
	}
	var expected *string
	if err := json.Unmarshal(request.Expected, &expected); err != nil {
		return operation, unsafePath()
	}
	if expected != nil {
		operation.Expected, err = decodeStorageValue(*expected)
		if err != nil {
			return operation, err
		}
		operation.Exists = true
	}
	switch request.Operation {
	case "read", "delete":
		if request.Data != nil {
			return operation, unsafePath()
		}
	case "write":
		if request.Data == nil {
			return operation, unsafePath()
		}
		operation.Data, err = decodeStorageValue(*request.Data)
		if err != nil {
			return operation, err
		}
	default:
		return operation, unsafePath()
	}
	return operation, nil
}

func decodeStorageValue(encoded string) ([]byte, error) {
	if len(encoded) > base64.StdEncoding.EncodedLen(maximumFileBytes) {
		return nil, unsafePath()
	}
	contents, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(contents) > maximumFileBytes {
		return nil, unsafePath()
	}
	return contents, nil
}
