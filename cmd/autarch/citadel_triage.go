package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"

	"github.com/mistakeknot/autarch/internal/citadel/triage"
)

const maxFutureCardClockSkew = 5 * time.Minute

type triageReport struct {
	RawCards          int                 `json:"raw_cards"`
	FilteredCards     int                 `json:"filtered_cards"`
	PreScheduleGroups int                 `json:"pre_schedule_groups"`
	GroupedPrompts    int                 `json:"grouped_prompts"`
	ReductionPct      float64             `json:"reduction_pct"`
	DigestSlots       int                 `json:"digest_slots"`
	ImmediateSlots    int                 `json:"immediate_slots"`
	RawClockHours     int                 `json:"raw_clock_hours"`
	HumanMinutesProxy float64             `json:"human_minutes_proxy"`
	Groups            []triage.Group      `json:"groups,omitempty"`
	Schedule          []triage.DigestSlot `json:"schedule,omitempty"`
}

func citadelTriageCmd() *cobra.Command {
	var (
		dirPath     string
		cardsJSON   string
		window      time.Duration
		since       time.Duration
		nowStr      string
		digestHours string
		tzName      string
		jsonOut     bool
		includeBody bool
	)

	cmd := &cobra.Command{
		Use:          "triage",
		Short:        "Group Citadel decision cards by entity/blocker and schedule 2x/day digests (D3a)",
		SilenceUsage: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			if window <= 0 {
				return fmt.Errorf("window must be positive, got %s", window)
			}
			if since < 0 {
				return fmt.Errorf("since must be non-negative, got %s", since)
			}
			refNow := time.Now().UTC()
			if strings.TrimSpace(nowStr) != "" {
				parsedNow, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(nowStr))
				if err != nil || parsedNow.IsZero() {
					return fmt.Errorf("invalid --now timestamp %q", nowStr)
				}
				refNow = parsedNow.UTC()
			}

			cards, filteredCount, err := loadTriageCards(dirPath, cardsJSON, since, refNow)
			if err != nil {
				return err
			}
			hours, err := parseDigestHours(digestHours)
			if err != nil {
				return err
			}
			loc, err := time.LoadLocation(tzName)
			if err != nil {
				return fmt.Errorf("invalid timezone %q: %w", tzName, err)
			}
			groups := triage.GroupByEntity(cards, window)
			slots := triage.ScheduleDigest(groups, hours, loc)
			metrics := triage.ComputeLoadMetrics(cards, 5*time.Minute)

			var digestCount, immCount, deliveredPrompts int
			for _, s := range slots {
				deliveredPrompts += len(s.Groups)
				if s.Immediate {
					immCount++
				} else {
					digestCount++
				}
			}
			redPct := 0.0
			if len(cards) > 0 {
				redPct = 100.0 * float64(len(cards)-deliveredPrompts) / float64(len(cards))
			}

			rep := triageReport{
				RawCards:          len(cards),
				FilteredCards:     filteredCount,
				PreScheduleGroups: len(groups),
				GroupedPrompts:    deliveredPrompts,
				ReductionPct:      redPct,
				DigestSlots:       digestCount,
				ImmediateSlots:    immCount,
				RawClockHours:     metrics.DistinctClockHours,
				HumanMinutesProxy: metrics.HumanMinutesProxy,
			}
			if includeBody {
				rep.Groups = groups
				rep.Schedule = slots
			}

			if jsonOut {
				enc := json.NewEncoder(cmd.OutOrStdout())
				enc.SetIndent("", "  ")
				return enc.Encode(rep)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(),
				"Citadel triage: %d cards (%d filtered) -> %d delivered prompts (%.1f%% reduction) | slots: %d digest + %d immediate | ruled load: %d clock-hrs, %.1f proxy-min\n",
				rep.RawCards, rep.FilteredCards, rep.GroupedPrompts, rep.ReductionPct, rep.DigestSlots, rep.ImmediateSlots, rep.RawClockHours, rep.HumanMinutesProxy)
			return err
		},
	}

	cmd.Flags().StringVar(&dirPath, "dir", "", "Directory containing Citadel decision markdown files")
	cmd.Flags().StringVar(&cardsJSON, "cards-json", "", "JSON file containing an array of triage.Card records")
	cmd.Flags().DurationVar(&window, "window", 24*time.Hour, "Entity grouping window anchored on oldest member (must be >0)")
	cmd.Flags().DurationVar(&since, "since", 0, "Optional trailing lookback window anchored on --now/current time (urgent/security cards are never dropped)")
	cmd.Flags().StringVar(&nowStr, "now", "", "Optional RFC3339 reference timestamp for --since and future-date checks (default current UTC)")
	cmd.Flags().StringVar(&digestHours, "digest-hours", "9,17", "Comma-separated hours (0-23) for daily digest windows")
	cmd.Flags().StringVar(&tzName, "tz", "UTC", "IANA timezone for daily digest windows (default UTC)")
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Emit structured JSON output")
	cmd.Flags().BoolVar(&includeBody, "verbose", false, "Include full groups and schedule in JSON output")
	return cmd
}

