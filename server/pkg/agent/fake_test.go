package agent

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"
)

func TestFakeBackendStreamsAndTerminates(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	session, err := (FakeBackend{}).Execute(ctx, "private prompt", ExecOptions{EnableTaskSupplement: true})
	if err != nil {
		t.Fatal(err)
	}
	if session.SupplementReady != nil || session.Supplement != nil {
		t.Fatal("fake backend must not advertise unsupported supplements")
	}
	var transcript []MessageType
	for message := range session.Messages {
		if message.Timestamp.IsZero() || message.Content == "private prompt" {
			t.Fatalf("invalid fixture message: %+v", message)
		}
		transcript = append(transcript, message.Type)
	}
	if want := []MessageType{MessageStatus, MessageToolUse, MessageToolResult, MessageText}; !reflect.DeepEqual(transcript, want) {
		t.Fatalf("stream types: got %v, want %v", transcript, want)
	}
	if result := <-session.Result; result.Err != nil || result.SessionID == "" {
		t.Fatalf("unexpected terminal result: %+v", result)
	}
	if _, open := <-session.Result; open {
		t.Fatal("backend emitted more than one terminal result")
	}
}

func TestFakeBackendCancellationUnblocksAnUndrainedStream(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	session, err := (FakeBackend{}).Execute(ctx, "", ExecOptions{})
	if err != nil {
		t.Fatal(err)
	}
	session.Cancel()
	select {
	case result := <-session.Result:
		if !errors.Is(result.Err, context.Canceled) {
			t.Fatalf("unexpected terminal result: %+v", result)
		}
	case <-ctx.Done():
		t.Fatal("cancelled fake blocked sending to an undrained stream")
	}
}
