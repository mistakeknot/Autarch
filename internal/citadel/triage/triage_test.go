package triage

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"
	"time"
)

func memberIDs(g Group) []string {
	out := make([]string, len(g.Members))
	for i, m := range g.Members {
		out[i] = m.ID
	}
	return out
}

func TestGroupByEntityPreservesEveryCardAndSplitsReturnTransitions(t *testing.T) {
	base := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	cards := []Card{
		{ID: "c1", Subject: "org1/ops#291 review parked", Owner: "ops", Scope: "ops", DecisionState: "parked", CreatedAt: base},
		{ID: "c2", Subject: "org1/ops#291 still parked", Owner: "ops", Scope: "ops", DecisionState: "parked", CreatedAt: base.Add(1 * time.Hour)},
		// State transition parked -> ready
		{ID: "c3", Subject: "org1/ops#291 ready for final approval", Owner: "ops", Scope: "ops", DecisionState: "ready", CreatedAt: base.Add(2 * time.Hour)},
		// Return transition ready -> parked MUST NOT collapse back into c1+c2 (A11)
		{ID: "c4", Subject: "org1/ops#291 parked again", Owner: "ops", Scope: "ops", DecisionState: "parked", CreatedAt: base.Add(3 * time.Hour)},
		// Urgent escalation -> routine -> urgent MUST create 3 separate segments (A11)
		{ID: "u1", Subject: "org1/svc#7 urgent outage", Owner: "ops", Scope: "svc", DecisionState: "open", Urgent: true, CreatedAt: base},
		{ID: "u2", Subject: "org1/svc#7 routine follow-up", Owner: "ops", Scope: "svc", DecisionState: "open", Urgent: false, CreatedAt: base.Add(10 * time.Minute)},
		{ID: "u3", Subject: "org1/svc#7 urgent again", Owner: "ops", Scope: "svc", DecisionState: "open", Urgent: true, CreatedAt: base.Add(20 * time.Minute)},
	}

	groups := GroupByEntity(cards, 24*time.Hour)

	var opsParts [][]string
	var svcParts [][]string
	var gotAll []string
	for _, g := range groups {
		ids := memberIDs(g)
		gotAll = append(gotAll, ids...)
		switch g.EntityKey {
		case "pr:org1/ops#291":
			opsParts = append(opsParts, ids)
		case "pr:org1/svc#7":
			svcParts = append(svcParts, ids)
		default:
			t.Fatalf("unexpected entity key: %s", g.EntityKey)
		}
	}

	wantOps := [][]string{{"c1", "c2"}, {"c3"}, {"c4"}}
	if len(opsParts) != len(wantOps) {
		t.Fatalf("ops partitions: got %v, want %v", opsParts, wantOps)
	}
	for i := range wantOps {
		if !slices.Equal(opsParts[i], wantOps[i]) {
			t.Fatalf("ops partition[%d]: got %v, want %v", i, opsParts[i], wantOps[i])
		}
	}

	wantSvc := [][]string{{"u1"}, {"u2"}, {"u3"}}
	if len(svcParts) != len(wantSvc) {
		t.Fatalf("svc partitions: got %v, want %v", svcParts, wantSvc)
	}
	for i := range wantSvc {
		if !slices.Equal(svcParts[i], wantSvc[i]) {
			t.Fatalf("svc partition[%d]: got %v, want %v", i, svcParts[i], wantSvc[i])
		}
	}

	// Exact multiset equality against input IDs (A15).
	wantAll := []string{"c1", "c2", "c3", "c4", "u1", "u2", "u3"}
	slices.Sort(gotAll)
	slices.Sort(wantAll)
	if !slices.Equal(gotAll, wantAll) {
		t.Fatalf("card ID multiset mismatch: got %v, want %v", gotAll, wantAll)
	}
}