func parseDigestHours(raw string) ([]int, error) {
	if strings.TrimSpace(raw) == "" {
		return []int{9, 17}, nil
	}
	var out []int
	seen := make(map[int]struct{})
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		h, err := strconv.Atoi(p)
		if err != nil || h < 0 || h > 23 {
			return nil, fmt.Errorf("invalid digest hour %q (expected 0-23)", p)
		}
		if _, dup := seen[h]; dup {
			return nil, fmt.Errorf("duplicate digest hour %d", h)
		}
		seen[h] = struct{}{}
		out = append(out, h)
	}
	if len(out) == 0 {
		return nil, errors.New("at least one digest hour is required")
	}
	return out, nil
}

// normalizeCardDefaults applies one uniform trimming & default rule to BOTH Markdown and JSON cards (Astra T4).
func normalizeCardDefaults(c *triage.Card) {
	c.Key = strings.TrimSpace(c.Key)
	c.Project = strings.TrimSpace(c.Project)
	c.Scope = strings.TrimSpace(c.Scope)
	c.ThreadID = strings.TrimSpace(c.ThreadID)
	c.BlockerKey = strings.TrimSpace(c.BlockerKey)
	c.DecisionState = strings.TrimSpace(c.DecisionState)
	c.Owner = strings.TrimSpace(c.Owner)
	c.Priority = strings.TrimSpace(c.Priority)
	if c.Project == "" && c.Key != "" {
		if idx := strings.Index(c.Key, "-"); idx > 0 {
			c.Project = c.Key[:idx]
		}
	}
	if c.Scope == "" && c.Project != "" {
		c.Scope = c.Project
	}
	if c.DecisionState == "" {
		c.DecisionState = "open"
	}
}

