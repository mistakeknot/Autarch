package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mistakeknot/autarch/internal/citadel/triage"
)

type failingWriter struct{}

func (failingWriter) Write(p []byte) (int, error) {
	return 0, errors.New("simulated disk full")
}

func runTriageCLI(t *testing.T, args ...string) (triageReport, error) {
	t.Helper()
	cmd := citadelTriageCmd()
	var buf bytes.Buffer
	cmd.SetOut(&buf)
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs(args)
	err := cmd.Execute()
	if err != nil {
		return triageReport{}, err
	}
	var rep triageReport
	if err := json.Unmarshal(buf.Bytes(), &rep); err != nil {
		t.Fatalf("unmarshal report: %v\n%s", err, buf.String())
	}
	return rep, nil
}

func slotMemberIDs(slots []triage.DigestSlot) [][]string {
	out := make([][]string, len(slots))
	for i, s := range slots {
		var ids []string
		for _, g := range s.Groups {
			for _, m := range g.Members {
				ids = append(ids, m.ID)
			}
		}
		slices.Sort(ids)
		out[i] = ids
	}
	return out
}

func TestCitadelTriageCmdMarkdownYAMLJSONParityAndAllFieldMutants(t *testing.T) {
	const refNow = "2026-12-17T15:00:00Z"
	dir := t.TempDir()

	// Covers: owner, priority (unquoted), security ("true"), urgent (bool), long body >1200B,
	// AND kills all 6 TT-1 mutants: asking_thread, thread_id, decision_state, blocker_key, scope, created_at vs ruled_at!
	mdCards := map[string]string{
		"1.md":  "---\ncard_key: \"PROJ-1\"\nasking_thread: \"thr-shared\"\nsubject: \"plain alpha\"\ncreated_at: \"2026-12-17T08:10:00Z\"\nruled_at: \"2026-12-17T10:00:00Z\"\n---\nbody\n",
		"2.md":  "---\ncard_key: \"PROJ-2\"\nasking_thread: \"thr-shared\"\nsubject: \"plain beta\"\ncreated_at: \"2026-12-17T08:20:00Z\"\n---\nbody\n",
		"3.md":  "---\ncard_key: \"PROJ-3\"\nthread_id: \"thr-tid\"\nsubject: \"plain gamma\"\nscope: custom-a\ndecision_state: parked\ncreated_at: \"2026-12-17T08:25:00Z\"\n---\nbody\n",
		"4.md":  "---\ncard_key: \"PROJ-4\"\nthread_id: \"thr-tid\"\nsubject: \"plain delta\"\nscope: custom-b\ndecision_state: parked\ncreated_at: \"2026-12-17T08:30:00Z\"\n---\nbody\n",
		"5.md":  "---\ncard_key: \"PROJ-5\"\nthread_id: \"thr-tid\"\nsubject: \"plain eps\"\nscope: custom-b\ndecision_state: ready\ncreated_at: \"2026-12-17T08:35:00Z\"\n---\nbody\n",
		"6.md":  "---\ncard_key: \"PROJ-6\"\nblocker_key: \"shared-blk\"\nsubject: \"unrelated one\"\ncreated_at: \"2026-12-17T08:40:00Z\"\n---\nbody\n",
		"7.md":  "---\ncard_key: \"PROJ-7\"\nblocker_key: \"shared-blk\"\nsubject: \"unrelated two\"\ncreated_at: \"2026-12-17T08:45:00Z\"\n---\nbody\n",
		"8.md":  "---\ncard_key: \"PROJ-8\"\nsubject: \"plain\"\npriority: urgent\ncreated_at: \"2026-12-17T10:00:00Z\"\n---\nbody\n",
		"9.md":  "---\ncard_key: \"PROJ-9\"\nsubject: \"plain\"\nsecurity: \"true\"\ncreated_at: \"2026-12-17T11:00:00Z\"\n---\nbody\n",
		"10.md": "---\ncard_key: \"PROJ-10\"\nsubject: \"plain\"\nurgent: true\ncreated_at: \"2026-12-17T12:00:00Z\"\n---\nbody\n",
		"11.md": "---\ncard_key: \"PROJ-11\"\nsubject: \"plain\"\ncreated_at: \"2026-12-17T13:00:00Z\"\n---\n" + strings.Repeat("x", 1250) + "\nSecurity incident: keys exposed\n",
	}
	for name, body := range mdCards {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	rep, err := runTriageCLI(t, "--dir", dir, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("triage --dir failed: %v", err)
	}
	// Expected groups in 09:00 digest:
	//   - {1.md, 2.md} collapsed via asking_thread (1.md uses created_at=08:10, NOT ruled_at=10:00!)
	//   - {3.md} (scope=custom-a), {4.md} (scope=custom-b, parked), {5.md} (scope=custom-b, ready) -> 3 groups!
	//   - {6.md, 7.md} collapsed via blocker_key
	// Total in 09:00 digest = 5 groups; plus 4 immediate groups (8, 9, 10, 11) => 9 delivered prompts!
	if rep.RawCards != 11 || rep.GroupedPrompts != 9 || rep.DigestSlots != 1 || rep.ImmediateSlots != 4 {
		t.Fatalf("unexpected MD triage report: %+v", rep)
	}
	if len(rep.Schedule) != 5 || !rep.Schedule[0].DeliverAt.Equal(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("unexpected schedule: %+v", rep.Schedule)
	}
	// Specifically prove 1.md landed in 09:00 (created_at 08:10), NOT 17:00 (ruled_at 10:00)!
	ids09 := slotMemberIDs(rep.Schedule)[0]
	if !slices.Contains(ids09, "1.md") {
		t.Fatalf("expected 1.md in 09:00 slot (using created_at not ruled_at), got %v", ids09)
	}

	// Verify Markdown vs JSON default-normalization parity with UN-PREFILLED defaults (Astra T4)!
	mdParDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(mdParDir, "a.md"), []byte("---\nid: a\nproject: PROJ\nsubject: \"org/app#42 check\"\ncreated_at: \"2026-12-17T07:30:00Z\"\n---\nbody\n"), 0o600)
	_ = os.WriteFile(filepath.Join(mdParDir, "b.md"), []byte("---\nid: b\nproject: PROJ\nscope: PROJ\ndecision_state: open\nsubject: \"org/app#42 check\"\ncreated_at: \"2026-12-17T07:35:00Z\"\n---\nbody\n"), 0o600)
	mdPar, err := runTriageCLI(t, "--dir", mdParDir, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("md parity: %v", err)
	}

	jsonPar := []triage.Card{
		{ID: "a", Project: "PROJ", Subject: "org/app#42 check", CreatedAt: time.Date(2026, 12, 17, 7, 30, 0, 0, time.UTC)},
		{ID: "b", Project: "PROJ", Scope: "PROJ", DecisionState: "open", Subject: "org/app#42 check", CreatedAt: time.Date(2026, 12, 17, 7, 35, 0, 0, time.UTC)},
	}
	jp := filepath.Join(mdParDir, "par.json")
	rawPar, _ := json.Marshal(jsonPar)
	_ = os.WriteFile(jp, rawPar, 0o600)
	jPar, err := runTriageCLI(t, "--cards-json", jp, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("json parity: %v", err)
	}
	if mdPar.GroupedPrompts != 1 || jPar.GroupedPrompts != 1 || !slices.Equal(slotMemberIDs(mdPar.Schedule)[0], slotMemberIDs(jPar.Schedule)[0]) {
		t.Fatalf("MD vs JSON normalization parity mismatch: md=%+v json=%+v", mdPar, jPar)
	}

	// Whitespace-only project with key PROJ-1/PROJ-2 MUST trim before deriving defaults identically across MD and JSON (Astra T4)!
	wsDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(wsDir, "a.md"), []byte("---\nid: a\ncard_key: \"PROJ-1\"\nproject: \" \"\nsubject: \"org/app#42 check\"\ncreated_at: \"2026-12-17T07:30:00Z\"\n---\nbody\n"), 0o600)
	_ = os.WriteFile(filepath.Join(wsDir, "b.md"), []byte("---\nid: b\ncard_key: \"PROJ-2\"\nsubject: \"org/app#42 check\"\ncreated_at: \"2026-12-17T07:30:00Z\"\n---\nbody\n"), 0o600)
	mdWS, err := runTriageCLI(t, "--dir", wsDir, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("md whitespace parity: %v", err)
	}
	jpWS := filepath.Join(wsDir, "ws.json")
	_ = os.WriteFile(jpWS, []byte(`[
		{"id":"a","key":"PROJ-1","project":" ","subject":"org/app#42 check","created_at":"2026-12-17T07:30:00Z"},
		{"id":"b","key":"PROJ-2","subject":"org/app#42 check","created_at":"2026-12-17T07:30:00Z"}
	]`), 0o600)
	jWS, err := runTriageCLI(t, "--cards-json", jpWS, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("json whitespace parity: %v", err)
	}
	if mdWS.GroupedPrompts != 1 || jWS.GroupedPrompts != 1 || !slices.Equal(slotMemberIDs(mdWS.Schedule)[0], []string{"a", "b"}) || !slices.Equal(slotMemberIDs(jWS.Schedule)[0], []string{"a", "b"}) {
		t.Fatalf("whitespace project normalization parity mismatch: md=%+v json=%+v", mdWS, jWS)
	}

	// Sole-evidence tests killing ALL remaining Opus TT-1 CLI field mutants:
	// md thread_id, json thread_id, json scope, json decision_state, json blocker_key!
	tidMDDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(tidMDDir, "t1.md"), []byte("---\nid: t1\nproject: P\nscope: S\ndecision_state: open\nthread_id: thr-sole\nsubject: \"plain one\"\ncreated_at: \"2026-12-17T08:00:00Z\"\n---\nbody\n"), 0o600)
	_ = os.WriteFile(filepath.Join(tidMDDir, "t2.md"), []byte("---\nid: t2\nproject: P\nscope: S\ndecision_state: open\nthread_id: thr-sole\nsubject: \"plain two\"\ncreated_at: \"2026-12-17T08:10:00Z\"\n---\nbody\n"), 0o600)
	tidMDRep, err := runTriageCLI(t, "--dir", tidMDDir, "--now", refNow, "--json", "--verbose")
	if err != nil || tidMDRep.GroupedPrompts != 1 || !slices.Equal(slotMemberIDs(tidMDRep.Schedule)[0], []string{"t1", "t2"}) {
		t.Fatalf("md thread_id sole-evidence grouping failed: rep=%+v err=%v", tidMDRep, err)
	}

	jsonFieldsPath := filepath.Join(tidMDDir, "fields.json")
	_ = os.WriteFile(jsonFieldsPath, []byte(`[
		{"id":"jt1","project":"P","scope":"S","decision_state":"open","thread_id":"thr-sole","subject":"plain one","created_at":"2026-12-17T08:00:00Z"},
		{"id":"jt2","project":"P","scope":"S","decision_state":"open","thread_id":"thr-sole","subject":"plain two","created_at":"2026-12-17T08:10:00Z"},
		{"id":"js1","project":"P","scope":"alpha","decision_state":"open","thread_id":"thr-sc","subject":"plain three","created_at":"2026-12-17T08:15:00Z"},
		{"id":"js2","project":"P","scope":"beta","decision_state":"open","thread_id":"thr-sc","subject":"plain four","created_at":"2026-12-17T08:20:00Z"},
		{"id":"jd1","project":"P","scope":"P","decision_state":"open","thread_id":"thr-ds","subject":"plain five","created_at":"2026-12-17T08:25:00Z"},
		{"id":"jd2","project":"P","scope":"P","decision_state":"blocked","thread_id":"thr-ds","subject":"plain six","created_at":"2026-12-17T08:30:00Z"},
		{"id":"jb1","project":"P","scope":"P","decision_state":"open","thread_id":"thr-b1","blocker_key":"ci-down","subject":"plain seven","created_at":"2026-12-17T08:35:00Z"},
		{"id":"jb2","project":"P","scope":"P","decision_state":"open","thread_id":"thr-b2","blocker_key":"ci-down","subject":"plain eight","created_at":"2026-12-17T08:40:00Z"}
	]`), 0o600)
	jFieldsRep, err := runTriageCLI(t, "--cards-json", jsonFieldsPath, "--now", refNow, "--json", "--verbose")
	// Expected 6 groups: {jt1,jt2} (1 via thread_id), {js1} & {js2} (2 via scope), {jd1} & {jd2} (2 via decision_state), {jb1,jb2} (1 via blocker_key).
	if err != nil || jFieldsRep.RawCards != 8 || jFieldsRep.GroupedPrompts != 6 {
		t.Fatalf("json field-mapping sole-evidence grouping failed (want 6 groups): rep=%+v err=%v", jFieldsRep, err)
	}

	// Verify --since anchors on --now, reports FilteredCards, and NEVER drops urgent/security cards (Opus TN-3)!
	oldCards := []triage.Card{
		{ID: "old-routine", Subject: "routine item", CreatedAt: time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)},
		{ID: "old-urgent", Subject: "prod down", Urgent: true, CreatedAt: time.Date(2026, 12, 10, 8, 10, 0, 0, time.UTC)},
		{ID: "old-sec", Subject: "follow-up", Security: true, CreatedAt: time.Date(2026, 12, 10, 9, 10, 0, 0, time.UTC)},
		{ID: "recent-routine", Subject: "fresh item", CreatedAt: time.Date(2026, 12, 17, 14, 0, 0, 0, time.UTC)},
	}
	op := filepath.Join(dir, "since.json")
	rawOld, _ := json.Marshal(oldCards)
	_ = os.WriteFile(op, rawOld, 0o600)
	srep, err := runTriageCLI(t, "--cards-json", op, "--now", refNow, "--since", "24h", "--json")
	if err != nil {
		t.Fatalf("since run failed: %v", err)
	}
	if srep.RawCards != 3 || srep.FilteredCards != 1 || srep.ImmediateSlots != 2 {
		t.Fatalf("expected --since to filter 1 old routine and keep 2 urgent/sec + 1 recent, got %+v", srep)
	}
}

