package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/agenthub/agenthub/server/pkg/agent"
)

func runDemo(output io.Writer) error {
	session, err := (agent.FakeBackend{}).Execute(context.Background(), "", agent.ExecOptions{})
	if err != nil {
		return err
	}
	defer session.Cancel()
	encoder := json.NewEncoder(output)
	for event := range session.Messages {
		if err := encoder.Encode(event); err != nil {
			return err
		}
	}
	return (<-session.Result).Err
}

func main() {
	if len(os.Args) != 2 || os.Args[1] != "demo" {
		fmt.Fprintln(os.Stderr, "usage: multica demo (Wave 0 fake backend)")
		os.Exit(2)
	}
	if err := runDemo(os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