func TestDeriveEntityKeyDistinguishesOrgsAndAvoidsTopicCollisions(t *testing.T) {
	a := Card{ID: "1", Subject: "Review https://github.com/orgA/app/pull/42", Owner: "op", Scope: "s"}
	b := Card{ID: "2", Subject: "Review https://github.com/orgB/app/pull/42", Owner: "op", Scope: "s"}
	if DeriveEntityKey(a) == DeriveEntityKey(b) {
		t.Fatalf("distinct org PR URLs collided on key %q", DeriveEntityKey(a))
	}
	if DeriveEntityKey(a) != "pr:orga/app#42" || DeriveEntityKey(b) != "pr:orgb/app#42" {
		t.Fatalf("unexpected canonical PR keys: %q vs %q", DeriveEntityKey(a), DeriveEntityKey(b))
	}

	// Generic 4-word prefix MUST NOT override distinct ThreadIDs (A14).
	t1 := Card{ID: "3", ThreadID: "thr-1", Subject: "Please approve deployment checklist item"}
	t2 := Card{ID: "4", ThreadID: "thr-2", Subject: "Please approve deployment checklist other"}
	if DeriveEntityKey(t1) == DeriveEntityKey(t2) {
		t.Fatalf("distinct threads collided via topic prefix: %q", DeriveEntityKey(t1))
	}

	// Ambiguous cards without entity/thread fall back to individual card IDs.
	x1 := Card{ID: "5", Subject: "Please approve deployment checklist item"}
	x2 := Card{ID: "6", Subject: "Please approve deployment checklist other"}
	if DeriveEntityKey(x1) == DeriveEntityKey(x2) {
		t.Fatalf("ambiguous cards collided: %q", DeriveEntityKey(x1))
	}
}

func TestIsImmediateStructuredSecurityAndLegacyFallback(t *testing.T) {
	// Structured Security flag bypasses digest even if Urgent=false and Subject is benign (A13).
	if !IsImmediate(Card{ID: "s1", Subject: "Follow-up", Security: true}) {
		t.Fatalf("expected structured Security=true to be immediate")
	}
	// Body fallback catches unclassified legacy security incident card (A13).
	if !IsImmediate(Card{ID: "s2", Subject: "Follow-up", Body: "Security incident on staging runner"}) {
		t.Fatalf("expected body security incident fallback to be immediate")
	}
	// Routine phrase containing "down" MUST NOT false-positive (A13).
	if IsImmediate(Card{ID: "r1", Subject: "Track down duplicate entries", Body: "Clean up minor list"}) {
		t.Fatalf("expected routine 'Track down duplicate' not to be immediate")
	}
}

