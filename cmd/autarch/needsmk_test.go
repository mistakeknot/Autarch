package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"github.com/mistakeknot/autarch/internal/homeask"
	"github.com/mistakeknot/autarch/internal/serve"
)

// stubBB answers the whole filing protocol for an empty tasks service.
type stubBB struct {
	expectedOutcomeCapability string
	mu                        sync.Mutex
	calls                     [][]string
	desc                      string
	title                     string
	envs                      []string

	creates          int  // tasks create calls that wrote a card
	loseCreateAnswer bool // the card is written but the create answer is lost
	failComment      bool // the routing comment call fails
	card             bool // a card exists
	commented        bool
	thread           string
	updated          [][]string
	vizier           bool
	bound            string // when set, the tasks board is confirmed bound to this Home project
	linkedBBProject  string // optional BB project link for typed metadata fixtures
}

func (s *stubBB) run(_ context.Context, env []string, args ...string) homeask.BBResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, args)
	for _, kv := range env {
		if strings.HasPrefix(kv, "BB_THREAD_ID=") {
			s.envs = append(s.envs, strings.Join(args[:2], " ")+" "+kv)
		}
	}
	j := func(v string) homeask.BBResult { return homeask.BBResult{Stdout: []byte(v)} }
	switch strings.Join(args[:min(len(args), 3)], " ") {
	case "thread show " + os.Getenv("BB_THREAD_ID"), "thread show thr_owner":
		return j(`{"thread":{"id":` + strconv.Quote(args[2]) + `,"archivedAt":null,"deletedAt":null}}`)
	case "thread list --json":
		if s.vizier {
			return j(`[{"id":"thr_x","title":"Masaq' | vizier","pinnedAt":1,"archivedAt":null}]`)
		}
		return j(`[]`)
	case "home capabilities --json":
		return j(s.expectedOutcomeCapability)
	case "home get --card":
		return j(`{"task_id":"T1","project_id":"P1","state":"open","decision_state":"open","card_key":"P1-1"}`)
	case "home get --request":
		return j(`{"status":"absent"}`)
	case "tasks label list":
		return j(`{"labels":[{"name":"needs-mk"}]}`)
	case "tasks label create":
		return j(`{"label":{"name":"mk-move"}}`)
	case "tasks update T1":
		for i, a := range args {
			if a == "--description-file" {
				b, _ := os.ReadFile(args[i+1])
				s.desc = string(b)
			}
		}
		s.updated = append(s.updated, args)
		return j(`{"task":{"id":"T1"}}`)
	case "home binding P1":
		if s.bound == "" {
			return homeask.BBResult{Code: 1, Stderr: []byte("unexpected")}
		}
		return j(`{"home_project":` + strconv.Quote(s.bound) + `,"state":"confirmed"}`)
	case "tasks project list":
		return j(`{"projects":[{"id":"P1","name":"P1","prefix":"ONE","linkedBbProjectId":` + strconv.Quote(s.linkedBBProject) + `}]}`)
	case "tasks list --status":
		if s.card {
			return j(`{"tasks":[{"id":"T1","projectId":"P1","description":` + strconv.Quote(s.desc) + `}],"nextCursor":null}`)
		}
		return j(`{"tasks":[],"nextCursor":null}`)
	case "tasks create --project":
		for i, a := range args {
			if a == "--description-file" {
				b, _ := os.ReadFile(args[i+1])
				s.desc = string(b)
			}
		}
		s.card = true
		s.creates++
		if s.loseCreateAnswer {
			s.loseCreateAnswer = false
			return homeask.BBResult{Err: errors.New("deadline exceeded")}
		}
		return j(`{"task":{"id":"T1","projectId":"P1"}}`)
	case "tasks show T1":
		cm := `[]`
		if s.commented {
			cm = `[{"id":"c1","kind":"agent","threadId":"` + s.thread + `","createdAt":"2026-10-01T00:00:01Z"}]`
		}
		return j(`{"task":{"id":"T1","projectId":"P1","createdAt":"2026-10-01T00:00:00Z","title":` + strconv.Quote(s.title) + `,"description":` + strconv.Quote(s.desc) + `},"comments":` + cm + `}`)
	case "tasks comment T1":
		if s.failComment {
			return homeask.BBResult{Err: errors.New("deadline exceeded")}
		}
		thr := "thr_x"
		for _, kv := range env {
			if v, ok := strings.CutPrefix(kv, "BB_THREAD_ID="); ok {
				thr = v
			}
		}
		s.commented = true
		s.thread = thr
		return j(`{"comment":{"id":"c1","kind":"agent","threadId":"` + thr + `"}}`)
	}
	return homeask.BBResult{Code: 1, Stderr: []byte("unexpected")}
}

