// Package homeask is the Go side of the Home ask protocol: the shared filing
// request schema (schema/home-ask/v1), its validation and defaults, and the
// three hashes derived from it (Identity, Revision, SemanticKey).
//
// The TypeScript twin lives in integrations/bb-plugin-autarch/model.ts. Both
// sides must produce the byte-for-byte outputs in schema/home-ask/v1/vectors.json.
package homeask

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Option is one answer mk can pick.
type Option struct {
	ExpectedOutcome json.RawMessage `json:"expected_outcome,omitempty"`
	OnPick          json.RawMessage `json:"on_pick,omitempty"`
	ID              string          `json:"id,omitempty"`
	Label           string          `json:"label"`
	Kind            string          `json:"kind,omitempty"`
	Reversible      bool            `json:"reversible,omitempty"`
	KeepOpen        bool            `json:"keep_open,omitempty"`
	Instruction     string          `json:"instruction,omitempty"`
	Approval        *Approval       `json:"approval,omitempty"`
}

// Approval is the spec an option may carry (P-12). It makes the option
// non-reversible and non-delegable.
type Approval struct {
	Kind     string `json:"kind"`
	Target   string `json:"target"`
	Identity string `json:"identity"`
	TTL      int    `json:"ttl,omitempty"`
}

// Machine describes a blocker no agent in the thread can clear.
type Machine struct {
	Class       string `json:"class"`
	Detail      string `json:"detail"`
	OwnerThread string `json:"owner_thread,omitempty"`
}

// QuestionOption is one choice of a Question, with an optional one-line detail.
type QuestionOption struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Detail string `json:"detail,omitempty"`
}

// Question is one independent choice in a multi-pick ask. One pick answers all of an ask's questions.
type Question struct {
	ID             string           `json:"id"`
	Prompt         string           `json:"prompt"`
	Recommendation string           `json:"recommendation,omitempty"`
	Options        []QuestionOption `json:"options"`
}

// Ask is the filing request for every caller.
type Ask struct {
	ReviewBy json.RawMessage `json:"review_by,omitempty"`
	PRTarget json.RawMessage `json:"pr_target,omitempty"`
	// These filing attributes are outside the normalized ask hashes.
	Urgent         bool       `json:"urgent,omitempty"`
	KeepList       string     `json:"keep_list,omitempty"`
	RootRun        *RootRun   `json:"root_run,omitempty"`
	V              int        `json:"v"`
	Kind           string     `json:"kind"`
	RequestID      string     `json:"request_id,omitempty"`
	AskKey         string     `json:"ask_key,omitempty"`
	Subject        string     `json:"subject,omitempty"`
	Project        string     `json:"project"`
	ProjectRoot    string     `json:"project_root"`
	Asker          string     `json:"asker"`
	Thread         string     `json:"thread,omitempty"`
	Question       string     `json:"question"`
	Recommendation string     `json:"recommendation,omitempty"`
	Supersedes     string     `json:"supersedes,omitempty"`
	MentionOf      string     `json:"mention_of,omitempty"`
	Options        []Option   `json:"options,omitempty"`
	Questions      []Question `json:"questions,omitempty"`
	Steps          []string   `json:"steps,omitempty"`
	Machine        *Machine   `json:"machine,omitempty"`
	// Urgency is an optional delivery attribute: only "blocker" is accepted. It is not part of the
	// identity, revision, semantic key or normalized JSON, so every hash filed before it existed is unchanged.
	Urgency string `json:"urgency,omitempty"`
	Stopped string `json:"stopped,omitempty"`
	// Evidence is delivery content, excluded from all hashes and normalized JSON.
	// A filing or update that changes only evidence is a no-op, like Urgency.
	Evidence EvidenceList `json:"evidence,omitempty"`
	Group    *Group       `json:"group,omitempty"` // display only, excluded from canonical hashes
	KeepOpen bool         `json:"keep_open,omitempty"`
}

const (
	maxInstruction = 8000
	maxLabel       = 80
	maxKey         = 120
	maxQuestion    = 8000
	maxSteps       = 20
	maxQuestions   = 8
	maxPrompt      = 500
	maxDetail      = 300
	maxTTL         = 7 * 24 * 3600
)

var (
	optionIDRe   = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	requestIDRe  = regexp.MustCompile(`^[A-Za-z0-9:_.-]{1,128}$`)
	refIDRe      = regexp.MustCompile(`^[A-Za-z0-9:_.-]{1,128}$`)
	machineClass = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	approvalTok  = regexp.MustCompile(`APPROVED-[A-Z]+`)
)

// Parse decodes a request strictly (unknown fields are refused) and returns it
// normalized and validated.
func Parse(data []byte) (Ask, error) { return parseAsk(data, true) }

func parseExistingAsk(data []byte) (Ask, error) { return parseAsk(data, false) }

func parseAsk(data []byte, requireStopped bool) (Ask, error) {
	return parseAskSource(data, requireStopped, false)
}