func TestScheduleDigestExactDeliveryAndNeverPredatesMembers(t *testing.T) {
	day := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	slot09 := day.Add(9 * time.Hour)
	slot17 := day.Add(17 * time.Hour)
	secTime := day.Add(12*time.Hour + 30*time.Minute)

	var cards []Card
	// 10 distinct routine cards at 07:00..16:00 (07,08,09 -> 09:00; 10..16 -> 17:00)
	for i := 0; i < 10; i++ {
		cards = append(cards, Card{
			ID:            fmt.Sprintf("async-%d", i),
			Subject:       fmt.Sprintf("org/repo%d#%d routine follow-up", i, 10+i),
			Owner:         "op",
			Scope:         "proj",
			DecisionState: "open",
			CreatedAt:     day.Add(time.Duration(7+i) * time.Hour),
		})
	}
	// Same-entity routine cards straddling 09:00 boundary (08:55 and 09:05) MUST NOT place 09:05 into 09:00 (A12)!
	cards = append(cards,
		Card{ID: "straddle-before", Subject: "org/app#99 parked", Owner: "op", Scope: "proj", DecisionState: "parked", CreatedAt: day.Add(8*time.Hour + 55*time.Minute)},
		Card{ID: "straddle-after", Subject: "org/app#99 parked", Owner: "op", Scope: "proj", DecisionState: "parked", CreatedAt: day.Add(9*time.Hour + 5*time.Minute)},
	)
	// Urgent security card at 12:30
	cards = append(cards, Card{
		ID:            "sec-1",
		Subject:       "Follow-up",
		Body:          "Security incident detected",
		Owner:         "op",
		Scope:         "ops",
		DecisionState: "open",
		CreatedAt:     secTime,
	})

	groups := GroupByEntity(cards, 24*time.Hour)
	slots := ScheduleDigest(groups, []int{9, 17}, time.UTC)

	// Exact 3 slots expected in chronological order: 09:00 digest, 12:30 immediate, 17:00 digest (A15).
	if len(slots) != 3 {
		t.Fatalf("expected 3 slots, got %d: %+v", len(slots), slots)
	}

	if slots[0].Immediate || !slots[0].DeliverAt.Equal(slot09) {
		t.Fatalf("slot[0]: got immediate=%v deliverAt=%s, want false @ %s", slots[0].Immediate, slots[0].DeliverAt, slot09)
	}
	if !slots[1].Immediate || !slots[1].DeliverAt.Equal(secTime) {
		t.Fatalf("slot[1]: got immediate=%v deliverAt=%s, want true @ %s", slots[1].Immediate, slots[1].DeliverAt, secTime)
	}
	if slots[2].Immediate || !slots[2].DeliverAt.Equal(slot17) {
		t.Fatalf("slot[2]: got immediate=%v deliverAt=%s, want false @ %s", slots[2].Immediate, slots[2].DeliverAt, slot17)
	}

	// Assert exact member IDs per slot AND invariant: DeliverAt >= m.CreatedAt for EVERY card (A12, A15).
	slotIDs := func(s DigestSlot) []string {
		var ids []string
		for _, g := range s.Groups {
			for _, m := range g.Members {
				if s.DeliverAt.Before(m.CreatedAt) {
					t.Fatalf("slot %s predates member %s created at %s", s.DeliverAt, m.ID, m.CreatedAt)
				}
				ids = append(ids, m.ID)
			}
		}
		slices.Sort(ids)
		return ids
	}

	want09 := []string{"async-0", "async-1", "async-2", "straddle-before"}
	want1230 := []string{"sec-1"}
	want17 := []string{"async-3", "async-4", "async-5", "async-6", "async-7", "async-8", "async-9", "straddle-after"}

	if got := slotIDs(slots[0]); !slices.Equal(got, want09) {
		t.Fatalf("09:00 slot IDs: got %v, want %v", got, want09)
	}
	if got := slotIDs(slots[1]); !slices.Equal(got, want1230) {
		t.Fatalf("12:30 slot IDs: got %v, want %v", got, want1230)
	}
	if got := slotIDs(slots[2]); !slices.Equal(got, want17) {
		t.Fatalf("17:00 slot IDs: got %v, want %v", got, want17)
	}
}

func TestComputeLoadMetricsCapsGapsAndClampsCoincidentRulings(t *testing.T) {
	t0 := time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)
	t1 := t0.Add(2 * time.Minute)  // +2.0 min
	t2 := t1.Add(90 * time.Minute) // capped at +5.0 min, new hour (10)
	cards := []Card{
		{ID: "1", RuledAt: &t0},
		{ID: "2", RuledAt: &t1},
		{ID: "3", RuledAt: &t2},
		{ID: "unruled"},
	}
	m := ComputeLoadMetrics(cards, 5*time.Minute)
	if m.TotalCards != 3 || m.DistinctClockHours != 2 || math.Abs(m.HumanMinutesProxy-8.0) > 1e-9 {
		t.Fatalf("unexpected metrics: %+v", m)
	}

	// Coincident rulings with maxGap=10s must add at most 10s (not 15s) (A16).
	ties := []Card{
		{ID: "a", RuledAt: &t0},
		{ID: "b", RuledAt: &t0},
	}
	mt := ComputeLoadMetrics(ties, 10*time.Second)
	want := 1.0 + (10.0 / 60.0)
	if math.Abs(mt.HumanMinutesProxy-want) > 1e-9 {
		t.Fatalf("coincident tie with maxGap=10s: got %.6f, want %.6f", mt.HumanMinutesProxy, want)
	}
}

