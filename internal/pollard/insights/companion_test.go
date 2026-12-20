package insights

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

func writeTestFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", path, err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", path, err)
	}
}

func TestInsightBackwardCompatibilityWithoutCompanionRecord(t *testing.T) {
	collected := time.Date(2026, 5, 10, 9, 30, 0, 0, time.UTC)
	original := &Insight{
		ID:          "INS-COMPAT-001",
		Title:       "Baseline insight without companion",
		Category:    CategoryTrends,
		CollectedAt: collected,
		Sources: []Source{
			{URL: "https://example.invalid/report", Type: "article"},
		},
		Findings: []Finding{
			{
				Title:       "Deterministic baseline",
				Relevance:   RelevanceHigh,
				Description: "Existing insight schema remains unchanged",
			},
		},
		LinkedFeatures: []string{"FEAT-010"},
	}

	yamlBytes, err := yaml.Marshal(original)
	if err != nil {
		t.Fatalf("yaml.Marshal() error = %v", err)
	}
	if bytes.Contains(yamlBytes, []byte("companion_record")) {
		t.Fatalf("YAML unexpectedly contains companion_record when nil:\n%s", yamlBytes)
	}

	jsonBytes, err := json.Marshal(original)
	if err != nil {
		t.Fatalf("json.Marshal() error = %v", err)
	}
	if bytes.Contains(jsonBytes, []byte("companion_record")) {
		t.Fatalf("JSON unexpectedly contains companion_record when nil:\n%s", jsonBytes)
	}

	var fromJSON Insight
	if err := json.Unmarshal(jsonBytes, &fromJSON); err != nil {
		t.Fatalf("json.Unmarshal() error = %v", err)
	}
	if !reflect.DeepEqual(&fromJSON, original) {
		t.Fatalf("JSON round-trip mismatch:\n got: %#v\nwant: %#v", &fromJSON, original)
	}

	projectRoot := t.TempDir()
	if err := original.Save(projectRoot); err != nil {
		t.Fatalf("Save() error = %v", err)
	}
	savedPath := filepath.Join(projectRoot, ".pollard", "insights", original.ID+".yaml")
	savedBytes, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatalf("ReadFile() error = %v", err)
	}
	if !bytes.Equal(savedBytes, yamlBytes) {
		t.Fatalf("saved YAML differs from marshaled bytes:\n got:\n%s\nwant:\n%s", savedBytes, yamlBytes)
	}

	loaded, err := Load(savedPath)
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if loaded.CompanionRef != nil {
		t.Fatalf("loaded.CompanionRef = %#v, want nil", loaded.CompanionRef)
	}
	if !reflect.DeepEqual(loaded, original) {
		t.Fatalf("YAML round-trip mismatch:\n got: %#v\nwant: %#v", loaded, original)
	}
}

func TestCompanionRecordValidV01AndV02Linking(t *testing.T) {
	tests := []struct {
		name               string
		relPath            string
		insightID          string
		recordJSON         string
		wantRef            CompanionRecordRef
		wantDecisionKeyInJ bool
	}{
		{
			name:      "pollard 0.1 pending and unknown",
			relPath:   "records/v01-pending.json",
			insightID: "INS-001",
			recordJSON: `{
				"schema_version": "pollard/0.1",
				"id": "rec-v01-001",
				"as_of": "2026-12-19T12:00:00Z",
				"owner": "research-lead",
				"visibility": "internal",
				"question": "Does caching reduce p95 latency?",
				"insight_ref": "INS-001",
				"sources": [],
				"claims": [],
				"recommendation": {"id": "r1", "summary": "Enable cache", "claim_ids": ["c1"]},
				"decision": null,
				"experiment": {"prediction": "p95 drops", "falsifier": "p95 unchanged"},
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantRef: CompanionRecordRef{
				RecordID:         "rec-v01-001",
				SchemaVersion:    CompanionSchemaV01,
				AsOf:             "2026-12-19T12:00:00Z",
				Path:             "records/v01-pending.json",
				Visibility:       "internal",
				DecisionStatus:   CompanionDecisionPending,
				DecisionRecorded: false,
				AdoptionStatus:   CompanionStatusUnknown,
				OutcomeStatus:    CompanionStatusUnknown,
			},
			wantDecisionKeyInJ: false,
		},
		{
			name:      "pollard 0.2 with structured receipts and v0.2 fields",
			relPath:   "./records/v02-receipts.json",
			insightID: "INS-002",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-v02-002",
				"as_of": "2026-12-19T18:00:00+00:00",
				"owner": "platform-steward",
				"visibility": "public",
				"question": "Should parser enforce bounded reads?",
				"brief_ref": "briefs/rec-v02-002.md",
				"sources_root": "snapshots",
				"insight_ref": "INS-002",
				"next_checks": [{"id": "nc-1", "description": "Run bench", "owner": "qa-lead", "cost": "low"}],
				"future_additive_field": {"note": "forward compatible"},
				"decision": {
					"receipt_id": "dec-001",
					"decided_at": "2026-12-19T13:00:00Z",
					"status": "approved",
					"authority": "architecture-review"
				},
				"adoption": {
					"status": "adopted",
					"receipt_id": "adp-001",
					"observed_at": "2026-12-19T14:00:00Z",
					"evidence_ref": "commit:1234abcd"
				},
				"outcome": {
					"status": "helped",
					"receipt_id": "out-001",
					"observed_at": "2026-12-19T17:30:00Z",
					"evidence_ref": "bench:mem-cap-20261219"
				}
			}`,
			wantRef: CompanionRecordRef{
				RecordID:         "rec-v02-002",
				SchemaVersion:    CompanionSchemaV02,
				AsOf:             "2026-12-19T18:00:00+00:00",
				Path:             "records/v02-receipts.json",
				Visibility:       "public",
				DecisionStatus:   "approved",
				DecisionRecorded: true,
				AdoptionStatus:   "adopted",
				OutcomeStatus:    "helped",
			},
			wantDecisionKeyInJ: true,
		},
		{
			name:      "pollard 0.2 with null insight_ref and explicit pending/UNKNOWN",
			relPath:   "records/v02-minimal.json",
			insightID: "INS-003",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-v02-003",
				"as_of": "2026-12-19T12:00:00Z",
				"visibility": "private",
				"insight_ref": null,
				"decision": null,
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantRef: CompanionRecordRef{
				RecordID:         "rec-v02-003",
				SchemaVersion:    CompanionSchemaV02,
				AsOf:             "2026-12-19T12:00:00Z",
				Path:             "records/v02-minimal.json",
				Visibility:       "private",
				DecisionStatus:   CompanionDecisionPending,
				DecisionRecorded: false,
				AdoptionStatus:   CompanionStatusUnknown,
				OutcomeStatus:    CompanionStatusUnknown,
			},
			wantDecisionKeyInJ: false,
		},
		{
			name:      "pollard 0.2 explicit decision receipt with status pending sets DecisionRecorded true",
			relPath:   "records/v02-decision-pending-receipt.json",
			insightID: "INS-003B",
			recordJSON: `{
				"schema_version": "pollard/0.2",
				"id": "rec-v02-003b",
				"as_of": "2026-12-19T16:00:00Z",
				"visibility": "public",
				"decision": {
					"receipt_id": "dec-pend-1",
					"decided_at": "2026-12-19T12:00:00Z",
					"status": "pending",
					"authority": "triage-lead"
				},
				"adoption": "UNKNOWN",
				"outcome": "UNKNOWN"
			}`,
			wantRef: CompanionRecordRef{
				RecordID:         "rec-v02-003b",
				SchemaVersion:    CompanionSchemaV02,
				AsOf:             "2026-12-19T16:00:00Z",
				Path:             "records/v02-decision-pending-receipt.json",
				Visibility:       "public",
				DecisionStatus:   CompanionDecisionPending,
				DecisionRecorded: true,
				AdoptionStatus:   CompanionStatusUnknown,
				OutcomeStatus:    CompanionStatusUnknown,
			},
			wantDecisionKeyInJ: true,
		},
		{
			name:      "pollard 0.1 rejected adoption with neutral outcome",
			relPath:   "records/v01-rejected-neutral.json",
			insightID: "INS-004",
			recordJSON: `{
				"schema_version": "pollard/0.1",
				"id": "rec-v01-004",
				"as_of": "2026-12-19T16:00:00Z",
				"visibility": "public",
				"decision": {
					"receipt_id": "dec-004",
					"decided_at": "2026-12-19T12:00:00Z",
					"status": "rejected",
					"authority": "triage-lead"
				},
				"adoption": {
					"status": "rejected",
					"receipt_id": "adp-004",
					"observed_at": "2026-12-19T13:00:00Z",
					"evidence_ref": "issue:synthetic-42"
				},
				"outcome": {
					"status": "neutral",
					"receipt_id": "out-004",
					"observed_at": "2026-12-19T15:00:00Z",
					"evidence_ref": "report:synthetic-42"
				}
			}`,
			wantRef: CompanionRecordRef{
				RecordID:         "rec-v01-004",
				SchemaVersion:    CompanionSchemaV01,
				AsOf:             "2026-12-19T16:00:00Z",
				Path:             "records/v01-rejected-neutral.json",
				Visibility:       "public",
				DecisionStatus:   "rejected",
				DecisionRecorded: true,
				AdoptionStatus:   "rejected",
				OutcomeStatus:    "neutral",
			},
			wantDecisionKeyInJ: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			projectRoot := t.TempDir()
			diskRel := strings.TrimPrefix(tt.relPath, "./")
			recordFull := filepath.Join(projectRoot, filepath.FromSlash(diskRel))
			writeTestFile(t, recordFull, []byte(tt.recordJSON))

			summary, err := LoadCompanionRecordSummary(projectRoot, tt.relPath)
			if err != nil {
				t.Fatalf("LoadCompanionRecordSummary() error = %v", err)
			}
			if !reflect.DeepEqual(*summary, tt.wantRef) {
				t.Fatalf("summary mismatch:\n got: %#v\nwant: %#v", *summary, tt.wantRef)
			}

			ins := &Insight{
				ID:       tt.insightID,
				Title:    "Synthetic insight " + tt.insightID,
				Category: CategoryCompetitive,
				Sources:  []Source{},
				Findings: []Finding{},
			}
			linked, err := LinkCompanionRecord(ins, projectRoot, tt.relPath)
			if err != nil {
				t.Fatalf("LinkCompanionRecord() error = %v", err)
			}
			if !reflect.DeepEqual(*linked, tt.wantRef) {
				t.Fatalf("linked ref mismatch:\n got: %#v\nwant: %#v", *linked, tt.wantRef)
			}
			if ins.CompanionRef == nil || !reflect.DeepEqual(*ins.CompanionRef, tt.wantRef) {
				t.Fatalf("insight.CompanionRef mismatch:\n got: %#v\nwant: %#v", ins.CompanionRef, tt.wantRef)
			}

			// Verify Save/Load round-trip preserves CompanionRef.
			if err := ins.Save(projectRoot); err != nil {
				t.Fatalf("Save() error = %v", err)
			}
			reloaded, err := Load(filepath.Join(projectRoot, ".pollard", "insights", ins.ID+".yaml"))
			if err != nil {
				t.Fatalf("Load() error = %v", err)
			}
			if !reflect.DeepEqual(reloaded, ins) {
				t.Fatalf("reloaded insight mismatch:\n got: %#v\nwant: %#v", reloaded, ins)
			}

			// Verify JSON round-trip preserves CompanionRef under companion_record.
			encodedJSON, err := json.Marshal(ins)
			if err != nil {
				t.Fatalf("json.Marshal() error = %v", err)
			}
			if !bytes.Contains(encodedJSON, []byte(`"companion_record"`)) {
				t.Fatalf("marshaled JSON missing companion_record key: %s", encodedJSON)
			}
			hasDecisionRecordedKey := bytes.Contains(encodedJSON, []byte(`"decision_recorded"`))
			if hasDecisionRecordedKey != tt.wantDecisionKeyInJ {
				t.Fatalf("JSON decision_recorded presence = %v, want %v (json=%s)", hasDecisionRecordedKey, tt.wantDecisionKeyInJ, encodedJSON)
			}
			var decodedFromJSON Insight
			if err := json.Unmarshal(encodedJSON, &decodedFromJSON); err != nil {
				t.Fatalf("json.Unmarshal() error = %v", err)
			}
			if !reflect.DeepEqual(&decodedFromJSON, ins) {
				t.Fatalf("JSON round-trip mismatch:\n got: %#v\nwant: %#v", &decodedFromJSON, ins)
			}

			// Verify companion file on disk was not modified (read-only invariant).
			afterBytes, err := os.ReadFile(recordFull)
			if err != nil {
				t.Fatalf("ReadFile() error = %v", err)
			}
			if string(afterBytes) != tt.recordJSON {
				t.Fatalf("companion JSON was mutated on disk")
			}
		})
	}
}

