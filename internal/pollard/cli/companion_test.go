package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/mistakeknot/autarch/internal/pollard/insights"
)

func setupCLICompanionProject(t *testing.T, ins *insights.Insight, relPath, recordJSON string) string {
	t.Helper()
	projectRoot := t.TempDir()
	if err := ins.Save(projectRoot); err != nil {
		t.Fatalf("ins.Save() error = %v", err)
	}
	if relPath != "" {
		full := filepath.Join(projectRoot, filepath.FromSlash(relPath))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll() error = %v", err)
		}
		if err := os.WriteFile(full, []byte(recordJSON), 0o644); err != nil {
			t.Fatalf("WriteFile() error = %v", err)
		}
	}
	return projectRoot
}

func runCompanionCommand(args ...string) (string, string, error) {
	cmd := companionCmd()
	var stdout, stderr bytes.Buffer
	cmd.SetOut(&stdout)
	cmd.SetErr(&stderr)
	cmd.SetArgs(args)
	err := cmd.Execute()
	return stdout.String(), stderr.String(), err
}

func TestCompanionCommandRegisteredOnRootAndDocumentsScope(t *testing.T) {
	cmd, _, err := RootCmd().Find([]string{"companion", "check"})
	if err != nil {
		t.Fatalf("RootCmd().Find(companion check) error = %v", err)
	}
	if cmd == nil || cmd.Name() != "check" {
		t.Fatalf("found command = %v, want check", cmd)
	}
	if !strings.Contains(cmd.Short, "summary") || !strings.Contains(cmd.Long, "pollard_validate.py") {
		t.Fatalf("help text must clarify summary/receipt-order scope vs pollard_validate.py:\nShort: %s\nLong: %s", cmd.Short, cmd.Long)
	}
}

func TestCompanionCheckCLI_ValidTextAndJSONReadOnly(t *testing.T) {
	ins := &insights.Insight{
		ID:          "INS-CLI-001",
		Title:       "CLI companion check test",
		Category:    insights.CategoryCompetitive,
		CollectedAt: time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC),
		Sources:     []insights.Source{},
		Findings:    []insights.Finding{},
	}
	recordJSON := `{
		"schema_version": "pollard/0.2",
		"id": "rec-cli-001",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"insight_ref": "INS-CLI-001",
		"decision": {
			"receipt_id": "dec-cli-1",
			"decided_at": "2026-12-19T12:00:00Z",
			"status": "approved",
			"authority": "review-board"
		},
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	projectRoot := setupCLICompanionProject(t, ins, "records/rec-cli-001.json", recordJSON)
	insightPath := filepath.Join(projectRoot, ".pollard", "insights", ins.ID+".yaml")
	beforeInsightBytes, err := os.ReadFile(insightPath)
	if err != nil {
		t.Fatal(err)
	}

	textOut, _, err := runCompanionCommand("check", ins.ID, "records/rec-cli-001.json", "--project", projectRoot)
	if err != nil {
		t.Fatalf("companion check (text) error = %v", err)
	}
	for _, want := range []string{
		"INS-CLI-001",
		"rec-cli-001 (pollard/0.2)",
		"2026-12-19T15:00:00Z",
		"records/rec-cli-001.json",
		"approved (receipt recorded)",
		"UNKNOWN",
	} {
		if !strings.Contains(textOut, want) {
			t.Fatalf("text output missing %q:\n%s", want, textOut)
		}
	}

	jsonOut, _, err := runCompanionCommand("check", ins.ID, "records/rec-cli-001.json", "--project", projectRoot, "--json")
	if err != nil {
		t.Fatalf("companion check (--json) error = %v", err)
	}
	var parsed companionCheckOutput
	if err := json.Unmarshal([]byte(jsonOut), &parsed); err != nil {
		t.Fatalf("json.Unmarshal(output) error = %v\nraw:\n%s", err, jsonOut)
	}
	if !parsed.OK || !parsed.HasDecisionReceipt || parsed.InsightID != ins.ID || parsed.CompanionRecord == nil {
		t.Fatalf("unexpected JSON output: %#v", parsed)
	}
	if parsed.CompanionRecord.RecordID != "rec-cli-001" ||
		parsed.CompanionRecord.AsOf != "2026-12-19T15:00:00Z" ||
		parsed.CompanionRecord.DecisionStatus != "approved" ||
		!parsed.CompanionRecord.DecisionRecorded ||
		parsed.CompanionRecord.AdoptionStatus != insights.CompanionStatusUnknown ||
		parsed.CompanionRecord.OutcomeStatus != insights.CompanionStatusUnknown {
		t.Fatalf("unexpected companion record summary: %#v", parsed.CompanionRecord)
	}

	// Confirm both insight YAML and companion JSON are untouched (strictly read-only).
	afterInsightBytes, err := os.ReadFile(insightPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(beforeInsightBytes, afterInsightBytes) {
		t.Fatal("insight YAML was modified by read-only companion check")
	}
	afterRecordBytes, err := os.ReadFile(filepath.Join(projectRoot, "records", "rec-cli-001.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(afterRecordBytes) != recordJSON {
		t.Fatal("companion JSON was modified by read-only companion check")
	}
}

func TestCompanionCheckCLI_DecisionPendingReceiptVsNull(t *testing.T) {
	ins := &insights.Insight{ID: "INS-CLI-PEND", Title: "Pending decision contrast"}
	nullRecord := `{
		"schema_version": "pollard/0.2",
		"id": "rec-null-dec",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`
	receiptPendingRecord := `{
		"schema_version": "pollard/0.2",
		"id": "rec-receipt-pend",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": {
			"receipt_id": "dec-pend-1",
			"decided_at": "2026-12-19T12:00:00Z",
			"status": "pending",
			"authority": "review-board"
		},
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	projectRoot := setupCLICompanionProject(t, ins, "records/null-dec.json", nullRecord)
	if err := os.WriteFile(filepath.Join(projectRoot, "records", "receipt-pend.json"), []byte(receiptPendingRecord), 0o644); err != nil {
		t.Fatal(err)
	}

	textNull, _, err := runCompanionCommand("check", ins.ID, "records/null-dec.json", "--project", projectRoot)
	if err != nil {
		t.Fatalf("null decision text error = %v", err)
	}
	if !strings.Contains(textNull, "pending (no receipt)") {
		t.Fatalf("expected '(no receipt)' in text output:\n%s", textNull)
	}
	jsonNull, _, err := runCompanionCommand("check", ins.ID, "records/null-dec.json", "--project", projectRoot, "--json")
	if err != nil {
		t.Fatalf("null decision json error = %v", err)
	}
	var parsedNull companionCheckOutput
	if err := json.Unmarshal([]byte(jsonNull), &parsedNull); err != nil {
		t.Fatal(err)
	}
	if parsedNull.HasDecisionReceipt || parsedNull.CompanionRecord.DecisionRecorded {
		t.Fatalf("expected has_decision_receipt=false for decision:null, got %#v", parsedNull)
	}

	textRec, _, err := runCompanionCommand("check", ins.ID, "records/receipt-pend.json", "--project", projectRoot)
	if err != nil {
		t.Fatalf("receipt pending text error = %v", err)
	}
	if !strings.Contains(textRec, "pending (receipt recorded)") {
		t.Fatalf("expected '(receipt recorded)' in text output:\n%s", textRec)
	}
	jsonRec, _, err := runCompanionCommand("check", ins.ID, "records/receipt-pend.json", "--project", projectRoot, "--json")
	if err != nil {
		t.Fatalf("receipt pending json error = %v", err)
	}
	var parsedRec companionCheckOutput
	if err := json.Unmarshal([]byte(jsonRec), &parsedRec); err != nil {
		t.Fatal(err)
	}
	if !parsedRec.HasDecisionReceipt || !parsedRec.CompanionRecord.DecisionRecorded {
		t.Fatalf("expected has_decision_receipt=true for decision receipt with status=pending, got %#v", parsedRec)
	}
}