func TestCitadelTriageCmdDeliveredPromptReconciliationAndFailClosedInputs(t *testing.T) {
	const refNow = "2026-12-17T15:00:00Z"
	dir := t.TempDir()

	// 1. Straddling 08:55 and 09:05 cards split across 09:00 and 17:00 -> GroupedPrompts MUST be 2, ReductionPct 0% (Astra T7).
	straddle := []triage.Card{
		{ID: "a", Subject: "org/app#42 parked", CreatedAt: time.Date(2026, 12, 17, 8, 55, 0, 0, time.UTC)},
		{ID: "b", Subject: "org/app#42 parked", CreatedAt: time.Date(2026, 12, 17, 9, 5, 0, 0, time.UTC)},
	}
	sp := filepath.Join(dir, "straddle.json")
	raw, _ := json.Marshal(straddle)
	_ = os.WriteFile(sp, raw, 0o600)
	rep, err := runTriageCLI(t, "--cards-json", sp, "--now", refNow, "--json", "--verbose")
	if err != nil {
		t.Fatalf("straddle run failed: %v", err)
	}
	if rep.PreScheduleGroups != 1 || rep.GroupedPrompts != 2 || rep.ReductionPct != 0.0 {
		t.Fatalf("delivered prompt reconciliation failed: %+v", rep)
	}

	// 2. Valid empty array [] succeeds cleanly (Astra T1).
	emptyArr := filepath.Join(dir, "empty.json")
	_ = os.WriteFile(emptyArr, []byte("[]"), 0o600)
	if erep, err := runTriageCLI(t, "--cards-json", emptyArr, "--now", refNow, "--json"); err != nil || erep.RawCards != 0 {
		t.Fatalf("valid [] failed: rep=%+v err=%v", erep, err)
	}

	// 3. Invalid JSON streams MUST fail closed (Astra T1/T2/T9, Opus T1/T3/TN-3).
	badJSONs := map[string]string{
		"null":         "null",
		"trailing":     `[{"id":"a","created_at":"2026-12-17T09:00:00Z"}][{"id":"b","created_at":"2026-12-17T09:05:00Z"}]`,
		"unknown":      `[{"id":"a","created_at":"2026-12-17T09:00:00Z","extra_bogus":1}]`,
		"undated":      `[{"id":"a","subject":"urgent","security":true}]`,
		"blank_id":     `[{"id":"","created_at":"2026-12-17T09:00:00Z"}]`,
		"dup_id":       `[{"id":"a","created_at":"2026-12-17T09:00:00Z"},{"id":"a","created_at":"2026-12-17T09:05:00Z"}]`,
		"zero_ruled":   `[{"id":"a","created_at":"2026-12-17T09:00:00Z","ruled_at":"0001-01-01T00:00:00Z"}]`,
		"zero_created": `[{"id":"a","created_at":"0001-01-01T00:00:00Z","ruled_at":"2026-12-17T09:00:00Z"}]`,
		"null_created": `[{"id":"a","created_at":null,"ruled_at":"2026-12-17T09:15:00Z"}]`,
		"future_2206":  `[{"id":"a","created_at":"2206-12-17T09:00:00Z"}]`,
	}
	for name, body := range badJSONs {
		t.Run("bad_json_"+name, func(t *testing.T) {
			p := filepath.Join(dir, name+".json")
			_ = os.WriteFile(p, []byte(body), 0o600)
			if _, err := runTriageCLI(t, "--cards-json", p, "--now", refNow, "--json"); err == nil {
				t.Fatalf("expected failure for %s", name)
			}
		})
	}

	// 4. Undated, quoted zero-time, unparseable-date, and future-date Markdown cards MUST fail closed (Astra T2, Opus TN-3).
	for name, body := range map[string]string{
		"undated_md":      "---\ncard_key: \"P-1\"\nsubject: \"urgent\"\nsecurity: true\n---\nbody\n",
		"bad_date_md":     "---\ncard_key: \"P-2\"\nsubject: \"x\"\nruled_at: \"not-a-date\"\n---\nbody\n",
		"zero_date_md":    "---\ncard_key: \"P-3\"\nsubject: \"x\"\ncreated_at: \"0001-01-01T00:00:00Z\"\n---\nbody\n",
		"null_created_md": "---\nid: a\ncreated_at: null\nruled_at: \"2026-12-17T09:15:00Z\"\nsubject: \"x\"\n---\nbody\n",
		"future_md":       "---\ncard_key: \"P-4\"\nsubject: \"x\"\ncreated_at: \"2206-12-17T09:00:00Z\"\n---\nbody\n",
	} {
		t.Run(name, func(t *testing.T) {
			d := t.TempDir()
			_ = os.WriteFile(filepath.Join(d, "bad.md"), []byte(body), 0o600)
			if _, err := runTriageCLI(t, "--dir", d, "--now", refNow, "--json"); err == nil {
				t.Fatalf("expected failure for %s", name)
			}
		})
	}

	// 5. Output write failure returns non-zero in BOTH text and JSON modes (Astra T3).
	for _, args := range [][]string{
		{"--cards-json", sp, "--now", refNow},
		{"--cards-json", sp, "--now", refNow, "--json"},
	} {
		cmd := citadelTriageCmd()
		cmd.SetOut(failingWriter{})
		cmd.SetErr(&bytes.Buffer{})
		cmd.SetArgs(args)
		if err := cmd.Execute(); err == nil {
			t.Fatalf("expected write error to propagate for args=%v", args)
		}
	}

	// 6. Invalid flags fail closed.
	for _, args := range [][]string{
		{"--dir", t.TempDir(), "--digest-hours", "9,99"},
		{"--dir", t.TempDir(), "--digest-hours", "9,9"},
		{"--dir", t.TempDir(), "--window", "0s"},
	} {
		cmd := citadelTriageCmd()
		cmd.SetOut(&bytes.Buffer{})
		cmd.SetErr(&bytes.Buffer{})
		cmd.SetArgs(args)
		if err := cmd.Execute(); err == nil {
			t.Fatalf("expected flag error for args=%v", args)
		}
	}
}

