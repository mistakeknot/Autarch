package homeask

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

const (
	prTargetHead         = "0123456789abcdef0123456789abcdef01234567"
	prTargetJSON         = `{"head":"` + prTargetHead + `","number":42,"repo":"fixture/example"}`
	prTargetReader       = `{"schema":1,"pr_target":[1]}`
	prTargetLegacyReader = `{"schema":1,"expected_outcome":[1]}`
	prTargetV2OnlyReader = `{"schema":1,"pr_target":[2]}`
)

func prTargetFixture(t *testing.T) (*memBB, *CardFiler, CardRequest, *BBResult) {
	t.Helper()
	t.Setenv(EnvCardWeekdayHold, "off")
	bb, f, req, capability := outcomeFilingFixture(t)
	f.ConfigDir = t.TempDir()
	*capability = BBResult{Stdout: []byte(prTargetReader)}
	return bb, f, req, capability
}

func prTargetFilingBytes(t *testing.T, f *CardFiler) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.StateDir, "filings.json"))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func prTargetFilingEntry(t *testing.T, f *CardFiler, key string) filingEntry {
	t.Helper()
	state, _, unlock, err := f.openState()
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	entry, ok := state[key]
	if !ok {
		t.Fatalf("missing persisted filing for %s", key)
	}
	return entry
}

func assertPRTargetCard(t *testing.T, desc string) Card {
	t.Helper()
	card, err := ParseCard(desc)
	if err != nil {
		t.Fatal(err)
	}
	ask, err := card.ToV1("thr_fixture")
	if err != nil || string(ask.PRTarget) != prTargetJSON {
		t.Fatalf("stored PR target = %s, err = %v", ask.PRTarget, err)
	}
	return card
}

func TestPRTargetHeldRelease(t *testing.T) {
	for _, tc := range []struct{ name, incompatibleReader string }{
		{"capability retained", ""},
		{"capability lost then restored", prTargetLegacyReader},
		{"v2-only reader then v1 restored", prTargetV2OnlyReader},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			bb, f, req, capability := prTargetFixture(t)
			req.Ask["pr_target"] = json.RawMessage(prTargetJSON)
			req.NonBlocking = true
			if queued, err := f.FileCard(ctx, req); err != nil || !queued.Queued {
				t.Fatalf("queue PR target: %+v, %v", queued, err)
			}
			queued := prTargetFilingEntry(t, f, req.Key)
			if !queued.Held || queued.Attempted || queued.DeliveredCard != "" ||
				bb.count("tasks", "create") != 0 || bb.count("home", "capabilities") != 1 {
				t.Fatalf("want an unattempted hold and one admission probe: %+v, calls %v", queued, bb.calls)
			}
			probes := bb.count("home", "capabilities")
			if tc.incompatibleReader != "" {
				before := prTargetFilingBytes(t, f)
				*capability = BBResult{Stdout: []byte(tc.incompatibleReader)}
				report, err := f.ReleaseDetailed(ctx)
				if !errors.Is(err, ErrHomeDown) || !strings.Contains(report.Failures[req.Key], "pr_target reader capability v1 unavailable") || len(report.Groups) != 0 {
					t.Fatalf("want held-release refusal for PR support: %+v, %v", report, err)
				}
				probes++
				if !bytes.Equal(prTargetFilingBytes(t, f), before) || bb.count("home", "capabilities") != probes ||
					bb.count("tasks", "create") != 0 || bb.count("tasks", "update") != 0 || bb.count("tasks", "comment") != 0 {
					t.Fatalf("refused release changed filing state or wrote a card: %v", bb.calls)
				}
				*capability = BBResult{Stdout: []byte(prTargetReader)}
			}
			report, err := f.ReleaseDetailed(ctx)
			cards := report.Groups["other"]
			if err != nil || len(cards) != 1 || len(bb.tasks) != 1 || cards[0].ID != bb.tasks[0].ID || cards[0].Replay ||
				bb.count("home", "capabilities") != probes+1 || bb.count("tasks", "create") != 1 || bb.count("tasks", "comment") != 1 {
				t.Fatalf("want one fresh release with a capability probe: %+v, %v, calls %v", report, err, bb.calls)
			}
			assertPRTargetCard(t, bb.tasks[0].Desc)
			delivered := prTargetFilingEntry(t, f, req.Key)
			if delivered.Held || delivered.Refunded || delivered.DeliveredCard != cards[0].ID || delivered.Identity != queued.Identity {
				t.Fatalf("release did not finalize the original filing: %+v", delivered)
			}
			before := prTargetFilingBytes(t, f)
			retry, err := f.ReleaseDetailed(ctx)
			if err != nil || len(retry.Groups) != 0 || !bytes.Equal(prTargetFilingBytes(t, f), before) ||
				bb.count("tasks", "create") != 1 || bb.count("home", "capabilities") != probes+1 {
				t.Fatalf("released filing was processed again: %+v, %v, calls %v", retry, err, bb.calls)
			}
		})
	}
}

