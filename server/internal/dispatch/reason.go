// Package dispatch defines stable admission vocabulary without service dependencies.
package dispatch

type ReasonCode string

const (
	Queued                ReasonCode = "queued"
	Coalesced             ReasonCode = "coalesced"
	Deferred              ReasonCode = "deferred"
	Steered               ReasonCode = "steered"
	RunSuppressed         ReasonCode = "run_suppressed"
	HandedToLeader        ReasonCode = "handed_to_leader"
	RuntimeOffline        ReasonCode = "runtime_offline"
	AgentRuntimeRequired  ReasonCode = "agent_runtime_required"
	RuntimeUnusable       ReasonCode = "runtime_unusable"
	RuntimeProfileMissing ReasonCode = "runtime_profile_missing"
	IssueInTriage         ReasonCode = "issue_in_triage"
	InvocationNotAllowed  ReasonCode = "invocation_not_allowed"
	RuntimeAccessDenied   ReasonCode = "runtime_access_denied"
	ProjectAccessBlocked  ReasonCode = "project_access_blocked"
	AttributionBlocked    ReasonCode = "attribution_blocked"
	SelfTriggerSuppressed ReasonCode = "self_trigger_suppressed"
	AlreadyActive         ReasonCode = "already_active"
	QuotaExceeded         ReasonCode = "quota_exceeded"
)

type Outcome string

const (
	OutcomeAccepted   Outcome = "accepted"
	OutcomeSuppressed Outcome = "suppressed"
	OutcomeBlocked    Outcome = "blocked"
)

type Result struct {
	Outcome    Outcome    `json:"outcome"`
	ReasonCode ReasonCode `json:"reason_code"`
	TaskID     string     `json:"task_id,omitempty"`
}