const shadowRefNow = "2026-12-17T15:00:00Z"

func writeFile(t *testing.T, path, content string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
	return path
}

func readShadow(t *testing.T, path string) (triage.ShadowSummary, map[string]any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read shadow: %v", err)
	}
	if !bytes.HasSuffix(raw, []byte("}\n")) {
		t.Fatalf("shadow artifact must end with newline: %q", raw)
	}
	var sum triage.ShadowSummary
	var keys map[string]any
	if err := json.Unmarshal(raw, &sum); err != nil {
		t.Fatalf("unmarshal shadow: %v", err)
	}
	if err := json.Unmarshal(raw, &keys); err != nil {
		t.Fatalf("unmarshal shadow keys: %v", err)
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		t.Fatalf("shadow artifact mode: %v err=%v", info.Mode(), err)
	}
	return sum, keys
}

const shadowCardsJSON = `[
	{"id":"card-1","subject":"example/service#1 follow-up","priority":"normal","tags":["advisory-digest"],"created_at":"2026-12-17T07:00:00Z"},
	{"id":"card-2","subject":"example/service#1 follow-up","tags":["routine-bump"],"created_at":"2026-12-17T07:10:00Z"},
	{"id":"card-3","subject":"example/other#2 follow-up","priority":"normal","tags":[" Signer-Broken "],"created_at":"2026-12-10T07:20:00Z"}
]`