func TestGroupWindowAnchoredAtOldestAtAndDSTSafe(t *testing.T) {
	// 5 routine cards 23h apart MUST NOT collapse into one multi-day group (A10).
	base := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	var cards []Card
	for i := 0; i < 5; i++ {
		cards = append(cards, Card{
			ID:            fmt.Sprintf("chain-%d", i),
			Subject:       "org/app#55 parked",
			Owner:         "op",
			Scope:         "app",
			DecisionState: "parked",
			CreatedAt:     base.Add(time.Duration(i*23) * time.Hour),
		})
	}
	groups := GroupByEntity(cards, 24*time.Hour)
	// [0h, 23h] -> g0 (span 23h <= 24h), [46h, 69h] -> g1, [92h] -> g2 => 3 groups!
	if len(groups) != 3 {
		t.Fatalf("expected 3 bounded groups anchored on OldestAt, got %d", len(groups))
	}
	for i, g := range groups {
		if g.LatestAt.Sub(g.OldestAt) > 24*time.Hour {
			t.Fatalf("group[%d] exceeded 24h window: %s", i, g.LatestAt.Sub(g.OldestAt))
		}
	}

	// DST spring-forward check in America/New_York (2026-03-08 02:00 jumps to 03:00).
	ny, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Skip("tzdata unavailable:", err)
	}
	beforeDST := time.Date(2026, 3, 8, 1, 30, 0, 0, ny)
	dstCards := []Card{{ID: "dst-1", Subject: "org/app#88 routine", CreatedAt: beforeDST}}
	slots := ScheduleDigest(GroupByEntity(dstCards, 24*time.Hour), []int{9, 17}, ny)
	wantSlot := time.Date(2026, 3, 8, 9, 0, 0, 0, ny)
	if len(slots) != 1 || !slots[0].DeliverAt.Equal(wantSlot) || slots[0].DeliverAt.Before(beforeDST) {
		t.Fatalf("DST slot mismatch: got %+v, want %s", slots, wantSlot)
	}

	// Nonexistent 02:00 on DST spring-forward day MUST skip to 09:00 EDT, NOT normalize to 01:00 EST (T8).
	earlyDST := time.Date(2026, 3, 8, 0, 30, 0, 0, ny)
	skipSlots := ScheduleDigest(GroupByEntity([]Card{{ID: "dst-2", Subject: "org/app#89 routine", CreatedAt: earlyDST}}, 24*time.Hour), []int{2, 9}, ny)
	if len(skipSlots) != 1 || !skipSlots[0].DeliverAt.Equal(wantSlot) || skipSlots[0].DeliverAt.Hour() != 9 {
		t.Fatalf("DST nonexistent 02:00 did not skip to 09:00 EDT: got %+v", skipSlots)
	}

	// DST fall-back repeated hour in America/New_York (2026-11-01 01:00 occurs at -04:00 AND -05:00):
	// Card at 01:30 EDT (-04:00) MUST land at 01:00 EST (-05:00, 30 min later), NOT 09:00 EST (Astra T10)!
	fallBack := time.Date(2026, 11, 1, 1, 30, 0, 0, time.FixedZone("EDT", -4*3600)).In(ny)
	fbSlots := ScheduleDigest(GroupByEntity([]Card{{ID: "dst-fb", Subject: "org/app#90 routine", CreatedAt: fallBack}}, 24*time.Hour), []int{1, 9}, ny)
	wantSecondOne := time.Date(2026, 11, 1, 1, 0, 0, 0, time.FixedZone("EST", -5*3600)).In(ny)
	if len(fbSlots) != 1 || !fbSlots[0].DeliverAt.Equal(wantSecondOne) {
		t.Fatalf("DST fall-back repeated 01:00 missed: got %+v, want %s", fbSlots, wantSecondOne)
	}

	// 2-hour DST rollback in Antarctica/Troll (2026-10-25 03:00+02:00 falls back to 01:00+00:00):
	// Card at 2026-10-25T00:30:00+02:00 MUST land at first 01:00 (2026-10-24T23:00:00Z), NOT 01:00Z (Astra T10)!
	if troll, terr := time.LoadLocation("Antarctica/Troll"); terr == nil {
		trollCreate := time.Date(2026, 10, 24, 22, 30, 0, 0, time.UTC).In(troll) // 2026-10-25T00:30:00+02:00
		trollSlots := ScheduleDigest(GroupByEntity([]Card{{ID: "dst-troll", Subject: "org/app#91 routine", CreatedAt: trollCreate}}, 24*time.Hour), []int{1, 9}, troll)
		wantTrollFirst := time.Date(2026, 10, 24, 23, 0, 0, 0, time.UTC).In(troll) // 2026-10-25T01:00:00+02:00
		if len(trollSlots) != 1 || !trollSlots[0].DeliverAt.Equal(wantTrollFirst) {
			t.Fatalf("Antarctica/Troll 2h rollback missed first 01:00: got %+v, want %s", trollSlots, wantTrollFirst)
		}
	}

	// Cross-midnight rollback in Antarctica/Casey (2010-03-05T02:00+11:00 rolls back to 2010-03-04T23:00+08:00):
	// Card at 2010-03-05T01:30+11:00 (2010-03-04T14:30Z) MUST land at 2010-03-04T23:00+08:00 (15:00Z), NOT March 5 09:00+08 (Astra T10)!
	if casey, cerr := time.LoadLocation("Antarctica/Casey"); cerr == nil {
		caseyCreate := time.Date(2010, 3, 4, 14, 30, 0, 0, time.UTC).In(casey)
		caseySlots := ScheduleDigest(GroupByEntity([]Card{{ID: "dst-casey", Subject: "org/app#92 routine", CreatedAt: caseyCreate}}, 24*time.Hour), []int{9, 23}, casey)
		wantCasey := time.Date(2010, 3, 4, 15, 0, 0, 0, time.UTC).In(casey) // 2010-03-04T23:00:00+08:00
		if len(caseySlots) != 1 || !caseySlots[0].DeliverAt.Equal(wantCasey) {
			t.Fatalf("Antarctica/Casey cross-midnight rollback missed 2010-03-04T23:00+08: got %+v, want %s", caseySlots, wantCasey)
		}
	}

	// Cross-midnight rollback in America/St_Johns (1988-10-30T00:01-01:30 rolls back to 1988-10-29T22:01-03:30):
	// Card at 1988-10-30T00:00:30-01:30 (01:30:30Z) MUST land at 1988-10-29T23:00-03:30 (02:30Z), NOT Oct 30 09:00-03:30 (Astra T10)!
	if stj, serr := time.LoadLocation("America/St_Johns"); serr == nil {
		stjCreate := time.Date(1988, 10, 30, 1, 30, 30, 0, time.UTC).In(stj)
		stjSlots := ScheduleDigest(GroupByEntity([]Card{{ID: "dst-stj", Subject: "org/app#93 routine", CreatedAt: stjCreate}}, 24*time.Hour), []int{9, 23}, stj)
		wantSTJ := time.Date(1988, 10, 30, 2, 30, 0, 0, time.UTC).In(stj) // 1988-10-29T23:00:00-03:30
		if len(stjSlots) != 1 || !stjSlots[0].DeliverAt.Equal(wantSTJ) {
			t.Fatalf("America/St_Johns cross-midnight rollback missed 1988-10-29T23:00-03:30: got %+v, want %s", stjSlots, wantSTJ)
		}
	}

	// Leap-year Dec 31 regression (Astra Panel 6): Go's ZoneBounds() on POSIX-TZ rules can return
	// a non-advancing bound on Dec 31 of leap years (e.g. 2024 under bundled zoneinfo.zip and 2040
	// under system tzdata); delivery MUST still hit 09:00 EST, NEVER fall back to 08:30 EST!
	for _, year := range []int{2024, 2040} {
		leapCreate := time.Date(year, 12, 31, 8, 30, 0, 0, ny)
		leapSlots := ScheduleDigest(GroupByEntity([]Card{{ID: fmt.Sprintf("leap-%d", year), Subject: "org/app#94 routine", CreatedAt: leapCreate}}, 24*time.Hour), []int{9, 17}, ny)
		wantLeap := time.Date(year, 12, 31, 9, 0, 0, 0, ny)
		if len(leapSlots) != 1 || leapSlots[0].Immediate || !leapSlots[0].DeliverAt.Equal(wantLeap) {
			t.Fatalf("leap-year %d Dec 31 slot mismatch: got %+v, want %s", year, leapSlots, wantLeap)
		}
	}
}