func TestCompanionCheckCLI_UsesStoredPointerWhenRecordArgOmitted(t *testing.T) {
	ins := &insights.Insight{
		ID:       "INS-CLI-002",
		Title:    "Linked insight",
		Category: insights.CategoryTrends,
		CompanionRef: &insights.CompanionRecordRef{
			RecordID:         "rec-cli-002",
			SchemaVersion:    insights.CompanionSchemaV01,
			AsOf:             "2026-12-19T12:00:00Z",
			Path:             "records/rec-cli-002.json",
			Visibility:       "internal",
			DecisionStatus:   insights.CompanionDecisionPending,
			DecisionRecorded: false,
			AdoptionStatus:   insights.CompanionStatusUnknown,
			OutcomeStatus:    insights.CompanionStatusUnknown,
		},
	}
	recordJSON := `{
		"schema_version": "pollard/0.1",
		"id": "rec-cli-002",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "internal",
		"insight_ref": "INS-CLI-002",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	projectRoot := setupCLICompanionProject(t, ins, "records/rec-cli-002.json", recordJSON)
	out, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot)
	if err != nil {
		t.Fatalf("companion check (stored pointer) error = %v", err)
	}
	if !strings.Contains(out, "rec-cli-002 (pollard/0.1)") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestCompanionCheckCLI_CategorySubdirectoryLookup(t *testing.T) {
	projectRoot := t.TempDir()
	compDir := filepath.Join(projectRoot, ".pollard", "insights", "competitive")
	if err := os.MkdirAll(compDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(compDir, "INS-SUB-CLI.yaml"), []byte("id: INS-SUB-CLI\ntitle: Subdir insight\ncategory: competitive\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	recordPath := filepath.Join(projectRoot, "records", "sub.json")
	if err := os.MkdirAll(filepath.Dir(recordPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(recordPath, []byte(`{
		"schema_version": "pollard/0.2",
		"id": "rec-sub-cli",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "public",
		"insight_ref": "INS-SUB-CLI",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`), 0o644); err != nil {
		t.Fatal(err)
	}

	out, _, err := runCompanionCommand("check", "INS-SUB-CLI", "records/sub.json", "--project", projectRoot)
	if err != nil {
		t.Fatalf("companion check (category subdir) error = %v", err)
	}
	if !strings.Contains(out, "rec-sub-cli (pollard/0.2)") {
		t.Fatalf("unexpected output:\n%s", out)
	}

	// Adding a duplicate ID in another category subdir must fail closed as ambiguous.
	trendsDir := filepath.Join(projectRoot, ".pollard", "insights", "trends")
	if err := os.MkdirAll(trendsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(trendsDir, "INS-SUB-CLI.yaml"), []byte("id: INS-SUB-CLI\ntitle: Duplicate\ncategory: trends\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, _, err = runCompanionCommand("check", "INS-SUB-CLI", "records/sub.json", "--project", projectRoot)
	if err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("expected ambiguity error, got %v", err)
	}
}

func TestCompanionCheckCLI_StoredPointerDriftAndEmptyRecordID(t *testing.T) {
	baseRecord := `{
		"schema_version": "pollard/0.2",
		"id": "rec-drift-001",
		"as_of": "2026-12-19T19:55:00Z",
		"visibility": "public",
		"insight_ref": "INS-CLI-DRIFT",
		"decision": {
			"receipt_id": "dec-1",
			"decided_at": "2026-12-19T12:00:00Z",
			"status": "approved",
			"authority": "review-board"
		},
		"adoption": {
			"status": "adopted",
			"receipt_id": "adp-1",
			"observed_at": "2026-12-19T14:00:00Z",
			"evidence_ref": "commit:abc123"
		},
		"outcome": {
			"status": "helped",
			"receipt_id": "out-1",
			"observed_at": "2026-12-19T18:00:00Z",
			"evidence_ref": "bench:1"
		}
	}`

	matchingRef := func() *insights.CompanionRecordRef {
		return &insights.CompanionRecordRef{
			RecordID:         "rec-drift-001",
			SchemaVersion:    insights.CompanionSchemaV02,
			AsOf:             "2026-12-19T19:55:00Z",
			Path:             "records/drift.json",
			Visibility:       "public",
			DecisionStatus:   "approved",
			DecisionRecorded: true,
			AdoptionStatus:   "adopted",
			OutcomeStatus:    "helped",
		}
	}

	cases := []struct {
		name           string
		mutate         func(*insights.CompanionRecordRef)
		wantFields     []string
		wantErrSubstrs []string
	}{
		{
			name: "schema_version drift",
			mutate: func(r *insights.CompanionRecordRef) {
				r.SchemaVersion = insights.CompanionSchemaV01
			},
			wantFields:     []string{"schema_version"},
			wantErrSubstrs: []string{"schema_version", "pollard/0.1", "pollard/0.2"},
		},
		{
			name: "visibility drift",
			mutate: func(r *insights.CompanionRecordRef) {
				r.Visibility = "internal"
			},
			wantFields:     []string{"visibility"},
			wantErrSubstrs: []string{"visibility", "internal", "public"},
		},
		{
			name: "as_of revision drift",
			mutate: func(r *insights.CompanionRecordRef) {
				r.AsOf = "2026-12-19T02:45:00Z"
			},
			wantFields:     []string{"as_of"},
			wantErrSubstrs: []string{"as_of", "2026-12-19T02:45:00Z", "2026-12-19T19:55:00Z"},
		},
		{
			name: "decision adoption outcome drift",
			mutate: func(r *insights.CompanionRecordRef) {
				r.DecisionStatus = insights.CompanionDecisionPending
				r.DecisionRecorded = false
				r.AdoptionStatus = insights.CompanionStatusUnknown
				r.OutcomeStatus = insights.CompanionStatusUnknown
			},
			wantFields:     []string{"decision_status", "decision_recorded", "adoption_status", "outcome_status"},
			wantErrSubstrs: []string{"decision_status", "decision_recorded", "adoption_status", "outcome_status"},
		},
		{
			name: "empty stored record_id fails closed",
			mutate: func(r *insights.CompanionRecordRef) {
				r.RecordID = ""
			},
			wantFields:     []string{"record_id"},
			wantErrSubstrs: []string{"empty stored record_id", "record_id", "rec-drift-001"},
		},
	}

	t.Run("equivalent stored path ./r.json and ./records/drift.json pass stored-pointer recheck", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			diskRel    string
			storedPath string
			wantPath   string
		}{
			{
				name:       "root-level ./r.json",
				diskRel:    "r.json",
				storedPath: "./r.json",
				wantPath:   "r.json",
			},
			{
				name:       "nested ./records/drift.json",
				diskRel:    "records/drift.json",
				storedPath: "./records/drift.json",
				wantPath:   "records/drift.json",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				ref := matchingRef()
				ref.Path = tc.storedPath
				ins := &insights.Insight{
					ID:           "INS-CLI-DRIFT",
					Title:        "Normalized path match",
					CompanionRef: ref,
				}
				projectRoot := setupCLICompanionProject(t, ins, tc.diskRel, baseRecord)

				textOut, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot)
				if err != nil {
					t.Fatalf("text recheck(%q) error = %v", tc.storedPath, err)
				}
				if !strings.Contains(textOut, tc.wantPath) {
					t.Fatalf("text output missing canonical path %q:\n%s", tc.wantPath, textOut)
				}

				jsonOut, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot, "--json")
				if err != nil {
					t.Fatalf("json recheck(%q) error = %v", tc.storedPath, err)
				}
				var parsed companionCheckOutput
				if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
					t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
				}
				if !parsed.OK || parsed.CompanionRecord == nil || parsed.CompanionRecord.Path != tc.wantPath {
					t.Fatalf("unexpected JSON result for %q: %#v", tc.storedPath, parsed)
				}
			})
		}
	})

	t.Run("escaping stored path ../r.json fails closed", func(t *testing.T) {
		for _, badPath := range []string{"../r.json", "records/../records/drift.json"} {
			ref := matchingRef()
			ref.Path = badPath
			ins := &insights.Insight{
				ID:           "INS-CLI-DRIFT",
				Title:        "Escaping stored path",
				CompanionRef: ref,
			}
			projectRoot := setupCLICompanionProject(t, ins, "records/drift.json", baseRecord)

			if _, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot); err == nil {
				t.Fatalf("expected text failure for escaping stored path %q", badPath)
			}
			jsonOut, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot, "--json")
			if err == nil {
				t.Fatalf("expected --json failure for escaping stored path %q", badPath)
			}
			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK {
				t.Fatalf("expected ok=false for escaping stored path %q: %#v", badPath, parsed)
			}
		}
	})

	t.Run("decision_recorded drift when status stays pending", func(t *testing.T) {
		ins := &insights.Insight{
			ID:    "INS-CLI-DEC-DRIFT",
			Title: "Decision recorded drift",
			CompanionRef: &insights.CompanionRecordRef{
				RecordID:         "rec-dec-drift",
				SchemaVersion:    insights.CompanionSchemaV02,
				AsOf:             "2026-12-19T15:00:00Z",
				Path:             "records/dec-drift.json",
				Visibility:       "public",
				DecisionStatus:   insights.CompanionDecisionPending,
				DecisionRecorded: false,
				AdoptionStatus:   insights.CompanionStatusUnknown,
				OutcomeStatus:    insights.CompanionStatusUnknown,
			},
		}
		projectRoot := setupCLICompanionProject(t, ins, "records/dec-drift.json", `{
			"schema_version": "pollard/0.2",
			"id": "rec-dec-drift",
			"as_of": "2026-12-19T15:00:00Z",
			"visibility": "public",
			"decision": {
				"receipt_id": "dec-p1",
				"decided_at": "2026-12-19T12:00:00Z",
				"status": "pending",
				"authority": "review-board"
			},
			"adoption": "UNKNOWN",
			"outcome": "UNKNOWN"
		}`)

		jsonOut, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot, "--json")
		if err == nil {
			t.Fatal("expected decision_recorded drift error, got nil")
		}
		var parsed companionCheckOutput
		if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
			t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
		}
		if parsed.OK || len(parsed.Mismatches) != 1 || parsed.Mismatches[0].Field != "decision_recorded" {
			t.Fatalf("unexpected drift report: %#v", parsed)
		}
	})

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ref := matchingRef()
			tc.mutate(ref)
			ins := &insights.Insight{
				ID:           "INS-CLI-DRIFT",
				Title:        "Drift test",
				CompanionRef: ref,
			}
			projectRoot := setupCLICompanionProject(t, ins, "records/drift.json", baseRecord)

			// Text mode: non-zero error listing every mismatched field.
			_, stderrText, err := runCompanionCommand("check", ins.ID, "--project", projectRoot)
			if err == nil {
				t.Fatal("expected drift error in text mode, got nil")
			}
			for _, sub := range tc.wantErrSubstrs {
				if !strings.Contains(err.Error(), sub) || !strings.Contains(stderrText, sub) {
					t.Fatalf("text drift error missing %q:\nerr=%s\nstderr=%s", sub, err.Error(), stderrText)
				}
			}

			// JSON mode: non-zero error AND structured JSON report with mismatches.
			jsonOut, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot, "--json")
			if err == nil {
				t.Fatal("expected drift error in --json mode, got nil")
			}
			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal(drift output) error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK {
				t.Fatalf("expected ok=false in drift JSON output: %#v", parsed)
			}
			if parsed.StoredRecord == nil || parsed.CompanionRecord == nil {
				t.Fatalf("expected both stored_companion_record and companion_record in drift JSON: %#v", parsed)
			}
			if len(parsed.Mismatches) != len(tc.wantFields) {
				t.Fatalf("mismatches = %#v, want fields %v", parsed.Mismatches, tc.wantFields)
			}
			for i, wf := range tc.wantFields {
				if parsed.Mismatches[i].Field != wf {
					t.Fatalf("mismatches[%d].Field = %q, want %q", i, parsed.Mismatches[i].Field, wf)
				}
			}
		})
	}
}

func TestCompanionCheckCLI_ExplicitPathConflicts(t *testing.T) {
	linkedRef := func() *insights.CompanionRecordRef {
		return &insights.CompanionRecordRef{
			RecordID:         "rec-linked",
			SchemaVersion:    insights.CompanionSchemaV02,
			AsOf:             "2026-12-19T12:00:00Z",
			Path:             "records/linked.json",
			Visibility:       "public",
			DecisionStatus:   insights.CompanionDecisionPending,
			DecisionRecorded: false,
			AdoptionStatus:   insights.CompanionStatusUnknown,
			OutcomeStatus:    insights.CompanionStatusUnknown,
		}
	}

	t.Run("explicit path with matching record_id and normalized path succeeds", func(t *testing.T) {
		ref := linkedRef()
		ref.Path = "./records/linked.json"
		ins := &insights.Insight{ID: "INS-EXP-OK", Title: "OK explicit", CompanionRef: ref}
		projectRoot := setupCLICompanionProject(t, ins, "records/linked.json", `{
			"schema_version": "pollard/0.2",
			"id": "rec-linked",
			"as_of": "2026-12-19T15:00:00Z",
			"visibility": "public",
			"decision": null,
			"adoption": "UNKNOWN",
			"outcome": "UNKNOWN"
		}`)
		out, _, err := runCompanionCommand("check", ins.ID, "records/linked.json", "--project", projectRoot)
		if err != nil {
			t.Fatalf("expected clean match for same record_id + normalized path, got %v", err)
		}
		if !strings.Contains(out, "rec-linked (pollard/0.2)") {
			t.Fatalf("unexpected output:\n%s", out)
		}
	})

	conflictCases := []struct {
		name       string
		mutateRef  func(*insights.CompanionRecordRef)
		argPath    string
		diskRel    string
		recordJSON string
		wantFields []string
		wantSubstr []string
	}{
		{
			name:      "explicit path with different record_id conflicts",
			mutateRef: func(r *insights.CompanionRecordRef) {},
			argPath:   "records/linked.json",
			diskRel:   "records/linked.json",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-other",
				"as_of": "2026-12-19T12:00:00Z",
				"visibility": "public",
				"decision": null,
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantFields: []string{"record_id"},
			wantSubstr: []string{"conflicts", "rec-linked", "rec-other"},
		},
		{
			name:      "explicit path with different normalized path conflicts",
			mutateRef: func(r *insights.CompanionRecordRef) {},
			argPath:   "records/other.json",
			diskRel:   "records/other.json",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-linked",
				"as_of": "2026-12-19T12:00:00Z",
				"visibility": "public",
				"decision": null,
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantFields: []string{"path"},
			wantSubstr: []string{"conflicts", "records/linked.json", "records/other.json"},
		},
		{
			name: "explicit path against empty stored record_id conflicts",
			mutateRef: func(r *insights.CompanionRecordRef) {
				r.RecordID = ""
			},
			argPath: "records/linked.json",
			diskRel: "records/linked.json",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-linked",
				"as_of": "2026-12-19T12:00:00Z",
				"visibility": "public",
				"decision": null,
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantFields: []string{"record_id"},
			wantSubstr: []string{"empty stored record_id", "rec-linked"},
		},
	}

	for _, tc := range conflictCases {
		t.Run(tc.name, func(t *testing.T) {
			ref := linkedRef()
			tc.mutateRef(ref)
			ins := &insights.Insight{ID: "INS-EXP-CONF", Title: "Explicit conflict", CompanionRef: ref}
			projectRoot := setupCLICompanionProject(t, ins, tc.diskRel, tc.recordJSON)

			_, stderrText, err := runCompanionCommand("check", ins.ID, tc.argPath, "--project", projectRoot)
			if err == nil {
				t.Fatal("expected explicit-path conflict error in text mode, got nil")
			}
			for _, sub := range tc.wantSubstr {
				if !strings.Contains(err.Error(), sub) || !strings.Contains(stderrText, sub) {
					t.Fatalf("text conflict error missing %q:\nerr=%s\nstderr=%s", sub, err.Error(), stderrText)
				}
			}

			jsonOut, _, err := runCompanionCommand("check", ins.ID, tc.argPath, "--project", projectRoot, "--json")
			if err == nil {
				t.Fatal("expected explicit-path conflict error in --json mode, got nil")
			}
			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal(conflict output) error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK || parsed.StoredRecord == nil || parsed.CompanionRecord == nil {
				t.Fatalf("expected ok=false with stored+loaded records in conflict JSON: %#v", parsed)
			}
			if len(parsed.Mismatches) != len(tc.wantFields) {
				t.Fatalf("mismatches = %#v, want fields %v", parsed.Mismatches, tc.wantFields)
			}
			for i, wf := range tc.wantFields {
				if parsed.Mismatches[i].Field != wf {
					t.Fatalf("mismatches[%d].Field = %q, want %q", i, parsed.Mismatches[i].Field, wf)
				}
			}
		})
	}
}

func TestCompanionCheckCLI_FailClosedCases(t *testing.T) {
	t.Run("mismatched insight_ref rejected", func(t *testing.T) {
		ins := &insights.Insight{ID: "INS-CLI-BAD", Title: "Mismatch"}
		projectRoot := setupCLICompanionProject(t, ins, "records/bad.json", `{
			"schema_version": "pollard/0.2",
			"id": "rec-bad",
			"as_of": "2026-12-19T12:00:00Z",
			"visibility": "public",
			"insight_ref": "INS-OTHER",
			"decision": null,
			"adoption": "UNKNOWN",
			"outcome": "UNKNOWN"
		}`)
		if _, _, err := runCompanionCommand("check", ins.ID, "records/bad.json", "--project", projectRoot); err == nil {
			t.Fatal("expected error for mismatched insight_ref")
		}
	})

	t.Run("path traversal and control/bidi chars in insight id rejected", func(t *testing.T) {
		projectRoot := t.TempDir()
		for _, badID := range []string{"../escape", "INS\u009b1", "INS\u202e1"} {
			if _, _, err := runCompanionCommand("check", badID, "records/any.json", "--project", projectRoot); err == nil {
				t.Fatalf("expected error for invalid insight ID %q", badID)
			}
		}
	})

	t.Run("path traversal in record path rejected", func(t *testing.T) {
		ins := &insights.Insight{ID: "INS-CLI-TRAV", Title: "Traversal"}
		projectRoot := setupCLICompanionProject(t, ins, "", "")
		if _, _, err := runCompanionCommand("check", ins.ID, "../secret.json", "--project", projectRoot); err == nil {
			t.Fatal("expected error for path traversal")
		}
	})

	t.Run("unlinked insight without record arg rejected", func(t *testing.T) {
		ins := &insights.Insight{ID: "INS-CLI-UNLINKED", Title: "Unlinked"}
		projectRoot := setupCLICompanionProject(t, ins, "", "")
		if _, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot); err == nil {
			t.Fatal("expected error when insight has no linked companion_record")
		}
	})

	t.Run("stored pointer with swapped record id rejected", func(t *testing.T) {
		ins := &insights.Insight{
			ID:    "INS-CLI-SWAP",
			Title: "Swapped record",
			CompanionRef: &insights.CompanionRecordRef{
				RecordID:       "rec-expected",
				SchemaVersion:  insights.CompanionSchemaV02,
				AsOf:           "2026-12-19T12:00:00Z",
				Path:           "records/swapped.json",
				Visibility:     "public",
				DecisionStatus: insights.CompanionDecisionPending,
				AdoptionStatus: insights.CompanionStatusUnknown,
				OutcomeStatus:  insights.CompanionStatusUnknown,
			},
		}
		projectRoot := setupCLICompanionProject(t, ins, "records/swapped.json", `{
			"schema_version": "pollard/0.2",
			"id": "rec-different",
			"as_of": "2026-12-19T12:00:00Z",
			"visibility": "public",
			"decision": null,
			"adoption": "UNKNOWN",
			"outcome": "UNKNOWN"
		}`)
		if _, _, err := runCompanionCommand("check", ins.ID, "--project", projectRoot); err == nil {
			t.Fatal("expected error when stored record_id does not match file id")
		}
	})

	t.Run("symlinked insights directory escaping project root rejected", func(t *testing.T) {
		outer := t.TempDir()
		outsideInsights := filepath.Join(outer, "outside-insights")
		if err := os.MkdirAll(outsideInsights, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(outsideInsights, "INS-ESC.yaml"), []byte("id: INS-ESC\ntitle: Escaped\n"), 0o644); err != nil {
			t.Fatal(err)
		}

		projectRoot := filepath.Join(outer, "project")
		if err := os.MkdirAll(filepath.Join(projectRoot, ".pollard"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideInsights, filepath.Join(projectRoot, ".pollard", "insights")); err != nil {
			t.Fatal(err)
		}
		if _, _, err := runCompanionCommand("check", "INS-ESC", "records/any.json", "--project", projectRoot); err == nil {
			t.Fatal("expected error when .pollard/insights symlinks outside project root")
		}
	})
}

func TestCompanionCheckCLI_WatchFormatStoredCompanionRef(t *testing.T) {
	validRecord := `{
		"schema_version": "pollard/0.2",
		"id": "rec-watch-cli",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": {
			"receipt_id": "dec-wc1",
			"decided_at": "2026-12-19T12:00:00Z",
			"status": "approved",
			"authority": "review-board"
		},
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`
	conflictingRecord := `{
		"schema_version": "pollard/0.2",
		"id": "rec-watch-conflict",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	makeStoredYAML := func(decisionStatus string) string {
		return "companion_record:\n" +
			"  record_id: rec-watch-cli\n" +
			"  schema_version: pollard/0.2\n" +
			"  as_of: 2026-12-19T15:00:00Z\n" +
			"  path: records/watch.json\n" +
			"  visibility: public\n" +
			"  decision_status: " + decisionStatus + "\n" +
			"  decision_recorded: true\n" +
			"  adoption_status: UNKNOWN\n" +
			"  outcome_status: UNKNOWN\n"
	}

	watchFormats := []struct {
		name     string
		subdir   string
		id       string
		baseYAML string
	}{
		{
			name:   "competitor watch format",
			subdir: "competitive",
			id:     "rival-watch-cli",
			baseYAML: `competitor: Rival Corp
collected_at: 2026-12-19T10:00:00Z
changelog_url: https://example.invalid/changelog
changes:
  - title: Launch update
    relevance: high
    threat_level: high
`,
		},
		{
			name:   "trends watch format",
			subdir: "trends",
			id:     "hn-watch-cli",
			baseYAML: `collected_at: 2026-12-19T10:00:00Z
trends:
  - title: Offline verification pipelines
    source: hackernews
    url: https://example.invalid/hn/456
    points: 180
    comments: 30
    relevance: high
    signal: Growing adoption
    created_at: 2026-12-19T08:00:00Z
`,
		},
	}

	for _, wf := range watchFormats {
		t.Run(wf.name, func(t *testing.T) {
			setup := func(t *testing.T, decisionStatus string) string {
				t.Helper()
				root := t.TempDir()
				insDir := filepath.Join(root, ".pollard", "insights", wf.subdir)
				if err := os.MkdirAll(insDir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(insDir, wf.id+".yaml"), []byte(wf.baseYAML+makeStoredYAML(decisionStatus)), 0o644); err != nil {
					t.Fatal(err)
				}
				recDir := filepath.Join(root, "records")
				if err := os.MkdirAll(recDir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(recDir, "watch.json"), []byte(validRecord), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(recDir, "conflict.json"), []byte(conflictingRecord), 0o644); err != nil {
					t.Fatal(err)
				}
				return root
			}

			t.Run("valid stored-pointer recheck passes", func(t *testing.T) {
				root := setup(t, "approved")
				textOut, _, err := runCompanionCommand("check", wf.id, "--project", root)
				if err != nil {
					t.Fatalf("text recheck error = %v", err)
				}
				if !strings.Contains(textOut, "rec-watch-cli (pollard/0.2)") {
					t.Fatalf("unexpected text output:\n%s", textOut)
				}
				jsonOut, _, err := runCompanionCommand("check", wf.id, "--project", root, "--json")
				if err != nil {
					t.Fatalf("json recheck error = %v", err)
				}
				var parsed companionCheckOutput
				if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
					t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
				}
				if !parsed.OK || !parsed.HasDecisionReceipt || parsed.CompanionRecord == nil || parsed.CompanionRecord.RecordID != "rec-watch-cli" {
					t.Fatalf("unexpected JSON output: %#v", parsed)
				}
			})

			t.Run("stored-pointer drift fails closed", func(t *testing.T) {
				root := setup(t, "rejected")
				_, stderrText, err := runCompanionCommand("check", wf.id, "--project", root)
				if err == nil {
					t.Fatal("expected drift error in text mode, got nil")
				}
				if !strings.Contains(err.Error(), "decision_status") || !strings.Contains(stderrText, "decision_status") {
					t.Fatalf("expected decision_status drift, got err=%q stderr=%q", err.Error(), stderrText)
				}

				jsonOut, _, err := runCompanionCommand("check", wf.id, "--project", root, "--json")
				if err == nil {
					t.Fatal("expected drift error in --json mode, got nil")
				}
				var parsed companionCheckOutput
				if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
					t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
				}
				if parsed.OK || len(parsed.Mismatches) != 1 || parsed.Mismatches[0].Field != "decision_status" {
					t.Fatalf("unexpected drift JSON: %#v", parsed)
				}
			})

			t.Run("explicit conflicting record.json fails closed", func(t *testing.T) {
				root := setup(t, "approved")
				_, stderrText, err := runCompanionCommand("check", wf.id, "records/conflict.json", "--project", root)
				if err == nil {
					t.Fatal("expected conflict error in text mode, got nil")
				}
				if !strings.Contains(err.Error(), "conflicts") || !strings.Contains(stderrText, "rec-watch-conflict") {
					t.Fatalf("expected conflict details, got err=%q stderr=%q", err.Error(), stderrText)
				}

				jsonOut, _, err := runCompanionCommand("check", wf.id, "records/conflict.json", "--project", root, "--json")
				if err == nil {
					t.Fatal("expected conflict error in --json mode, got nil")
				}
				var parsed companionCheckOutput
				if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
					t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
				}
				if parsed.OK || len(parsed.Mismatches) != 2 || parsed.Mismatches[0].Field != "record_id" || parsed.Mismatches[1].Field != "path" {
					t.Fatalf("unexpected conflict JSON: %#v", parsed)
				}
			})
		})
	}
}