func TestCitadelTriageShadowOutCardsJSON(t *testing.T) {
	dir := t.TempDir()
	in := writeFile(t, filepath.Join(dir, "cards.json"), shadowCardsJSON)
	outDir := filepath.Join(dir, "nested", "out")
	out := filepath.Join(outDir, "shadow.json")

	rep, err := runTriageCLI(t, "--cards-json", in, "--now", shadowRefNow, "--since", "24h", "--shadow-out", out, "--json")
	if err != nil {
		t.Fatalf("shadow run: %v", err)
	}
	// The old tagged card survives --since; non-interrupt tags stay batched.
	if rep.RawCards != 3 || rep.ImmediateCards != 1 || rep.BatchedCards != 2 || rep.ImmediateByReason["tag:signer-broken"] != 1 {
		t.Fatalf("report mismatch: %+v", rep)
	}
	sum, keys := readShadow(t, out)
	if sum.Mode != "shadow" || sum.SchemaVersion != 1 || sum.RawCards != 3 || sum.ImmediateCards != 1 || sum.BatchedCards != 2 || sum.DeliveredPrompts != 2 {
		t.Fatalf("shadow mismatch: %+v", sum)
	}
	if _, ok := keys["groups"]; ok {
		t.Fatalf("groups must be omitted without --verbose")
	}
	if _, ok := keys["schedule"]; ok {
		t.Fatalf("schedule must be omitted without --verbose")
	}
	if info, err := os.Stat(outDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("created parent mode: %v err=%v", info, err)
	}

	// Rewriting an existing regular file works, tightens mode, and leaves no temp files.
	if err := os.Chmod(out, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runTriageCLI(t, "--cards-json", in, "--now", shadowRefNow, "--shadow-out", out, "--json", "--verbose"); err != nil {
		t.Fatalf("verbose shadow run: %v", err)
	}
	sum, _ = readShadow(t, out)
	if len(sum.Groups) != 2 || len(sum.Schedule) != 2 {
		t.Fatalf("--verbose must populate groups/schedule: %+v", sum)
	}
	entries, err := os.ReadDir(outDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected only the artifact, got %v err=%v", entries, err)
	}
}

func TestCitadelTriageShadowOutMarkdownTagsAndDST(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "card-1.md"), "---\nid: card-1\nsubject: \"follow-up\"\npriority: normal\ntags: [escrow-expiring]\ncreated_at: \"2026-03-08T05:30:00Z\"\n---\nbody\n")
	writeFile(t, filepath.Join(dir, "card-2.md"), "---\nid: card-2\nsubject: \"follow-up\"\ntags:\n  - routine-bump\ncreated_at: \"2026-03-08T05:30:00Z\"\n---\nbody\n")
	out := filepath.Join(t.TempDir(), "shadow.json")
	if _, err := runTriageCLI(t, "--dir", dir, "--now", "2026-03-08T15:00:00Z", "--tz", "America/New_York", "--digest-hours", "2,9", "--shadow-out", out, "--json", "--verbose"); err != nil {
		t.Fatalf("shadow run: %v", err)
	}
	sum, _ := readShadow(t, out)
	if sum.Timezone != "America/New_York" || sum.ImmediateCards != 1 || sum.ImmediateByReason["tag:escrow-expiring"] != 1 {
		t.Fatalf("shadow mismatch: %+v", sum)
	}
	// 02:00 does not exist on the spring-forward day, so the batched card lands at 09:00 EDT.
	want := time.Date(2026, 3, 8, 13, 0, 0, 0, time.UTC)
	if len(sum.Schedule) != 2 || sum.Schedule[1].Immediate || !sum.Schedule[1].DeliverAt.Equal(want) {
		t.Fatalf("DST schedule mismatch: %+v", sum.Schedule)
	}
}