func TestVerifyCompanionRecordIsReadOnlyInMemory(t *testing.T) {
	projectRoot := t.TempDir()
	writeTestFile(t, filepath.Join(projectRoot, "records", "ro.json"), []byte(`{
		"schema_version": "pollard/0.2",
		"id": "rec-ro",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "public",
		"insight_ref": "INS-RO",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`))

	ins := &Insight{ID: "INS-RO", Title: "Read only check"}
	ref, err := VerifyCompanionRecord(ins, projectRoot, "records/ro.json")
	if err != nil {
		t.Fatalf("VerifyCompanionRecord() error = %v", err)
	}
	if ref.RecordID != "rec-ro" {
		t.Fatalf("RecordID = %q, want rec-ro", ref.RecordID)
	}
	if ins.CompanionRef != nil {
		t.Fatalf("VerifyCompanionRecord mutated ins.CompanionRef = %#v, want nil", ins.CompanionRef)
	}
}

func TestLinkCompanionRecordMismatchedInsightRefLeavesExistingRefUntouched(t *testing.T) {
	projectRoot := t.TempDir()
	recordPath := filepath.Join(projectRoot, "records", "mismatch.json")
	writeTestFile(t, recordPath, []byte(`{
		"schema_version": "pollard/0.2",
		"id": "rec-mismatch",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "public",
		"insight_ref": "INS-OTHER",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`))

	existing := &CompanionRecordRef{
		RecordID:       "rec-prev",
		SchemaVersion:  CompanionSchemaV01,
		AsOf:           "2026-12-19T11:00:00Z",
		Path:           "records/prev.json",
		Visibility:     "internal",
		DecisionStatus: CompanionDecisionPending,
		AdoptionStatus: CompanionStatusUnknown,
		OutcomeStatus:  CompanionStatusUnknown,
	}
	ins := &Insight{
		ID:           "INS-EXPECTED",
		Title:        "Expected insight",
		CompanionRef: existing,
	}

	got, err := LinkCompanionRecord(ins, projectRoot, "records/mismatch.json")
	if err == nil {
		t.Fatalf("LinkCompanionRecord() = %#v, want insight_ref mismatch error", got)
	}
	if !strings.Contains(err.Error(), "insight_ref") {
		t.Fatalf("error = %q, want mention of insight_ref", err.Error())
	}
	if ins.CompanionRef != existing {
		t.Fatalf("insight.CompanionRef was mutated on failed link")
	}
}

func TestLinkCompanionRecordInvalidInsightArg(t *testing.T) {
	projectRoot := t.TempDir()
	if _, err := LinkCompanionRecord(nil, projectRoot, "records/any.json"); err == nil {
		t.Fatal("LinkCompanionRecord(nil, ...) = nil error, want error")
	}
	for _, badID := range []string{"", " \u200b ", "INS-1\u009b", "INS-1\u202e"} {
		if _, err := LinkCompanionRecord(&Insight{ID: badID}, projectRoot, "records/any.json"); err == nil {
			t.Fatalf("LinkCompanionRecord(%q, ...) = nil error, want error", badID)
		}
	}
}