// serveCheckSet is true while a test installs its own checkFilingPreconditions.
var serveCheckSet bool

// Filing fixtures use a delivery day; policy tests inject their own clock.
func filingTestNow() time.Time { return time.Date(2026, 11, 13, 20, 0, 0, 0, time.UTC) }

func runNeedsMk(t *testing.T, s *stubBB, args ...string) (string, error) {
	t.Helper()
	old := newCardFiler
	newCardFiler = func() *homeask.CardFiler {
		return &homeask.CardFiler{Now: filingTestNow, Run: s.run, LockDir: t.TempDir()}
	}
	t.Cleanup(func() { newCardFiler = old })
	oldCheck := checkFilingPreconditions
	if !serveCheckSet {
		checkFilingPreconditions = func(string, string) error { return nil }
	}
	t.Cleanup(func() { checkFilingPreconditions = oldCheck })
	root := &cobra.Command{Use: "autarch", SilenceErrors: true}
	root.AddCommand(needsMkCmd())
	var out bytes.Buffer
	root.SetOut(&out)
	root.SetErr(&bytes.Buffer{})
	if len(args) > 0 && args[0] == "file" && !strings.Contains(t.Name(), "VizierOwnership") {
		args = filingOwnerArgs(args)
	}
	root.SetArgs(append([]string{"needs-mk"}, args...))
	err := root.Execute()
	return strings.TrimSpace(out.String()), err
}

func writeAsk(t *testing.T) string {
	p := filepath.Join(t.TempDir(), "ask.json")
	os.WriteFile(p, []byte(`{"project":"autarch","project_root":"/srv/autarch","question":"Ship it?","options":[{"id":"a","label":"A","kind":"ruling-only"},{"id":"b","label":"B","kind":"ruling-only"}]}`), 0o644)
	return p
}

func TestNeedsMkFileFilesAndPrintsTheCard(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	s := &stubBB{}
	out, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--blocks", "thread:thr_x", "--blocks", "bead:A-1", "--ask-file", writeAsk(t))
	if err != nil {
		t.Fatal(err)
	}
	var res homeask.CardResult
	if json.Unmarshal([]byte(out), &res) != nil || res.ID != "T1" || res.Replay || res.Key == "" {
		t.Fatalf("out=%q", out)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || len(c.Blocks) != 2 || c.Request.Key != res.Key {
		t.Fatalf("desc=%q err=%v", s.desc, err)
	}
	// the comment is run from the thread; nothing else is
	if len(s.envs) != 2 || !strings.HasPrefix(s.envs[0], "tasks create") || !strings.HasPrefix(s.envs[1], "tasks comment") {
		t.Fatalf("thread env: %v", s.envs)
	}
	// a derived key is stable across runs
	s2 := &stubBB{}
	out2, _ := runNeedsMk(t, s2, "file", "--project", "P1", "--title", "Ship?", "--blocks", "bead:A-1", "--blocks", "thread:thr_x", "--ask-file", writeAsk(t))
	var res2 homeask.CardResult
	json.Unmarshal([]byte(out2), &res2)
	if res2.Key != res.Key {
		t.Fatalf("keys differ: %s %s", res.Key, res2.Key)
	}
}

func TestNeedsMkFileRequiresThreadAndFlags(t *testing.T) {
	s := &stubBB{}
	t.Setenv("BB_THREAD_ID", "")
	_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t))
	if exitCode(err) != 2 || !strings.Contains(err.Error(), "BB_THREAD_ID") || len(s.calls) != 0 {
		t.Fatalf("err=%v calls=%v", err, s.calls)
	}
	t.Setenv("BB_THREAD_ID", "thread-x")
	for _, args := range [][]string{
		{"file", "--title", "x", "--ask-file", writeAsk(t)},
		{"file", "--project", "P1", "--ask-file", writeAsk(t)},
		{"file", "--project", "P1", "--title", "x"},
		{"file", "--project", "P1", "--title", "x", "--ask-file", "/nonexistent"},
	} {
		if _, err := runNeedsMk(t, s, args...); exitCode(err) != 2 {
			t.Errorf("%v: err=%v", args, err)
		}
	}
	if len(s.calls) != 0 {
		t.Fatalf("bb was run: %v", s.calls)
	}
}

