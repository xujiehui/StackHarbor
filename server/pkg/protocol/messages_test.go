package protocol

import (
	"encoding/json"
	"testing"
)

func TestHeldTaskIDsPreserveExplicitEmptyRecovery(t *testing.T) {
	for _, test := range []struct {
		name     string
		wire     string
		recovery bool
	}{
		{name: "omitted", wire: `{"runtime_ids":[],"max_tasks":1}`},
		{name: "empty", wire: `{"runtime_ids":[],"max_tasks":1,"held_task_ids":[]}`, recovery: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var request ClaimTasksRequest
			if err := json.Unmarshal([]byte(test.wire), &request); err != nil {
				t.Fatal(err)
			}
			if (request.HeldTaskIDs != nil) != test.recovery {
				t.Fatalf("unexpected recovery for %s", test.wire)
			}
			encoded, err := json.Marshal(request)
			if err != nil || string(encoded) != test.wire {
				t.Fatalf("round-trip changed input: got %s (%v), want %s", encoded, err, test.wire)
			}
		})
	}
}
