package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
)

func main() {
	status, failure := execute(os.Args[1:], os.Stdin, os.Stdout)
	if failure != nil {
		var safeFailure *helperError
		if !errors.As(failure, &safeFailure) {
			safeFailure = unsafePath()
		}
		// Never print raw OS errors, paths, arguments, environment, or input data.
		_ = json.NewEncoder(os.Stderr).Encode(safeFailure)
		status = 1
	}
	os.Exit(status)
}

func execute(arguments []string, input io.Reader, output io.Writer) (int, error) {
	if len(arguments) == 2 && arguments[0] == "run" {
		request, err := decodeRunRequest(arguments[1])
		if err != nil {
			return 1, err
		}
		return runSandbox(request)
	}
	if len(arguments) == 1 && arguments[0] == "storage" {
		var request storageRequest
		if err := decodeJSON(input, &request, maximumWireBytes); err != nil {
			return 1, err
		}
		operation, err := request.validate()
		if err != nil {
			return 1, err
		}
		response, err := performStorage(operation)
		if err != nil {
			return 1, err
		}
		if err := json.NewEncoder(output).Encode(response); err != nil {
			if operation.Operation != "read" {
				return 1, durabilityUncertain()
			}
			return 1, unsafePath()
		}
		return 0, nil
	}
	return 1, unsafePath()
}