func parseAskSource(data []byte, requireStopped, cardSource bool) (Ask, error) {
	if err := ValidateOnPickJSON(data); err != nil {
		return Ask{}, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err == nil {
		var m map[string]any
		_ = json.Unmarshal(data, &m)
		if err := checkStopped(m, requireStopped); err != nil {
			return Ask{}, err
		}
		if cardSource {
			options, _ := m["options"].([]any)
			for _, raw := range options {
				option, _ := raw.(map[string]any)
				if err := exactCardOptionKeys(option); err != nil {
					return Ask{}, err
				}
			}
		}
		for k, raw := range fields {
			if cardSource && k != "options" && strings.EqualFold(k, "options") {
				return Ask{}, fmt.Errorf("invalid ask field %q", k)
			}
			if strings.EqualFold(k, "review_by") && (k != "review_by" || !cardSource) {
				return Ask{}, errors.New("review_by requires card source and exact spelling")
			}
			if strings.EqualFold(k, "pr_target") && (k != "pr_target" || !cardSource) {
				return Ask{}, errors.New("pr_target requires card source and exact spelling")
			}
			if strings.EqualFold(k, "stopped") {
				if k != "stopped" {
					return Ask{}, fmt.Errorf("invalid ask field %q", k)
				}
			}
			if strings.EqualFold(k, "keep_open") && k != "keep_open" {
				return Ask{}, fmt.Errorf("invalid ask field %q", k)
			}
			if strings.EqualFold(k, "group") {
				if k != "group" {
					return Ask{}, fmt.Errorf("invalid ask field %q", k)
				}
				var g Group
				if err := json.Unmarshal(raw, &g); err != nil {
					return Ask{}, err
				}
				// Collapse duplicate members before struct decoding, matching JSON.parse.
				data, _ = json.Marshal(fields)
			}
		}
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var a Ask
	if err := dec.Decode(&a); err != nil {
		return Ask{}, fmt.Errorf("invalid ask: %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return Ask{}, errors.New("invalid ask: trailing data after the JSON value")
	}
	for _, o := range a.Options {
		if len(o.ExpectedOutcome) > 0 && !cardSource {
			return Ask{}, errors.New("expected_outcome requires card source")
		}
		if len(o.OnPick) > 0 {
			// Before normalization, a non-nil slice distinguishes an explicit
			// questions array (even empty) from omitted or null questions.
			if !cardSource || a.Kind != "decide" || a.Asker != "thread" || a.Questions != nil {
				return Ask{}, errors.New("on_pick requires card source")
			}
			if _, err := ValidateOnPick(o.OnPick, o, CardValidationContext{Source: "card"}); err != nil {
				return Ask{}, err
			}
		}
	}
	return Normalize(a)
}

var (
	cardInstantRe  = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)
	outcomeIDRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$`)
	outcomePRURLRe = regexp.MustCompile(`^https://github\.com/([^/]+/[^/]+)/pull/[1-9][0-9]{0,8}$`)
)

const maxOutcomePRs = 32

func canonicalCardInstant(value any) (string, error) {
	s, _ := value.(string)
	if !cardInstantRe.MatchString(s) || strings.HasPrefix(s, "0000") || strings.HasSuffix(s, "-00:00") {
		return "", errors.New("expected an offset-bearing RFC 3339 timestamp")
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil || t.UTC().Year() < 1 || t.UTC().Year() > 9999 {
		return "", errors.New("invalid calendar date or UTC year")
	}
	return t.UTC().Format(time.RFC3339Nano), nil
}

// Card outcome metadata describes evidence, without authorizing an action.
func parseExpectedOutcome(raw json.RawMessage) (map[string]any, error) {
	var spec map[string]any
	if !scalarJSON(raw) || json.Unmarshal(raw, &spec) != nil || spec == nil {
		return nil, errors.New("expected an object with valid Unicode")
	}
	kind, _ := spec["kind"].(string)
	version, versioned := spec["schema"]
	if !versioned {
		if (kind != "merge" && kind != "close") || len(spec) != 2 {
			return nil, errors.New("historical outcome requires kind and prs")
		}
		prs, err := outcomePRList(spec["prs"])
		if err != nil {
			return nil, err
		}
		for _, pr := range prs {
			url, _ := pr.(string)
			match := outcomePRURLRe.FindStringSubmatch(url)
			if match == nil || !validOutcomeRepo(match[1]) {
				return nil, errors.New("historical prs must contain canonical GitHub PR URLs")
			}
		}
		return spec, nil
	}
	if version != float64(1) || len(spec) != 4 {
		return nil, errors.New("v1 outcome requires schema, kind, target, and by_when")
	}
	deadline, _ := spec["by_when"].(map[string]any)
	if len(deadline) != 1 {
		return nil, errors.New("by_when requires exactly one of at or after_seconds")
	}
	if at, ok := deadline["at"]; ok {
		canonical, err := canonicalCardInstant(at)
		if err != nil {
			return nil, err
		}
		deadline["at"] = canonical
	} else if !validOutcomeInt(deadline["after_seconds"], 9007199254740991) {
		return nil, errors.New("after_seconds must be a positive safe integer")
	}
	target, _ := spec["target"].(map[string]any)
	if err := validateOutcomeTarget(kind, target); err != nil {
		return nil, err
	}
	return spec, nil
}

func validOutcomeInt(value any, max int64) bool {
	n, ok := value.(float64)
	return ok && n > 0 && n <= float64(max) && n == float64(int64(n))
}

func validOutcomeRepo(repo string) bool {
	if !acRepoRe.MatchString(repo) {
		return false
	}
	owner, name, _ := strings.Cut(repo, "/")
	return owner != "." && owner != ".." && name != "." && name != ".."
}

func outcomePRList(value any) ([]any, error) {
	prs, _ := value.([]any)
	if len(prs) == 0 || len(prs) > maxOutcomePRs {
		return nil, fmt.Errorf("prs must contain 1-%d pull requests", maxOutcomePRs)
	}
	return prs, nil
}

func validateOutcomeTarget(kind string, target map[string]any) error {
	str := func(key string) string { value, _ := target[key].(string); return value }
	switch kind {
	case "merge", "close":
		if err := acExactKeys(target, []string{"prs"}, "target"); err != nil {
			return err
		}
		prs, err := outcomePRList(target["prs"])
		if err != nil {
			return err
		}
		type prKey struct {
			repo   string
			number float64
		}
		seen := make(map[prKey]bool, len(prs))
		for _, value := range prs {
			pr, _ := value.(map[string]any)
			repo, _ := pr["repo"].(string)
			head, _ := pr["head"].(string)
			if !validOutcomeRepo(repo) || !validOutcomeInt(pr["number"], 999999999) {
				return errors.New("PR target requires a repository and positive PR number")
			}
			// Repository case and differing heads do not make separate PRs.
			key := prKey{repo: strings.ToLower(repo), number: pr["number"].(float64)}
			if seen[key] {
				return errors.New("duplicate PR target")
			}
			seen[key] = true
			if kind == "merge" {
				if len(pr) != 3 || !acHeadRe.MatchString(head) {
					return errors.New("merge target requires a full lowercase PR head")
				}
			} else if len(pr) != 2 {
				return errors.New("close target permits only repo and number")
			}
		}
	case "bead-closed":
		if len(target) != 2 || !outcomeIDRe.MatchString(str("tracker")) || !outcomeIDRe.MatchString(str("bead")) {
			return errors.New("bead target requires tracker and bead identifiers")
		}
	case "home-report-ok", "file-exists":
		if err := acExactKeys(target, []string{"path", "sha256"}, "target"); err != nil {
			return err
		}
		p := str("path")
		if len(p) > maxRootScript || !strings.HasPrefix(p, "/") || strings.ContainsRune(p, '\\') ||
			strings.ContainsFunc(p, func(r rune) bool { return r < 32 || r == 127 }) || !norm.NFC.IsNormalString(p) {
			return errors.New("target requires a canonical absolute path")
		}
		for _, part := range strings.Split(p[1:], "/") {
			if part == "" || part == "." || part == ".." {
				return errors.New("target path contains an empty or relative component")
			}
		}
		if _, hasSHA := target["sha256"]; (kind == "home-report-ok" || hasSHA) && !rootSHARe.MatchString(str("sha256")) {
			return errors.New("target requires a full lowercase sha256")
		}
	case "re-ask-by-date":
		if len(target) != 1 || !outcomeIDRe.MatchString(str("ask_key")) {
			return errors.New("re-ask target requires an ask_key identifier")
		}
	default:
		return errors.New("unknown expected_outcome kind")
	}
	return nil
}

// Normalization validates card metadata. When an Ask was assembled by hand,
// malformed fields are omitted by the canonical encoder.
func cardMetadataNode(raw json.RawMessage) any {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil
	}
	node, err := fromDecoded(v)
	if err != nil {
		return nil
	}
	return node
}

// normText is the normalization ask_key, subject and the semantic key's
// question share: NFC, ASCII whitespace collapsed, ASCII lowercased. Only ASCII
// is case-folded, so Go and TypeScript agree byte for byte.
func normText(s string) string {
	s = norm.NFC.String(s)
	var b strings.Builder
	space := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case ' ', '\t', '\n', '\r', '\f', '\v':
			space = true
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func runes(s string) int { return utf8.RuneCountInString(s) }

func firstRunes(s string, n int) string {
	if runes(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n])
}

func slug(label string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(norm.NFC.String(label)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			if dash && b.Len() > 0 {
				b.WriteByte('-')
			}
			dash = false
			b.WriteRune(r)
		} else {
			dash = true
		}
	}
	s := firstRunes(b.String(), 32)
	return strings.TrimRight(s, "-")
}

// Problem is one thing wrong with an ask: the field it is about and why.
type Problem struct {
	Field string `json:"field"`
	Why   string `json:"why"`
}

// ValidationError carries every problem an ask has, in the order the checks run.
// Its message starts with the first problem, so a caller that matches on that
// text keeps working; the rest follow after "; also: ".
type ValidationError struct{ Problems []Problem }

func (e *ValidationError) Error() string {
	if len(e.Problems) == 0 {
		return "invalid ask"
	}
	s := e.Problems[0].Why
	if len(e.Problems) > 1 {
		rest := make([]string, 0, len(e.Problems)-1)
		for _, p := range e.Problems[1:] {
			rest = append(rest, p.Field+": "+p.Why)
		}
		s += "; also: " + strings.Join(rest, "; ")
	}
	return s
}

type problemList []Problem

func (l *problemList) add(field, why string) { *l = append(*l, Problem{field, why}) }

func (l *problemList) addf(field, format string, args ...any) {
	l.add(field, fmt.Sprintf(format, args...))
}

// clean reports a hygiene problem with s and whether s may be used further.
func (l *problemList) clean(field, s string) {
	switch {
	case !utf8.ValidString(s):
		l.add(field, field+" must be valid UTF-8")
	case strings.ContainsRune(s, 0):
		l.add(field, field+" must not contain NUL")
	case approvalTok.MatchString(s):
		l.add(field, "approval tokens are not accepted in Home text")
	}
}

// Problems returns every problem with a, or nil when it is valid. Unlike
// Normalize it does not stop at the first one.
func Problems(in Ask) []Problem {
	_, ps := normalize(in)
	return ps
}

// Normalize validates a and returns it with defaults applied and every string
// NFC-normalized. It is idempotent. An invalid ask returns a *ValidationError
// holding every problem.
func Normalize(in Ask) (Ask, error) {
	a, ps := normalize(in)
	if len(ps) > 0 {
		return Ask{}, &ValidationError{Problems: ps}
	}
	return a, nil
}

func normalize(in Ask) (Ask, []Problem) {
	var ps problemList
	if err := validateGroup(in.Group); err != nil {
		ps.add("group", err.Error())
	}
	if err := ValidateEvidence(in.Evidence); err != nil {
		ps.add("evidence", err.Error())
	}
	a := in
	if len(in.PRTarget) > 0 {
		var target any
		if err := json.Unmarshal(in.PRTarget, &target); err != nil {
			ps.add("pr_target", err.Error())
		} else if err := validateOutcomeTarget("merge", map[string]any{"prs": []any{target}}); err != nil {
			ps.add("pr_target", err.Error())
		} else {
			// The validated strings and bounded whole number always marshal.
			// Encode the number as an integer token for the canonical hash encoder.
			a.PRTarget, _ = json.Marshal(target)
		}
	}
	if len(in.ReviewBy) > 0 {
		var date string
		_ = json.Unmarshal(in.ReviewBy, &date)
		canonical, err := canonicalCardInstant(date)
		if err != nil {
			ps.add("review_by", err.Error())
		} else {
			a.ReviewBy, _ = json.Marshal(canonical)
		}
	}
	a.Options = append([]Option(nil), in.Options...)
	a.Steps = append([]string(nil), in.Steps...)
	a.Questions = make([]Question, len(in.Questions))
	for i, q := range in.Questions {
		q.Options = append([]QuestionOption(nil), q.Options...)
		a.Questions[i] = q
	}
	if len(a.Questions) == 0 {
		a.Questions = nil
	}
	if in.Machine != nil {
		m := *in.Machine
		a.Machine = &m
	}
	for i := range a.Options {
		if a.Options[i].Approval != nil {
			p := *a.Options[i].Approval
			a.Options[i].Approval = &p
		}
	}

	// Text hygiene first, so later length checks count real characters.
	strs := []struct {
		field string
		p     *string
	}{
		{"request_id", &a.RequestID}, {"ask_key", &a.AskKey}, {"subject", &a.Subject}, {"project", &a.Project},
		{"project_root", &a.ProjectRoot}, {"thread", &a.Thread}, {"question", &a.Question},
		{"recommendation", &a.Recommendation}, {"supersedes", &a.Supersedes}, {"mention_of", &a.MentionOf},
	}
	for _, s := range strs {
		ps.clean(s.field, *s.p)
		*s.p = norm.NFC.String(*s.p)
	}
	for i := range a.Questions {
		q := &a.Questions[i]
		for _, s := range []struct {
			field string
			p     *string
		}{{"question id", &q.ID}, {"question prompt", &q.Prompt}, {"question recommendation", &q.Recommendation}} {
			ps.clean(s.field, *s.p)
			*s.p = norm.NFC.String(*s.p)
		}
		for j := range q.Options {
			o := &q.Options[j]
			for _, s := range []struct {
				field string
				p     *string
			}{{"question option id", &o.ID}, {"question option label", &o.Label}, {"question option detail", &o.Detail}} {
				ps.clean(s.field, *s.p)
				*s.p = norm.NFC.String(*s.p)
			}
		}
	}
	for i := range a.Options {
		o := &a.Options[i]
		if len(o.ExpectedOutcome) > 0 {
			outcome, err := parseExpectedOutcome(o.ExpectedOutcome)
			if err != nil {
				ps.add("expected_outcome", err.Error())
			} else {
				o.ExpectedOutcome, _ = json.Marshal(outcome)
			}
		}
		if len(o.OnPick) > 0 {
			if _, err := ValidateOnPick(o.OnPick, *o, CardValidationContext{Source: "card"}); err != nil {
				ps.add("on_pick", err.Error())
			}
			o.OnPick = append(json.RawMessage(nil), o.OnPick...)
		}
		for _, s := range []struct {
			field string
			p     *string
		}{{"option id", &o.ID}, {"label", &o.Label}, {"instruction", &o.Instruction}} {
			ps.clean(s.field, *s.p)
			*s.p = norm.NFC.String(*s.p)
		}
		if o.Approval != nil {
			for _, s := range []struct {
				field string
				p     *string
			}{{"approval kind", &o.Approval.Kind}, {"approval target", &o.Approval.Target}, {"approval identity", &o.Approval.Identity}} {
				ps.clean(s.field, *s.p)
				*s.p = norm.NFC.String(*s.p)
			}
		}
	}
	for i := range a.Steps {
		ps.clean("step", a.Steps[i])
		a.Steps[i] = norm.NFC.String(a.Steps[i])
	}
	if a.Machine != nil {
		for _, s := range []struct {
			field string
			p     *string
		}{{"machine class", &a.Machine.Class}, {"machine detail", &a.Machine.Detail}, {"owner_thread", &a.Machine.OwnerThread}} {
			ps.clean(s.field, *s.p)
			*s.p = norm.NFC.String(*s.p)
		}
	}

	if a.V != 1 {
		ps.add("v", "v must be 1")
	}
	if a.Urgency != "" && a.Urgency != "blocker" {
		ps.add("urgency", `urgency must be "blocker" when set`)
	}
	m := map[string]any{"urgency": a.Urgency}
	if a.Stopped != "" {
		m["stopped"] = a.Stopped
	}
	if err := checkStopped(m, false); err != nil {
		ps.add("stopped", err.Error())
	} else if s, ok := m["stopped"].(string); ok {
		a.Stopped = s
	}
	switch a.Kind {
	case "decide", "steps", "machine":
	default:
		ps.add("kind", "kind must be decide, steps or machine")
	}
	switch a.Asker {
	case "thread":
		if a.Thread == "" {
			ps.add("thread", "thread asker needs a thread")
		}
	case "mycroft":
		if a.Thread != "" {
			ps.add("thread", "mycroft asker takes no thread")
		}
	default:
		ps.add("asker", "asker must be thread or mycroft")
	}
	if a.Thread != "" && !refIDRe.MatchString(a.Thread) {
		ps.add("thread", "thread must match [A-Za-z0-9:_.-]{1,128}")
	}
	if strings.TrimSpace(a.Project) == "" || runes(a.Project) > 200 {
		ps.add("project", "project is required (1-200 characters)")
	}
	if !strings.HasPrefix(a.ProjectRoot, "/") || strings.TrimSpace(a.ProjectRoot) == "" {
		ps.add("project_root", "project_root must be an absolute path")
	}
	if strings.TrimSpace(a.Question) == "" || runes(a.Question) > maxQuestion {
		ps.addf("question", "question must be 1-8000 characters (got %d)", runes(a.Question))
	}
	if a.RequestID != "" && !requestIDRe.MatchString(a.RequestID) {
		ps.add("request_id", "request_id must be 1-128 of [A-Za-z0-9:_.-]")
	}
	for _, r := range []struct{ field, v string }{{"supersedes", a.Supersedes}, {"mention_of", a.MentionOf}} {
		if r.v != "" && !refIDRe.MatchString(r.v) {
			ps.addf(r.field, "%s must match [A-Za-z0-9:_.-]{1,128}", r.field)
		}
	}
	if a.Supersedes != "" && a.MentionOf != "" {
		ps.add("supersedes", "supersedes and mention_of cannot be used together")
	}

	if a.AskKey == "" {
		a.AskKey = strings.TrimRight(firstRunes(normText(a.Question), maxKey), " ")
	} else {
		a.AskKey = normText(a.AskKey)
	}
	if n := runes(a.AskKey); n < 1 || n > maxKey {
		ps.add("ask_key", "ask_key must be 1-120 characters")
	}
	if a.Subject != "" {
		a.Subject = normText(a.Subject)
		if n := runes(a.Subject); n < 1 || n > maxKey {
			ps.add("subject", "subject must be 1-120 characters")
		}
	}

	switch a.Kind {
	case "decide":
		if len(a.Steps) > 0 || a.Machine != nil {
			ps.add("kind", "decide takes no steps or machine block")
		}
		normalizeQuestions(&a, &ps)
		normalizeOptions(&a, &ps)
	case "steps":
		if len(a.Questions) > 0 {
			ps.add("questions", "questions are only for a decide ask")
		}
		if len(a.Options) > 0 {
			ps.add("options", "steps takes no options")
		}
		if a.Machine != nil {
			ps.add("machine", "steps takes no machine block")
		}
		if a.Recommendation != "" {
			ps.add("recommendation", "recommendation must name an option")
		}
		if len(a.Steps) < 1 || len(a.Steps) > maxSteps {
			ps.add("steps", "steps needs 1-20 steps")
		}
		for _, s := range a.Steps {
			if strings.TrimSpace(s) == "" || runes(s) > maxInstruction {
				ps.add("steps", "each step must be 1-8000 characters")
				break
			}
		}
	case "machine":
		if len(a.Questions) > 0 {
			ps.add("questions", "questions are only for a decide ask")
		}
		if len(a.Options) > 0 || len(a.Steps) > 0 {
			ps.add("kind", "machine takes no steps or options")
		}
		if a.Recommendation != "" {
			ps.add("recommendation", "recommendation must name an option")
		}
		if a.Machine == nil {
			ps.add("machine", "machine needs a machine block")
			break
		}
		if !machineClass.MatchString(a.Machine.Class) {
			ps.add("machine class", "machine class must match [a-z0-9-]{1,32}")
		}
		if strings.TrimSpace(a.Machine.Detail) == "" || runes(a.Machine.Detail) > maxInstruction {
			ps.add("machine detail", "machine detail must be 1-8000 characters")
		}
		if a.Machine.OwnerThread != "" && !refIDRe.MatchString(a.Machine.OwnerThread) {
			ps.add("owner_thread", "owner_thread must match [A-Za-z0-9:_.-]{1,128}")
		}
	}

	if len(ps) > 0 {
		return Ask{}, ps
	}
	if a.RequestID == "" {
		a.RequestID = identityOf(a)
	}
	return a, nil
}

// blankASCII is the twin of the TypeScript blankAscii: only these six characters count as blank in a multi-pick ask.
func blankASCII(s string) bool { return strings.Trim(s, " \t\n\r\f\v") == "" }

func normalizeQuestions(a *Ask, ps *problemList) {
	if len(a.Questions) > maxQuestions {
		ps.add("questions", fmt.Sprintf("a multi-pick ask takes 1-%d questions", maxQuestions))
	}
	ids := map[string]bool{}
	for i, q := range a.Questions {
		at := fmt.Sprintf("questions[%d]", i)
		if !optionIDRe.MatchString(q.ID) {
			ps.add(at+".id", "question id must match [a-z0-9-]{1,32}")
		} else if ids[q.ID] {
			ps.add(at+".id", fmt.Sprintf("duplicate question id %q", q.ID))
		}
		ids[q.ID] = true
		if n := runes(q.Prompt); blankASCII(q.Prompt) || n > maxPrompt {
			ps.add(at+".prompt", fmt.Sprintf("prompt must be 1-%d characters", maxPrompt))
		}
		if n := len(q.Options); n < 2 || n > 6 {
			ps.add(at+".options", "a question needs 2-6 options")
		}
		seen := map[string]bool{}
		for j, o := range q.Options {
			oat := fmt.Sprintf("%s.options[%d]", at, j)
			if !optionIDRe.MatchString(o.ID) {
				ps.add(oat+".id", "option id must match [a-z0-9-]{1,32}")
			} else if seen[o.ID] {
				ps.add(oat+".id", fmt.Sprintf("duplicate option id %q", o.ID))
			}
			seen[o.ID] = true
			if n := runes(o.Label); blankASCII(o.Label) || n > maxLabel {
				ps.add(oat+".label", "label must be 1-80 characters")
			}
			if runes(o.Detail) > maxDetail {
				ps.add(oat+".detail", fmt.Sprintf("detail must be at most %d characters", maxDetail))
			}
		}
		if q.Recommendation != "" && !seen[q.Recommendation] {
			ps.add(at+".recommendation", "recommendation must be the id of one of the question's options")
		}
	}
}

func normalizeOptions(a *Ask, ps *problemList) {
	// A multi-pick ask may carry no overall options: its answer is the set of picks.
	if len(a.Questions) > 0 && len(a.Options) == 0 {
		if a.Recommendation != "" {
			ps.add("recommendation", "recommendation must name an option; a multi-pick ask recommends per question")
		}
		return
	}
	if n := len(a.Options); n < 2 || n > 6 {
		ps.add("options", "decide needs 2-6 options")
	}
	seen := map[string]bool{}
	for i := range a.Options {
		o := &a.Options[i]
		at := fmt.Sprintf("options[%d]", i)
		if n := runes(o.Label); strings.TrimSpace(o.Label) == "" || n > maxLabel {
			ps.add(at+".label", "label must be 1-80 characters")
		}
		idOK := true
		if o.ID == "" {
			o.ID = slug(o.Label)
			if o.ID == "" {
				ps.add(at+".id", "option id is required when the label has no ASCII letters or digits")
				idOK = false
			}
		}
		if idOK {
			if !optionIDRe.MatchString(o.ID) {
				ps.add(at+".id", "option id must match [a-z0-9-]{1,32}")
			} else if seen[o.ID] {
				ps.add(at+".id", fmt.Sprintf("duplicate option id %q", o.ID))
			}
			if len(a.Questions) > 0 && o.ID == "answers" {
				ps.add(at+".id", `option id "answers" is reserved in a multi-pick ask`)
			}
			seen[o.ID] = true
		}

		if o.Kind == "" {
			switch {
			case o.Instruction != "":
				o.Kind = "instruction"
			case a.Asker == "mycroft":
				o.Kind = "ruling-only"
			default:
				o.Kind = "needs-context"
			}
		}
		switch o.Kind {
		case "instruction", "needs-context", "ruling-only":
		default:
			ps.add(at+".kind", "option kind must be instruction, needs-context or ruling-only")
		}
		if a.Asker == "mycroft" {
			if o.Kind != "ruling-only" {
				ps.add(at+".kind", "mycroft may offer only ruling-only options")
			}
			if o.Reversible {
				ps.add(at+".reversible", "reversible is not allowed when asker is mycroft")
			}
		}
		if o.Kind == "instruction" && o.Instruction == "" {
			ps.add(at+".instruction", "an instruction option needs an instruction")
		}
		if o.Kind != "instruction" && o.Instruction != "" {
			ps.add(at+".instruction", "instruction is only allowed on an instruction option")
		}
		if o.Instruction != "" {
			if n := runes(o.Instruction); n < 1 || n > maxInstruction {
				ps.add(at+".instruction", "instruction must be 1-8000 characters")
			}
		}
		if o.Approval != nil {
			if o.Reversible {
				ps.add(at+".reversible", "reversible is not allowed on an option with an approval spec")
			}
			switch o.Approval.Kind {
			case "merge", "deploy", "release":
			default:
				ps.add(at+".approval.kind", "approval kind must be merge, deploy or release")
			}
			if strings.TrimSpace(o.Approval.Target) == "" || strings.TrimSpace(o.Approval.Identity) == "" {
				ps.add(at+".approval", "approval needs a target and an identity")
			}
			if o.Approval.TTL < 0 || o.Approval.TTL > maxTTL {
				ps.add(at+".approval.ttl", "approval ttl must be 1-604800 seconds")
			}
		}
	}
	if a.Recommendation != "" && !seen[a.Recommendation] {
		ps.add("recommendation", "recommendation must name an option: it is the id of one of the options, exactly, not a sentence")
	}
}

// ---- canonical JSON ----

// canonValue is one of: string, int, bool, []any, map[string]any.
type canonValue = any

// optionNode requires a validated option. Parse and Normalize reject invalid
// declarations before hashing; violated internal invariants must not erase them.
func optionNode(o Option) map[string]any {
	m := map[string]any{"id": o.ID, "label": o.Label, "kind": o.Kind, "instruction": o.Instruction, "reversible": o.Reversible}
	if o.KeepOpen {
		m["keep_open"] = true
	}
	if o.Approval != nil {
		m["approval"] = map[string]any{"kind": o.Approval.Kind, "target": o.Approval.Target,
			"identity": o.Approval.Identity, "ttl": o.Approval.TTL}
	}
	if len(o.ExpectedOutcome) > 0 {
		m["expected_outcome"] = cardMetadataNode(o.ExpectedOutcome)
	}
	if len(o.OnPick) > 0 {
		var v any
		d := json.NewDecoder(bytes.NewReader(o.OnPick))
		d.UseNumber()
		if err := d.Decode(&v); err != nil {
			panic(fmt.Errorf("invalid on_pick in normalized option: %w", err))
		}
		var err error
		v, err = fromDecoded(v)
		if err != nil {
			panic(fmt.Errorf("invalid on_pick in normalized option: %w", err))
		}
		m["on_pick"] = v
	}
	return m
}

func optionsNode(os []Option) []any {
	out := make([]any, 0, len(os))
	for _, o := range os {
		out = append(out, optionNode(o))
	}
	return out
}

func questionsNode(qs []Question) []any {
	out := make([]any, 0, len(qs))
	for _, q := range qs {
		opts := make([]any, 0, len(q.Options))
		for _, o := range q.Options {
			opts = append(opts, map[string]any{"id": o.ID, "label": o.Label, "detail": o.Detail})
		}
		out = append(out, map[string]any{"id": q.ID, "prompt": q.Prompt, "recommendation": q.Recommendation, "options": opts})
	}
	return out
}

func stepsNode(ss []string) []any {
	out := make([]any, 0, len(ss))
	for _, s := range ss {
		out = append(out, s)
	}
	return out
}

func machineNode(m *Machine, withOwner bool) any {
	if m == nil {
		return nil
	}
	n := map[string]any{"class": m.Class, "detail": m.Detail}
	if withOwner {
		n["owner_thread"] = m.OwnerThread
	}
	return n
}

func scopeNode(a Ask) map[string]any {
	return map[string]any{"project": a.Project, "project_root": a.ProjectRoot, "asker": a.Asker, "thread": a.Thread}
}

func bodyNode(a Ask) map[string]any {
	node := map[string]any{
		"v": a.V, "kind": a.Kind, "ask_key": a.AskKey, "subject": a.Subject, "question": a.Question,
		"recommendation": a.Recommendation, "supersedes": a.Supersedes, "mention_of": a.MentionOf,
		"options": optionsNode(a.Options), "questions": questionsNode(a.Questions), "steps": stepsNode(a.Steps), "machine": machineNode(a.Machine, true),
	}
	if a.KeepOpen {
		node["keep_open"] = true
	}
	if len(a.ReviewBy) > 0 {
		node["review_by"] = cardMetadataNode(a.ReviewBy)
	}
	if len(a.PRTarget) > 0 {
		node["pr_target"] = cardMetadataNode(a.PRTarget)
	}
	return node
}

// NormalizedJSON is the canonical JSON of the whole normalized ask, request_id included.
func NormalizedJSON(a Ask) string {
	n := bodyNode(a)
	n["request_id"] = a.RequestID
	n["project"], n["project_root"], n["asker"], n["thread"] = a.Project, a.ProjectRoot, a.Asker, a.Thread
	return canonString(n)
}

func hashOf(v any) string {
	sum := sha256.Sum256([]byte(canonString(v)))
	return hex.EncodeToString(sum[:])
}

func identityOf(a Ask) string {
	return hashOf(map[string]any{"scope": scopeNode(a), "body": bodyNode(a)})
}

func normalized(a Ask) (Ask, bool) {
	n, err := Normalize(a)
	return n, err == nil
}

// Identity is sha256 over the canonical {scope, body}: every field except
// request_id. A missing request_id defaults to it, so a blind retry is idempotent.
// It is empty for an invalid ask.
func Identity(a Ask) string {
	n, ok := normalized(a)
	if !ok {
		return ""
	}
	return identityOf(n)
}

// Revision is sha256 over the canonical decision including its scope. A pick
// carries the revision it saw, so any change to what would be picked makes it stale.
func Revision(a Ask) string {
	n, ok := normalized(a)
	if !ok {
		return ""
	}
	opts := make([]any, 0, len(n.Options))
	for _, o := range n.Options {
		opts = append(opts, optionNode(o))
	}
	node := map[string]any{
		"scope": scopeNode(n), "kind": n.Kind, "question": n.Question, "options": opts, "questions": questionsNode(n.Questions),
		"recommendation": n.Recommendation, "supersedes": n.Supersedes,
		"steps": stepsNode(n.Steps), "machine": machineNode(n.Machine, true),
	}
	if n.KeepOpen {
		node["keep_open"] = true
	}
	if len(n.ReviewBy) > 0 {
		node["review_by"] = cardMetadataNode(n.ReviewBy)
	}
	if len(n.PRTarget) > 0 {
		node["pr_target"] = cardMetadataNode(n.PRTarget)
	}
	return hashOf(node)
}

// SemanticKey (P-11) says two filings ask the same thing. It is empty when the
// ask has no subject, because only a structured subject allows an automatic mention.
// The scope is deliberately absent: project is compared next to it, and the asking
// thread is what a mention adds.
func SemanticKey(a Ask) string {
	n, ok := normalized(a)
	if !ok || n.Subject == "" {
		return ""
	}
	return hashOf(map[string]any{
		"kind": n.Kind, "subject": n.Subject, "question": normText(n.Question),
		"options": optionsNode(n.Options), "questions": questionsNode(n.Questions), "recommendation": n.Recommendation,
		"steps": stepsNode(n.Steps), "machine": machineNode(n.Machine, false),
	})
}

// CanonicalJSON canonicalizes arbitrary JSON: keys sorted by UTF-16 code unit,
// no whitespace, strings NFC, and empty members (null, "", false, [], {}) dropped.
// Only integers are accepted as numbers.
func CanonicalJSON(raw []byte) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return "", err
	}
	conv, err := fromDecoded(v)
	if err != nil {
		return "", err
	}
	return canonString(conv), nil
}

