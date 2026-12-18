// Package triage implements Citadel's zero-delegation load-reduction primitives (D3a):
//   - Entity / root-blocker grouping that preserves every underlying card and
//     individual approval while collapsing repeated prompts on the same prerequisite.
//   - 2x/day async digest scheduling that keeps urgent/security interrupts immediate
//     while collapsing non-urgent notifications into scheduled catch-up windows,
//     without ever assigning any card to a slot earlier than its creation time.
//   - Inter-card human-minute proxy and distinct clock-hour load telemetry.
//   - Shadow summaries that describe what the schedule would do, delivering nothing.
package triage

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Card is the minimal Citadel decision card surface required for triage.
type Card struct {
	ID            string     `json:"id"`
	Key           string     `json:"key,omitempty"`
	Project       string     `json:"project,omitempty"`
	ThreadID      string     `json:"thread_id,omitempty"`
	Subject       string     `json:"subject,omitempty"`
	Body          string     `json:"body,omitempty"`
	Owner         string     `json:"owner,omitempty"`
	Scope         string     `json:"scope,omitempty"`
	DecisionState string     `json:"decision_state,omitempty"`
	BlockerKey    string     `json:"blocker_key,omitempty"`
	Priority      string     `json:"priority,omitempty"`
	Security      bool       `json:"security,omitempty"`
	Urgent        bool       `json:"urgent,omitempty"`
	Tags          []string   `json:"tags,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	RuledAt       *time.Time `json:"ruled_at,omitempty"`
}

// Group represents a contiguous collapsed prompt for cards sharing an active
// prerequisite or entity within a grouping window. Every member remains
// independently addressable and individually approvable — grouping never hides
// a decision or a state/owner/scope/urgency transition.
type Group struct {
	GroupKey      string    `json:"group_key"`
	EntityKey     string    `json:"entity_key"`
	Owner         string    `json:"owner,omitempty"`
	Scope         string    `json:"scope,omitempty"`
	DecisionState string    `json:"decision_state,omitempty"`
	Urgent        bool      `json:"urgent"`
	OldestAt      time.Time `json:"oldest_at"`
	LatestAt      time.Time `json:"latest_at"`
	Members       []Card    `json:"members"`
}

// DigestSlot holds cards scheduled for one delivery window.
type DigestSlot struct {
	DeliverAt time.Time `json:"deliver_at"`
	Immediate bool      `json:"immediate"`
	Groups    []Group   `json:"groups"`
}

// LoadMetrics summarizes human attention load from ruled cards.
type LoadMetrics struct {
	TotalCards         int     `json:"total_cards"`
	DistinctClockHours int     `json:"distinct_clock_hours"`
	HumanMinutesProxy  float64 `json:"human_minutes_proxy"`
}

var (
	prURLRe       = regexp.MustCompile(`(?i)github\.com/([a-z0-9_.-]+)/([a-z0-9_.-]+)/pull/(\d+)`)
	prQualShortRe = regexp.MustCompile(`(?i)\b([a-z0-9_.-]+/[a-z0-9_.-]+)#(\d+)\b`)
	// Only match explicit configured tracker prefixes (never ordinary terms like sha-256 or option#1).
	beadRe   = regexp.MustCompile(`(?i)\b((?:sylveste|clavain|autarch|intercore|bead|epic|issue)-[a-z0-9]{3,12}(?:\.[0-9]+)?)\b`)
	urgentRe = regexp.MustCompile(`(?i)\b(urgent|sev[- ]?[01]|security\s+(?:incident|alert|patch|blocker|advisory|vuln\w*)|outage|breach|cve-\d{4}-\d+|(?:service|site|prod|production|host|server|ci|runner|db|database|api|cluster)\s+down)\b`)
)