func TestPRTargetHeldReleaseResumesAttemptBeforeProbe(t *testing.T) {
	ctx := context.Background()
	bb, f, req, capability := prTargetFixture(t)
	req.Ask["pr_target"] = json.RawMessage(prTargetJSON)
	req.NonBlocking = true
	if queued, err := f.FileCard(ctx, req); err != nil || !queued.Queued {
		t.Fatalf("queue PR target: %+v, %v", queued, err)
	}
	restore := failFixtureRouting(bb)
	_, err := f.ReleaseDetailed(ctx)
	restore()
	if !errors.Is(err, ErrOutcomeUnknown) || len(bb.tasks) != 1 || len(bb.tasks[0].Comments) != 0 {
		t.Fatalf("want stored body and interrupted routing: %v, calls %v", err, bb.calls)
	}
	if entry := prTargetFilingEntry(t, f, req.Key); !entry.Held || !entry.Attempted || entry.DeliveredCard != "" {
		t.Fatalf("want persisted attempted hold: %+v", entry)
	}
	original := bb.tasks[0].Desc
	assertPRTargetCard(t, original)
	*capability = BBResult{Stdout: []byte(prTargetLegacyReader)}
	probes, comments := bb.count("home", "capabilities"), bb.count("tasks", "comment")
	resumed := bb.filer()
	resumed.StateDir, resumed.LockDir, resumed.ConfigDir = f.StateDir, f.LockDir, f.ConfigDir
	report, err := resumed.ReleaseDetailed(ctx)
	cards := report.Groups["other"]
	if err != nil || len(cards) != 1 || !cards[0].Replay || cards[0].ID != bb.tasks[0].ID ||
		bb.count("home", "capabilities") != probes || bb.count("tasks", "create") != 1 || bb.count("tasks", "update") != 0 ||
		bb.tasks[0].Desc != original || bb.count("tasks", "comment") != comments+1 ||
		len(bb.tasks[0].Comments) != 1 || AskingThread(bb.tasks[0].Comments) != req.Thread {
		t.Fatalf("want routing repair on the existing body before any probe: %+v, %v, calls %v", report, err, bb.calls)
	}
	if entry := prTargetFilingEntry(t, resumed, req.Key); entry.Held || entry.Refunded || entry.DeliveredCard != cards[0].ID {
		t.Fatalf("recovery did not finalize the attempted filing: %+v", entry)
	}
}

func TestPRTargetOnlyEditThroughWriter(t *testing.T) {
	ctx := context.Background()
	bb, f, req, capability := prTargetFixture(t)
	req.Ask["ask_key"] = "fixture-pr-choice"
	first, err := f.FileOrUpdateCard(ctx, req, "")
	if err != nil || len(bb.tasks) != 1 || bb.count("home", "capabilities") != 0 {
		t.Fatalf("plain card filing: %+v, %v, calls %v", first, err, bb.calls)
	}
	original := bb.tasks[0].Desc
	originalCard, err := ParseCard(original)
	if err != nil {
		t.Fatal(err)
	}
	before := prTargetFilingBytes(t, f)
	req.Key = "fixture-pr-edit"
	req.Ask["pr_target"] = json.RawMessage(prTargetJSON)
	for i, reader := range []string{prTargetLegacyReader, prTargetV2OnlyReader} {
		*capability = BBResult{Stdout: []byte(reader)}
		if _, err := f.FileOrUpdateCard(ctx, req, ""); !errors.Is(err, ErrHomeDown) || !strings.Contains(err.Error(), "pr_target reader capability v1 unavailable") {
			t.Fatalf("want PR capability refusal for metadata-only edit with reader %s: %v", reader, err)
		}
		if !bytes.Equal(prTargetFilingBytes(t, f), before) || bb.tasks[0].Desc != original ||
			bb.count("tasks", "create") != 1 || bb.count("tasks", "update") != 0 || bb.count("tasks", "comment") != 1 || bb.count("home", "capabilities") != i+1 {
			t.Fatalf("refused edit with reader %s changed the existing card or filing state: %v", reader, bb.calls)
		}
	}
	*capability = BBResult{Stdout: []byte(prTargetReader)}
	updated, err := f.FileOrUpdateCard(ctx, req, "")
	if err != nil || !updated.Updated || updated.ID != first.ID || bb.count("tasks", "create") != 1 ||
		bb.count("tasks", "update") != 1 || bb.count("tasks", "comment") != 1 || bb.count("home", "capabilities") != 3 {
		t.Fatalf("want one in-place edit after capability recovery: %+v, %v, calls %v", updated, err, bb.calls)
	}
	card := assertPRTargetCard(t, bb.tasks[0].Desc)
	delete(card.Ask, "pr_target")
	if !reflect.DeepEqual(card, originalCard) || AskingThread(bb.tasks[0].Comments) != req.Thread {
		t.Fatalf("metadata edit changed the rest of the card or its routing: %+v", card)
	}
	if entry := prTargetFilingEntry(t, f, req.Key); entry.Held || !entry.Uncharged || entry.DeliveredCard != first.ID {
		t.Fatalf("want a finalized, uncharged edit of the original card: %+v", entry)
	}
}