func fromDecoded(v any) (any, error) {
	switch x := v.(type) {
	case nil, bool, string:
		return x, nil
	case json.Number:
		n, err := strconv.Atoi(x.String())
		if err != nil {
			return nil, fmt.Errorf("only integers are canonical: %s", x)
		}
		return n, nil
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			c, err := fromDecoded(e)
			if err != nil {
				return nil, err
			}
			out[i] = c
		}
		return out, nil
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			c, err := fromDecoded(e)
			if err != nil {
				return nil, err
			}
			out[k] = c
		}
		return out, nil
	}
	return nil, fmt.Errorf("unsupported JSON value %T", v)
}

func empty(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case string:
		return x == ""
	case bool:
		return !x
	case int:
		return x == 0
	case []any:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	}
	return false
}

// prune drops empty members of objects, recursively. Array elements are kept
// (their own objects are pruned), so positions never shift.
func prune(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, e := range x {
			if k == "on_pick" {
				out[k] = e
				continue
			}
			p := prune(e)
			if !empty(p) {
				out[k] = p
			}
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = prune(e)
		}
		return out
	}
	return v
}

func canonString(v any) string {
	var b strings.Builder
	writeCanon(&b, prune(v))
	return b.String()
}

func utf16Less(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

func writeCanon(b *strings.Builder, v any) { writeCanonExact(b, v, false) }

// CanonicalOnPick preserves the complete validated declaration, including opaque
// decoded strings and required false, null and empty members.
func CanonicalOnPick(raw json.RawMessage) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return "", err
	}
	node, err := fromDecoded(v)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	writeCanonExact(&b, node, true)
	return b.String(), nil
}