func TestLoadCompanionRecordSummaryFailClosedValidation(t *testing.T) {
	tests := []struct {
		name    string
		payload []byte
		wantErr string
	}{
		{
			name:    "unknown schema version",
			payload: []byte(`{"schema_version":"pollard/0.3","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "unsupported schema_version",
		},
		{
			name:    "missing schema version",
			payload: []byte(`{"id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "schema_version",
		},
		{
			name:    "case spoofed schema_version key",
			payload: []byte(`{"SCHEMA_VERSION":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "schema_version",
		},
		{
			name:    "missing as_of key rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "as_of: required field is missing",
		},
		{
			name:    "null as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":null,"visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "as_of",
		},
		{
			name:    "empty as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "as_of",
		},
		{
			name:    "missing decision key rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "decision: required field is missing",
		},
		{
			name:    "missing adoption key rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"outcome":"UNKNOWN"}`),
			wantErr: "adoption: required field is missing",
		},
		{
			name:    "missing outcome key rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN"}`),
			wantErr: "outcome: required field is missing",
		},
		{
			name:    "year 0000 as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"0000-01-01T00:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "timestamp year must be >= 0001",
		},
		{
			name:    "year 0000 decision.decided_at rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":{"receipt_id":"d1","status":"approved","authority":"lead","decided_at":"0000-01-01T00:00:00Z"},"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "timestamp year must be >= 0001",
		},
		{
			name:    "year 0000 adoption.observed_at rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"0000-06-01T00:00:00Z","evidence_ref":"ev:1"},"outcome":"UNKNOWN"}`),
			wantErr: "timestamp year must be >= 0001",
		},
		{
			name:    "invalid record id",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"../bad","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "invalid id",
		},
		{
			name:    "invalid visibility",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"secret","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "invalid visibility",
		},
		{
			name:    "zero width insight_ref rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"insight_ref\":\"\u200b\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "insight_ref",
		},
		{
			name:    "non-string insight_ref rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","insight_ref":42,"decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "insight_ref",
		},
		{
			name:    "malformed json truncated",
			payload: []byte(`{"schema_version":"pollard/0.2",`),
			wantErr: "malformed JSON",
		},
		{
			name:    "top level array rejected",
			payload: []byte(`[]`),
			wantErr: "must be an object",
		},
		{
			name:    "top level null rejected",
			payload: []byte(`null`),
			wantErr: "must be an object",
		},
		{
			name:    "trailing json data rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN"}{"extra":1}`),
			wantErr: "trailing data",
		},
		{
			name:    "duplicate top level key rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN","outcome":"helped"}`),
			wantErr: "duplicate object key",
		},
		{
			name:    "duplicate nested key in receipt rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","status":"rejected","receipt_id":"a1","observed_at":"2026-12-19T12:00:00Z","evidence_ref":"ev:1"},"outcome":"UNKNOWN"}`),
			wantErr: "duplicate object key",
		},
		{
			name:    "invalid utf8 rejected",
			payload: []byte{0x7b, 0xff, 0x7d},
			wantErr: "invalid UTF-8",
		},
		{
			name:    "bare string decision rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":"approved","adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "decision:",
		},
		{
			name:    "bare pending string decision rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":"pending","adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "decision:",
		},
		{
			name:    "incomplete decision receipt rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":{"receipt_id":"d1","status":"approved","decided_at":"2026-12-19T12:00:00Z"},"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "decision.authority",
		},
		{
			name:    "decision status with newline control char rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":{"receipt_id":"d1","status":"approved\nOutcome: helped","authority":"lead","decided_at":"2026-12-19T12:00:00Z"},"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "control or format characters",
		},
		{
			name:    "U+009B C1 control char in decision status rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":{\"receipt_id\":\"d1\",\"status\":\"approved\u009b[31m\",\"authority\":\"lead\",\"decided_at\":\"2026-12-19T12:00:00Z\"},\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E bidi override in decision status rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":{\"receipt_id\":\"d1\",\"status\":\"approved\u202erejected\",\"authority\":\"lead\",\"decided_at\":\"2026-12-19T12:00:00Z\"},\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+009B in record_id rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\u009b\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E in record_id rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\u202e\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+009B in visibility rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\u009b\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E in visibility rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\u202e\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+009B in insight_ref rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"insight_ref\":\"INS-1\u009b\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E in insight_ref rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"insight_ref\":\"INS-1\u202e\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+009B in adoption status rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":\"UNKNOWN\u009b\",\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E in outcome status rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":\"UNKNOWN\",\"outcome\":\"UNKNOWN\u202e\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "U+202E in adoption evidence_ref rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":{\"status\":\"adopted\",\"receipt_id\":\"a1\",\"observed_at\":\"2026-12-19T12:00:00Z\",\"evidence_ref\":\"ev:\u202e1\"},\"outcome\":\"UNKNOWN\"}"),
			wantErr: "control or format characters",
		},
		{
			name:    "bare string adoption without receipt rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"adopted","outcome":"UNKNOWN"}`),
			wantErr: "adoption:",
		},
		{
			name:    "null adoption rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":null,"outcome":"UNKNOWN"}`),
			wantErr: "adoption:",
		},
		{
			name:    "bare string outcome helped without receipt rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"helped"}`),
			wantErr: "outcome:",
		},
		{
			name:    "lowercase unknown outcome rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"unknown"}`),
			wantErr: "outcome:",
		},
		{
			name:    "null outcome rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":null}`),
			wantErr: "outcome:",
		},
		{
			name:    "incomplete adoption receipt missing evidence_ref rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"2026-12-19T12:00:00Z"},"outcome":"UNKNOWN"}`),
			wantErr: "adoption.evidence_ref",
		},
		{
			name:    "zero width evidence_ref in adoption receipt rejected",
			payload: []byte("{\"schema_version\":\"pollard/0.2\",\"id\":\"rec-1\",\"as_of\":\"2026-12-19T12:00:00Z\",\"visibility\":\"public\",\"decision\":null,\"adoption\":{\"status\":\"adopted\",\"receipt_id\":\"a1\",\"observed_at\":\"2026-12-19T12:00:00Z\",\"evidence_ref\":\"\u200b\"},\"outcome\":\"UNKNOWN\"}"),
			wantErr: "adoption.evidence_ref",
		},
		{
			name:    "unsupported outcome receipt status rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T14:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"2026-12-19T12:00:00Z","evidence_ref":"ev:1"},"outcome":{"status":"great","receipt_id":"o1","observed_at":"2026-12-19T13:00:00Z","evidence_ref":"ev:2"}}`),
			wantErr: "outcome.status",
		},
		{
			name:    "outcome without adoption rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T14:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":{"status":"helped","receipt_id":"o1","observed_at":"2026-12-19T13:00:00Z","evidence_ref":"ev:2"}}`),
			wantErr: "outcome cannot leave",
		},
		{
			name:    "helped outcome with rejected adoption rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T14:00:00Z","visibility":"public","decision":null,"adoption":{"status":"rejected","receipt_id":"a1","observed_at":"2026-12-19T12:00:00Z","evidence_ref":"ev:1"},"outcome":{"status":"helped","receipt_id":"o1","observed_at":"2026-12-19T13:00:00Z","evidence_ref":"ev:2"}}`),
			wantErr: `cannot claim "helped"`,
		},
		{
			name:    "outcome observed_at predating adoption observed_at rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T15:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"2026-12-19T14:00:00Z","evidence_ref":"ev:1"},"outcome":{"status":"helped","receipt_id":"o1","observed_at":"2026-12-19T13:00:00Z","evidence_ref":"ev:2"}}`),
			wantErr: "cannot predate",
		},
		{
			name:    "non-UTC timestamp rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T15:00:00Z","visibility":"public","decision":{"receipt_id":"d1","status":"approved","authority":"lead","decided_at":"2026-12-19T12:00:00+02:00"},"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "strict RFC 3339 UTC",
		},
		{
			name:    "decision receipt postdating as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":{"receipt_id":"d1","status":"approved","authority":"lead","decided_at":"2026-12-19T12:00:01Z"},"adoption":"UNKNOWN","outcome":"UNKNOWN"}`),
			wantErr: "decision.decided_at cannot postdate as_of",
		},
		{
			name:    "adoption receipt postdating as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"2026-12-19T12:00:01Z","evidence_ref":"ev:1"},"outcome":"UNKNOWN"}`),
			wantErr: "adoption.observed_at cannot postdate as_of",
		},
		{
			name:    "outcome receipt postdating as_of rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":{"status":"adopted","receipt_id":"a1","observed_at":"2026-12-19T11:00:00Z","evidence_ref":"ev:1"},"outcome":{"status":"helped","receipt_id":"o1","observed_at":"2026-12-19T12:00:01Z","evidence_ref":"ev:2"}}`),
			wantErr: "outcome.observed_at cannot postdate as_of",
		},
		{
			name:    "excessive json nesting depth rejected",
			payload: []byte(`{"schema_version":"pollard/0.2","id":"rec-1","as_of":"2026-12-19T12:00:00Z","visibility":"public","decision":null,"adoption":"UNKNOWN","outcome":"UNKNOWN","deep":` + strings.Repeat("[", 140) + strings.Repeat("]", 140) + `}`),
			wantErr: "nesting depth",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			projectRoot := t.TempDir()
			writeTestFile(t, filepath.Join(projectRoot, "records", "case.json"), tt.payload)

			_, err := LoadCompanionRecordSummary(projectRoot, "records/case.json")
			if err == nil {
				t.Fatalf("LoadCompanionRecordSummary() = nil error, want substring %q", tt.wantErr)
			}
			if !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tt.wantErr)
			}
		})
	}
}

func TestLoadCompanionRecordSummaryPathConfinementAndSizeCap(t *testing.T) {
	outerDir := t.TempDir()
	projectRoot := filepath.Join(outerDir, "project")
	if err := os.MkdirAll(filepath.Join(projectRoot, "records", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}

	validJSON := []byte(`{
		"schema_version": "pollard/0.2",
		"id": "rec-confined",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "public",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`)

	outsideFile := filepath.Join(outerDir, "outside.json")
	writeTestFile(t, outsideFile, validJSON)

	insideFile := filepath.Join(projectRoot, "records", "inside.json")
	writeTestFile(t, insideFile, validJSON)

	// Escaping file symlink inside projectRoot -> outside.json
	fileEscapeLink := filepath.Join(projectRoot, "records", "escape-file.json")
	if err := os.Symlink(outsideFile, fileEscapeLink); err != nil {
		t.Fatalf("Symlink(file escape): %v", err)
	}

	// Escaping directory symlink inside projectRoot -> outerDir
	dirEscapeLink := filepath.Join(projectRoot, "records", "escape-dir")
	if err := os.Symlink(outerDir, dirEscapeLink); err != nil {
		t.Fatalf("Symlink(dir escape): %v", err)
	}

	// In-root symlink inside projectRoot -> records/inside.json (allowed)
	inRootLink := filepath.Join(projectRoot, "records", "nested", "alias.json")
	if err := os.Symlink(filepath.Join("..", "inside.json"), inRootLink); err != nil {
		t.Fatalf("Symlink(in-root): %v", err)
	}

	// Verify in-root symlink works cleanly.
	ref, err := LoadCompanionRecordSummary(projectRoot, "records/nested/alias.json")
	if err != nil {
		t.Fatalf("LoadCompanionRecordSummary(in-root symlink) error = %v", err)
	}
	if ref.RecordID != "rec-confined" {
		t.Fatalf("RecordID = %q, want rec-confined", ref.RecordID)
	}

	badPaths := []struct {
		name    string
		relPath string
	}{
		{name: "empty path", relPath: ""},
		{name: "dot path", relPath: "."},
		{name: "directory trailing slash", relPath: "records/"},
		{name: "directory path", relPath: "records"},
		{name: "parent traversal escape", relPath: "../outside.json"},
		{name: "nested parent traversal", relPath: "records/nested/../../../outside.json"},
		{name: "internal dotdot segment", relPath: "records/../records/inside.json"},
		{name: "backslash path", relPath: `records\inside.json`},
		{name: "external file URI", relPath: "file:///etc/hosts"},
		{name: "absolute path outside", relPath: outsideFile},
		{name: "absolute path inside", relPath: insideFile},
		{name: "nul byte in path", relPath: "records/inside.json\x00"},
		{name: "U+009B C1 control in path", relPath: "records/in\u009bside.json"},
		{name: "U+202E bidi override in path", relPath: "records/in\u202eside.json"},
		{name: "file symlink escape", relPath: "records/escape-file.json"},
		{name: "directory symlink escape", relPath: "records/escape-dir/outside.json"},
	}

	for _, tc := range badPaths {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := LoadCompanionRecordSummary(projectRoot, tc.relPath); err == nil {
				t.Fatalf("LoadCompanionRecordSummary(%q) = nil error, want confinement rejection", tc.relPath)
			}
		})
	}

	t.Run("control or bidi chars in projectRoot rejected", func(t *testing.T) {
		for _, badRoot := range []string{projectRoot + "\u009b", projectRoot + "\u202e"} {
			if _, err := LoadCompanionRecordSummary(badRoot, "records/inside.json"); err == nil {
				t.Fatalf("LoadCompanionRecordSummary(%q, ...) = nil error, want rejection", badRoot)
			}
		}
	})

	t.Run("oversized companion file rejected", func(t *testing.T) {
		bigPath := filepath.Join(projectRoot, "records", "oversized.json")
		f, err := os.OpenFile(bigPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			t.Fatalf("OpenFile(): %v", err)
		}
		if err := f.Truncate(MaxCompanionRecordBytes + 1); err != nil {
			_ = f.Close()
			t.Fatalf("Truncate(): %v", err)
		}
		if err := f.Close(); err != nil {
			t.Fatalf("Close(): %v", err)
		}

		_, err = LoadCompanionRecordSummary(projectRoot, "records/oversized.json")
		if err == nil {
			t.Fatal("LoadCompanionRecordSummary(oversized) = nil error, want size-cap error")
		}
		if !strings.Contains(err.Error(), "exceeds maximum") {
			t.Fatalf("error = %q, want size-cap message", err.Error())
		}
	})
}

func TestCompareCompanionRecordRefAndExplicitConflict(t *testing.T) {
	base := &CompanionRecordRef{
		RecordID:         "rec-1",
		SchemaVersion:    CompanionSchemaV02,
		AsOf:             "2026-12-19T12:00:00Z",
		Path:             "records/rec-1.json",
		Visibility:       "internal",
		DecisionStatus:   "approved",
		DecisionRecorded: true,
		AdoptionStatus:   "adopted",
		OutcomeStatus:    "helped",
	}

	if got := CompareCompanionRecordRef(base, base); len(got) != 0 {
		t.Fatalf("CompareCompanionRecordRef(identical) = %#v, want empty", got)
	}

	allChanged := &CompanionRecordRef{
		RecordID:         "rec-2",
		SchemaVersion:    CompanionSchemaV01,
		AsOf:             "2026-12-19T13:00:00Z",
		Path:             "records/rec-2.json",
		Visibility:       "public",
		DecisionStatus:   CompanionDecisionPending,
		DecisionRecorded: false,
		AdoptionStatus:   CompanionStatusUnknown,
		OutcomeStatus:    CompanionStatusUnknown,
	}
	mismatches := CompareCompanionRecordRef(base, allChanged)
	wantFields := []string{
		"path",
		"schema_version",
		"record_id",
		"as_of",
		"visibility",
		"decision_status",
		"decision_recorded",
		"adoption_status",
		"outcome_status",
	}
	if len(mismatches) != len(wantFields) {
		t.Fatalf("mismatch count = %d (%#v), want %d", len(mismatches), mismatches, len(wantFields))
	}
	for i, wf := range wantFields {
		if mismatches[i].Field != wf {
			t.Fatalf("mismatches[%d].Field = %q, want %q", i, mismatches[i].Field, wf)
		}
	}

	// Equivalent relative stored paths normalize cleanly with zero drift.
	for _, equivPath := range []string{"./records/rec-1.json", "./records/./rec-1.json", "records//rec-1.json"} {
		equiv := *base
		equiv.Path = equivPath
		if got := CompareCompanionRecordRef(&equiv, base); len(got) != 0 {
			t.Fatalf("CompareCompanionRecordRef(path=%q) = %#v, want empty", equivPath, got)
		}
	}

	rootLoaded := *base
	rootLoaded.Path = "r.json"
	rootStored := rootLoaded
	rootStored.Path = "./r.json"
	if got := CompareCompanionRecordRef(&rootStored, &rootLoaded); len(got) != 0 {
		t.Fatalf("CompareCompanionRecordRef(./r.json vs r.json) = %#v, want empty", got)
	}

	// Invalid or escaping stored paths fail closed as path mismatches even if equal raw.
	for _, badPath := range []string{
		"../r.json",
		"records/../r.json",
		"/abs/r.json",
		`records\rec-1.json`,
		"records/rec\u202e.json",
		"",
	} {
		badStored := rootLoaded
		badStored.Path = badPath
		got := CompareCompanionRecordRef(&badStored, &rootLoaded)
		if len(got) != 1 || got[0].Field != "path" {
			t.Fatalf("CompareCompanionRecordRef(bad stored path %q) = %#v, want path mismatch", badPath, got)
		}
		badBoth := badStored
		gotBoth := CompareCompanionRecordRef(&badStored, &badBoth)
		if len(gotBoth) != 1 || gotBoth[0].Field != "path" {
			t.Fatalf("CompareCompanionRecordRef(bad both %q) = %#v, want fail-closed path mismatch", badPath, gotBoth)
		}
	}

	// Normalized path equality with matching record_id has no explicit conflict.
	nonCanonPath := *base
	nonCanonPath.Path = "./records/rec-1.json"
	if got := CheckExplicitCompanionConflict(&nonCanonPath, base); len(got) != 0 {
		t.Fatalf("CheckExplicitCompanionConflict(normalized equal) = %#v, want empty", got)
	}

	// Empty stored record_id conflicts fail-closed.
	emptyID := *base
	emptyID.RecordID = ""
	conflicts := CheckExplicitCompanionConflict(&emptyID, base)
	if len(conflicts) != 1 || conflicts[0].Field != "record_id" {
		t.Fatalf("CheckExplicitCompanionConflict(empty record_id) = %#v, want record_id conflict", conflicts)
	}

	// Both mismatched record_id and mismatched path reported together.
	bothDiff := *base
	bothDiff.RecordID = "rec-other"
	bothDiff.Path = "records/other.json"
	conflicts = CheckExplicitCompanionConflict(&bothDiff, base)
	if len(conflicts) != 2 || conflicts[0].Field != "record_id" || conflicts[1].Field != "path" {
		t.Fatalf("CheckExplicitCompanionConflict(both diff) = %#v, want [record_id, path]", conflicts)
	}
}

func TestLoadInsightConfinedSubdirectoriesAndSafety(t *testing.T) {
	outer := t.TempDir()
	projectRoot := filepath.Join(outer, "project")
	insightsDir := filepath.Join(projectRoot, ".pollard", "insights")

	// Flat native insight
	flat := &Insight{ID: "INS-FLAT", Title: "Flat insight", Category: CategoryUser}
	if err := flat.Save(projectRoot); err != nil {
		t.Fatal(err)
	}

	// Category subdirectory native insight
	subNativeYAML := "id: INS-SUB\ntitle: Competitive subdir insight\ncategory: competitive\n"
	writeTestFile(t, filepath.Join(insightsDir, "competitive", "INS-SUB.yaml"), []byte(subNativeYAML))

	// Watch-format insight in category subdirectory
	watchYAML := "competitor: Rival Inc\ncollected_at: 2026-12-19T10:00:00Z\nchangelog_url: https://example.invalid/changelog\nchanges:\n  - title: Big change\n    relevance: high\n    threat_level: high\n"
	writeTestFile(t, filepath.Join(insightsDir, "competitive", "rival.yaml"), []byte(watchYAML))

	gotFlat, relFlat, err := LoadInsightConfined(projectRoot, "INS-FLAT")
	if err != nil {
		t.Fatalf("LoadInsightConfined(INS-FLAT) error = %v", err)
	}
	if gotFlat.ID != "INS-FLAT" || relFlat != ".pollard/insights/INS-FLAT.yaml" {
		t.Fatalf("got (%q, %q), want (INS-FLAT, .pollard/insights/INS-FLAT.yaml)", gotFlat.ID, relFlat)
	}

	gotSub, relSub, err := LoadInsightConfined(projectRoot, "INS-SUB")
	if err != nil {
		t.Fatalf("LoadInsightConfined(INS-SUB) error = %v", err)
	}
	if gotSub.ID != "INS-SUB" || relSub != ".pollard/insights/competitive/INS-SUB.yaml" {
		t.Fatalf("got (%q, %q), want (INS-SUB, .pollard/insights/competitive/INS-SUB.yaml)", gotSub.ID, relSub)
	}

	gotWatch, relWatch, err := LoadInsightConfined(projectRoot, "rival")
	if err != nil {
		t.Fatalf("LoadInsightConfined(rival) error = %v", err)
	}
	if gotWatch.ID != "rival" || relWatch != ".pollard/insights/competitive/rival.yaml" {
		t.Fatalf("got (%q, %q), want (rival, .pollard/insights/competitive/rival.yaml)", gotWatch.ID, relWatch)
	}

	t.Run("ambiguous across two category subdirs rejected", func(t *testing.T) {
		writeTestFile(t, filepath.Join(insightsDir, "competitive", "INS-DUP.yaml"), []byte("id: INS-DUP\ntitle: One\n"))
		writeTestFile(t, filepath.Join(insightsDir, "trends", "INS-DUP.yaml"), []byte("id: INS-DUP\ntitle: Two\n"))
		_, _, err := LoadInsightConfined(projectRoot, "INS-DUP")
		if err == nil || !strings.Contains(err.Error(), "ambiguous") {
			t.Fatalf("error = %v, want ambiguous insight ID error", err)
		}
	})

	t.Run("ambiguous across root and category subdir rejected", func(t *testing.T) {
		writeTestFile(t, filepath.Join(insightsDir, "INS-DUPROOT.yaml"), []byte("id: INS-DUPROOT\ntitle: Root\n"))
		writeTestFile(t, filepath.Join(insightsDir, "user", "INS-DUPROOT.yaml"), []byte("id: INS-DUPROOT\ntitle: Sub\n"))
		_, _, err := LoadInsightConfined(projectRoot, "INS-DUPROOT")
		if err == nil || !strings.Contains(err.Error(), "ambiguous") {
			t.Fatalf("error = %v, want ambiguous insight ID error", err)
		}
	})

	t.Run("symlinked category subdir not traversed", func(t *testing.T) {
		outsideCat := filepath.Join(outer, "outside-cat")
		writeTestFile(t, filepath.Join(outsideCat, "INS-OUTCAT.yaml"), []byte("id: INS-OUTCAT\ntitle: Outside\n"))
		if err := os.Symlink(outsideCat, filepath.Join(insightsDir, "escape-cat")); err != nil {
			t.Fatal(err)
		}
		if _, _, err := LoadInsightConfined(projectRoot, "INS-OUTCAT"); err == nil {
			t.Fatal("expected error for insight inside symlinked category subdir")
		}
	})

	t.Run("symlinked insight file in category subdir rejected", func(t *testing.T) {
		outsideFile := filepath.Join(outer, "outside-ins.yaml")
		writeTestFile(t, outsideFile, []byte("id: INS-SYMSUB\ntitle: Symlinked\n"))
		if err := os.Symlink(outsideFile, filepath.Join(insightsDir, "competitive", "INS-SYMSUB.yaml")); err != nil {
			t.Fatal(err)
		}
		_, _, err := LoadInsightConfined(projectRoot, "INS-SYMSUB")
		if err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("error = %v, want symlink rejection", err)
		}
	})

	t.Run("U+009B and U+202E in insight ID rejected", func(t *testing.T) {
		for _, bad := range []string{"INS\u009b1", "INS\u202e1"} {
			if _, _, err := LoadInsightConfined(projectRoot, bad); err == nil {
				t.Fatalf("LoadInsightConfined(%q) = nil error, want rejection", bad)
			}
		}
	})

	t.Run("category subdir with U+009B or U+202E rejected without raw Cc/Cf bytes", func(t *testing.T) {
		for _, badDir := range []string{"cat\u009bdir", "cat\u202edir", "cat\u200bdir", "cat\u2066dir", "cat\ufeffdir"} {
			root := t.TempDir()
			writeTestFile(
				t,
				filepath.Join(root, ".pollard", "insights", badDir, "INS-BADCAT.yaml"),
				[]byte("id: INS-BADCAT\ntitle: Bad category dir\n"),
			)
			_, _, err := LoadInsightConfined(root, "INS-BADCAT")
			if err == nil {
				t.Fatalf("LoadInsightConfined(dir=%q) = nil error, want rejection", badDir)
			}
			if !strings.Contains(err.Error(), "control or format characters") {
				t.Fatalf("error = %q, want control/format rejection", err.Error())
			}
			for _, r := range err.Error() {
				if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
					t.Fatalf("error string leaked raw Cc/Cf rune U+%04X: %q", r, err.Error())
				}
			}
		}
	})
}

func TestWatchFormatInsightsPreserveCompanionRef(t *testing.T) {
	recordJSON := `{
		"schema_version": "pollard/0.2",
		"id": "rec-watch-001",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": {
			"receipt_id": "dec-w1",
			"decided_at": "2026-12-19T12:00:00Z",
			"status": "approved",
			"authority": "review-board"
		},
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	otherRecordJSON := `{
		"schema_version": "pollard/0.2",
		"id": "rec-watch-other",
		"as_of": "2026-12-19T15:00:00Z",
		"visibility": "public",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`

	wantRef := &CompanionRecordRef{
		RecordID:         "rec-watch-001",
		SchemaVersion:    CompanionSchemaV02,
		AsOf:             "2026-12-19T15:00:00Z",
		Path:             "records/watch.json",
		Visibility:       "public",
		DecisionStatus:   "approved",
		DecisionRecorded: true,
		AdoptionStatus:   CompanionStatusUnknown,
		OutcomeStatus:    CompanionStatusUnknown,
	}

	companionYAMLBlock := `companion_record:
  record_id: rec-watch-001
  schema_version: pollard/0.2
  as_of: 2026-12-19T15:00:00Z
  path: ./records/watch.json
  visibility: public
  decision_status: approved
  decision_recorded: true
  adoption_status: UNKNOWN
  outcome_status: UNKNOWN
`

	cases := []struct {
		name     string
		subdir   string
		id       string
		wantCat  Category
		baseYAML string
	}{
		{
			name:    "competitor watch format",
			subdir:  "competitive",
			id:      "rival-watch",
			wantCat: CategoryCompetitive,
			baseYAML: `competitor: Rival Corp
collected_at: 2026-12-19T10:00:00Z
changelog_url: https://example.invalid/changelog
changes:
  - title: Bounded parser release
    relevance: high
    threat_level: medium
`,
		},
		{
			name:    "trends watch format",
			subdir:  "trends",
			id:      "hn-2026-12-19",
			wantCat: CategoryTrends,
			baseYAML: `collected_at: 2026-12-19T10:00:00Z
trends:
  - title: Deterministic verification gains traction
    source: hackernews
    url: https://example.invalid/hn/123
    points: 200
    comments: 40
    relevance: high
    signal: High engineering interest
    created_at: 2026-12-19T09:00:00Z
`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			projectRoot := t.TempDir()
			yamlPath := filepath.Join(projectRoot, ".pollard", "insights", tc.subdir, tc.id+".yaml")
			writeTestFile(t, yamlPath, []byte(tc.baseYAML+companionYAMLBlock))
			writeTestFile(t, filepath.Join(projectRoot, "records", "watch.json"), []byte(recordJSON))
			writeTestFile(t, filepath.Join(projectRoot, "records", "other.json"), []byte(otherRecordJSON))

			loadedDirect, err := Load(yamlPath)
			if err != nil {
				t.Fatalf("Load() error = %v", err)
			}
			loadedConfined, relPath, err := LoadInsightConfined(projectRoot, tc.id)
			if err != nil {
				t.Fatalf("LoadInsightConfined() error = %v", err)
			}
			if relPath != ".pollard/insights/"+tc.subdir+"/"+tc.id+".yaml" {
				t.Fatalf("relPath = %q", relPath)
			}

			for label, ins := range map[string]*Insight{"Load": loadedDirect, "LoadInsightConfined": loadedConfined} {
				if ins.ID != tc.id || ins.Category != tc.wantCat {
					t.Fatalf("%s: got (ID=%q, Cat=%q), want (%q, %q)", label, ins.ID, ins.Category, tc.id, tc.wantCat)
				}
				if ins.CompanionRef == nil {
					t.Fatalf("%s: CompanionRef = nil, want preserved companion_record", label)
				}
				if ins.CompanionRef.RecordID != wantRef.RecordID || !ins.CompanionRef.DecisionRecorded {
					t.Fatalf("%s: CompanionRef = %#v, want RecordID=%q DecisionRecorded=true", label, ins.CompanionRef, wantRef.RecordID)
				}
			}

			// (a) Valid stored-pointer recheck (with equivalent "./records/watch.json") passes cleanly.
			verified, err := VerifyCompanionRecord(loadedConfined, projectRoot, loadedConfined.CompanionRef.Path)
			if err != nil {
				t.Fatalf("VerifyCompanionRecord(stored) error = %v", err)
			}
			if !reflect.DeepEqual(verified, wantRef) {
				t.Fatalf("verified = %#v, want %#v", verified, wantRef)
			}
			if mismatches := CompareCompanionRecordRef(loadedConfined.CompanionRef, verified); len(mismatches) != 0 {
				t.Fatalf("CompareCompanionRecordRef(valid) = %#v, want empty", mismatches)
			}

			// (b) Stored-pointer drift fails closed.
			drifted := *loadedConfined.CompanionRef
			drifted.DecisionStatus = CompanionDecisionPending
			if mismatches := CompareCompanionRecordRef(&drifted, verified); len(mismatches) != 1 || mismatches[0].Field != "decision_status" {
				t.Fatalf("CompareCompanionRecordRef(drifted) = %#v, want decision_status mismatch", mismatches)
			}

			// (c) Explicit conflicting record fails closed.
			otherVerified, err := VerifyCompanionRecord(loadedConfined, projectRoot, "records/other.json")
			if err != nil {
				t.Fatalf("VerifyCompanionRecord(other) error = %v", err)
			}
			conflicts := CheckExplicitCompanionConflict(loadedConfined.CompanionRef, otherVerified)
			if len(conflicts) != 2 || conflicts[0].Field != "record_id" || conflicts[1].Field != "path" {
				t.Fatalf("CheckExplicitCompanionConflict(other) = %#v, want [record_id, path]", conflicts)
			}

			// Without companion_record, CompanionRef remains nil.
			noCompPath := filepath.Join(projectRoot, ".pollard", "insights", tc.subdir, tc.id+"-plain.yaml")
			writeTestFile(t, noCompPath, []byte(tc.baseYAML))
			plainDirect, err := Load(noCompPath)
			if err != nil {
				t.Fatalf("Load(plain) error = %v", err)
			}
			if plainDirect.CompanionRef != nil {
				t.Fatalf("plain watch insight CompanionRef = %#v, want nil", plainDirect.CompanionRef)
			}
		})
	}
}