func TestNeedsMkFileRootRunHashesTheScript(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	script := filepath.Join(t.TempDir(), "run.sh")
	os.WriteFile(script, []byte("#!/bin/sh\necho hi\n"), 0o755)
	sum := sha256.Sum256([]byte("#!/bin/sh\necho hi\n"))
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t), "--root-run", "script="+script+",timeout=30,set=deploy"); err != nil {
		t.Fatal(err)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || c.RootRun == nil || c.RootRun.SHA256 != hex.EncodeToString(sum[:]) || c.RootRun.Timeout != 30 {
		t.Fatalf("%+v %v", c.RootRun, err)
	}
	for _, bad := range []string{"script=rel.sh,timeout=30,set=a", "script=" + script + ",timeout=x,set=a", "script=" + script + ",timeout=30", "script=" + script + ",timeout=30,set=-bad"} {
		if _, err := runNeedsMk(t, &stubBB{}, "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t), "--root-run", bad); exitCode(err) != 2 {
			t.Errorf("%q: err=%v", bad, err)
		}
	}
}

func TestNeedsMkFileHomeDownIsExit3(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	old := newCardFiler
	oldCheck := checkFilingPreconditions
	checkFilingPreconditions = func(string, string) error { return nil }
	t.Cleanup(func() { newCardFiler = old; checkFilingPreconditions = oldCheck })
	newCardFiler = func() *homeask.CardFiler {
		return &homeask.CardFiler{Now: filingTestNow, LockDir: t.TempDir(), Run: func(context.Context, []string, ...string) homeask.BBResult {
			return homeask.BBResult{Code: 3, Stderr: []byte("not ready")}
		}}
	}
	root := &cobra.Command{Use: "autarch", SilenceErrors: true}
	root.AddCommand(needsMkCmd())
	root.SetOut(&bytes.Buffer{})
	root.SetErr(&bytes.Buffer{})
	root.SetArgs(filingOwnerArgs([]string{"needs-mk", "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t)}))
	if err := root.Execute(); exitCode(err) != 3 {
		t.Fatalf("err=%v", err)
	}
}

func TestNeedsMkFileRejectsNonObjectAskJSON(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	for _, body := range []string{"null", "[]", `"s"`, "7", "true"} {
		p := filepath.Join(t.TempDir(), "ask.json")
		os.WriteFile(p, []byte(body), 0o644)
		s := &stubBB{}
		_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", p)
		if exitCode(err) != 2 {
			t.Fatalf("%s: want usage error (exit 2), got %v", body, err)
		}
	}
}

func fileWithCheck(t *testing.T, s *stubBB, check func(string, string) error) error {
	t.Helper()
	t.Setenv("BB_THREAD_ID", "thread-x")
	old := checkFilingPreconditions
	checkFilingPreconditions = check
	serveCheckSet = true
	t.Cleanup(func() { checkFilingPreconditions = old; serveCheckSet = false })
	_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--ask-file", writeAsk(t))
	return err
}

// with serve down, filing stops before it touches bb, exits 3 and says why.
func TestNeedsMkFileServeDownCreatesNothing(t *testing.T) {
	s := &stubBB{}
	err := fileWithCheck(t, s, func(string, string) error {
		return fmt.Errorf("%w: %w", homeask.ErrHomeDown, serve.ErrNotRunning)
	})
	if exitCode(err) != 3 || !strings.Contains(err.Error(), "autarch serve is not running") {
		t.Fatalf("exit=%d err=%v", exitCode(err), err)
	}
	if w := writeCalls(s); len(w) != 0 || s.creates != 0 {
		t.Fatalf("bb wrote: %v", w)
	}
}

// a project_root serve does not resolve is refused at file time, exit 2.
func TestNeedsMkFileRefusesAnUnresolvedRoot(t *testing.T) {
	s := &stubBB{}
	var got string
	err := fileWithCheck(t, s, func(_, root string) error {
		got = root
		return fmt.Errorf("%w: project_root %q is not a project root serve resolves", homeask.ErrInvalid, root)
	})
	if got != "/srv/autarch" || exitCode(err) != 2 {
		t.Fatalf("root=%q exit=%d err=%v", got, exitCode(err), err)
	}
	if w := writeCalls(s); len(w) != 0 {
		t.Fatalf("bb wrote: %v", w)
	}
}

// writeCalls are the bb calls other than the read-only project-binding lookup that runs before the serve probe.
func writeCalls(s *stubBB) [][]string {
	var w [][]string
	for _, c := range s.calls {
		if k := strings.Join(c[:min(len(c), 2)], " "); k != "tasks project" && k != "home binding" && k != "thread list" && k != "thread show" && k != "home get" && k != "home capabilities" && k != "tasks list" && k != "tasks show" {
			w = append(w, c)
		}
	}
	return w
}

func writeMove(t *testing.T, body string) string {
	p := filepath.Join(t.TempDir(), "move.json")
	os.WriteFile(p, []byte(body), 0o644)
	return p
}

const prMoveJSON = `{"schema":"home-move/v1","kind":"pr","pr":{"url":"https://github.com/o/r/pull/12"}}`

func TestNeedsMkFileMoveWithoutAskFileSynthesizesARulingOnlyAsk(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	s := &stubBB{}
	out, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Merge the fix", "--move", writeMove(t, prMoveJSON))
	if err != nil {
		t.Fatal(err)
	}
	var res homeask.CardResult
	if json.Unmarshal([]byte(out), &res) != nil || res.ID != "T1" {
		t.Fatalf("out=%q", out)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || c.Move == nil || c.Move.Kind != "pr" {
		t.Fatalf("desc=%q err=%v", s.desc, err)
	}
	if !strings.Contains(s.desc, `"kind":"ruling-only"`) || strings.Contains(s.desc, "needs-context") {
		t.Fatalf("the synthesized ask is not ruling-only: %s", s.desc)
	}
	// Home opens no moves (bead mk-1k8pg): the decision itself names the PR and offers Done.
	if q := c.Ask["question"]; q != "Merge the fix\n\nhttps://github.com/o/r/pull/12" {
		t.Fatalf("question = %q", q)
	}
	if !strings.Contains(s.desc, `{"id":"done","kind":"ruling-only","label":"Done"}`) && !strings.Contains(s.desc, `{"id":"done","label":"Done","kind":"ruling-only"}`) {
		t.Fatalf("no Done option: %s", s.desc)
	}
	labels := 0
	for _, c := range s.calls {
		if strings.HasPrefix(strings.Join(c, " "), "tasks create") {
			for i, a := range c {
				if a == "--label" && c[i+1] == "mk-move" {
					labels++
				}
			}
		}
	}
	if labels != 1 {
		t.Fatalf("the card was not created with the mk-move label: %v", s.calls)
	}
}

func TestMoveOnlyAskSaysWhatTheMoveAsks(t *testing.T) {
	sha := strings.Repeat("a", 64)
	for _, tc := range []struct{ move, want string }{
		{`{"schema":"home-move/v1","kind":"script","script":{"path":"/opt/run.sh","sha256":"` + sha + `","args":["--day","x=1"]}}`, "T\n\nRun: bash /opt/run.sh --day x=1\nsha256: " + sha},
		{`{"schema":"home-move/v1","kind":"read","read":{"url":"https://github.com/o/r/blob/main/plan.md"}}`, "T\n\nhttps://github.com/o/r/blob/main/plan.md"},
		{`{"schema":"home-move/v1","kind":"context","context":{"need":"Which day?"}}`, "T\n\nWhich day?"},
	} {
		mv, err := homeask.ParseMove(tc.move)
		if err != nil {
			t.Fatal(err)
		}
		if q := moveOnlyAsk(" T ", mv.Raw)["question"]; q != tc.want {
			t.Errorf("%s: question = %q, want %q", tc.move, q, tc.want)
		}
	}
	long, _ := homeask.ParseMove(`{"schema":"home-move/v1","kind":"context","context":{"need":"` + strings.Repeat("é", 3000) + `"}}`)
	if q := moveOnlyAsk("T", long.Raw)["question"].(string); !strings.Contains(q, strings.Repeat("é", 3000)) {
		t.Errorf("a need under the 8000 limit is kept whole in the question, got %d runes", len([]rune(q)))
	}
	full, _ := homeask.ParseMove(`{"schema":"home-move/v1","kind":"context","context":{"need":"` + strings.Repeat("😀", 8000) + `"}}`)
	if q := moveOnlyAsk("T", full.Raw)["question"].(string); len([]rune(q)) != 8000 {
		t.Errorf("a question is cut to the 8000-character limit, got %d runes", len([]rune(q)))
	}
}

func TestNeedsMkFileRefusesABadMoveBeforeAnyCall(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	for name, body := range map[string]string{
		"not json":      "run it",
		"unknown field": `{"schema":"home-move/v1","kind":"pr","pr":{"url":"https://github.com/o/r/pull/1"},"cmd":"x"}`,
		"bad pr":        `{"schema":"home-move/v1","kind":"pr","pr":{"url":"https://example.com/x"}}`,
		"shell arg":     `{"schema":"home-move/v1","kind":"script","script":{"path":"/a/b","sha256":"` + strings.Repeat("a", 64) + `","args":["$(id)"]}}`,
	} {
		s := &stubBB{}
		_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "T", "--move", writeMove(t, body))
		var ue *usageError
		if !errors.As(err, &ue) || len(s.calls) != 0 {
			t.Fatalf("%s: err=%v calls=%v", name, err, s.calls)
		}
	}
}

func TestNeedsMkAdoptMoveAttachesAndRepeats(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--ask-file", writeAsk(t)); err != nil {
		t.Fatal(err)
	}
	out, err := runNeedsMk(t, s, "adopt-move", "--card", "T1", "--move", writeMove(t, prMoveJSON))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, `"replay":false`) || len(s.updated) != 1 {
		t.Fatalf("out=%q updated=%v", out, s.updated)
	}
	if c, err := homeask.ParseCard(s.desc); err != nil || c.Move == nil {
		t.Fatalf("desc=%q err=%v", s.desc, err)
	}
	out, err = runNeedsMk(t, s, "adopt-move", "--card", "T1", "--move", writeMove(t, prMoveJSON))
	if err != nil || !strings.Contains(out, `"replay":true`) || len(s.updated) != 1 {
		t.Fatalf("repeat: out=%q err=%v updated=%d", out, err, len(s.updated))
	}
	t.Setenv("BB_THREAD_ID", "")
	if _, err := runNeedsMk(t, s, "adopt-move", "--card", "T1", "--move", writeMove(t, prMoveJSON)); err == nil {
		t.Fatal("adopt without a thread succeeded")
	}
}

func TestReadMoveFileTakesAFullEightThousandCharacterNeed(t *testing.T) {
	p := filepath.Join(t.TempDir(), "move.json")
	body := `{"schema":"home-move/v1","kind":"context","context":{"need":"` + strings.Repeat("😀", 8000) + `"}}`
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readMoveFile(p); err != nil {
		t.Errorf("a 8000-character need (%d bytes) is refused: %v", len(body), err)
	}
}

// A card without a Request line shows in Home as "Request line missing" and mk cannot act on it. The filer
// must refuse before it calls bb, and the error must name the missing field.
func TestNeedsMkFileRefusesAnEmptyRequestKey(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	for _, rq := range []string{"", "   ", "a b"} {
		s := &stubBB{}
		_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t), "--request", rq)
		if exitCode(err) != 2 || err == nil || !strings.Contains(err.Error(), "--request") || !strings.Contains(err.Error(), "Request line") {
			t.Errorf("--request %q: err=%v", rq, err)
		}
		if len(s.calls) != 0 || s.creates != 0 {
			t.Errorf("--request %q: bb was run: %v", rq, s.calls)
		}
	}
}

