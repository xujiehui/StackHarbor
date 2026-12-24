package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func testACLReceiptRequest() *aclReceiptRequest {
	return &aclReceiptRequest{
		Path: `C:\Receipts\run-123\receipt.json`, Nonce: "58bef68c-5f28-4caa-a160-f699c1503853",
		Inputs: []string{`C:\Project\.git\HEAD`, `C:\Users\example\.gitconfig`, `C:\Staging\work\.git`},
	}
}

func TestACLReceiptProtocolRoundTripAndPolicy(t *testing.T) {
	request := testRunRequest()
	request.ACLReceipt = testACLReceiptRequest()
	contents, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := decodeRunRequest(base64.StdEncoding.EncodeToString(contents))
	if err != nil || decoded.ACLReceipt == nil || decoded.ACLReceipt.Nonce != request.ACLReceipt.Nonce {
		t.Fatalf("receipt protocol was not preserved: %v", err)
	}
	for index, path := range request.ACLReceipt.Inputs {
		readOnly, err := receiptInputReadOnly(request, path)
		if err != nil || readOnly != (index != 2) {
			t.Fatalf("receipt policy was not computed from scopes: %v", err)
		}
	}
	request.DenyReadPaths = append(request.DenyReadPaths, `C:\Staging\work\.git`)
	readOnly, err := receiptInputReadOnly(request, `C:\Staging\work\.git`)
	if err != nil || !readOnly {
		t.Fatal("a denied pointer was marked writable")
	}
	request = testRunRequest()
	request.ACLReceipt = testACLReceiptRequest()
	request.WritePaths = []string{`C:\Receipts\run-123\work`}
	if err := request.ACLReceipt.validate(request); err != nil {
		t.Fatal("a private receipt parent outside the granted write subtree was rejected")
	}
}

func TestACLReceiptRejectsUnsafeRequest(t *testing.T) {
	cases := []struct {
		Name   string
		Change func(*aclReceiptRequest)
	}{
		{"empty nonce", func(receipt *aclReceiptRequest) { receipt.Nonce = "" }},
		{"malformed nonce", func(receipt *aclReceiptRequest) { receipt.Nonce = "nonce" }},
		{"braced nonce", func(receipt *aclReceiptRequest) { receipt.Nonce = "{" + receipt.Nonce + "}" }},
		{"wrong basename", func(receipt *aclReceiptRequest) { receipt.Path = `C:\Receipts\other.json` }},
		{"relative path", func(receipt *aclReceiptRequest) { receipt.Path = `receipt.json` }},
		{"stream path", func(receipt *aclReceiptRequest) { receipt.Path += ":stream" }},
		{"writable parent", func(receipt *aclReceiptRequest) { receipt.Path = `C:\Staging\work\receipt.json` }},
		{"writable descendant", func(receipt *aclReceiptRequest) { receipt.Path = `C:\Staging\work\nested\receipt.json` }},
		{"missing input list", func(receipt *aclReceiptRequest) { receipt.Inputs = nil }},
		{"duplicate input", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{`C:\Project\HEAD`, `c:\project\head`} }},
		{"writable metadata", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{`C:\Staging\work\.git\HEAD`} }},
		{"arbitrary writable file", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{`C:\Staging\work\config`} }},
		{"relative input", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{"HEAD"} }},
		{"ADS input", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{`C:\Project\HEAD:hidden`} }},
		{"receipt as input", func(receipt *aclReceiptRequest) { receipt.Inputs = []string{receipt.Path} }},
	}
	for _, testCase := range cases {
		t.Run(testCase.Name, func(t *testing.T) {
			request := testRunRequest()
			request.ACLReceipt = testACLReceiptRequest()
			testCase.Change(request.ACLReceipt)
			assertErrorCode(t, request.validate(), "TEAM_UNSAFE_PATH")
		})
	}
	request := testRunRequest()
	request.ACLReceipt = testACLReceiptRequest()
	request.ACLReceipt.Inputs = make([]string, maximumReceiptInputs+1)
	for index := range request.ACLReceipt.Inputs {
		request.ACLReceipt.Inputs[index] = fmt.Sprintf(`C:\Project\file-%d`, index)
	}
	assertErrorCode(t, request.validate(), "TEAM_UNSAFE_PATH")
	request.ACLReceipt.Inputs = request.ACLReceipt.Inputs[:maximumReceiptInputs]
	if err := request.validate(); err != nil {
		t.Fatalf("maximum valid input count rejected: %v", err)
	}
}

func TestACLReceiptWireHasExactFieldsAndNoContents(t *testing.T) {
	state := aclReceiptState{ChangeTime: "134200000000000001", LastWriteTime: "134199999999999999", Size: 3,
		ContentHash: strings.Repeat("a", 64), ACLHash: strings.Repeat("b", 64)}
	document := aclReceiptDocument{Version: 1, Nonce: testACLReceiptRequest().Nonce, Verified: true, JobDrained: true, ACLRestored: true,
		Files: []aclReceiptFile{{Path: `C:\Project\HEAD`, Volume: "123", FileID: "18446744073709550000", Before: state, After: state, ReadOnly: true}}}
	encoded, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &decoded); err != nil || len(decoded) != 6 {
		t.Fatal("receipt top-level wire schema changed")
	}
	for _, field := range []string{"version", "nonce", "verified", "jobDrained", "aclRestored", "files"} {
		if _, found := decoded[field]; !found {
			t.Fatalf("missing receipt field %s", field)
		}
	}
	if strings.Contains(string(encoded), `"data"`) || strings.Contains(string(encoded), `"contents"`) {
		t.Fatal("receipt unexpectedly contains input contents")
	}
}
