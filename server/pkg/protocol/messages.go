// Package protocol defines messages shared by the server and daemon.
package protocol

import (
	"encoding/json"
	"time"
)

const (
	CapabilityHeader            = "X-Client-Capabilities"
	CapabilityRPC               = "rpc-v1"
	CapabilityLocalWorktree     = "local-worktree-v1"
	CapabilityTaskSupplement    = "task-supplement-v1"
	CapabilityTerminalHint      = "task-terminal-hint-v1"
	CapabilityCheckoutKeepsWork = "checkout-keeps-work-v1"

	EventHeartbeat               = "daemon:heartbeat"
	EventHeartbeatAck            = "daemon:heartbeat_ack"
	EventRPCRequest              = "daemon:rpc_request"
	EventRPCResponse             = "daemon:rpc_response"
	EventTaskAvailable           = "daemon:task_available"
	EventTaskSupplementAvailable = "daemon:task_supplement_available"
	EventTaskTerminal            = "daemon:task_terminal"
	MethodClaimTasks             = "tasks.claim"

	TokenPrefixPAT    = "mul_"
	TokenPrefixTask   = "mat_"
	TokenPrefixDaemon = "mdt_"
)

type Message struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type RPCRequestPayload struct {
	RequestID string          `json:"request_id"`
	Method    string          `json:"method"`
	Body      json.RawMessage `json:"body,omitempty"`
	TimeoutMs int64           `json:"timeout_ms,omitempty"`
}

type RPCResponsePayload struct {
	RequestID string          `json:"request_id"`
	Status    int             `json:"status"`
	Body      json.RawMessage `json:"body,omitempty"`
	Error     string          `json:"error,omitempty"`
}

type Heartbeat struct {
	RuntimeIDs   []string `json:"runtime_ids"`
	Capabilities []string `json:"capabilities,omitempty"`
}

type HeartbeatAck struct {
	Capabilities []string `json:"capabilities"`
}

type TaskHint struct {
	RuntimeID string `json:"runtime_id"`
	TaskID    string `json:"task_id,omitempty"`
}

type ClaimTasksRequest struct {
	RuntimeIDs []string `json:"runtime_ids"`
	MaxTasks   int      `json:"max_tasks"`
	// A non-nil pointer to an empty slice explicitly requests recovery with no held tasks.
	HeldTaskIDs            *[]string `json:"held_task_ids,omitempty"`
	ForceRecheckRuntimeIDs []string  `json:"force_recheck_runtime_ids,omitempty"`
}

type ClaimedTask struct {
	TaskID       string    `json:"task_id"`
	WorkspaceID  string    `json:"workspace_id"`
	AgentID      string    `json:"agent_id"`
	RuntimeID    string    `json:"runtime_id"`
	Provider     string    `json:"provider"`
	Prompt       string    `json:"prompt"`
	TaskToken    string    `json:"task_token"`
	DispatchedAt time.Time `json:"dispatched_at"`
}

type ClaimTasksResponse struct {
	Tasks []ClaimedTask `json:"tasks"`
}