// DeriveEntityKey deterministically computes the canonical grouping key for a card
// over its full Subject and Body without mid-token truncation.
// Precedence: explicit BlockerKey -> canonical GitHub owner/repo#PR URL ->
// qualified owner/repo#PR -> explicit tracker bead ID -> stable ThreadID ->
// individual Card.ID. Unqualified word#N tokens (e.g. option#1) never merge threads (TN-1).
func DeriveEntityKey(c Card) string {
	if bk := strings.TrimSpace(c.BlockerKey); bk != "" {
		return "blocker:" + strings.ToLower(bk)
	}
	text := c.Subject + "\n" + c.Body
	if m := prURLRe.FindStringSubmatch(text); len(m) == 4 {
		return fmt.Sprintf("pr:%s/%s#%s", strings.ToLower(m[1]), strings.ToLower(m[2]), m[3])
	}
	if m := prQualShortRe.FindStringSubmatch(text); len(m) == 3 {
		return fmt.Sprintf("pr:%s#%s", strings.ToLower(m[1]), m[2])
	}
	if m := beadRe.FindStringSubmatch(text); len(m) == 2 {
		tok := strings.ToLower(m[1])
		if containsDigit(tok) {
			return "bead:" + tok
		}
	}
	if tid := strings.TrimSpace(c.ThreadID); tid != "" {
		ctx := strings.ToLower(strings.TrimSpace(c.Project))
		if ctx != "" {
			return fmt.Sprintf("thread:%s:%s", ctx, tid)
		}
		return "thread:" + tid
	}
	return "card:" + c.ID
}

func containsDigit(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			return true
		}
	}
	return false
}

// immediateTags are the security-interrupt tags, in canonical priority order.
var immediateTags = [...]string{"kev-exposed", "live-secret", "escrow-expiring", "signer-broken"}

// HasImmediateTag returns the highest-priority security-interrupt tag on c.
// Card tags are matched case-insensitively, ignoring surrounding whitespace.
func HasImmediateTag(c Card) (string, bool) {
	for _, want := range immediateTags {
		for _, tag := range c.Tags {
			if strings.ToLower(strings.TrimSpace(tag)) == want {
				return want, true
			}
		}
	}
	return "", false
}

// ImmediateReason names why c must interrupt immediately, or returns "" if it can
// be batched. Security-interrupt tags and structured Security/Urgent/Priority
// fields are honored first, with a conservative text fallback across the full
// Subject and Body for unclassified legacy cards.
func ImmediateReason(c Card) string {
	if tag, ok := HasImmediateTag(c); ok {
		return "tag:" + tag
	}
	if c.Security {
		return "flag:security"
	}
	if c.Urgent {
		return "flag:urgent"
	}
	switch p := strings.ToLower(strings.TrimSpace(c.Priority)); p {
	case "urgent", "security", "critical", "sev0", "sev-0", "sev1", "sev-1", "p0", "p1":
		return "priority:" + p
	case "normal", "low", "routine":
		return ""
	}
	if urgentRe.MatchString(c.Subject) || urgentRe.MatchString(c.Body) {
		return "text"
	}
	return ""
}

// IsImmediate returns true if a card must bypass digest batching and interrupt immediately.
func IsImmediate(c Card) bool {
	return ImmediateReason(c) != ""
}

// GroupByEntity collapses contiguous cards for the same EntityKey that share the
// exact (Owner, Scope, DecisionState, Urgent) tuple within window (default 24h),
// anchored on OldestAt so chains cannot grow indefinitely across days.
// Any change in Owner, Scope, DecisionState, or urgency in EITHER direction
// opens a new contiguous segment so return transitions never collapse back.
func GroupByEntity(cards []Card, window time.Duration) []Group {
	if window <= 0 {
		window = 24 * time.Hour
	}
	ordered := make([]Card, len(cards))
	copy(ordered, cards)
	sort.SliceStable(ordered, func(i, j int) bool {
		return ordered[i].CreatedAt.Before(ordered[j].CreatedAt)
	})

	lastByEntity := make(map[string]int)
	var groups []Group

	for _, c := range ordered {
		ek := DeriveEntityKey(c)
		imm := IsImmediate(c)
		ownerNorm := strings.ToLower(strings.TrimSpace(c.Owner))
		scopeNorm := strings.ToLower(strings.TrimSpace(c.Scope))
		stateNorm := strings.ToLower(strings.TrimSpace(c.DecisionState))

		if idx, ok := lastByEntity[ek]; ok {
			g := &groups[idx]
			withinWindow := c.CreatedAt.Sub(g.OldestAt) <= window
			sameTuple := strings.ToLower(strings.TrimSpace(g.Owner)) == ownerNorm &&
				strings.ToLower(strings.TrimSpace(g.Scope)) == scopeNorm &&
				strings.ToLower(strings.TrimSpace(g.DecisionState)) == stateNorm &&
				g.Urgent == imm
			if withinWindow && sameTuple {
				g.Members = append(g.Members, c)
				if c.CreatedAt.After(g.LatestAt) {
					g.LatestAt = c.CreatedAt
				}
				continue
			}
		}

		g := Group{
			GroupKey:      fmt.Sprintf("%s|%s|%s|%s|%t|%d", ek, ownerNorm, scopeNorm, stateNorm, imm, len(groups)),
			EntityKey:     ek,
			Owner:         c.Owner,
			Scope:         c.Scope,
			DecisionState: c.DecisionState,
			Urgent:        imm,
			OldestAt:      c.CreatedAt,
			LatestAt:      c.CreatedAt,
			Members:       []Card{c},
		}
		lastByEntity[ek] = len(groups)
		groups = append(groups, g)
	}
	return groups
}