func TestPanel2RegressionsNoTruncationNoAmbiguousShortPRNoOrdinaryTermBead(t *testing.T) {
	// 1. Long text >1200 bytes before PR URL must NOT truncate /pull/4321 and /pull/4999 into pr:o/r#4 (Opus T4).
	filler := fmt.Sprintf("%01210d ", 0)
	c1 := Card{ID: "p1", Subject: "Review", Body: filler + "https://github.com/o/r/pull/4321"}
	c2 := Card{ID: "p2", Subject: "Review", Body: filler + "https://github.com/o/r/pull/4999"}
	if DeriveEntityKey(c1) != "pr:o/r#4321" || DeriveEntityKey(c2) != "pr:o/r#4999" {
		t.Fatalf("long-body PR keys truncated/collided: %q vs %q", DeriveEntityKey(c1), DeriveEntityKey(c2))
	}

	// 2. Ordinary hyphenated terms like sha-256 MUST NOT be treated as tracker IDs (Opus T5).
	s1 := Card{ID: "s1", Project: "ops", ThreadID: "t1", Subject: "Rotate release pins to sha-256?"}
	s2 := Card{ID: "s2", Project: "ops", ThreadID: "t2", Subject: "Delete backups lacking sha-256?"}
	if DeriveEntityKey(s1) == DeriveEntityKey(s2) {
		t.Fatalf("ordinary term sha-256 caused unrelated threads to collide: %q", DeriveEntityKey(s1))
	}

	// 3. Unqualified word#N (option#1, app#42) MUST NOT merge distinct threads even within the same project (Opus TN-1 / Astra T6).
	u1 := Card{ID: "x", Project: "PROJ", Scope: "PROJ", ThreadID: "thr-cache", Subject: "Choose option#1 for cache"}
	u2 := Card{ID: "y", Project: "PROJ", Scope: "PROJ", ThreadID: "thr-logo", Subject: "Choose option#1 for logo"}
	if DeriveEntityKey(u1) == DeriveEntityKey(u2) {
		t.Fatalf("unqualified word#N collided across distinct threads in same project: %q", DeriveEntityKey(u1))
	}
}

