package execenv

import "testing"

func TestTaskKeyAcceptsOnlyUUIDv7(t *testing.T) {
	const taskID = "018f0000-0000-7000-8000-ABCDEF123456"
	key, err := TaskKeyFromUUID(taskID)
	if err != nil || key != "abcdef123456" {
		t.Fatalf("TaskKeyFromUUID returned %q, %v", key, err)
	}
	for _, invalid := range []string{"../outside", "018f0000-0000-4000-8000-abcdef123456"} {
		if key, err := TaskKeyFromUUID(invalid); err == nil || key != "" {
			t.Fatalf("invalid task ID %q returned %q, %v", invalid, key, err)
		}
	}
}