// Without --request the filer derives a key, so the card it writes always carries a parseable Request line.
func TestNeedsMkFileAlwaysWritesARequestLine(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", writeAsk(t)); err != nil {
		t.Fatal(err)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || c.Request.Key == "" || c.Request.Identity == "" {
		t.Fatalf("card=%+v err=%v desc=%q", c, err, s.desc)
	}
}

// bead mk-tv70n.7: --urgency blocker rides in the card's ask; any other value is refused before anything is created.
func TestNeedsMkFileUrgencyBlocker(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--urgency", "blocker", "--stopped", "Release waits", "--ask-file", writeAsk(t)); err != nil {
		t.Fatal(err)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || c.Ask["urgency"] != "blocker" {
		t.Fatalf("urgency not carried: %v %v", c.Ask, err)
	}
	// without the flag the field is absent
	s2 := &stubBB{}
	if _, err := runNeedsMk(t, s2, "file", "--project", "P1", "--title", "Ship?", "--ask-file", writeAsk(t)); err != nil {
		t.Fatal(err)
	}
	if c2, _ := homeask.ParseCard(s2.desc); c2.Ask["urgency"] != nil {
		t.Fatalf("urgency set without the flag: %v", c2.Ask)
	}
}

func TestNeedsMkFileUrgencyFromAskJSON(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	p := filepath.Join(t.TempDir(), "ask.json")
	os.WriteFile(p, []byte(`{"project":"autarch","project_root":"/srv/autarch","question":"Ship it?","urgency":"blocker","stopped":"Release waits","options":[{"id":"a","label":"A","kind":"ruling-only"},{"id":"b","label":"B","kind":"ruling-only"}]}`), 0o644)
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--ask-file", p); err != nil {
		t.Fatal(err)
	}
	if c, _ := homeask.ParseCard(s.desc); c.Ask["urgency"] != "blocker" {
		t.Fatalf("ask JSON urgency lost: %v", c.Ask)
	}
}