func loadTriageCards(dirPath, cardsJSON string, since time.Duration, refNow time.Time) ([]triage.Card, int, error) {
	if (dirPath == "") == (cardsJSON == "") {
		return nil, 0, errors.New("specify exactly one of --dir or --cards-json")
	}
	maxAllowedTs := refNow.UTC().Add(maxFutureCardClockSkew)
	var cards []triage.Card

	if cardsJSON != "" {
		raw, err := os.ReadFile(cardsJSON)
		if err != nil {
			return nil, 0, err
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			return nil, 0, errors.New("parse cards-json: input must be a non-null JSON array")
		}
		// Decode via json.RawMessage for CreatedAt so key presence is tracked separately from
		// explicit null ("created_at": null) or zero ("0001-01-01T00:00:00Z"); fallback to ruled_at
		// is strictly reserved for an absent created_at key (Astra T2).
		type jsonCardInput struct {
			ID            string          `json:"id"`
			Key           string          `json:"key"`
			Project       string          `json:"project"`
			Scope         string          `json:"scope"`
			ThreadID      string          `json:"thread_id"`
			Subject       string          `json:"subject"`
			Body          string          `json:"body"`
			Owner         string          `json:"owner"`
			DecisionState string          `json:"decision_state"`
			BlockerKey    string          `json:"blocker_key"`
			Priority      string          `json:"priority"`
			Security      bool            `json:"security"`
			Urgent        bool            `json:"urgent"`
			CreatedAt     json.RawMessage `json:"created_at"`
			RuledAt       *time.Time      `json:"ruled_at"`
		}
		var rawCards []jsonCardInput
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&rawCards); err != nil {
			return nil, 0, fmt.Errorf("parse cards-json: %w", err)
		}
		if rawCards == nil {
			return nil, 0, errors.New("parse cards-json: decoded nil array")
		}
		var trailing any
		if err := dec.Decode(&trailing); err != io.EOF {
			if err == nil {
				return nil, 0, errors.New("parse cards-json: trailing JSON value after array")
			}
			return nil, 0, fmt.Errorf("parse cards-json: trailing data: %w", err)
		}
		seenIDs := make(map[string]struct{}, len(rawCards))
		cards = make([]triage.Card, 0, len(rawCards))
		for i, rc := range rawCards {
			id := strings.TrimSpace(rc.ID)
			if id == "" {
				return nil, 0, fmt.Errorf("cards-json[%d]: missing required non-blank id", i)
			}
			if _, dup := seenIDs[id]; dup {
				return nil, 0, fmt.Errorf("cards-json[%d]: duplicate card id %q", i, id)
			}
			seenIDs[id] = struct{}{}

			c := triage.Card{
				ID:            id,
				Key:           rc.Key,
				Project:       rc.Project,
				Scope:         rc.Scope,
				ThreadID:      rc.ThreadID,
				Subject:       rc.Subject,
				Body:          rc.Body,
				Owner:         rc.Owner,
				DecisionState: rc.DecisionState,
				BlockerKey:    rc.BlockerKey,
				Priority:      rc.Priority,
				Security:      rc.Security,
				Urgent:        rc.Urgent,
			}

			if rc.RuledAt != nil {
				if rc.RuledAt.IsZero() {
					return nil, 0, fmt.Errorf("cards-json[%d] (%q): ruled_at must not be zero timestamp", i, id)
				}
				rt := rc.RuledAt.UTC()
				if rt.After(maxAllowedTs) {
					return nil, 0, fmt.Errorf("cards-json[%d] (%q): ruled_at %s is in the future", i, id, rt.Format(time.RFC3339))
				}
				c.RuledAt = &rt
			}
			if len(rc.CreatedAt) > 0 {
				rawCreated := bytes.TrimSpace(rc.CreatedAt)
				if bytes.Equal(rawCreated, []byte("null")) {
					return nil, 0, fmt.Errorf("cards-json[%d] (%q): created_at must not be null", i, id)
				}
				var parsedCreated time.Time
				if err := json.Unmarshal(rawCreated, &parsedCreated); err != nil {
					return nil, 0, fmt.Errorf("cards-json[%d] (%q): invalid created_at: %w", i, id, err)
				}
				if parsedCreated.IsZero() {
					return nil, 0, fmt.Errorf("cards-json[%d] (%q): created_at must not be zero timestamp", i, id)
				}
				c.CreatedAt = parsedCreated.UTC()
			} else if c.RuledAt != nil {
				c.CreatedAt = c.RuledAt.UTC()
			} else {
				return nil, 0, fmt.Errorf("cards-json[%d] (%q): missing required created_at (or legacy ruled_at)", i, id)
			}
			if c.CreatedAt.After(maxAllowedTs) {
				return nil, 0, fmt.Errorf("cards-json[%d] (%q): created_at %s is in the future", i, id, c.CreatedAt.Format(time.RFC3339))
			}
			normalizeCardDefaults(&c)
			cards = append(cards, c)
		}
	} else {
		entries, err := os.ReadDir(dirPath)
		if err != nil {
			return nil, 0, err
		}
		seenIDs := make(map[string]struct{})
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(dirPath, e.Name()))
			if err != nil {
				return nil, 0, fmt.Errorf("read card %s: %w", e.Name(), err)
			}
			c, err := parseMarkdownCard(e.Name(), string(raw), maxAllowedTs)
			if err != nil {
				return nil, 0, err
			}
			if _, dup := seenIDs[c.ID]; dup {
				return nil, 0, fmt.Errorf("card %s: duplicate card id %q", e.Name(), c.ID)
			}
			seenIDs[c.ID] = struct{}{}
			cards = append(cards, c)
		}
	}

	filteredCount := 0
	if since > 0 && len(cards) > 0 {
		// Anchor cutoff strictly on refNow (never newest card) AND never drop urgent/security cards (Opus TN-3).
		cutoff := refNow.UTC().Add(-since)
		kept := cards[:0]
		for _, c := range cards {
			if triage.IsImmediate(c) || !c.CreatedAt.Before(cutoff) {
				kept = append(kept, c)
			} else {
				filteredCount++
			}
		}
		cards = kept
	}
	return cards, filteredCount, nil
}

