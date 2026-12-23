// Package agent defines the contract implemented by provider adapters.
package agent

import (
	"context"
	"encoding/json"
	"time"
)

type MessageType string

const (
	MessageText       MessageType = "text"
	MessageThinking   MessageType = "thinking"
	MessageToolUse    MessageType = "tool-use"
	MessageToolResult MessageType = "tool-result"
	MessageStatus     MessageType = "status"
	MessageError      MessageType = "error"
	MessageLog        MessageType = "log"
	MessageNotice     MessageType = "notice"
)

type StreamMessage struct {
	Type      MessageType `json:"type"`
	Timestamp time.Time   `json:"timestamp"`
	Content   string      `json:"content,omitempty"`
	ToolName  string      `json:"tool_name,omitempty"`
	ToolID    string      `json:"tool_id,omitempty"`
}

type Usage struct {
	InputTokens      int64 `json:"input_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
	CacheReadTokens  int64 `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens int64 `json:"cache_write_tokens,omitempty"`
}

type RateLimitSnapshot struct {
	RemainingRequests int64
	ResetAt           time.Time
}

type Result struct {
	Output         string
	SessionID      string
	Usage          map[string]Usage
	ResumeRejected bool
	Err            error
}

type ExecOptions struct {
	Cwd                  string
	Model                string
	ThinkingLevel        string
	SystemPrompt         string
	ResumeSessionID      string
	EnableTaskSupplement bool
	ExtraArgs            []string
	CustomArgs           []string
	CustomEnv            map[string]string
	MCPConfig            json.RawMessage
	// Provider readers call these synchronously; callbacks must not block on IO.
	OnUsage      func(map[string]Usage)
	OnRateLimits func(RateLimitSnapshot)
}

type Session struct {
	Messages   <-chan StreamMessage
	Result     <-chan Result
	Supplement func(context.Context, string) error
	// Nil means not ready. Never claim supplements without a confirmed live turn.
	SupplementReady          func() bool
	ToolActivity             func() (int32, time.Duration)
	InterruptBackgroundTools func(context.Context) error
	Cancel                   func()
}

type Backend interface {
	Execute(ctx context.Context, prompt string, options ExecOptions) (*Session, error)
}
