package agent

import (
	"context"
	"time"
)

// FakeBackend emits a synthetic transcript without starting a process or using the prompt.
type FakeBackend struct{}

func (FakeBackend) Execute(ctx context.Context, _ string, _ ExecOptions) (*Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	execution, cancel := context.WithCancel(ctx)
	messages := make(chan StreamMessage, 1)
	results := make(chan Result, 1)
	go func() {
		defer cancel()
		defer close(results)
		defer close(messages)
		for _, event := range []StreamMessage{
			{Type: MessageStatus, Content: "Fake backend started"},
			{Type: MessageToolUse, ToolID: "fixture-tool", ToolName: "fixture-check"},
			{Type: MessageToolResult, ToolID: "fixture-tool", Content: "Synthetic check passed"},
			{Type: MessageText, Content: "Fake backend completed"},
		} {
			event.Timestamp = time.Now().UTC()
			select {
			case <-execution.Done():
				results <- Result{Err: execution.Err()}
				return
			case messages <- event:
			}
		}
		if err := execution.Err(); err != nil {
			results <- Result{Err: err}
			return
		}
		results <- Result{SessionID: "fake-session", Output: "Synthetic check passed"}
	}()
	return &Session{Messages: messages, Result: results, Cancel: cancel}, nil
}

var _ Backend = FakeBackend{}