func parseMarkdownCard(filename, content string, maxAllowedTs time.Time) (triage.Card, error) {
	fmRaw, body, err := splitYAMLFrontmatter(content)
	if err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	}
	var fm map[string]any
	if err := yaml.Unmarshal([]byte(fmRaw), &fm); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: parse YAML frontmatter: %w", filename, err)
	}

	c := triage.Card{
		ID:   filename,
		Body: body,
	}

	if v, ok, err := yamlStringField(fm, "id"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok && v != "" {
		c.ID = v
	}
	if v, ok, err := yamlStringField(fm, "card_key"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Key = v
	}
	if v, ok, err := yamlStringField(fm, "project"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok && v != "" {
		c.Project = v
	}
	if v, ok, err := yamlStringField(fm, "scope"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok && v != "" {
		c.Scope = v
	}
	if v, ok, err := yamlStringField(fm, "asking_thread"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.ThreadID = v
	}
	if v, ok, err := yamlStringField(fm, "thread_id"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok && v != "" {
		c.ThreadID = v
	}
	if v, ok, err := yamlStringField(fm, "subject"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Subject = v
	}
	if v, ok, err := yamlStringField(fm, "owner"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Owner = v
	}
	if v, ok, err := yamlStringField(fm, "decision_state"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok && v != "" {
		c.DecisionState = v
	}
	if v, ok, err := yamlStringField(fm, "blocker_key"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.BlockerKey = v
	}
	if v, ok, err := yamlStringField(fm, "priority"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Priority = v
	}
	if v, ok, err := yamlBoolField(fm, "security"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Security = v
	}
	if v, ok, err := yamlBoolField(fm, "urgent"); err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	} else if ok {
		c.Urgent = v
	}

	createdAt, hasCreated, err := yamlTimeField(fm, "created_at", false)
	if err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	}
	ruledAt, hasRuled, err := yamlTimeField(fm, "ruled_at", true)
	if err != nil {
		return triage.Card{}, fmt.Errorf("card %s: %w", filename, err)
	}
	if hasRuled {
		rt := ruledAt.UTC()
		if rt.After(maxAllowedTs) {
			return triage.Card{}, fmt.Errorf("card %s: ruled_at %s is in the future", filename, rt.Format(time.RFC3339))
		}
		c.RuledAt = &rt
	}
	if hasCreated {
		c.CreatedAt = createdAt.UTC()
	} else if hasRuled {
		// Explicit legacy fallback for historical cards that carry ruled_at without created_at.
		c.CreatedAt = ruledAt.UTC()
	} else {
		return triage.Card{}, fmt.Errorf("card %s: missing required created_at (or legacy ruled_at)", filename)
	}
	if c.CreatedAt.After(maxAllowedTs) {
		return triage.Card{}, fmt.Errorf("card %s: created_at %s is in the future", filename, c.CreatedAt.Format(time.RFC3339))
	}

	normalizeCardDefaults(&c)
	return c, nil
}

func splitYAMLFrontmatter(content string) (string, string, error) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return "", "", errors.New("missing YAML frontmatter opening delimiter '---'")
	}
	rest := normalized[4:]
	idx := strings.Index(rest, "\n---\n")
	if idx >= 0 {
		return rest[:idx], rest[idx+5:], nil
	}
	if strings.HasSuffix(rest, "\n---") {
		return rest[:len(rest)-4], "", nil
	}
	return "", "", errors.New("missing YAML frontmatter closing delimiter '---'")
}

func yamlStringField(m map[string]any, key string) (string, bool, error) {
	raw, exists := m[key]
	if !exists || raw == nil {
		return "", false, nil
	}
	s, ok := raw.(string)
	if !ok {
		return "", false, fmt.Errorf("field %q must be a string, got %T", key, raw)
	}
	return strings.TrimSpace(s), true, nil
}

func yamlBoolField(m map[string]any, key string) (bool, bool, error) {
	raw, exists := m[key]
	if !exists || raw == nil {
		return false, false, nil
	}
	switch v := raw.(type) {
	case bool:
		return v, true, nil
	case string:
		b, err := strconv.ParseBool(strings.TrimSpace(strings.ToLower(v)))
		if err != nil {
			return false, false, fmt.Errorf("field %q must be a boolean, got %q", key, v)
		}
		return b, true, nil
	default:
		return false, false, fmt.Errorf("field %q must be a boolean, got %T", key, raw)
	}
}

func yamlTimeField(m map[string]any, key string, allowNull bool) (time.Time, bool, error) {
	raw, exists := m[key]
	if !exists {
		return time.Time{}, false, nil
	}
	if raw == nil {
		if allowNull {
			return time.Time{}, false, nil
		}
		return time.Time{}, false, fmt.Errorf("field %q must not be null", key)
	}
	switch v := raw.(type) {
	case time.Time:
		if v.IsZero() {
			return time.Time{}, false, fmt.Errorf("field %q is zero timestamp", key)
		}
		return v.UTC(), true, nil
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return time.Time{}, false, fmt.Errorf("field %q is empty timestamp", key)
		}
		ts, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return time.Time{}, false, fmt.Errorf("field %q invalid RFC3339 timestamp %q: %w", key, s, err)
		}
		if ts.IsZero() {
			return time.Time{}, false, fmt.Errorf("field %q is zero timestamp", key)
		}
		return ts.UTC(), true, nil
	default:
		return time.Time{}, false, fmt.Errorf("field %q must be RFC3339 timestamp, got %T", key, raw)
	}
}