func assertValidUTF8AndNoRaw0x9B(t *testing.T, label, s string) {
	t.Helper()
	if !utf8.ValidString(s) {
		t.Fatalf("%s contains invalid UTF-8 bytes: %q", label, s)
	}
	if bytes.Contains([]byte(s), []byte{0x9b}) {
		t.Fatalf("%s leaked raw 0x9B byte: %q", label, s)
	}
	for i, r := range s {
		if r == '\n' {
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			t.Fatalf("%s leaked raw Cc/Cf rune U+%04X at offset %d: %q", label, r, i, s)
		}
	}
}

func TestO1InvalidUTF8RejectedFailClosed(t *testing.T) {
	validRecordJSON := `{
		"schema_version": "pollard/0.2",
		"id": "rec-o1-valid",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "public",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`
	watchYAML := `competitor: Hostile Watch
collected_at: 2026-12-19T10:00:00Z
changelog_url: https://example.invalid/changelog
changes:
  - title: Exploit check
    relevance: high
    threat_level: high
`

	t.Run("direct helpers reject invalid UTF-8 byte 0x9B", func(t *testing.T) {
		for _, bad := range []string{"i\x9b31m", "r\x9b.json", "q\x9b.json", "b\x9bad", "\xff"} {
			if !hasControlOrFormatChar(bad) {
				t.Fatalf("hasControlOrFormatChar(%q) = false, want true", bad)
			}
			err := ValidateInsightID(bad)
			if err == nil {
				t.Fatalf("ValidateInsightID(%q) = nil, want error", bad)
			}
			assertValidUTF8AndNoRaw0x9B(t, "ValidateInsightID error", err.Error())
		}
	})

	t.Run("exploit 1: watch-format insight file named with invalid UTF-8 i\\x9b31m.yaml", func(t *testing.T) {
		for _, subdir := range []string{"", "competitive"} {
			root := t.TempDir()
			insPath := filepath.Join(root, ".pollard", "insights", subdir, "i\x9b31m.yaml")
			writeTestFile(t, insPath, []byte(watchYAML))
			writeTestFile(t, filepath.Join(root, "records", "ok.json"), []byte(validRecordJSON))

			_, _, err := LoadInsightConfined(root, "i\x9b31m")
			if err == nil {
				t.Fatalf("LoadInsightConfined(i\\x9b31m, subdir=%q) = nil, want error", subdir)
			}
			assertValidUTF8AndNoRaw0x9B(t, "LoadInsightConfined error", err.Error())

			report, scanErr := ScanCompanionStatuses(root)
			if scanErr != nil {
				t.Fatalf("ScanCompanionStatuses(subdir=%q) unexpected fatal error = %v", subdir, scanErr)
			}
			if report.ErrorCount != 1 || report.TotalInsights != 0 || len(report.Entries) != 1 {
				t.Fatalf("unexpected scan report for i\\x9b31m.yaml (subdir=%q): %#v", subdir, report)
			}
			e := report.Entries[0]
			if e.State != CompanionStateError || e.InsightID != "" {
				t.Fatalf("expected error entry with empty InsightID, got %#v", e)
			}
			assertValidUTF8AndNoRaw0x9B(t, "entry.InsightPath", e.InsightPath)
			assertValidUTF8AndNoRaw0x9B(t, "entry.Error", e.Error)
		}
	})

	t.Run("exploit 2: record path containing invalid UTF-8 r\\x9b.json and missing q\\x9b.json", func(t *testing.T) {
		root := t.TempDir()
		writeTestFile(t, filepath.Join(root, "r\x9b.json"), []byte(validRecordJSON))
		ins := &Insight{ID: "INS-O1-REC", Title: "Record path test"}
		if err := ins.Save(root); err != nil {
			t.Fatal(err)
		}

		for _, badPath := range []string{"r\x9b.json", "q\x9b.json"} {
			if _, err := LoadCompanionRecordSummary(root, badPath); err == nil {
				t.Fatalf("LoadCompanionRecordSummary(%q) = nil, want error", badPath)
			} else {
				assertValidUTF8AndNoRaw0x9B(t, "LoadCompanionRecordSummary error", err.Error())
			}

			if _, err := VerifyCompanionRecord(ins, root, badPath); err == nil {
				t.Fatalf("VerifyCompanionRecord(%q) = nil, want error", badPath)
			} else {
				assertValidUTF8AndNoRaw0x9B(t, "VerifyCompanionRecord error", err.Error())
			}

			// Stored pointer containing raw 0x9B via YAML !!binary fails closed in ScanCompanionStatuses.
			storedRoot := t.TempDir()
			var b64 string
			if badPath == "r\x9b.json" {
				b64 = "cpubLmpzb24=" // base64("r\x9b.json")
				writeTestFile(t, filepath.Join(storedRoot, "r\x9b.json"), []byte(validRecordJSON))
			} else {
				b64 = "cZubLmpzb24=" // base64("q\x9b.json")
			}
			yamlPayload := "id: INS-O1-BIN\ntitle: Binary stored path\ncompanion_record:\n  record_id: rec-o1-valid\n  schema_version: pollard/0.2\n  as_of: 2026-12-19T12:00:00Z\n  path: !!binary " + b64 + "\n  visibility: public\n  decision_status: pending\n  adoption_status: UNKNOWN\n  outcome_status: UNKNOWN\n"
			writeTestFile(t, filepath.Join(storedRoot, ".pollard", "insights", "INS-O1-BIN.yaml"), []byte(yamlPayload))

			report, scanErr := ScanCompanionStatuses(storedRoot)
			if scanErr != nil {
				t.Fatalf("ScanCompanionStatuses(%q) fatal error = %v", badPath, scanErr)
			}
			if report.LinkedInsights != 1 || report.ErrorCount != 1 || len(report.Entries) != 1 {
				t.Fatalf("unexpected report for stored %q: %#v", badPath, report)
			}
			e := report.Entries[0]
			if e.State != CompanionStateError || !e.Linked {
				t.Fatalf("expected linked error entry for %q, got %#v", badPath, e)
			}
			assertValidUTF8AndNoRaw0x9B(t, "entry.Error", e.Error)
		}
	})

	t.Run("exploit 3: category directory name containing invalid UTF-8 b\\x9bad", func(t *testing.T) {
		root := t.TempDir()
		writeTestFile(
			t,
			filepath.Join(root, ".pollard", "insights", "b\x9bad", "INS-O1-CAT.yaml"),
			[]byte("id: INS-O1-CAT\ntitle: Inside bad category dir\n"),
		)

		_, _, err := LoadInsightConfined(root, "INS-O1-CAT")
		if err == nil {
			t.Fatal("LoadInsightConfined(b\\x9bad) = nil, want error")
		}
		assertValidUTF8AndNoRaw0x9B(t, "LoadInsightConfined error", err.Error())

		report, scanErr := ScanCompanionStatuses(root)
		if scanErr != nil {
			t.Fatalf("ScanCompanionStatuses(b\\x9bad) fatal error = %v", scanErr)
		}
		if report.TotalInsights != 0 || report.ErrorCount != 1 || len(report.Entries) != 1 {
			t.Fatalf("unexpected report for b\\x9bad: %#v", report)
		}
		e := report.Entries[0]
		if e.State != CompanionStateError || e.InsightID != "" {
			t.Fatalf("expected error entry for b\\x9bad, got %#v", e)
		}
		assertValidUTF8AndNoRaw0x9B(t, "entry.InsightPath", e.InsightPath)
		assertValidUTF8AndNoRaw0x9B(t, "entry.Error", e.Error)
	})

	t.Run("raw invalid UTF-8 bytes inside insight YAML content fail closed", func(t *testing.T) {
		root := t.TempDir()
		writeTestFile(
			t,
			filepath.Join(root, ".pollard", "insights", "INS-RAW-BAD.yaml"),
			[]byte("id: INS-RAW-BAD\ntitle: bad \x9b utf8\n"),
		)

		if _, _, err := LoadInsightConfined(root, "INS-RAW-BAD"); err == nil {
			t.Fatal("LoadInsightConfined(invalid UTF-8 YAML) = nil, want error")
		} else {
			assertValidUTF8AndNoRaw0x9B(t, "LoadInsightConfined error", err.Error())
		}

		report, err := ScanCompanionStatuses(root)
		if err != nil {
			t.Fatalf("ScanCompanionStatuses() fatal error = %v", err)
		}
		if report.ErrorCount != 1 || len(report.Entries) != 1 || report.Entries[0].State != CompanionStateError {
			t.Fatalf("unexpected report: %#v", report)
		}
		assertValidUTF8AndNoRaw0x9B(t, "entry.Error", report.Entries[0].Error)
	})
}