func TestNeedsMkFileRefusesOtherUrgency(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	s := &stubBB{}
	_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--urgency", "high", "--ask-file", writeAsk(t))
	if exitCode(err) != 2 {
		t.Fatalf("flag: want exit 2, got %v", err)
	}
	p := filepath.Join(t.TempDir(), "ask.json")
	os.WriteFile(p, []byte(`{"project":"autarch","project_root":"/srv/autarch","question":"Q?","urgency":"soon","options":[{"id":"a","label":"A","kind":"ruling-only"},{"id":"b","label":"B","kind":"ruling-only"}]}`), 0o644)
	_, err = runNeedsMk(t, s, "file", "--project", "P1", "--title", "x", "--ask-file", p)
	if exitCode(err) != 2 {
		t.Fatalf("json: want exit 2, got %v", err)
	}
	if len(s.envs) != 0 {
		t.Fatalf("a refused urgency created something: %v", s.envs)
	}
}

func TestNeedsMkFileRequiresStopped(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	s := &stubBB{}
	_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--urgency", "blocker", "--ask-file", writeAsk(t))
	if exitCode(err) != 2 {
		t.Fatalf("want usage refusal, got %v", err)
	}
	for _, word := range []string{"stopped", "without blocker urgency", "no phone push"} {
		if !strings.Contains(err.Error(), word) {
			t.Errorf("missing %q: %v", word, err)
		}
	}
	if len(s.envs) != 0 {
		t.Fatalf("refusal contacted Home: %v", s.envs)
	}
}