// ScheduleDigest assigns grouped cards to either immediate delivery (urgent/security)
// or the next configured daily digest window (default 09:00 and 17:00 in loc).
// Every member card is partitioned by its own delivery instant before collapsing
// prompts so no slot EVER predates any member's CreatedAt and distinct urgent
// events retain their own immediate delivery timestamps.
func ScheduleDigest(groups []Group, digestHours []int, loc *time.Location) []DigestSlot {
	if loc == nil {
		loc = time.UTC
	}
	hours := normalizeDigestHours(digestHours)

	var immediateSlots []DigestSlot
	byWindow := make(map[time.Time][]Group)

	for _, g := range groups {
		if len(g.Members) == 0 {
			continue
		}
		if g.Urgent {
			immByTime := make(map[time.Time][]Card)
			var immOrder []time.Time
			for _, m := range g.Members {
				ts := m.CreatedAt.In(loc)
				if _, exists := immByTime[ts]; !exists {
					immOrder = append(immOrder, ts)
				}
				immByTime[ts] = append(immByTime[ts], m)
			}
			sort.Slice(immOrder, func(i, j int) bool { return immOrder[i].Before(immOrder[j]) })
			for idx, ts := range immOrder {
				members := immByTime[ts]
				sub := Group{
					GroupKey:      fmt.Sprintf("%s@imm-%d", g.GroupKey, idx),
					EntityKey:     g.EntityKey,
					Owner:         g.Owner,
					Scope:         g.Scope,
					DecisionState: g.DecisionState,
					Urgent:        true,
					OldestAt:      members[0].CreatedAt,
					LatestAt:      members[len(members)-1].CreatedAt,
					Members:       members,
				}
				immediateSlots = append(immediateSlots, DigestSlot{
					DeliverAt: ts,
					Immediate: true,
					Groups:    []Group{sub},
				})
			}
			continue
		}

		partBySlot := make(map[time.Time][]Card)
		var slotOrder []time.Time
		for _, m := range g.Members {
			st := nextDigestSlot(m.CreatedAt.In(loc), hours, loc)
			if _, exists := partBySlot[st]; !exists {
				slotOrder = append(slotOrder, st)
			}
			partBySlot[st] = append(partBySlot[st], m)
		}
		sort.Slice(slotOrder, func(i, j int) bool { return slotOrder[i].Before(slotOrder[j]) })
		for idx, st := range slotOrder {
			members := partBySlot[st]
			subKey := g.GroupKey
			if len(slotOrder) > 1 {
				subKey = fmt.Sprintf("%s@slot-%d", g.GroupKey, idx)
			}
			sub := Group{
				GroupKey:      subKey,
				EntityKey:     g.EntityKey,
				Owner:         g.Owner,
				Scope:         g.Scope,
				DecisionState: g.DecisionState,
				Urgent:        false,
				OldestAt:      members[0].CreatedAt,
				LatestAt:      members[len(members)-1].CreatedAt,
				Members:       members,
			}
			byWindow[st] = append(byWindow[st], sub)
		}
	}

	windowTimes := make([]time.Time, 0, len(byWindow))
	for t := range byWindow {
		windowTimes = append(windowTimes, t)
	}
	sort.Slice(windowTimes, func(i, j int) bool { return windowTimes[i].Before(windowTimes[j]) })

	slots := make([]DigestSlot, 0, len(immediateSlots)+len(windowTimes))
	slots = append(slots, immediateSlots...)
	for _, wt := range windowTimes {
		slots = append(slots, DigestSlot{
			DeliverAt: wt,
			Immediate: false,
			Groups:    byWindow[wt],
		})
	}
	sort.SliceStable(slots, func(i, j int) bool {
		if slots[i].DeliverAt.Equal(slots[j].DeliverAt) {
			return slots[i].Immediate && !slots[j].Immediate
		}
		return slots[i].DeliverAt.Before(slots[j].DeliverAt)
	})
	return slots
}