func TestImmediateSecurityTagsNormalizeAndOverrideNormalPriority(t *testing.T) {
	for _, tag := range []string{"kev-exposed", "live-secret", "escrow-expiring", "signer-broken"} {
		for _, raw := range []string{tag, "  " + strings.ToUpper(tag) + "\t"} {
			for _, prio := range []string{"", "normal", "low", "routine"} {
				c := Card{ID: "card-1", Subject: "Follow-up", Priority: prio, Tags: []string{"advisory-digest", raw}}
				got, ok := HasImmediateTag(c)
				if !ok || got != tag {
					t.Fatalf("HasImmediateTag(%q) = %q, %v", raw, got, ok)
				}
				if !IsImmediate(c) || ImmediateReason(c) != "tag:"+tag {
					t.Fatalf("tag %q priority %q: immediate=%v reason=%q", raw, prio, IsImmediate(c), ImmediateReason(c))
				}
			}
		}
	}
	// Canonical priority order, independent of the order tags appear on the card.
	c := Card{Tags: []string{"signer-broken", "escrow-expiring", "live-secret", "kev-exposed"}}
	if got, _ := HasImmediateTag(c); got != "kev-exposed" {
		t.Fatalf("expected canonical order to pick kev-exposed, got %q", got)
	}
	if got, ok := HasImmediateTag(Card{Tags: []string{"routine-bump", "live-secrets"}}); ok {
		t.Fatalf("non-interrupt tags matched %q", got)
	}
}

func TestImmediateReasonPrecedence(t *testing.T) {
	cases := []struct {
		name string
		card Card
		want string
	}{
		{"tag beats flags", Card{Tags: []string{"live-secret"}, Security: true, Urgent: true, Priority: "p0"}, "tag:live-secret"},
		{"security beats urgent", Card{Security: true, Urgent: true, Priority: "p0"}, "flag:security"},
		{"urgent beats priority", Card{Urgent: true, Priority: "p0"}, "flag:urgent"},
		{"priority normalized", Card{Priority: " SEV-1 ", Subject: "outage"}, "priority:sev-1"},
		{"non-immediate priority suppresses text", Card{Priority: "Routine", Subject: "outage"}, ""},
		{"subject text", Card{Subject: "outage"}, "text"},
		{"body text", Card{Priority: "p3", Body: "service down"}, "text"},
		{"nothing", Card{Subject: "Follow-up"}, ""},
	}
	for _, tc := range cases {
		if got := ImmediateReason(tc.card); got != tc.want {
			t.Fatalf("%s: got %q, want %q", tc.name, got, tc.want)
		}
		if IsImmediate(tc.card) != (tc.want != "") {
			t.Fatalf("%s: IsImmediate disagrees with reason %q", tc.name, tc.want)
		}
	}
}

