package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func testRunRequest() runRequest {
	return runRequest{
		Command: `C:\Tools\cli.exe`, Args: []string{"--input", "two words", ""},
		Cwd: `C:\Staging\work`, ReadPaths: []string{`C:\Tools`},
		WritePaths: []string{`C:\Staging\work`}, DenyReadPaths: []string{`C:\Users\example\.codex`, `C:\Project`},
	}
}

func assertErrorCode(t *testing.T, err error, code string) {
	t.Helper()
	var failure *helperError
	if !errors.As(err, &failure) || failure.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestRunProtocolAndRoleCapabilities(t *testing.T) {
	for _, network := range []bool{false, true} {
		request := testRunRequest()
		request.Network = network
		contents, err := json.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := decodeRunRequest(base64.StdEncoding.EncodeToString(contents))
		if err != nil || decoded.Network != network || len(decoded.Args) != 3 || decoded.Args[2] != "" {
			t.Fatalf("protocol did not round trip: %v", err)
		}
	}
}

func TestRunRejectsUnsafeScopeAndShims(t *testing.T) {
	cases := []struct {
		Name   string
		Mutate func(*runRequest)
	}{
		{"npm shim", func(request *runRequest) { request.Command = `C:\Tools\codex.cmd` }},
		{"bare executable", func(request *runRequest) { request.Command = "cli.exe" }},
		{"ungranted command", func(request *runRequest) { request.Command = `C:\Other\cli.exe` }},
		{"ungranted cwd", func(request *runRequest) { request.Cwd = `C:\Other` }},
		{"prefix confusion", func(request *runRequest) { request.Command = `C:\Tools-Other\cli.exe` }},
		{"denied command", func(request *runRequest) { request.DenyReadPaths = []string{`C:\Tools`} }},
		{"denied writable ancestor", func(request *runRequest) { request.DenyReadPaths = []string{`C:\Staging`} }},
		{"nul argument", func(request *runRequest) { request.Args = []string{"value\x00hidden"} }},
		{"too long command line", func(request *runRequest) { request.Args = []string{strings.Repeat("a", 32767)} }},
	}
	for _, testCase := range cases {
		t.Run(testCase.Name, func(t *testing.T) {
			request := testRunRequest()
			testCase.Mutate(&request)
			assertErrorCode(t, request.validate(), "TEAM_UNSAFE_PATH")
		})
	}
}

func TestWritableScopeAllowsProtectedDescendants(t *testing.T) {
	request := testRunRequest()
	request.DenyReadPaths = []string{`C:\Staging\work\codex\skills`, `C:\Staging\work\claude\config.json`}
	if err := request.validate(); err != nil {
		t.Fatalf("a writable root with protected descendants was rejected: %v", err)
	}
	for _, path := range []string{request.Cwd, `C:\Staging\work\codex`, `C:\Staging\work\codex\skills`, `C:\Staging\work\claude`} {
		if request.isMutablePath(path) {
			t.Fatalf("protected path or ancestor was treated as movable: %s", path)
		}
	}
	for _, path := range []string{`C:\Staging\work\.git\index`, `C:\Staging\work\.git\index.lock`, `C:\Staging\work\outputs\nested`} {
		if !request.isMutablePath(path) {
			t.Fatalf("ordinary writable descendant was unnecessarily pinned: %s", path)
		}
	}
	for _, path := range []string{`C:\Staging\work\codex\skills\secret`, `C:\Staging\work\SKILL.md`, `C:\Tools\SKILL.md`} {
		if !request.isDeniedPath(path) {
			t.Fatalf("protected descendant was not denied: %s", path)
		}
	}
}

func TestLocalPathsRejectAmbiguousWindowsNames(t *testing.T) {
	for _, path := range []string{
		`relative`, `C:relative`, `\\server\share`, `\\?\C:\data`, `\\.\C:\data`,
		`C:\data\..\secret`, `C:\data\.\secret`, `C:\data\\file`, `C:\data\file:stream`,
		`C:\data\file.`, `C:\data\file `, `C:\data\NUL.txt`, `C:\COM1`, `C:\LPT9.txt`,
		`C:/data`, "C:\\data\\key\x00", `C:\data\`,
	} {
		if _, err := splitLocalPath(path); err == nil {
			t.Errorf("accepted ambiguous path %q", path)
		}
	}
	for _, path := range []string{`C:\`, `C:\Users\example\private`, `D:\Local Data\keys`} {
		if _, err := splitLocalPath(path); err != nil {
			t.Errorf("rejected local path %q", path)
		}
	}
}

func TestStrictJSONRejectsTrailingUnknownAndOversizedInput(t *testing.T) {
	for _, contents := range []string{`{"unknown":true}`, `{} {}`, `[]`, `null garbage`, "{"} {
		var request runRequest
		assertErrorCode(t, decodeJSON(strings.NewReader(contents), &request, 1024), "TEAM_UNSAFE_PATH")
	}
	var request runRequest
	assertErrorCode(t, decodeJSON(strings.NewReader(strings.Repeat(" ", 1025)), &request, 1024), "TEAM_UNSAFE_PATH")
	_, err := decodeRunRequest("not-base64")
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}

func TestStorageProtocolDistinguishesAbsenceAndEmptyContents(t *testing.T) {
	for _, expected := range []json.RawMessage{json.RawMessage(`null`), json.RawMessage(`""`)} {
		encoded := ""
		request := storageRequest{Operation: "write", Directory: `C:\Private`, Name: "ai-team.json", Expected: expected, Data: &encoded}
		operation, err := request.validate()
		if err != nil || operation.Exists != (string(expected) != "null") || len(operation.Data) != 0 {
			t.Fatalf("absence/empty distinction was lost: %v", err)
		}
	}
	for _, name := range []string{"ai-team.json", "codex.enc", "claude.enc", "mcp-server_1.enc"} {
		request := storageRequest{Operation: "delete", Directory: `C:\Private`, Name: name, Expected: json.RawMessage(`"YQ=="`)}
		operation, err := request.validate()
		if err != nil || !bytes.Equal(operation.Expected, []byte("a")) {
			t.Fatalf("valid storage request rejected: %v", err)
		}
	}
}

func TestStorageRejectsUnapprovedNamesAndInvalidCAS(t *testing.T) {
	for _, name := range []string{"", "../codex.enc", `..\codex.enc`, "CODEX.enc", "codex.enc:stream", "mcp-.enc", "mcp-a.b.enc", "other.json", ".stackharbor-helper.lock"} {
		request := storageRequest{Operation: "read", Directory: `C:\Private`, Name: name, Expected: json.RawMessage(`null`)}
		_, err := request.validate()
		assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
	}
	for _, expected := range []json.RawMessage{nil, json.RawMessage(`false`), json.RawMessage(`123`), json.RawMessage(`"invalid"`)} {
		request := storageRequest{Operation: "delete", Directory: `C:\Private`, Name: "codex.enc", Expected: expected}
		_, err := request.validate()
		assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
	}
	_, err := decodeStorageValue(base64.StdEncoding.EncodeToString(make([]byte, maximumFileBytes+1)))
	assertErrorCode(t, err, "TEAM_UNSAFE_PATH")
}

func TestSafeFailuresNeverSerializeSensitiveInput(t *testing.T) {
	secret := "DO_NOT_LOG_TEST_SECRET"
	var output bytes.Buffer
	status, err := execute([]string{"run", secret}, strings.NewReader(secret), &output)
	if status == 0 || output.Len() != 0 {
		t.Fatal("invalid request produced stdout or success")
	}
	serialized, marshalError := json.Marshal(err)
	if marshalError != nil || strings.Contains(string(serialized), secret) {
		t.Fatal("failure included sensitive input")
	}
	serialized, marshalError = json.Marshal(durabilityUncertain())
	if marshalError != nil || !strings.Contains(string(serialized), `"committed":true`) {
		t.Fatal("durability failure did not report its commit state")
	}
	serialized, marshalError = json.Marshal(mutationUncertain())
	if marshalError != nil || strings.Contains(string(serialized), `"committed"`) {
		t.Fatal("unknown mutation state incorrectly claimed a commit state")
	}
}