func normalizeDigestHours(digestHours []int) []int {
	seen := make(map[int]struct{})
	hours := make([]int, 0, len(digestHours))
	for _, h := range digestHours {
		if h >= 0 && h <= 23 {
			if _, dup := seen[h]; !dup {
				seen[h] = struct{}{}
				hours = append(hours, h)
			}
		}
	}
	if len(hours) == 0 {
		return []int{9, 17}
	}
	sort.Ints(hours)
	return hours
}

// nextDigestSlot finds the earliest valid configured local wall-clock instant >= ts.
// It collects every active UTC offset across [ts, ts+9d] via both fixed 30-minute sampling
// and ZoneBounds() transitions (so Go's POSIX-TZ leap-year Dec 31 ZoneBounds() quirk can
// never halt the search), evaluates every candidate (civil date, configured hour) across
// [ts-24h, ts+9d+24h], verifies exact local wall-clock match, and returns the global earliest
// instant >= ts (skipping nonexistent spring-forward hours and handling multi-hour and
// cross-midnight rollbacks such as Antarctica/Troll, Antarctica/Casey, and America/St_Johns).
func nextDigestSlot(ts time.Time, sortedHours []int, loc *time.Location) time.Time {
	startUTC := ts.UTC()
	limitUTC := startUTC.Add(9 * 24 * time.Hour)

	offsets := make([]int, 0, 4)
	seenOff := make(map[int]struct{}, 4)
	addOffset := func(t time.Time) {
		_, off := t.In(loc).Zone()
		if _, ok := seenOff[off]; !ok {
			seenOff[off] = struct{}{}
			offsets = append(offsets, off)
		}
	}

	const sampleStep = 30 * time.Minute
	for cur := startUTC; !cur.After(limitUTC); cur = cur.Add(sampleStep) {
		addOffset(cur)
		_, zEnd := cur.In(loc).ZoneBounds()
		if !zEnd.IsZero() && zEnd.UTC().After(cur) && zEnd.UTC().Before(cur.Add(sampleStep)) && !zEnd.UTC().After(limitUTC) {
			addOffset(zEnd.UTC())
		}
	}

	// Enumerate every civil date overlapping [startUTC-24h, limitUTC+24h] so cross-midnight
	// rollbacks returning to the previous calendar date are always included.
	sy, sm, sd := startUTC.Add(-24 * time.Hour).Date()
	ey, em, ed := limitUTC.Add(24 * time.Hour).Date()
	endDateUTC := time.Date(ey, em, ed, 0, 0, 0, 0, time.UTC)

	var bestUTC time.Time
	hasBest := false

	for day := time.Date(sy, sm, sd, 0, 0, 0, 0, time.UTC); !day.After(endDateUTC); day = day.AddDate(0, 0, 1) {
		y, m, d := day.Date()
		for _, h := range sortedHours {
			wallUTC := time.Date(y, m, d, h, 0, 0, 0, time.UTC)
			for _, off := range offsets {
				candUTC := wallUTC.Add(-time.Duration(off) * time.Second)
				if candUTC.Before(startUTC) || candUTC.After(limitUTC) {
					continue
				}
				cl := candUTC.In(loc)
				if cl.Hour() == h && cl.Minute() == 0 && cl.Second() == 0 && cl.Nanosecond() == 0 {
					if !hasBest || candUTC.Before(bestUTC) {
						bestUTC = candUTC
						hasBest = true
					}
				}
			}
		}
	}
	if hasBest {
		return bestUTC.In(loc)
	}
	return ts.In(loc)
}