func TestScanCompanionStatuses_MixedLinkedUnlinkedWatchAndDrift(t *testing.T) {
	root := t.TempDir()

	recV01 := `{
		"schema_version": "pollard/0.1",
		"id": "rec-scan-v01",
		"as_of": "2026-12-19T12:00:00Z",
		"visibility": "internal",
		"insight_ref": "INS-OK-V01",
		"decision": null,
		"adoption": "UNKNOWN",
		"outcome": "UNKNOWN"
	}`
	recV02 := `{
		"schema_version": "pollard/0.2",
		"id": "rec-scan-v02",
		"as_of": "2026-12-19T18:00:00Z",
		"visibility": "public",
		"insight_ref": "INS-OK-V02",
		"decision": {
			"receipt_id": "dec-1",
			"decided_at": "2026-12-19T13:00:00Z",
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
			"observed_at": "2026-12-19T17:00:00Z",
			"evidence_ref": "bench:1"
		}
	}`
	recDrift := `{
		"schema_version": "pollard/0.2",
		"id": "rec-scan-drift",
		"as_of": "2026-12-19T18:00:00Z",
		"visibility": "public",
		"decision": {
			"receipt_id": "dec-2",
			"decided_at": "2026-12-19T13:00:00Z",
			"status": "approved",
			"authority": "review-board"
		},
		"adoption": {
			"status": "adopted",
			"receipt_id": "adp-2",
			"observed_at": "2026-12-19T14:00:00Z",
			"evidence_ref": "commit:def456"
		},
		"outcome": {
			"status": "helped",
			"receipt_id": "out-2",
			"observed_at": "2026-12-19T17:00:00Z",
			"evidence_ref": "bench:2"
		}
	}`

	writeTestFile(t, filepath.Join(root, "records", "v01.json"), []byte(recV01))
	writeTestFile(t, filepath.Join(root, "records", "v02.json"), []byte(recV02))
	writeTestFile(t, filepath.Join(root, "records", "drift.json"), []byte(recDrift))

	// 1. Unlinked native insight in root
	unlinked := &Insight{ID: "INS-UNLINKED", Title: "No companion"}
	if err := unlinked.Save(root); err != nil {
		t.Fatal(err)
	}

	// 2. Clean linked native insight in root (equivalent ./ path)
	okV01 := &Insight{
		ID:    "INS-OK-V01",
		Title: "Linked v0.1",
		CompanionRef: &CompanionRecordRef{
			RecordID:         "rec-scan-v01",
			SchemaVersion:    CompanionSchemaV01,
			AsOf:             "2026-12-19T12:00:00Z",
			Path:             "./records/v01.json",
			Visibility:       "internal",
			DecisionStatus:   CompanionDecisionPending,
			DecisionRecorded: false,
			AdoptionStatus:   CompanionStatusUnknown,
			OutcomeStatus:    CompanionStatusUnknown,
		},
	}
	if err := okV01.Save(root); err != nil {
		t.Fatal(err)
	}

	// 3. Clean linked native insight in category subdir
	okV02YAML := `id: INS-OK-V02
title: Linked v0.2 in category subdir
category: competitive
companion_record:
  record_id: rec-scan-v02
  schema_version: pollard/0.2
  as_of: 2026-12-19T18:00:00Z
  path: records/v02.json
  visibility: public
  decision_status: approved
  decision_recorded: true
  adoption_status: adopted
  outcome_status: helped
`
	writeTestFile(t, filepath.Join(root, ".pollard", "insights", "competitive", "INS-OK-V02.yaml"), []byte(okV02YAML))

	// 4. Drifted watch-format competitor insight
	driftedWatchYAML := `competitor: Rival Corp
collected_at: 2026-12-19T10:00:00Z
changelog_url: https://example.invalid/changelog
changes:
  - title: Release
    relevance: high
    threat_level: medium
companion_record:
  record_id: rec-scan-drift
  schema_version: pollard/0.2
  as_of: 2026-12-19T18:00:00Z
  path: records/drift.json
  visibility: public
  decision_status: pending
  decision_recorded: false
  adoption_status: UNKNOWN
  outcome_status: UNKNOWN
`
	writeTestFile(t, filepath.Join(root, ".pollard", "insights", "competitive", "rival-watch.yaml"), []byte(driftedWatchYAML))

	// 5. Watch-format trends insight pointing to missing record
	missingTrendsYAML := `collected_at: 2026-12-19T10:00:00Z
trends:
  - title: Signal
    source: hackernews
    url: https://example.invalid/hn/1
    points: 100
    comments: 20
    relevance: high
    created_at: 2026-12-19T09:00:00Z
companion_record:
  record_id: rec-missing
  schema_version: pollard/0.2
  as_of: 2026-12-19T12:00:00Z
  path: records/missing.json
  visibility: public
  decision_status: pending
  adoption_status: UNKNOWN
  outcome_status: UNKNOWN
`
	writeTestFile(t, filepath.Join(root, ".pollard", "insights", "trends", "hn-watch.yaml"), []byte(missingTrendsYAML))

	// Non-YAML file should be ignored cleanly
	writeTestFile(t, filepath.Join(root, ".pollard", "insights", "README.txt"), []byte("notes\n"))

	// Snapshot files before scan to verify read-only invariant.
	trackedFiles := []string{
		filepath.Join(root, ".pollard", "insights", "INS-OK-V01.yaml"),
		filepath.Join(root, ".pollard", "insights", "competitive", "INS-OK-V02.yaml"),
		filepath.Join(root, ".pollard", "insights", "competitive", "rival-watch.yaml"),
		filepath.Join(root, ".pollard", "insights", "trends", "hn-watch.yaml"),
		filepath.Join(root, "records", "v01.json"),
		filepath.Join(root, "records", "v02.json"),
		filepath.Join(root, "records", "drift.json"),
	}
	before := make(map[string][]byte, len(trackedFiles))
	for _, p := range trackedFiles {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		before[p] = b
	}

	report, err := ScanCompanionStatuses(root)
	if err != nil {
		t.Fatalf("ScanCompanionStatuses() error = %v", err)
	}
	if report.TotalInsights != 5 || report.LinkedInsights != 4 || report.OKCount != 2 || report.DriftCount != 1 || report.ErrorCount != 1 {
		t.Fatalf("unexpected counts: %+v", report)
	}
	if len(report.Entries) != 4 {
		t.Fatalf("len(Entries) = %d, want 4", len(report.Entries))
	}

	// Entries must be deterministically sorted by InsightPath.
	wantOrder := []struct {
		id    string
		path  string
		state CompanionStatusState
	}{
		{"INS-OK-V01", ".pollard/insights/INS-OK-V01.yaml", CompanionStateOK},
		{"INS-OK-V02", ".pollard/insights/competitive/INS-OK-V02.yaml", CompanionStateOK},
		{"rival-watch", ".pollard/insights/competitive/rival-watch.yaml", CompanionStateDrift},
		{"hn-watch", ".pollard/insights/trends/hn-watch.yaml", CompanionStateError},
	}
	for i, want := range wantOrder {
		got := report.Entries[i]
		if got.InsightID != want.id || got.InsightPath != want.path || got.State != want.state || !got.Linked {
			t.Fatalf("Entries[%d] = %+v, want id=%q path=%q state=%q linked=true", i, got, want.id, want.path, want.state)
		}
	}

	// Drift entry should preserve both StoredRef and LoadedSummary + exact mismatches.
	driftEntry := report.Entries[2]
	if driftEntry.LoadedSummary == nil || driftEntry.StoredRef == nil || len(driftEntry.Mismatches) != 4 {
		t.Fatalf("unexpected drift entry: %+v", driftEntry)
	}

	// Error entry should have nil LoadedSummary and non-empty Error.
	errEntry := report.Entries[3]
	if errEntry.LoadedSummary != nil || errEntry.StoredRef == nil || errEntry.Error == "" {
		t.Fatalf("unexpected error entry: %+v", errEntry)
	}

	// Confirm zero file mutations on disk.
	for _, p := range trackedFiles {
		after, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(before[p], after) {
			t.Fatalf("ScanCompanionStatuses mutated file %s", p)
		}
	}
}