func TestNeedsMkStoppedOverride(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thread-x")
	p := writeAsk(t)
	raw, _ := os.ReadFile(p)
	var ask map[string]any
	json.Unmarshal(raw, &ask)
	ask["urgency"] = "invalid"
	ask["stopped"] = "JSON text"
	raw, _ = json.Marshal(ask)
	os.WriteFile(p, raw, 0600)
	s := &stubBB{}
	_, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Ship?", "--ask-file", p, "--urgency", "blocker", "--stopped", "  Release waits  ")
	if err != nil {
		t.Fatal(err)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil || c.Ask["stopped"] != "Release waits" {
		t.Fatalf("override not trimmed and carried: %v %v", c, err)
	}
}

func TestNeedsMkLegacyBlockerReaders(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	for _, operation := range []string{"same request", "supersedes", "adopt"} {
		t.Run(operation, func(t *testing.T) {
			p := writeAsk(t)
			raw, _ := os.ReadFile(p)
			var ask map[string]any
			json.Unmarshal(raw, &ask)
			ask["urgency"] = "blocker"
			ask["ask_key"] = "legacy-release"
			ask["schema"] = "home-ask/v2"
			req := homeask.CardRequest{Project: "P1", Title: "Ship?", Key: "legacy-request", Thread: "thr_x", Ask: ask}
			ident, err := homeask.RequestIdentity(req)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ = json.Marshal(ask)
			desc := fmt.Sprintf("Ship it?\n\nBlocks: bead:example\nRequest: legacy-request sha256:%s\n\n```home-ask\n%s\n```\n", ident, raw)
			s := &stubBB{desc: desc, card: true, commented: true, thread: "thr_x"}
			if _, err := homeask.ParseCard(desc); err != nil {
				t.Fatalf("legacy read: %v", err)
			}
			if operation == "adopt" {
				_, err = runNeedsMk(t, s, "adopt-move", "--card", "T1", "--move", writeMove(t, prMoveJSON))
			} else {
				delete(ask, "schema")
				ask["stopped"] = "Release waits"
				raw, _ = json.Marshal(ask)
				os.WriteFile(p, raw, 0600)
				args := []string{"file", "--project", "P1", "--title", "Ship?", "--ask-file", p, "--request", "legacy-request"}
				if operation == "supersedes" {
					args = append(args, "--supersedes", "T1")
				}
				_, err = runNeedsMk(t, s, args...)
			}
			if err != nil {
				t.Fatal(err)
			}
			if !s.card || s.creates != 0 || len(s.updated) != 1 {
				t.Fatalf("created=%d updates=%d", s.creates, len(s.updated))
			}
		})
	}
}

func TestNeedsMkFileKeepOpenFlagAndOption(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	s := &stubBB{}
	if _, err := runNeedsMk(t, s, "file", "--project", "P1", "--title", "Keep open?", "--keep-open", "--ask-file", writeAsk(t)); err != nil {
		t.Fatal(err)
	}
	c, err := homeask.ParseCard(s.desc)
	if err != nil {
		t.Fatalf("ParseCard: %v", err)
	}
	v1, err := c.ToV1("thr_x")
	if err != nil || !v1.KeepOpen {
		t.Fatalf("expected top-level keep_open=true, got %+v err=%v", v1, err)
	}

	optAsk := filepath.Join(t.TempDir(), "opt-keep-open.json")
	if err := os.WriteFile(optAsk, []byte(`{"project":"autarch","project_root":"/srv/autarch","question":"Keep going?","options":[{"id":"a","label":"Continue","kind":"ruling-only","keep_open":true},{"id":"b","label":"Done","kind":"ruling-only"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	s2 := &stubBB{}
	if _, err := runNeedsMk(t, s2, "file", "--project", "P1", "--title", "Option keep open?", "--ask-file", optAsk); err != nil {
		t.Fatal(err)
	}
	c2, err := homeask.ParseCard(s2.desc)
	if err != nil {
		t.Fatalf("ParseCard option keep_open: %v", err)
	}
	v1Opt, err := c2.ToV1("thr_x")
	if err != nil || v1Opt.KeepOpen || !v1Opt.Options[0].KeepOpen || v1Opt.Options[1].KeepOpen {
		t.Fatalf("expected option-level keep_open on option a only, got %+v err=%v", v1Opt, err)
	}
}

// Existing filing fixtures name an explicit live owner under the ownership contract.
func filingOwnerArgs(args []string) []string {
	for _, a := range args {
		if a == "--owner-thread" || a == "--vizier-owned" {
			return args
		}
	}
	return append(args, "--owner-thread", os.Getenv("BB_THREAD_ID"))
}