// ComputeLoadMetrics calculates total ruled cards, distinct clock hours interrupted,
// and the inter-card human-minute proxy (gaps capped at maxGap, default 5 min;
// coincident rulings with gap <= 0 add min(15s, maxGap) so maxGap is never exceeded).
func ComputeLoadMetrics(cards []Card, maxGap time.Duration) LoadMetrics {
	if maxGap <= 0 {
		maxGap = 5 * time.Minute
	}
	ruled := make([]time.Time, 0, len(cards))
	for _, c := range cards {
		if c.RuledAt != nil {
			ruled = append(ruled, c.RuledAt.UTC())
		}
	}
	if len(ruled) == 0 {
		return LoadMetrics{}
	}
	sort.Slice(ruled, func(i, j int) bool { return ruled[i].Before(ruled[j]) })

	tieAllowance := 15 * time.Second
	if tieAllowance > maxGap {
		tieAllowance = maxGap
	}

	hours := make(map[string]struct{})
	totalMins := 0.0
	for i, t := range ruled {
		hours[t.Format("2006-01-02T15")] = struct{}{}
		if i == 0 {
			totalMins += 1.0 // baseline for opening decision
			continue
		}
		gap := t.Sub(ruled[i-1])
		if gap <= 0 {
			totalMins += tieAllowance.Minutes()
		} else if gap > maxGap {
			totalMins += maxGap.Minutes()
		} else {
			totalMins += gap.Minutes()
		}
	}
	return LoadMetrics{
		TotalCards:         len(ruled),
		DistinctClockHours: len(hours),
		HumanMinutesProxy:  totalMins,
	}
}

// ShadowSummary reports what triage would deliver, without delivering it.
type ShadowSummary struct {
	SchemaVersion         int            `json:"schema_version"`
	Mode                  string         `json:"mode"`
	GeneratedAt           time.Time      `json:"generated_at"`
	Timezone              string         `json:"timezone"`
	DigestHours           []int          `json:"digest_hours"`
	RawCards              int            `json:"raw_cards"`
	FilteredCards         int            `json:"filtered_cards"`
	PreScheduleGroups     int            `json:"pre_schedule_groups"`
	DeliveredPrompts      int            `json:"delivered_prompts"`
	ReductionPct          float64        `json:"reduction_pct"`
	DigestSlots           int            `json:"digest_slots"`
	ImmediateSlots        int            `json:"immediate_slots"`
	ImmediateCards        int            `json:"immediate_cards"`
	BatchedCards          int            `json:"batched_cards"`
	ImmediateByReason     map[string]int `json:"immediate_by_reason"`
	RawClockHours         int            `json:"raw_clock_hours"`
	HumanMinutesProxy     float64        `json:"human_minutes_proxy"`
	EstimatedMinutesSaved float64        `json:"estimated_minutes_saved"`
	Groups                []Group        `json:"groups,omitempty"`
	Schedule              []DigestSlot   `json:"schedule,omitempty"`
}

// BuildShadowSummary summarizes one triage run. cards are the cards that were
// grouped (after any filtering) and filteredCount is how many were dropped first.
// EstimatedMinutesSaved is HumanMinutesProxy * ReductionPct / 100, never below
// zero, rounded to two decimals: a projection, not a measurement.
func BuildShadowSummary(cards []Card, filteredCount int, groups []Group, slots []DigestSlot, metrics LoadMetrics, refNow time.Time, tz string, digestHours []int) ShadowSummary {
	s := ShadowSummary{
		SchemaVersion:     1,
		Mode:              "shadow",
		GeneratedAt:       refNow.UTC(),
		Timezone:          tz,
		DigestHours:       normalizeDigestHours(digestHours),
		RawCards:          len(cards),
		FilteredCards:     filteredCount,
		PreScheduleGroups: len(groups),
		ImmediateByReason: make(map[string]int),
		RawClockHours:     metrics.DistinctClockHours,
		HumanMinutesProxy: metrics.HumanMinutesProxy,
		Groups:            groups,
		Schedule:          slots,
	}
	for _, slot := range slots {
		s.DeliveredPrompts += len(slot.Groups)
		if slot.Immediate {
			s.ImmediateSlots++
		} else {
			s.DigestSlots++
		}
	}
	for _, c := range cards {
		if reason := ImmediateReason(c); reason != "" {
			s.ImmediateCards++
			s.ImmediateByReason[reason]++
		}
	}
	s.BatchedCards = len(cards) - s.ImmediateCards
	if len(cards) > 0 {
		s.ReductionPct = 100.0 * float64(len(cards)-s.DeliveredPrompts) / float64(len(cards))
	}
	saved := metrics.HumanMinutesProxy * (s.ReductionPct / 100.0)
	s.EstimatedMinutesSaved = math.Max(0, math.Round(saved*100)/100)
	return s
}