func TestCitadelTriageMalformedTagsFailClosed(t *testing.T) {
	for name, tags := range map[string]string{"scalar": "live-secret", "non_string": "[1]", "null_elem": "[null]", "map": "{a: b}"} {
		t.Run("yaml_"+name, func(t *testing.T) {
			dir := t.TempDir()
			writeFile(t, filepath.Join(dir, "card-1.md"), "---\ntags: "+tags+"\ncreated_at: \"2026-12-17T07:00:00Z\"\n---\nbody\n")
			if _, err := runTriageCLI(t, "--dir", dir, "--now", shadowRefNow, "--json"); err == nil {
				t.Fatalf("expected malformed YAML tags %q to fail", tags)
			}
		})
	}
	for name, tagsJSON := range map[string]string{"null_elem": `[null]`, "mixed_null": `["kev-exposed", null]`, "num_elem": `[1]`, "scalar": `"live-secret"`} {
		t.Run("json_"+name, func(t *testing.T) {
			in := writeFile(t, filepath.Join(t.TempDir(), "cards.json"),
				`[{"id":"c1","tags":`+tagsJSON+`,"created_at":"2026-12-17T07:00:00Z"}]`)
			if _, err := runTriageCLI(t, "--cards-json", in, "--now", shadowRefNow, "--json"); err == nil {
				t.Fatalf("expected malformed JSON tags %s to fail", tagsJSON)
			}
		})
	}
}

