package insights

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode"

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