func TestBuildShadowSummaryMathAndTaggedCardsNeverBatched(t *testing.T) {
	day := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	at := func(h int) time.Time { return day.Add(time.Duration(h) * time.Hour) }
	ruled := []time.Time{at(10), at(10).Add(2 * time.Minute)}
	mk := func(id string, h int, tags ...string) Card {
		return Card{ID: id, Subject: "example/service#1 follow-up", Owner: "op", Scope: "svc", DecisionState: "open", Priority: "normal", Tags: tags, CreatedAt: at(h)}
	}
	cards := []Card{
		mk("card-1", 6, "advisory-digest"),
		mk("card-2", 7, "routine-bump"),
		mk("card-3", 7),
		mk("card-4", 8, "Live-Secret"),
		mk("card-5", 8),
	}
	cards[0].RuledAt, cards[1].RuledAt = &ruled[0], &ruled[1]

	groups := GroupByEntity(cards, 24*time.Hour)
	slots := ScheduleDigest(groups, []int{17, 9}, time.UTC)
	for _, s := range slots {
		for _, g := range s.Groups {
			for _, m := range g.Members {
				if s.Immediate != (m.ID == "card-4") {
					t.Fatalf("card %s landed in immediate=%v slot", m.ID, s.Immediate)
				}
			}
		}
	}

	refNow := at(15).In(time.FixedZone("X", 3600))
	got := BuildShadowSummary(cards, 2, groups, slots, ComputeLoadMetrics(cards, 5*time.Minute), refNow, "UTC", []int{17, 9, 9})

	// Segments: {1,2,3}, {4}, {5} -> 3 delivered prompts for 5 cards = 40% reduction.
	if got.SchemaVersion != 1 || got.Mode != "shadow" || got.Timezone != "UTC" || !slices.Equal(got.DigestHours, []int{9, 17}) {
		t.Fatalf("header mismatch: %+v", got)
	}
	if !got.GeneratedAt.Equal(refNow) || got.GeneratedAt.Location() != time.UTC {
		t.Fatalf("GeneratedAt must be refNow in UTC, got %s", got.GeneratedAt)
	}
	if got.RawCards != 5 || got.FilteredCards != 2 || got.PreScheduleGroups != 3 || got.DeliveredPrompts != 3 {
		t.Fatalf("count mismatch: %+v", got)
	}
	if got.DigestSlots != 1 || got.ImmediateSlots != 1 || got.ImmediateCards != 1 || got.BatchedCards != 4 {
		t.Fatalf("slot mismatch: %+v", got)
	}
	if len(got.ImmediateByReason) != 1 || got.ImmediateByReason["tag:live-secret"] != 1 {
		t.Fatalf("reason mismatch: %v", got.ImmediateByReason)
	}
	// Proxy minutes: 1.0 opening + 2.0 gap = 3.0; 3.0 * 40% = 1.2.
	if math.Abs(got.ReductionPct-40) > 1e-9 || got.RawClockHours != 1 || got.HumanMinutesProxy != 3 || got.EstimatedMinutesSaved != 1.2 {
		t.Fatalf("load mismatch: %+v", got)
	}
	if len(got.Groups) != 3 || len(got.Schedule) != 2 {
		t.Fatalf("expected groups and schedule carried, got %d/%d", len(got.Groups), len(got.Schedule))
	}
}

func TestBuildShadowSummaryZeroCards(t *testing.T) {
	got := BuildShadowSummary(nil, 0, nil, nil, LoadMetrics{}, time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC), "UTC", nil)
	if got.RawCards != 0 || got.ReductionPct != 0 || got.EstimatedMinutesSaved != 0 || got.ImmediateByReason == nil {
		t.Fatalf("unexpected zero summary: %+v", got)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"immediate_by_reason":{}`, `"digest_hours":[9,17]`, `"estimated_minutes_saved":0`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("missing %s in %s", want, raw)
		}
	}
}