func assertNoRawControlOrFormatBytes(t *testing.T, label, s string) {
	t.Helper()
	for i, r := range s {
		if r == '\n' {
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			t.Fatalf("%s emitted raw Cc/Cf rune U+%04X at byte offset %d in %q", label, r, i, s)
		}
	}
}

func TestCompanionCheckCLI_ZeroRawControlOrFormatBytes(t *testing.T) {
	t.Run("escapeJSONControlAndFormat escapes BMP and non-BMP Cc/Cf cleanly", func(t *testing.T) {
		input := companionCheckOutput{
			OK:        false,
			InsightID: "INS\u007f\u009b\u200b\u202e\u2066\ufeff\U000e0041END",
			Error:     "err\u009b\u202e",
		}
		var buf bytes.Buffer
		if err := writeCompanionJSON(&buf, input); err != nil {
			t.Fatalf("writeCompanionJSON() error = %v", err)
		}
		raw := buf.String()
		assertNoRawControlOrFormatBytes(t, "writeCompanionJSON", raw)
		for _, wantEsc := range []string{`\u007f`, `\u009b`, `\u200b`, `\u202e`, `\u2066`, `\ufeff`, `\udb40\udc41`} {
			if !strings.Contains(raw, wantEsc) {
				t.Fatalf("JSON output missing expected escape %s:\n%s", wantEsc, raw)
			}
		}
		var decoded companionCheckOutput
		if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
			t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", err, raw)
		}
		if decoded.InsightID != input.InsightID || decoded.Error != input.Error {
			t.Fatalf("round-trip mismatch:\n got: %#v\nwant: %#v", decoded, input)
		}
	})

	t.Run("insight_id arg with U+009B or U+202E emits zero raw Cc/Cf bytes", func(t *testing.T) {
		projectRoot := t.TempDir()
		for _, badID := range []string{
			"INS\u009b[31m1",
			"INS\u202e1",
			"INS\u200b\u2066\ufeff\U000e0041",
		} {
			textOut, textErr, err := runCompanionCommand("check", badID, "--project", projectRoot)
			if err == nil {
				t.Fatalf("expected text error for insight_id %q", badID)
			}
			assertNoRawControlOrFormatBytes(t, "text stdout", textOut)
			assertNoRawControlOrFormatBytes(t, "text stderr", textErr)
			assertNoRawControlOrFormatBytes(t, "text error", err.Error())

			jsonOut, jsonErr, err := runCompanionCommand("check", badID, "--project", projectRoot, "--json")
			if err == nil {
				t.Fatalf("expected --json error for insight_id %q", badID)
			}
			assertNoRawControlOrFormatBytes(t, "json stdout", jsonOut)
			assertNoRawControlOrFormatBytes(t, "json stderr", jsonErr)
			assertNoRawControlOrFormatBytes(t, "json error", err.Error())

			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK || parsed.InsightID != badID {
				t.Fatalf("unexpected parsed JSON for %q: %#v", badID, parsed)
			}
		}
	})

	t.Run("stored pointer fields with U+009B or U+202E emit zero raw Cc/Cf bytes", func(t *testing.T) {
		validRecord := `{
			"schema_version": "pollard/0.2",
			"id": "rec-safe-001",
			"as_of": "2026-12-19T12:00:00Z",
			"visibility": "public",
			"decision": null,
			"adoption": "UNKNOWN",
			"outcome": "UNKNOWN"
		}`

		t.Run("drifted stored metadata fields", func(t *testing.T) {
			ins := &insights.Insight{
				ID:    "INS-CTRL-STORED",
				Title: "Stored control bytes",
				CompanionRef: &insights.CompanionRecordRef{
					RecordID:       "rec\u009b1",
					SchemaVersion:  "pollard/0.2\u202e",
					AsOf:           "2026-12-19T12:00:00Z\u2066",
					Path:           "records/safe.json",
					Visibility:     "public\u200b",
					DecisionStatus: "pending\ufeff",
					AdoptionStatus: "UNKNOWN\u007f",
					OutcomeStatus:  "UNKNOWN\U000e0041",
				},
			}
			projectRoot := setupCLICompanionProject(t, ins, "records/safe.json", validRecord)

			textOut, textErr, err := runCompanionCommand("check", ins.ID, "--project", projectRoot)
			if err == nil {
				t.Fatal("expected drift error in text mode")
			}
			assertNoRawControlOrFormatBytes(t, "drift text stdout", textOut)
			assertNoRawControlOrFormatBytes(t, "drift text stderr", textErr)
			assertNoRawControlOrFormatBytes(t, "drift text err", err.Error())

			jsonOut, jsonErr, err := runCompanionCommand("check", ins.ID, "--project", projectRoot, "--json")
			if err == nil {
				t.Fatal("expected drift error in --json mode")
			}
			assertNoRawControlOrFormatBytes(t, "drift json stdout", jsonOut)
			assertNoRawControlOrFormatBytes(t, "drift json stderr", jsonErr)
			assertNoRawControlOrFormatBytes(t, "drift json err", err.Error())

			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK || parsed.StoredRecord == nil || parsed.StoredRecord.RecordID != "rec\u009b1" {
				t.Fatalf("unexpected drift JSON: %#v", parsed)
			}
		})

		t.Run("stored path with U+009B and U+202E", func(t *testing.T) {
			ins := &insights.Insight{
				ID:    "INS-CTRL-PATH",
				Title: "Stored control path",
				CompanionRef: &insights.CompanionRecordRef{
					RecordID:       "rec-safe-001",
					SchemaVersion:  insights.CompanionSchemaV02,
					AsOf:           "2026-12-19T12:00:00Z",
					Path:           "records/bad\u009b\u202e.json",
					Visibility:     "public",
					DecisionStatus: insights.CompanionDecisionPending,
					AdoptionStatus: insights.CompanionStatusUnknown,
					OutcomeStatus:  insights.CompanionStatusUnknown,
				},
			}
			projectRoot := setupCLICompanionProject(t, ins, "records/safe.json", validRecord)

			for _, args := range [][]string{
				{"check", ins.ID, "--project", projectRoot},
				{"check", ins.ID, "--project", projectRoot, "--json"},
				{"check", ins.ID, "records/safe.json", "--project", projectRoot},
				{"check", ins.ID, "records/safe.json", "--project", projectRoot, "--json"},
			} {
				stdout, stderr, err := runCompanionCommand(args...)
				if err == nil {
					t.Fatalf("expected error for args %v", args)
				}
				assertNoRawControlOrFormatBytes(t, "stdout", stdout)
				assertNoRawControlOrFormatBytes(t, "stderr", stderr)
				assertNoRawControlOrFormatBytes(t, "err", err.Error())
				if args[len(args)-1] == "--json" {
					var parsed companionCheckOutput
					if uErr := json.Unmarshal([]byte(stdout), &parsed); uErr != nil {
						t.Fatalf("json.Unmarshal(%v) error = %v\nraw:\n%s", args, uErr, stdout)
					}
					if parsed.OK {
						t.Fatalf("expected ok=false for %v", args)
					}
				}
			}
		})
	})

	t.Run("category directory name with U+009B or U+202E emits zero raw Cc/Cf bytes", func(t *testing.T) {
		for _, badCat := range []string{"cat\u009bdir", "cat\u202edir"} {
			root := t.TempDir()
			catDir := filepath.Join(root, ".pollard", "insights", badCat)
			if err := os.MkdirAll(catDir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(catDir, "INS-CATCTRL.yaml"), []byte("id: INS-CATCTRL\ntitle: Bad cat\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			textOut, textErr, err := runCompanionCommand("check", "INS-CATCTRL", "--project", root)
			if err == nil {
				t.Fatalf("expected text error for category dir %q", badCat)
			}
			assertNoRawControlOrFormatBytes(t, "cat text stdout", textOut)
			assertNoRawControlOrFormatBytes(t, "cat text stderr", textErr)
			assertNoRawControlOrFormatBytes(t, "cat text err", err.Error())

			jsonOut, jsonErr, err := runCompanionCommand("check", "INS-CATCTRL", "--project", root, "--json")
			if err == nil {
				t.Fatalf("expected --json error for category dir %q", badCat)
			}
			assertNoRawControlOrFormatBytes(t, "cat json stdout", jsonOut)
			assertNoRawControlOrFormatBytes(t, "cat json stderr", jsonErr)
			assertNoRawControlOrFormatBytes(t, "cat json err", err.Error())

			var parsed companionCheckOutput
			if uErr := json.Unmarshal([]byte(jsonOut), &parsed); uErr != nil {
				t.Fatalf("json.Unmarshal() error = %v\nraw:\n%s", uErr, jsonOut)
			}
			if parsed.OK || !strings.Contains(parsed.Error, "control or format characters") {
				t.Fatalf("unexpected category dir error JSON: %#v", parsed)
			}
		}
	})
}
