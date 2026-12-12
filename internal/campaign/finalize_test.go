package campaign

import (
	"encoding/json"
	"testing"
)

func TestFinalizationValidation(t *testing.T) {
	p := &Procedure{Blocks: []Block{
		{Check: &Check{ID: "check"}}, {Field: &Field{ID: "distance", Type: "measurement", Unit: "m", Required: true}},
	}}
	for _, tc := range []struct {
		name, result, outcome, reason, measurement, notes string
		valid                                             bool
	}{
		{"pass", "PASS", "PASS", "", "0", "", true},
		{"missing result", "", "PASS", "", "0", "", false},
		{"false pass", "PASS", "FAIL", "", "0", "", false},
		{"missing check", "PASS", "", "", "0", "", false},
		{"missing measurement", "PASS", "PASS", "", "", "", false},
		{"failure", "FAIL", "FAIL", "", "0", "", true},
		{"early failure", "FAIL", "NOT_EXECUTED", "stopped", "", "Observed failure before acquisition", true},
		{"unexplained omission", "FAIL", "FAIL", "", "", "", false},
		{"skip", "SKIPPED", "NOT_EXECUTED", "not available", "", "No equipment", true},
		{"skip after execution", "SKIPPED", "PASS", "", "0", "skipped", false},
		{"unexplained error", "ERROR", "NOT_EXECUTED", "setup", "0", "", false},
		{"error", "ERROR", "NOT_EXECUTED", "setup", "", "Setup failed", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := DraftData{Repo: "repo", Branch: "main", RCSRef: "actual", Result: tc.result, Notes: tc.notes, Answers: map[string]json.RawMessage{}}
			if tc.outcome != "" {
				d.Answers["check"], _ = json.Marshal(map[string]string{"outcome": tc.outcome, "reason": tc.reason})
			}
			if tc.measurement != "" {
				d.Answers["distance"] = json.RawMessage(tc.measurement)
			}
			if err := ValidateFinalization(p, d); (err == nil) != tc.valid {
				t.Fatalf("got %v, valid=%v", err, tc.valid)
			}
		})
	}
}

func TestFinalizationSkipsPartlyExecutedProcedure(t *testing.T) {
	p := &Procedure{Blocks: []Block{{Check: &Check{ID: "a"}}, {Check: &Check{ID: "b"}}, {Check: &Check{ID: "c"}}}}
	draft := func(outcomes ...string) DraftData {
		d := DraftData{Repo: "repo", Branch: "main", RCSRef: "actual", Result: "SKIPPED", Notes: "ran out of time", Answers: map[string]json.RawMessage{}}
		for i, outcome := range outcomes {
			d.Answers[string(rune('a'+i))], _ = json.Marshal(map[string]string{"outcome": outcome, "reason": "no time"})
		}
		return d
	}

	if err := ValidateFinalization(p, draft("PASS", "FAIL", "NOT_EXECUTED")); err != nil {
		t.Fatalf("partly executed procedure must be SKIPPED-able: %v", err)
	}
	if err := ValidateFinalization(p, draft("PASS", "PASS", "FAIL")); err == nil {
		t.Fatal("SKIPPED without any unexecuted check must be rejected")
	}
}