func TestCitadelTriageShadowOutRejectsUnsafeDestinations(t *testing.T) {
	base := t.TempDir()
	cardDir := filepath.Join(base, "cards")
	realDir := filepath.Join(base, "real")
	for _, d := range []string{cardDir, realDir} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	in := writeFile(t, filepath.Join(base, "cards.json"), shadowCardsJSON)
	card := writeFile(t, filepath.Join(cardDir, "card-1.md"), "---\ncreated_at: \"2026-12-17T07:00:00Z\"\n---\nbody\n")
	externalCardBody := "---\ncreated_at: \"2026-12-17T07:05:00Z\"\n---\nexternal body\n"
	externalCard := writeFile(t, filepath.Join(base, "external-card.md"), externalCardBody)
	cardAlias := filepath.Join(cardDir, "aliased.md")
	target := writeFile(t, filepath.Join(base, "target.json"), "untouched")
	link := filepath.Join(base, "link.json")
	dangling := filepath.Join(base, "dangling.json")
	linkDir := filepath.Join(base, "linkdir")
	for l, to := range map[string]string{
		link:      target,
		dangling:  filepath.Join(base, "missing.json"),
		linkDir:   realDir,
		cardAlias: externalCard,
	} {
		if err := os.Symlink(to, l); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
	}

	cases := map[string][]string{
		"empty":            {"--cards-json", in, "--shadow-out", ""},
		"blank":            {"--cards-json", in, "--shadow-out", "  "},
		"symlink":          {"--cards-json", in, "--shadow-out", link},
		"symlink_slash":    {"--cards-json", in, "--shadow-out", link + "/"},
		"regular_slash":    {"--cards-json", in, "--shadow-out", target + "/"},
		"dangling":         {"--cards-json", in, "--shadow-out", dangling},
		"directory":        {"--cards-json", in, "--shadow-out", realDir},
		"symlink_dir_leaf": {"--cards-json", in, "--shadow-out", linkDir},
		"file_parent":      {"--cards-json", in, "--shadow-out", filepath.Join(target, "shadow.json")},
		"input_json":       {"--cards-json", in, "--shadow-out", in},
		"input_card":       {"--dir", cardDir, "--shadow-out", card},
		"input_card_alias": {"--dir", cardDir, "--shadow-out", externalCard},
		"new_card":         {"--dir", cardDir, "--shadow-out", filepath.Join(cardDir, "new.md")},
	}
	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			cmd := citadelTriageCmd()
			var stdout bytes.Buffer
			cmd.SetOut(&stdout)
			cmd.SetErr(&bytes.Buffer{})
			cmd.SetArgs(append(args, "--now", shadowRefNow, "--json"))
			if err := cmd.Execute(); err == nil {
				t.Fatalf("expected rejection for %v", args)
			}
			if stdout.Len() != 0 {
				t.Fatalf("rejected run must not emit a report: %s", stdout.String())
			}
		})
	}

	for path, want := range map[string]string{target: "untouched", in: shadowCardsJSON, externalCard: externalCardBody} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Fatalf("%s changed: %q err=%v", path, got, err)
		}
	}
	for _, l := range []string{link, dangling, linkDir, cardAlias} {
		if info, err := os.Lstat(l); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("symlink %s not preserved: %v", l, err)
		}
	}
	for d, want := range map[string]int{realDir: 0, cardDir: 2} {
		if entries, err := os.ReadDir(d); err != nil || len(entries) != want {
			t.Fatalf("%s entries = %v err=%v, want %d", d, entries, err, want)
		}
	}
}

func TestCitadelTriageShadowOutConsistentParentSymlink(t *testing.T) {
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	if err := os.Mkdir(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(base, "linkdir")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	in := writeFile(t, filepath.Join(base, "cards.json"), shadowCardsJSON)

	// Both immediate symlink parent (e.g. /tmp/out.json on macOS) and symlink
	// grandparent (e.g. /tmp/sub/out.json) resolve consistently to realDir.
	for _, out := range []string{
		filepath.Join(linkDir, "immediate.json"),
		filepath.Join(linkDir, "sub", "grandparent.json"),
	} {
		if _, err := runTriageCLI(t, "--cards-json", in, "--now", shadowRefNow, "--shadow-out", out, "--json"); err != nil {
			t.Fatalf("shadow-out %s failed: %v", out, err)
		}
		info, err := os.Lstat(out)
		if err != nil {
			t.Fatalf("stat %s: %v", out, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %o, want 0600", out, info.Mode().Perm())
		}
	}
}