func writeCanonExact(b *strings.Builder, v any, exact bool) {
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if x {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case int:
		b.WriteString(strconv.Itoa(x))
	case string:
		if exact {
			writeString(b, x)
		} else {
			writeString(b, norm.NFC.String(x))
		}
	case []any:
		b.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			writeCanonExact(b, e, exact)
		}
		b.WriteByte(']')
	case map[string]any:
		nx := make(map[string]any, len(x))
		keys := make([]string, 0, len(x))
		for k, e := range x {
			nk := norm.NFC.String(k)
			nx[nk] = e
			keys = append(keys, nk)
		}
		sort.Slice(keys, func(i, j int) bool { return utf16Less(keys[i], keys[j]) })
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			writeString(b, k)
			b.WriteByte(':')
			writeCanonExact(b, nx[k], exact || k == "on_pick")
		}
		b.WriteByte('}')
	}
}

// writeString matches JavaScript's JSON.stringify for well-formed strings:
// short escapes for \b \f \n \r \t, lowercase \u00xx for other controls, and
// everything else (including <, >, &, U+2028, U+2029, DEL) raw.
func writeString(b *strings.Builder, s string) {
	const hexdigits = "0123456789abcdef"
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\b':
			b.WriteString(`\b`)
		case r == '\f':
			b.WriteString(`\f`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20:
			b.WriteString(`\u00`)
			b.WriteByte(hexdigits[r>>4])
			b.WriteByte(hexdigits[r&0xf])
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
}