func TestScanCompanionStatuses_EmptyMissingAndSecurityConfinement(t *testing.T) {
	t.Run("missing .pollard or insights returns clean empty report", func(t *testing.T) {
		root := t.TempDir()
		report, err := ScanCompanionStatuses(root)
		if err != nil {
			t.Fatalf("ScanCompanionStatuses(no .pollard) error = %v", err)
		}
		if report.TotalInsights != 0 || report.LinkedInsights != 0 || report.ErrorCount != 0 || report.Entries == nil || len(report.Entries) != 0 {
			t.Fatalf("unexpected empty report: %#v", report)
		}

		if err := os.MkdirAll(filepath.Join(root, ".pollard"), 0o755); err != nil {
			t.Fatal(err)
		}
		report, err = ScanCompanionStatuses(root)
		if err != nil {
			t.Fatalf("ScanCompanionStatuses(no insights) error = %v", err)
		}
		if report.TotalInsights != 0 || len(report.Entries) != 0 {
			t.Fatalf("unexpected report: %#v", report)
		}
	})

	t.Run("symlinked .pollard/insights directory fails closed fatally", func(t *testing.T) {
		outer := t.TempDir()
		outside := filepath.Join(outer, "outside")
		if err := os.MkdirAll(outside, 0o755); err != nil {
			t.Fatal(err)
		}
		root := filepath.Join(outer, "proj")
		if err := os.MkdirAll(filepath.Join(root, ".pollard"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(root, ".pollard", "insights")); err != nil {
			t.Fatal(err)
		}
		if _, err := ScanCompanionStatuses(root); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink error, got %v", err)
		}
	})

	t.Run("hostile files, symlinks, FIFOs, oversized, malformed, and duplicates reported as explicit errors", func(t *testing.T) {
		outer := t.TempDir()
		outsideFile := filepath.Join(outer, "outside.yaml")
		writeTestFile(t, outsideFile, []byte("id: INS-OUT\ntitle: Outside\n"))
		outsideDir := filepath.Join(outer, "outside-cat")
		writeTestFile(t, filepath.Join(outsideDir, "INS-OUTCAT.yaml"), []byte("id: INS-OUTCAT\ntitle: Outside cat\n"))

		root := filepath.Join(outer, "proj")
		insightsDir := filepath.Join(root, ".pollard", "insights")
		compDir := filepath.Join(insightsDir, "competitive")
		if err := os.MkdirAll(compDir, 0o755); err != nil {
			t.Fatal(err)
		}

		// 1. Escaping file symlink
		if err := os.Symlink(outsideFile, filepath.Join(insightsDir, "escape.yaml")); err != nil {
			t.Fatal(err)
		}
		// 2. Escaping category symlink
		if err := os.Symlink(outsideDir, filepath.Join(insightsDir, "escape-cat")); err != nil {
			t.Fatal(err)
		}
		// 3. FIFO named pipe (must not block!)
		if err := syscall.Mkfifo(filepath.Join(insightsDir, "trap.yaml"), 0o644); err != nil {
			t.Fatalf("Mkfifo(): %v", err)
		}
		// 4. Directory named *.yaml
		if err := os.MkdirAll(filepath.Join(insightsDir, "dir-as.yaml"), 0o755); err != nil {
			t.Fatal(err)
		}
		// 5. Malformed YAML
		writeTestFile(t, filepath.Join(insightsDir, "broken.yaml"), []byte("not: [valid: yaml\n"))
		// 6. Unrecognized YAML format
		writeTestFile(t, filepath.Join(insightsDir, "unknown.yaml"), []byte("foo: bar\n"))
		// 7. Mismatched ID vs filename
		writeTestFile(t, filepath.Join(insightsDir, "wrong-name.yaml"), []byte("id: OTHER-ID\ntitle: Mismatched\n"))
		// 8. Oversized YAML file
		bigPath := filepath.Join(compDir, "oversized.yaml")
		f, err := os.OpenFile(bigPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Truncate(16*1024*1024 + 1); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		_ = f.Close()
		// 9. Duplicate insight ID across root + category subdir
		writeTestFile(t, filepath.Join(insightsDir, "INS-DUP.yaml"), []byte("id: INS-DUP\ntitle: Root copy\n"))
		writeTestFile(t, filepath.Join(compDir, "INS-DUP.yaml"), []byte("id: INS-DUP\ntitle: Subdir copy\n"))
		// 10. Group/world-writable YAML file
		writablePath := filepath.Join(compDir, "writable.yaml")
		writeTestFile(t, writablePath, []byte("id: writable\ntitle: Writable\n"))
		if err := os.Chmod(writablePath, 0o666); err != nil {
			t.Fatal(err)
		}
		// 11. Symlinked insight file inside category subdir
		if err := os.Symlink(outsideFile, filepath.Join(compDir, "sub-escape.yaml")); err != nil {
			t.Fatal(err)
		}
		// 12. FIFO inside category subdir
		if err := syscall.Mkfifo(filepath.Join(compDir, "sub-trap"), 0o644); err != nil {
			t.Fatalf("Mkfifo(sub-trap): %v", err)
		}
		// 13. Linked insight with empty companion_record.path and empty record_id
		emptyPtrYAML := "id: INS-EMPTY-PTR\ntitle: Empty ptr\ncompanion_record:\n  record_id: \"\"\n  path: \"\"\n"
		writeTestFile(t, filepath.Join(insightsDir, "INS-EMPTY-PTR.yaml"), []byte(emptyPtrYAML))
		// 14. Linked insight pointing to escaping ../outside.json
		escapePtrYAML := "id: INS-ESC-PTR\ntitle: Escape ptr\ncompanion_record:\n  record_id: rec-esc\n  path: ../outside.json\n"
		writeTestFile(t, filepath.Join(insightsDir, "INS-ESC-PTR.yaml"), []byte(escapePtrYAML))

		report, err := ScanCompanionStatuses(root)
		if err != nil {
			t.Fatalf("ScanCompanionStatuses() fatal error = %v", err)
		}
		// Expect 15 error entries (11 hostile/malformed + 2 duplicate-ID + 2 bad-pointer linked),
		// 4 valid loaded insights (2 INS-DUP + INS-EMPTY-PTR + INS-ESC-PTR), 2 linked.
		if report.TotalInsights != 4 || report.LinkedInsights != 2 || report.OKCount != 0 || report.DriftCount != 0 || report.ErrorCount != 15 || len(report.Entries) != 15 {
			t.Fatalf("unexpected security scan report: counts=%+v entries=%+v", report, report.Entries)
		}

		byPath := make(map[string]CompanionStatusEntry, len(report.Entries))
		for _, e := range report.Entries {
			if e.State != CompanionStateError || e.Error == "" {
				t.Fatalf("expected error entry, got %+v", e)
			}
			assertValidUTF8AndNoRaw0x9B(t, "entry.InsightPath", e.InsightPath)
			assertValidUTF8AndNoRaw0x9B(t, "entry.Error", e.Error)
			byPath[e.InsightPath] = e
		}

		for _, wantPath := range []string{
			".pollard/insights/INS-DUP.yaml",
			".pollard/insights/INS-EMPTY-PTR.yaml",
			".pollard/insights/INS-ESC-PTR.yaml",
			".pollard/insights/broken.yaml",
			".pollard/insights/competitive/INS-DUP.yaml",
			".pollard/insights/competitive/oversized.yaml",
			".pollard/insights/competitive/sub-escape.yaml",
			".pollard/insights/competitive/sub-trap",
			".pollard/insights/competitive/writable.yaml",
			".pollard/insights/dir-as.yaml",
			".pollard/insights/escape-cat",
			".pollard/insights/escape.yaml",
			".pollard/insights/trap.yaml",
			".pollard/insights/unknown.yaml",
			".pollard/insights/wrong-name.yaml",
		} {
			if _, ok := byPath[wantPath]; !ok {
				t.Fatalf("missing explicit error entry for %q; got keys: %v", wantPath, byPath)
			}
		}
		if !strings.Contains(byPath[".pollard/insights/INS-DUP.yaml"].Error, "ambiguous insight ID") {
			t.Fatalf("expected ambiguous insight ID error, got %q", byPath[".pollard/insights/INS-DUP.yaml"].Error)
		}
		if len(byPath[".pollard/insights/INS-EMPTY-PTR.yaml"].Mismatches) != 2 {
			t.Fatalf("expected 2 mismatches (path, record_id) for empty pointer, got %+v", byPath[".pollard/insights/INS-EMPTY-PTR.yaml"])
		}
	})
}