func TestNormalizeRejectsMalformedPRTarget(t *testing.T) {
	ask := Ask{
		V: 1, Kind: "decide", Project: "example", ProjectRoot: "/fixture", Asker: "thread",
		Thread: "thr_fixture", Question: "Proceed?", Options: []Option{{ID: "yes", Label: "Proceed"}, {ID: "no", Label: "Wait"}},
		PRTarget: json.RawMessage(prTargetJSON),
	}
	if valid, err := Normalize(ask); err != nil || string(valid.PRTarget) != prTargetJSON {
		t.Fatalf("valid control did not retain its target: %s, %v", valid.PRTarget, err)
	}
	for _, tc := range []struct{ name, target string }{
		{"invalid JSON", `{"repo":`},
		{"null", `null`},
		{"array", `[` + prTargetJSON + `]`},
		{"invalid repository", strings.Replace(prTargetJSON, `fixture/example`, `example`, 1)},
		{"zero number", strings.Replace(prTargetJSON, `:42,`, `:0,`, 1)},
		{"fractional number", strings.Replace(prTargetJSON, `:42,`, `:42.5,`, 1)},
		{"missing head", `{"repo":"fixture/example","number":42}`},
		{"short head", strings.Replace(prTargetJSON, prTargetHead, prTargetHead[:8], 1)},
		{"uppercase head", strings.Replace(prTargetJSON, prTargetHead, strings.ToUpper(prTargetHead), 1)},
		{"extra field", strings.TrimSuffix(prTargetJSON, "}") + `,"base":"main"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ask.PRTarget = json.RawMessage(tc.target)
			_, err := Normalize(ask)
			var validation *ValidationError
			if !errors.As(err, &validation) || len(validation.Problems) != 1 || validation.Problems[0].Field != "pr_target" {
				t.Fatalf("want a pr_target validation problem for %s, got %v", tc.target, err)
			}
		})
	}
}

type numberSpellingsFixture struct {
	Valid []struct {
		Identity, Revision string
		Equivalent         []string
	}
	Invalid []string
}

var canonicalDecimalPRNumber = regexp.MustCompile(`^[1-9][0-9]*$`)

func readNumberSpellingsFixture(raw []byte) (numberSpellingsFixture, error) {
	const fixture = "number-spellings.json"
	var spellings numberSpellingsFixture
	if err := json.Unmarshal(raw, &spellings); err != nil {
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) && typeErr.Field == "Valid" && typeErr.Type == reflect.TypeOf(spellings.Valid) {
			return numberSpellingsFixture{}, fmt.Errorf("%s: valid must be a nonempty array", fixture)
		}
		return numberSpellingsFixture{}, fmt.Errorf("%s: %w", fixture, err)
	}
	if len(spellings.Valid) == 0 {
		return numberSpellingsFixture{}, fmt.Errorf("%s: valid must be a nonempty array", fixture)
	}
	for i, group := range spellings.Valid {
		if len(group.Equivalent) == 0 {
			return numberSpellingsFixture{}, fmt.Errorf("%s: valid[%d].equivalent has no first spelling", fixture, i)
		}
		if first := group.Equivalent[0]; !canonicalDecimalPRNumber.MatchString(first) {
			return numberSpellingsFixture{}, fmt.Errorf("%s: valid[%d].equivalent[0] must be a canonical decimal integer, got %q", fixture, i, first)
		}
	}
	return spellings, nil
}

func TestPRTargetNumberSpellingsFixture(t *testing.T) {
	for _, tc := range []struct{ name, fixture, diagnostic string }{
		{"missing valid", `{"invalid":[]}`, "valid must be a nonempty array"},
		{"empty valid", `{"valid":[],"invalid":[]}`, "valid must be a nonempty array"},
		{"non-array valid", `{"valid":{},"invalid":[]}`, "valid must be a nonempty array"},
		{"missing equivalent", `{"valid":[{}],"invalid":[]}`, "valid[0].equivalent has no first spelling"},
		{"empty equivalent", `{"valid":[{"equivalent":[]}],"invalid":[]}`, "valid[0].equivalent has no first spelling"},
		{"decimal first", `{"valid":[{"equivalent":["211.0","211"]}],"invalid":[]}`, "valid[0].equivalent[0] must be a canonical decimal integer"},
		{"exponent first", `{"valid":[{"equivalent":["2.11e2","211"]}],"invalid":[]}`, "valid[0].equivalent[0] must be a canonical decimal integer"},
		{"leading zero", `{"valid":[{"equivalent":["0211","211"]}],"invalid":[]}`, "valid[0].equivalent[0] must be a canonical decimal integer"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := readNumberSpellingsFixture([]byte(tc.fixture))
			if err == nil || !strings.Contains(err.Error(), "number-spellings.json: "+tc.diagnostic) {
				t.Fatalf("want fixture diagnostic %q, got %v", tc.diagnostic, err)
			}
		})
	}
}

func TestPRTargetNumberSpellings(t *testing.T) {
	const fixtureDir = "../../testdata/pr-target-writer/"
	description, err := os.ReadFile(fixtureDir + "flag-only.md")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(fixtureDir + "number-spellings.json")
	if err != nil {
		t.Fatal(err)
	}
	spellings, err := readNumberSpellingsFixture(raw)
	if err != nil {
		t.Fatal(err)
	}
	read := func(number string) (Ask, error) {
		desc := strings.Replace(string(description), `"number":211,`, `"number":`+number+`,`, 1)
		card, err := ParseCard(desc)
		if err != nil {
			return Ask{}, err
		}
		return card.ToV1("thr_fixture")
	}
	for _, group := range spellings.Valid {
		canonical := group.Equivalent[0]
		baseline, err := read(canonical)
		if err != nil {
			t.Fatal(err)
		}
		for _, number := range group.Equivalent {
			t.Run(number, func(t *testing.T) {
				ask, err := read(number)
				if err != nil {
					t.Fatal(err)
				}
				var target struct{ Number json.RawMessage }
				if err := json.Unmarshal(ask.PRTarget, &target); err != nil {
					t.Fatal(err)
				}
				if got := string(target.Number); got != canonical {
					t.Errorf("PR target number = %s, want %s", got, canonical)
				}
				if got := Revision(ask); got != group.Revision {
					t.Errorf("revision = %s, want %s", got, group.Revision)
				}
				if got := Identity(ask); got != group.Identity {
					t.Errorf("identity = %s, want %s", got, group.Identity)
				}
				if got, want := NormalizedJSON(ask), NormalizedJSON(baseline); got != want {
					t.Errorf("normalized ask = %s, want %s", got, want)
				}
			})
		}
	}
	for _, number := range spellings.Invalid {
		t.Run(number, func(t *testing.T) {
			wantReason := "PR target requires a repository and positive PR number"
			if number == "1e400" {
				// JSON decoding rejects overflow before the PR target validator runs.
				wantReason = "json: cannot unmarshal number 1e400 into Go value of type float64"
			}
			_, err := read(number)
			var validation *ValidationError
			if !errors.As(err, &validation) || len(validation.Problems) != 1 || validation.Problems[0].Field != "pr_target" {
				t.Fatalf("want pr_target validation error, got %v", err)
			}
			if got := validation.Problems[0].Why; got != wantReason {
				t.Errorf("pr_target reason = %q, want %q", got, wantReason)
			}
		})
	}
}
