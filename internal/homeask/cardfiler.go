package homeask

// CardFiler files an ask as a tasks card (label needs-mk) through the bb CLI. The protocol is plan section 1.3.1:
//
//   - one exclusive flock per Request key for the whole filing;
//   - Home's registry (`bb home get --request`) is the authority: nothing is created, and
//     tasks is not searched, without an answer from it;
//   - only when the registry says "absent" is every tasks project searched, every page of
//     every project, for a card that carries the exact Request key;
//   - the canonical card (registered, else earliest by (createdAt, id)) is checked against
//     this payload's identity token, then routed by AskingThread;
//   - a replay never succeeds before the agent comment that routes the card exists.
//
// Nothing here talks to a bb server except through the bb CLI, and the CLI is replaceable
// (CardFiler.Run) so tests drive the whole protocol against an in-memory tasks.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"iter"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unsafe"

	"github.com/google/uuid"
)

const (
	// NeedsMkLabel is the label that makes a tasks card an ask for mk.
	NeedsMkLabel = "needs-mk"
	// searchStatuses is every tasks status: a replay after done or canceled must still find the card.
	searchStatuses = "backlog,todo,in_progress,in_review,done,canceled"
	pageLimit      = "500"
	maxPages       = 10000
)

// BBResult is the outcome of one bb call.
type BBResult struct {
	Stdout, Stderr []byte
	Code           int
	TimedOut       bool
	Err            error // the process could not be started
}

// BBRunner runs `bb <args...>` with env as its whole environment.
type BBRunner func(ctx context.Context, env []string, args ...string) BBResult

// CardFiler files cards. The zero value works: it runs `bb` from PATH.
type CardFiler struct {
	pilotSnapshot Pilots // release-scoped configuration, nil outside release
	ColdReader    ColdReader
	Links         LinkChecker
	StateDir      string           // persistent filing state; default XDG_STATE_HOME/autarch/needsmk
	WeeklyBudget  int              // Deprecated: ignored; retained for caller compatibility.
	Now           func() time.Time // test clock; default time.Now
	Bin           string           // default "bb"
	Timeout       time.Duration    // per bb call, default 10 s
	Run           BBRunner         // default: exec Bin
	LockDir       string           // default ${XDG_RUNTIME_DIR:-/tmp}/autarch-needsmk-<uid>
	// TasksProjects maps a Home project name (case-insensitive) to the tasks project (id, key
	// prefix or name) File files its cards into. It is the operator's binding:
	// the filer never guesses a tasks project from names (a name match is only the poller's
	// "suggested" binding, which mk confirms in Home Settings).
	TasksProjects map[string]string
	// TasksProject is the tasks project used for a Home project with no TasksProjects entry.
	TasksProject string
	// ConfigErr, when set, makes File refuse (ErrInvalid): the binding config was
	// unreadable, so nothing may be filed against a guess.
	ConfigErr error
	// ConfigDir, when set, is used instead of os.UserConfigDir for needsmk.env (tests).
	ConfigDir string
	// weekdayHoldPtr is an atomic *weekdayHoldState (see weekday_hold.go).
	// CardFiler is copied by value for the release snapshot and readback, so the
	// sync.Once lives on the heap. Copies share one loaded setting, and vet does
	// not see a copied lock. A zero setting is still unusable until loaded.
	weekdayHoldPtr unsafe.Pointer
	// ReadbackTimeout bounds how long FileCard polls `bb home get --card` for the card's card_key after
	// filing it (Home indexes a card shortly after it exists). Zero reads nothing back. A missing key after a configured wait returns ErrOutcomeUnknown.
	ReadbackTimeout time.Duration
	// ReadbackInterval is the pause between polls, default 200 ms.
	ReadbackInterval time.Duration
	// Check, when set, vets the (project, root) pair a File call will file under, after the project
	// has been resolved against the board binding (see PrepareAsk). Nil skips the check.
	Check ProjectCheck
	// Warn, when set, receives the non-fatal warning PrepareAsk returns during File. Nil drops it.
	Warn func(string)

	testBeforeReleaseLock func(string) // tests only: observe a held-delivery lock attempt
}

// Environment variables CardFilerFromEnv reads.
const (
	// EnvTasksProject names the default tasks project for every Home project.
	EnvTasksProject = "AUTARCH_TASKS_PROJECT"
	// EnvTasksProjects is a comma list of <home project>=<tasks project> bindings.
	EnvTasksProjects = "AUTARCH_TASKS_PROJECTS"
)

// ParseTasksProjects reads "alpha=ABC,beta=XYZ". Home project names are lowercased.
func ParseTasksProjects(v string) (map[string]string, error) {
	out := map[string]string{}
	for _, part := range strings.Split(v, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, val, ok := strings.Cut(part, "=")
		k, val = strings.ToLower(strings.TrimSpace(k)), strings.TrimSpace(val)
		if !ok || k == "" || val == "" {
			return nil, fmt.Errorf("%s: %q is not <home project>=<tasks project>", EnvTasksProjects, part)
		}
		if _, dup := out[k]; dup {
			return nil, fmt.Errorf("%s: %q is bound twice", EnvTasksProjects, k)
		}
		out[k] = val
	}
	return out, nil
}

// CardFilerFromEnv is the production constructor: a CardFiler whose tasks project binding comes
// from AUTARCH_TASKS_PROJECTS and AUTARCH_TASKS_PROJECT. A malformed value is kept in ConfigErr.
func CardFilerFromEnv(timeout time.Duration) *CardFiler {
	f := &CardFiler{Timeout: timeout, TasksProject: strings.TrimSpace(os.Getenv(EnvTasksProject))}
	f.TasksProjects, f.ConfigErr = ParseTasksProjects(os.Getenv(EnvTasksProjects))
	_ = f.LoadWeekdayHold()
	return f
}

var (
	_ Filer  = (*CardFiler)(nil)
	_ Lister = (*CardFiler)(nil)
)

// RootRunSpec is the root-run tuple a card carries (the same fields as RootRun).
type RootRunSpec = RootRun

// CardRequest is one filing.
type CardRequest struct {
	Cujgel          *CujgelLink            // optional cujgel/v1 metadata; never a supplied URL or path
	Secret          map[string]any         // metadata only, validated before any task write
	replayEntry     *filingEntry           // internal verified replay target
	replacesHeld    string                 // internal escalation source, never part of the wire or saved JSON
	beforeBodyWrite func() error           // authorize an outcome update or its fallback creation
	beforeCreate    func(string) error     // record an update falling back to create
	afterUpdate     func(CardResult) error // persist a successful edit before its ruling read
	SaveEvidence    func() error           `json:"-"` // commit staged evidence if this submission authors an outcome card

	Urgent      bool
	KeepList    string
	NonBlocking bool
	UI          bool
	Attachments []string
	Type        string         // filing category: product, design, play, merge or other
	VizierOwned bool           // explicit ownership declaration for CLI preflight
	Project     string         // tasks project: id, key prefix or name; always passed as --project
	Title       string         // the card title
	Blocks      []string       // Blocks refs (bead:, thread:, project:)
	Ask         map[string]any // the home-ask/v2 object; schema is filled in
	RootRun     *RootRunSpec
	// Move is an optional home-move/v1 object (what mk owes). It is validated by ParseMove, written as a fenced
	// block, and the card is labelled mk-move. Home never executes it.
	Move   map[string]any
	Key    string // the Request key (idempotency key)
	Thread string // the asking thread; the filer posts the routing comment from it
	// Owner, when set, is the thread that answers the card: the routing comment is posted as Owner, so the
	// card's first agent comment (and so routed_thread) names it from the moment the card exists. It must be a
	// live, unarchived thread. Empty means the asking thread routes the card.
	Owner string
	Pull  bool // threadless Mycroft filing (mk question 4): writes "pull":"mycroft", posts no comment
}

// CardResult is what a successful filing returns.
type CardResult struct {
	ownerAttention string      // successful recovery can still need owner handoff
	Budget         *CardBudget `json:"budget,omitempty"`
	Queued         bool        `json:"queued,omitempty"`
	HoldReason     string      `json:"-"` // delivery metadata for the typed held outcome
	ID             string      `json:"card"`
	Key            string      `json:"request"`
	Project        string      `json:"project,omitempty"`
	// Replay is true when the card already existed (a routing comment may still have been repaired).
	Replay  bool `json:"replay"`
	Updated bool `json:"updated,omitempty"`
	// CardKey is Home's card_key for the card, read back after filing. Empty on success when readback is off or skipped for a pull.
	CardKey string `json:"card_key,omitempty"`
}

// CardView is `bb home get --card`.
type CardView struct {
	TaskID        string `json:"task_id"`
	ProjectID     string `json:"project_id"`
	CardKey       string `json:"card_key"`
	Title         string `json:"title"`
	State         string `json:"state"`
	AskingThread  string `json:"asking_thread"`
	RoutingMode   string `json:"routing_mode"`
	DecisionID    string `json:"decision_id"`
	Generation    int    `json:"generation"`
	DecisionState string `json:"decision_state"`
}

// CardLister reads the outcomes of cards Mycroft pulled.
type CardLister interface {
	// ListPull is `bb home list --pull mycroft`: pull cards and pre-card mycroft asks alike.
	ListPull(ctx context.Context) ([]ListRow, error)
	// Card is `bb home get --card`.
	Card(ctx context.Context, taskID string) (CardView, error)
}

var _ CardLister = (*CardFiler)(nil)

// ---- identity and description -------------------------------------------------------

// readOnlyAskMetadata is excluded from request identity and refused by the
// description writer until metadata writing is supported. Keep both consumers
// on this policy when enabling a metadata field.
var readOnlyAskMetadata = [...]string{subjectKeyMetadata, signalsMetadata}

// Shared wire names keep parsing and the read-only writing policy aligned.
const (
	subjectKeyMetadata = "subject_key"
	signalsMetadata    = "signals"
)

// RequestIdentity is hash H1 (plan 1.2): the first 16 hex characters of the sha256 of the
// canonical JSON of {project, title, blocks sorted, ask, root_run}. The tasks project is not
// part of it, so the same ask filed into two tasks projects is one Request. It is compared
// only by the filer.
func RequestIdentity(r CardRequest) (string, error) {
	r.Ask = maps.Clone(r.Ask)
	for _, key := range readOnlyAskMetadata {
		delete(r.Ask, key)
	}
	ask, err := r.wireAsk()
	if err != nil {
		return "", err
	}
	blocks := dedupe(r.Blocks)
	// Delivery evidence never changes the Request identity or an evidence-only update.
	delete(ask, "evidence")
	delete(ask, "group")
	sort.Strings(blocks)
	node := map[string]any{"project": ask["project"], "title": r.Title, "blocks": toAny(blocks), "ask": ask}
	if r.RootRun != nil {
		node["root_run"] = map[string]any{"script": r.RootRun.Script, "sha256": r.RootRun.SHA256, "timeout": r.RootRun.Timeout, "set": r.RootRun.Set}
	}
	if r.Move != nil { // only when present, so every identity filed before moves existed is unchanged
		node["move"] = r.Move
	}
	if r.Secret != nil {
		if _, err := r.secretBlockChecked(); err != nil {
			return "", err
		}
		node["secret"] = r.Secret
	}
	if r.Cujgel != nil {
		if _, err := r.cujgelBlockChecked(); err != nil {
			return "", err
		}
		node["cujgel"] = r.Cujgel.identity()
	}
	raw, err := json.Marshal(node)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	canon, err := CanonicalJSON(raw)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	sum := sha256.Sum256([]byte(canon))
	return hex.EncodeToString(sum[:])[:16], nil
}

func toAny(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}

func dedupe(ss []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(ss))
	for _, s := range ss {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// wireAsk is the home-ask/v2 object this request writes.
func (r CardRequest) wireAsk() (map[string]any, error) {
	if r.Ask == nil {
		return nil, fmt.Errorf("%w: no ask", ErrInvalid)
	}
	for _, key := range readOnlyAskMetadata {
		if _, ok := r.Ask[key]; ok {
			return nil, fmt.Errorf("%w: %s is not writable yet", ErrInvalid, key)
		}
	}
	m := make(map[string]any, len(r.Ask)+2)
	for k, v := range r.Ask {
		m[k] = v
	}
	if s, ok := m["schema"]; ok && s != "home-ask/v2" {
		return nil, fmt.Errorf("%w: ask schema must be home-ask/v2", ErrInvalid)
	}
	m["schema"] = "home-ask/v2"
	if raw, ok := m["group"]; ok {
		group, err := groupFromWire(raw)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		m["group"] = group
	}
	if raw, ok := m["evidence"]; ok {
		evidence, err := evidenceFromWire(raw)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		m["evidence"] = evidence
	}
	if _, err := prepareOutcomeMetadata(m, nil); err != nil {
		return nil, err
	}
	if r.Pull {
		m["pull"] = "mycroft"
	} else if _, ok := m["pull"]; ok {
		return nil, fmt.Errorf("%w: only Mycroft's threadless filing may set pull", ErrInvalid)
	}
	return m, nil
}

// PrepareExpectedOutcomeAuthoring supplies defaults for omitted deadlines in
// an ask file. The card wire always carries an explicit deadline.
func PrepareExpectedOutcomeAuthoring(raw []byte, ask map[string]any) (bool, error) {
	return prepareOutcomeMetadata(ask, raw)
}

// prepareOutcomeMetadata validates and canonicalizes the optional fields before
// they enter the card or its identity. Nested maps owned by the caller stay
// intact. Only ask-file input may omit by_when.
func prepareOutcomeMetadata(ask map[string]any, askFile []byte) (bool, error) {
	defaults := map[string]int{
		"merge": 86400, "close": 86400, "bead-closed": 259200,
		"home-report-ok": 172800, "file-exists": 172800, "re-ask-by-date": 604800,
	}
	review, hasReview := ask["review_by"]
	if hasReview {
		date, err := canonicalCardInstant(review)
		if err != nil {
			return false, fmt.Errorf("%w: review_by: %v", ErrInvalid, err)
		}
		ask["review_by"] = date
	}
	options, optionsAreMaps := ask["options"].([]any)
	for _, option := range options {
		if _, ok := option.(map[string]any); !ok {
			optionsAreMaps = false
			break
		}
	}
	scalarSource := askFile
	if !optionsAreMaps && ask["options"] != nil {
		// Programmatic callers may supply any JSON-encodable option slice.
		raw, err := json.Marshal(ask["options"])
		if err != nil {
			return false, fmt.Errorf("%w: options: %v", ErrInvalid, err)
		}
		var decoded []any
		_ = json.Unmarshal(raw, &decoded) // Description checks the option array shape.
		options = decoded
		if scalarSource == nil {
			scalarSource = raw
		}
	}
	var updated []any
	for i, value := range options {
		option, _ := value.(map[string]any)
		outcome, present := option["expected_outcome"]
		if !present {
			continue
		}
		if scalarSource != nil && !scalarJSON(scalarSource) {
			return false, fmt.Errorf("%w: expected_outcome: invalid Unicode scalar text", ErrInvalid)
		}
		if askFile != nil {
			spec, _ := outcome.(map[string]any)
			kind, _ := spec["kind"].(string)
			if _, explicit := spec["by_when"]; !explicit && spec["schema"] == float64(1) && defaults[kind] != 0 {
				spec = maps.Clone(spec)
				spec["by_when"] = map[string]any{"after_seconds": defaults[kind]}
				outcome = spec
			}
		}
		raw, err := json.Marshal(outcome)
		if err != nil {
			return false, fmt.Errorf("%w: expected_outcome: %v", ErrInvalid, err)
		}
		spec, err := parseExpectedOutcome(raw)
		if err != nil {
			return false, fmt.Errorf("%w: expected_outcome: %v", ErrInvalid, err)
		}
		if spec["schema"] != float64(1) {
			return false, fmt.Errorf("%w: expected_outcome authoring requires schema 1", ErrInvalid)
		}
		if updated == nil {
			updated = append([]any(nil), options...)
		}
		option = maps.Clone(option)
		option["expected_outcome"] = spec
		updated[i] = option
	}
	if updated != nil {
		ask["options"] = updated
	}
	return hasReview || updated != nil, nil
}

// preflightCardMetadata checks reader support before authoring card metadata.
// A plain request makes no capability call.
func (f *CardFiler) preflightCardMetadata(ctx context.Context, req CardRequest) error {
	participates, err := prepareOutcomeMetadata(maps.Clone(req.Ask), nil)
	if err != nil {
		return err
	}
	return f.checkCardMetadataReader(ctx, req, participates)
}

func hasPRTarget(req CardRequest) bool {
	_, ok := req.Ask["pr_target"]
	return ok
}

func (f *CardFiler) checkCardMetadataReader(ctx context.Context, req CardRequest, authorsOutcome bool) error {
	var fields []string
	if authorsOutcome {
		fields = append(fields, "expected_outcome")
	}
	if hasPRTarget(req) {
		fields = append(fields, "pr_target")
	}
	if len(fields) == 0 {
		return nil
	}
	var caps map[string]json.RawMessage
	if err := f.call(ctx, req.Thread, &caps, "home", "capabilities", "--json"); err != nil {
		return err
	}
	var schema int
	_ = json.Unmarshal(caps["schema"], &schema)
	for _, field := range fields {
		var versions []int
		if schema != 1 || json.Unmarshal(caps[field], &versions) != nil || !slices.Contains(versions, 1) {
			return fmt.Errorf("%w: %s reader capability v1 unavailable", ErrHomeDown, field)
		}
	}
	return nil
}

// CheckRequestKey refuses a Request key the card's Request line cannot carry. A card without a
// readable Request line shows in Home as "Request line missing" and mk cannot act on it, so the
// filer refuses before it creates anything.
func CheckRequestKey(key string) error {
	if !cardKeyRe.MatchString(key) {
		return fmt.Errorf("%w: Request line missing: the Request key %q must match %s", ErrInvalid, key, cardKeyRe)
	}
	return nil
}

// Description renders the card description and returns it with the identity token. The
// result is parsed back with ParseCard and must read as the same card, so an ask the card
// convention cannot carry (a question line that starts with "Blocks:", an approval token,
// a v1-only field) is refused here, before anything is created.
func (r CardRequest) Description() (desc, ident string, err error) {
	if err := CheckRequestKey(r.Key); err != nil {
		return "", "", err
	}
	if strings.TrimSpace(r.Title) == "" {
		return "", "", fmt.Errorf("%w: a title is required", ErrInvalid)
	}
	ask, err := r.wireAsk()
	if err != nil {
		return "", "", err
	}
	question, _ := ask["question"].(string)
	if ident, err = RequestIdentity(r); err != nil {
		return "", "", err
	}
	body, err := json.Marshal(ask)
	if err != nil {
		return "", "", fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	var b strings.Builder
	b.WriteString(strings.TrimSpace(question))
	b.WriteString("\n\n")
	if blocks := dedupe(r.Blocks); len(blocks) > 0 {
		b.WriteString("Blocks: " + strings.Join(blocks, " ") + "\n")
	}
	fmt.Fprintf(&b, "Request: %s sha256:%s\n\n```home-ask\n%s\n```\n", r.Key, ident, body)
	if rr := r.RootRun; rr != nil {
		fmt.Fprintf(&b, "\n```root-run\nscript: %s\nsha256: %s\ntimeout: %d\nset: %s\n```\n", rr.Script, rr.SHA256, rr.Timeout, rr.Set)
	}
	if r.Move != nil {
		blk, err := r.moveBlockChecked()
		if err != nil {
			return "", "", err
		}
		b.WriteString("\n" + blk)
	}
	if r.Secret != nil {
		blk, e := r.secretBlockChecked()
		if e != nil {
			return "", "", e
		}
		b.WriteString("\n" + blk)
	}
	if r.Cujgel != nil {
		blk, e := r.cujgelBlockChecked()
		if e != nil {
			return "", "", e
		}
		b.WriteString("\n" + blk)
	}
	desc = b.String()

	c, perr := ParseCard(desc)
	if perr != nil {
		return "", "", fmt.Errorf("%w: the ask does not read back as a card: %v", ErrInvalid, perr)
	}
	want := dedupe(r.Blocks)
	got := make([]string, len(c.Blocks))
	for i, br := range c.Blocks {
		got[i] = br.Ref
	}
	wantAsk, _ := json.Marshal(ask)
	gotAsk, _ := json.Marshal(c.Ask)
	wa, _ := CanonicalJSON(wantAsk)
	ga, _ := CanonicalJSON(gotAsk)
	pull := ""
	if r.Pull {
		pull = "mycroft"
	}
	ok := c.Request == RequestLine{Key: r.Key, Identity: ident} && strings.Join(got, " ") == strings.Join(want, " ") &&
		c.Pull == pull && wa == ga && c.Question == strings.TrimSpace(question) && rootRunEqual(c.RootRun, r.RootRun) && moveEqual(c.Move, r.Move) && secretEqual(c.Secret, r.Secret) && cujgelEqual(c.Cujgel, r.Cujgel)
	if !ok {
		return "", "", fmt.Errorf("%w: the ask does not read back as the same card (a question line may start with Blocks: or Request:)", ErrInvalid)
	}
	return desc, ident, nil
}

// moveBlockChecked renders the move block and refuses a move the plugin's strict parser would refuse.
func (r CardRequest) moveBlockChecked() (string, error) {
	blk, err := moveBlock(r.Move)
	if err != nil {
		return "", fmt.Errorf("%w: home-move: %v", ErrInvalid, err)
	}
	body := strings.TrimSuffix(strings.TrimPrefix(blk, "```home-move\n"), "\n```\n")
	if _, err := ParseMove(body); err != nil {
		return "", fmt.Errorf("%w: home-move: %v", ErrInvalid, err)
	}
	return blk, nil
}

func moveEqual(parsed *Move, want map[string]any) bool {
	if parsed == nil || want == nil {
		return parsed == nil && want == nil
	}
	a, _ := json.Marshal(parsed.Raw)
	b, _ := json.Marshal(want)
	ca, _ := CanonicalJSON(a)
	cb, _ := CanonicalJSON(b)
	return ca == cb
}

func rootRunEqual(a, b *RootRun) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// ---- running bb ---------------------------------------------------------------------

func (f *CardFiler) timeout() time.Duration {
	if f.Timeout > 0 {
		return f.Timeout
	}
	return 10 * time.Second
}

// cardEnv is the child environment: BB_THREAD_ID is the only variable the bb CLI derives the
// caller's thread from, so it is always set to the asking thread, or removed for a pull.
func cardEnv(thread string) []string {
	env := make([]string, 0, len(os.Environ())+1)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "BB_THREAD_ID=") {
			env = append(env, kv)
		}
	}
	if thread != "" {
		env = append(env, "BB_THREAD_ID="+thread)
	}
	return env
}

// unscopedEnv is cardEnv without the project context. bb defaults an unfiltered `tasks list` to the
// tasks project linked to BB_PROJECT_ID, which would hide a card filed in another project.
func unscopedEnv(thread string) []string {
	env := cardEnv(thread)
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, "BB_PROJECT_ID=") {
			out = append(out, kv)
		}
	}
	return out
}

func (f *CardFiler) exec(ctx context.Context, env []string, args ...string) BBResult {
	if f.Run != nil {
		return f.Run(ctx, env, args...)
	}
	bin := f.Bin
	if bin == "" {
		resolved, err := ResolveBBBinary()
		if err != nil {
			return BBResult{Err: err}
		}
		bin = resolved
	}
	ctx, cancel := context.WithTimeout(ctx, f.timeout())
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = env
	cmd.WaitDelay = time.Second
	var so, se bytes.Buffer
	cmd.Stdout, cmd.Stderr = &so, &se
	err := cmd.Run()
	r := BBResult{Stdout: so.Bytes(), Stderr: se.Bytes()}
	if err == nil {
		return r
	}
	if ctx.Err() == context.DeadlineExceeded {
		r.TimedOut = true
		return r
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		r.Code = ee.ExitCode()
		return r
	}
	r.Err = err
	return r
}

func (r BBResult) failed() bool { return r.Err != nil || r.TimedOut || r.Code != 0 }

func (r BBResult) text() string {
	switch {
	case r.Err != nil:
		return r.Err.Error()
	case r.TimedOut:
		return "timed out"
	}
	s := strings.TrimSpace(string(r.Stderr))
	if s == "" {
		s = strings.TrimSpace(string(r.Stdout))
	}
	return s
}

// call runs bb and decodes its JSON stdout into out. Failures are unavailable
// unless a label lookup explicitly identifies a missing project.
func (f *CardFiler) call(ctx context.Context, thread string, out any, args ...string) error {
	return f.callEnv(ctx, cardEnv(thread), out, args...)
}

func (f *CardFiler) callEnv(ctx context.Context, env []string, out any, args ...string) error {
	r := f.exec(ctx, env, args...)
	if r.failed() {
		// Only a completed label lookup with an explicit project diagnostic proves
		// this request fault; timeouts and execution failures remain outages.
		if r.Err == nil && !r.TimedOut && len(args) >= 5 &&
			strings.Join(args[:3], " ") == "tasks label list" && args[3] == "--project" {
			text := strings.TrimPrefix(strings.ToLower(r.text()), "error: ")
			// This depends on bb's exact "project not found: <p>" wording.
			// Anything else deliberately falls back to ErrHomeDown.
			if text == "project not found: "+strings.ToLower(args[4]) {
				return fmt.Errorf("%w: %q", ErrProjectNotFound, args[4])
			}
		}
		return fmt.Errorf("%w: bb %s: %s", ErrHomeDown, strings.Join(args[:min(len(args), 3)], " "), r.text())
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(r.Stdout, out); err != nil {
		return fmt.Errorf("%w: bb %s: unreadable answer: %v", ErrHomeDown, strings.Join(args[:min(len(args), 3)], " "), err)
	}
	return nil
}

var notFoundRe = regexp.MustCompile(`(?i)not found|no such task|unknown task|does not exist`)

// ---- lock ---------------------------------------------------------------------------

func (f *CardFiler) lockPath(key string) (string, error) {
	if f.LockDir != "" {
		if err := os.MkdirAll(f.LockDir, 0o700); err != nil {
			return "", err
		}
		return filepath.Join(f.LockDir, key+".lock"), nil
	}
	base := os.Getenv("XDG_RUNTIME_DIR")
	if base == "" {
		base = "/tmp"
	}
	name := fmt.Sprintf("autarch-needsmk-%d", os.Getuid())
	dir := filepath.Join(base, name)
	err := os.MkdirAll(dir, 0o700)
	if err == nil {
		// An existing directory on a read-only file system passes MkdirAll; only a write shows it.
		var probe *os.File
		if probe, err = os.CreateTemp(dir, ".probe-*"); err == nil {
			probe.Close()
			os.Remove(probe.Name())
		}
	}
	if err != nil {
		// A read-only /tmp (a sandbox) cannot hold the lock; os.TempDir() honors TMPDIR.
		dir = filepath.Join(os.TempDir(), name)
		if err2 := os.MkdirAll(dir, 0o700); err2 != nil {
			return "", err
		}
	}
	return filepath.Join(dir, key+".lock"), nil
}

// ---- registry -----------------------------------------------------------------------

type registryAnswer struct {
	Status     string `json:"status"`
	TaskID     string `json:"task_id"`
	Identity   string `json:"identity"`
	DecisionID string `json:"decision_id"`
	State      string `json:"state"`
}

func (f *CardFiler) registry(ctx context.Context, key string) (registryAnswer, error) {
	var a registryAnswer
	if err := f.call(ctx, "", &a, "home", "get", "--request", key, "--json"); err != nil {
		return a, err
	}
	switch a.Status {
	case "absent":
	case "registered":
		if a.TaskID == "" || a.Identity == "" {
			return a, fmt.Errorf("%w: bb home get: a registered answer without a card", ErrHomeDown)
		}
	case "legacy":
		if a.DecisionID == "" {
			return a, fmt.Errorf("%w: bb home get: a legacy answer without a decision", ErrHomeDown)
		}
	default:
		return a, fmt.Errorf("%w: bb home get: unexpected answer %q", ErrHomeDown, a.Status)
	}
	return a, nil
}

// ---- tasks reads ---------------------------------------------------------------------

type taskRow struct {
	Title       string `json:"title"`
	ID          string `json:"id"`
	ProjectID   string `json:"projectId"`
	CreatedAt   string `json:"createdAt"`
	Description string `json:"description"`
	Status      string `json:"status"`
}

type shown struct {
	Task     taskRow   `json:"task"`
	Comments []Comment `json:"comments"`
}

var errTaskGone = errors.New("task not found")

func (f *CardFiler) show(ctx context.Context, id string) (shown, error) {
	var s shown
	r := f.exec(ctx, cardEnv(""), "tasks", "show", id, "--json")
	if r.failed() {
		if r.Err == nil && !r.TimedOut && notFoundRe.MatchString(r.text()) {
			return s, errTaskGone
		}
		return s, fmt.Errorf("%w: bb tasks show %s: %s", ErrHomeDown, id, r.text())
	}
	if err := json.Unmarshal(r.Stdout, &s); err != nil || s.Task.ID == "" {
		return s, fmt.Errorf("%w: bb tasks show %s: unreadable answer", ErrHomeDown, id)
	}
	return s, nil
}

// requestOf reads the card's Request line through the strict parser. A card the parser refuses
// has no usable identity: it is never canonical.
func requestOf(desc string) (RequestLine, bool) {
	c, err := ParseCard(desc)
	if err != nil {
		return RequestLine{}, false
	}
	return c.Request, true
}

type found struct {
	ID        string
	ProjectID string
	CreatedAt string
	Req       RequestLine
	Comments  []Comment
}

// taskSearch walks all matching pages unless the caller returns early.
// An absent project means every board, with BB_PROJECT_ID removed from the child.
func (f *CardFiler) taskSearch(ctx context.Context, project *string, query string) iter.Seq2[taskRow, error] {
	return func(yield func(taskRow, error) bool) {
		args := []string{"tasks", "list", "--status", searchStatuses}
		callEnv := unscopedEnv
		cursorKind := "tasks search cursor"
		if project != nil {
			args = append(args, "--project", *project)
			callEnv = cardEnv
			cursorKind = "tasks cursor"
		}
		args = append(args, "--search", query, "--limit", pageLimit, "--json")
		cursor := ""
		seen := map[string]bool{}
		for range maxPages {
			pageArgs := args
			if cursor != "" {
				pageArgs = append(pageArgs, "--cursor", cursor)
			}
			var page struct {
				Tasks      []taskRow `json:"tasks"`
				NextCursor *string   `json:"nextCursor"`
			}
			if err := f.callEnv(ctx, callEnv(""), &page, pageArgs...); err != nil {
				yield(taskRow{}, err)
				return
			}
			for _, row := range page.Tasks {
				if !yield(row, nil) {
					return
				}
			}
			if page.NextCursor == nil || *page.NextCursor == "" {
				return
			}
			cursor = *page.NextCursor
			if seen[cursor] {
				yield(taskRow{}, fmt.Errorf("%w: %s did not advance", ErrHomeDown, cursorKind))
				return
			}
			seen[cursor] = true
		}
		yield(taskRow{}, fmt.Errorf("%w: tasks search did not finish", ErrHomeDown))
	}
}

type cardCandidate struct {
	shown
	card Card
}

func (f *CardFiler) cardsWithAskKey(ctx context.Context, project, key string) iter.Seq2[cardCandidate, error] {
	encoded, _ := json.Marshal(key)
	searchText := string(encoded[1 : len(encoded)-1])
	return func(yield func(cardCandidate, error) bool) {
		for row, err := range f.taskSearch(ctx, &project, searchText) {
			if err != nil {
				yield(cardCandidate{}, err)
				return
			}
			candidate, err := f.show(ctx, row.ID)
			if errors.Is(err, errTaskGone) {
				continue
			}
			if err != nil {
				yield(cardCandidate{}, err)
				return
			}
			card, err := ParseCard(candidate.Task.Description)
			if err == nil && card.Ask["ask_key"] == key && !yield(cardCandidate{shown: candidate, card: card}, nil) {
				return
			}
		}
	}
}

// search is step 2.4: every tasks project, every page, exact key. It returns nil when no card
// carries the key. Any incomplete read fails so it cannot authorize a new card.
func (f *CardFiler) search(ctx context.Context, key string) (*found, error) {
	exact := regexp.MustCompile(`(?m)^Request: ` + regexp.QuoteMeta(key) + `(?:[^A-Za-z0-9:_.-]|$)`)
	var earliest *found
	seen := map[string]bool{}
	for row, err := range f.taskSearch(ctx, nil, "Request: "+key) {
		if err != nil {
			return nil, err
		}
		if seen[row.ID] {
			continue
		}
		seen[row.ID] = true
		s, err := f.show(ctx, row.ID)
		if errors.Is(err, errTaskGone) { // deleted between the list and the read
			continue
		}
		if err != nil {
			return nil, err
		}
		rl, ok := requestOf(s.Task.Description)
		if !ok && exact.MatchString(s.Task.Description) {
			return nil, fmt.Errorf("%w: Request %s appears on unparseable card %s", ErrInvalid, key, row.ID)
		}
		if !ok || rl.Key != key {
			continue
		}
		if earliest == nil || s.Task.CreatedAt < earliest.CreatedAt || (s.Task.CreatedAt == earliest.CreatedAt && row.ID < earliest.ID) {
			earliest = &found{ID: row.ID, ProjectID: s.Task.ProjectID, CreatedAt: s.Task.CreatedAt, Req: rl, Comments: s.Comments}
		}
	}
	return earliest, nil
}

// locate returns the canonical card for the key, or nil when the Request was never filed.
func (f *CardFiler) locate(ctx context.Context, key, ident string) (*found, error) {
	reg, err := f.registry(ctx, key)
	if err != nil {
		return nil, err
	}
	switch reg.Status {
	case "legacy":
		return nil, fmt.Errorf("%w: Request %s belongs to a pre-cards ask %s", ErrInvalid, key, reg.DecisionID)
	case "registered":
		s, err := f.show(ctx, reg.TaskID)
		moved := fmt.Errorf("%w: Request %s is registered to card %s, which was deleted or changed; use a new Request", ErrInvalid, key, reg.TaskID)
		if errors.Is(err, errTaskGone) {
			if reg.Identity != ident {
				return nil, errReused
			}
			return nil, &registeredCardGoneError{Key: key, CardID: reg.TaskID}
		}
		if err != nil {
			return nil, err
		}
		rl, ok := requestOf(s.Task.Description)
		if !ok || rl.Key != key || rl.Identity != reg.Identity {
			return nil, moved
		}
		if reg.Identity != ident {
			return nil, errReused
		}
		return &found{ID: reg.TaskID, ProjectID: s.Task.ProjectID, CreatedAt: s.Task.CreatedAt, Req: rl, Comments: s.Comments}, nil
	}
	c, err := f.search(ctx, key)
	if err != nil || c == nil {
		return nil, err
	}
	if c.Req.Identity != ident {
		return nil, errReused
	}
	return c, nil
}

// registeredCardGoneError proves the registry still binds this request identity
// to a card that Tasks reports deleted. Changed or reused cards never use it.
type registeredCardGoneError struct{ Key, CardID string }

func (e *registeredCardGoneError) Error() string {
	return fmt.Sprintf("%v: Request %s is registered to card %s, which was deleted or changed; use a new Request", ErrInvalid, e.Key, e.CardID)
}
func (e *registeredCardGoneError) Unwrap() error { return ErrInvalid }

var errReused = fmt.Errorf("%w: Request reused for a different card", ErrInvalid)

// ---- filing -------------------------------------------------------------------------

func (f *CardFiler) ensureLabel(ctx context.Context, project string) error {
	return f.ensureLabelNamed(ctx, project, NeedsMkLabel)
}

func (f *CardFiler) ensureLabelNamed(ctx context.Context, project, name string) error {
	var l struct {
		Labels []struct {
			Name string `json:"name"`
		} `json:"labels"`
	}
	if err := f.call(ctx, "", &l, "tasks", "label", "list", "--project", project, "--json"); err != nil {
		return err
	}
	for _, x := range l.Labels {
		if strings.EqualFold(x.Name, name) {
			return nil
		}
	}
	r := f.exec(ctx, cardEnv(""), "tasks", "label", "create", "--project", project, "--name", name)
	if r.failed() && !(r.Err == nil && !r.TimedOut && regexp.MustCompile(`(?i)already (in use|exists)`).MatchString(r.text())) {
		return fmt.Errorf("%w: bb tasks label create: %s", ErrHomeDown, r.text())
	}
	return nil
}

// routeThread is the thread the card is routed to: the owner when one is named, else the asking thread.
func (r CardRequest) routeThread() string {
	if r.Owner != "" {
		return r.Owner
	}
	return r.Thread
}

// checkOwnerLive refuses an owner that is not a live, unarchived thread.
func (f *CardFiler) checkOwnerLive(ctx context.Context, owner string) error {
	r := f.exec(ctx, cardEnv(""), "thread", "show", owner, "--json")
	if r.failed() {
		if r.Err == nil && !r.TimedOut && (notFoundRe.MatchString(r.text()) || strings.Contains(strings.ToLower(r.text()), "thread_not_found")) {
			return fmt.Errorf("%w: --owner-thread %s is not a thread", ErrInvalid, owner)
		}
		return fmt.Errorf("%w: bb thread show %s: %s", ErrHomeDown, owner, r.text())
	}
	var v struct {
		Thread struct {
			ID         string `json:"id"`
			ArchivedAt any    `json:"archivedAt"`
			DeletedAt  any    `json:"deletedAt"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(r.Stdout, &v); err != nil {
		return fmt.Errorf("%w: bb thread show %s: unreadable answer: %v", ErrHomeDown, owner, err)
	}
	if v.Thread.ID != owner {
		return fmt.Errorf("%w: bb thread show %s: the answer does not describe that thread", ErrHomeDown, owner)
	}
	if v.Thread.ArchivedAt != nil || v.Thread.DeletedAt != nil {
		return fmt.Errorf("%w: --owner-thread %s is archived or deleted; name a live thread", ErrInvalid, owner)
	}
	return nil
}

func (f *CardFiler) comment(ctx context.Context, thread, id, key string) error {
	var res struct {
		Comment Comment `json:"comment"`
	}
	err := f.call(ctx, thread, &res, "tasks", "comment", id, "--body", fmt.Sprintf("Asked from this thread (Request %s).", key), "--json")
	if err != nil {
		return fmt.Errorf("%w: card %s exists but its routing comment was not recorded; re-run the same command: %v", ErrOutcomeUnknown, id, err)
	}
	if res.Comment.Kind != "agent" || res.Comment.ThreadID != thread {
		return fmt.Errorf("%w: card %s: the comment was not recorded as an agent comment from thread %s; re-run the same command", ErrOutcomeUnknown, id, thread)
	}
	return nil
}

// replay finishes a filing whose card already exists: it never succeeds before the routing
// comment exists, and it refuses a card routed to another thread.
func (f *CardFiler) replay(ctx context.Context, req CardRequest, c *found) (CardResult, error) {
	res := CardResult{ID: c.ID, Key: req.Key, Project: c.ProjectID, Replay: true}
	attachments := []string{}
	for _, p := range req.Attachments {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			attachments = append(attachments, p)
		}
	}
	req.Attachments = attachments

	if req.Pull {
		return res, f.ensureAttachments(ctx, req, c.ID)
	}
	agent := false
	for _, cm := range c.Comments {
		if cm.Kind == "agent" {
			agent = true
		}
	}
	asking := AskingThread(c.Comments)
	switch {
	case !agent:
		if req.Owner != "" {
			if err := f.checkOwnerLive(ctx, req.Owner); err != nil {
				return CardResult{}, err
			}
		}
		if err := f.ensureAttachments(ctx, req, c.ID); err != nil {
			return res, err
		}
		return res, f.comment(ctx, req.routeThread(), c.ID, req.Key)
	case asking == "":
		return CardResult{}, fmt.Errorf("%w: Request %s is on card %s, whose first agent comment carries no thread", ErrInvalid, req.Key, c.ID)
	case asking != req.routeThread():
		return CardResult{}, fmt.Errorf("%w: Request %s filed from thread %s", ErrInvalid, req.Key, asking)
	}
	return res, f.ensureAttachments(ctx, req, c.ID)
}

// FileCard files one card, or finds the card this Request already filed.
func (f *CardFiler) FileCard(ctx context.Context, req CardRequest) (CardResult, error) {
	return f.submit(ctx, req, "", false)
}

func (f *CardFiler) fileCardReadback(ctx context.Context, req CardRequest) (CardResult, error) {
	res, err := f.fileCard(ctx, req)
	if err == nil && !req.Pull && res.ID != "" && f.ReadbackTimeout > 0 {
		return f.withCardKey(ctx, res)
	}
	return res, err
}

func (f *CardFiler) withCardKey(ctx context.Context, res CardResult) (CardResult, error) {
	var err error
	var callerDeadline bool
	res.CardKey, callerDeadline, err = f.awaitCardKey(ctx, res.ID, res.Project)
	if err != nil {
		return res, err
	}
	if res.CardKey == "" {
		if errors.Is(ctx.Err(), context.Canceled) {
			return res, fmt.Errorf("%w: card %s may have been filed but card_key was not indexed: wait was cancelled; re-run with --request %s and unchanged input to replay without duplicating it", ErrOutcomeUnknown, res.ID, res.Key)
		}
		if callerDeadline {
			return res, fmt.Errorf("%w: card %s may have been filed but card_key was not indexed before the caller's deadline; re-run with --request %s and unchanged input to replay without duplicating it", ErrOutcomeUnknown, res.ID, res.Key)
		}
		return res, fmt.Errorf("%w: card %s may have been filed but card_key was not indexed within %s; re-run with --request %s and unchanged input to replay without duplicating it", ErrOutcomeUnknown, res.ID, f.ReadbackTimeout, res.Key)
	}
	return res, nil
}

// awaitCardKey polls `bb home get --card` until Home reports the card's card_key or ReadbackTimeout passes
// (one read is always made). Home indexes a card shortly after it exists, so a caller that reads the key
// right after filing would otherwise miss it. It returns an empty key and nil error when Home
// has not indexed the card in time, or a permanent scope error immediately when the card
// belongs to another project.
// The boolean reports whether the caller deadline limited the wait, even when polling stops
// before that deadline because there is not enough time for another interval.
func (f *CardFiler) awaitCardKey(ctx context.Context, id, project string) (string, bool, error) {
	interval := f.ReadbackInterval
	if interval <= 0 {
		interval = 200 * time.Millisecond
	}
	// The deadline is on the context, so a stalled read is cut off at ReadbackTimeout, not at the per-call timeout.
	readbackDeadline := time.Now().Add(f.ReadbackTimeout)
	callerLimit, hasCallerDeadline := ctx.Deadline()
	callerDeadline := hasCallerDeadline && callerLimit.Before(readbackDeadline)
	ctx, cancel := context.WithDeadline(ctx, readbackDeadline)
	defer cancel()
	deadline, _ := ctx.Deadline()
	for {
		v, err := f.cardInProject(ctx, id, project)
		if errors.Is(err, ErrCardProjectMismatch) {
			return "", callerDeadline, err
		}
		if err == nil && strings.TrimSpace(v.CardKey) != "" {
			return strings.TrimSpace(v.CardKey), callerDeadline, nil
		}
		if !time.Now().Add(interval).Before(deadline) {
			return "", callerDeadline, nil
		}
		select {
		case <-ctx.Done():
			return "", callerDeadline, nil
		case <-time.After(interval):
		}
	}
}

// CheckOptionIDs refuses an ask whose option ids Home would reject, so the filer can fail before it
// probes serve or runs bb. Ids are lowercase letters, digits and hyphens, 1-32 characters.
func CheckOptionIDs(ask map[string]any) error {
	opts, _ := ask["options"].([]any)
	for i, o := range opts {
		m, _ := o.(map[string]any)
		id, ok := m["id"].(string)
		if !ok {
			continue
		}
		if !optionIDRe.MatchString(id) {
			return fmt.Errorf("%w: options[%d].id %q must be lowercase (letters a-z, digits and hyphens, 1-32 characters), e.g. %q; nothing was filed", ErrInvalid, i, id, strings.ToLower(id))
		}
	}
	qs, _ := ask["questions"].([]any)
	for i, q := range qs {
		qm, _ := q.(map[string]any)
		qopts, _ := qm["options"].([]any)
		for j, o := range qopts {
			om, _ := o.(map[string]any)
			if id, ok := om["id"].(string); ok && !optionIDRe.MatchString(id) {
				return fmt.Errorf("%w: questions[%d].options[%d].id %q must be lowercase (letters a-z, digits and hyphens, 1-32 characters), e.g. %q; nothing was filed", ErrInvalid, i, j, id, strings.ToLower(id))
			}
		}
	}
	return nil
}

// errNoCardWritten is evidence from the delivery path, never inferred from an empty result.
var errNoCardWritten = errors.New("no card was written")

func (f *CardFiler) fileCard(ctx context.Context, req CardRequest) (result CardResult, resultErr error) {
	noWrite := true
	defer func() {
		if noWrite && resultErr != nil {
			resultErr = errors.Join(errNoCardWritten, resultErr)
		}
	}()

	if err := CheckStopped(req.Ask); err != nil {
		return CardResult{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if !req.Pull && req.Thread == "" {
		return CardResult{}, fmt.Errorf("%w: BB_THREAD_ID is required: the asking thread routes the card", ErrInvalid)
	}
	if req.Pull && req.Owner != "" {
		return CardResult{}, fmt.Errorf("%w: a pull filing has no owner thread", ErrInvalid)
	}
	if req.Pull && req.Thread != "" {
		return CardResult{}, fmt.Errorf("%w: a pull filing has no thread", ErrInvalid)
	}
	if strings.TrimSpace(req.Project) == "" {
		return CardResult{}, fmt.Errorf("%w: a tasks project is required", ErrInvalid)
	}
	desc, ident, err := req.Description()
	if err != nil {
		return CardResult{}, err
	}
	if err := f.PreflightOnPick(ctx, req); err != nil {
		return CardResult{}, err
	}
	path, err := f.lockPath(req.Key)
	if err != nil {
		return CardResult{}, fmt.Errorf("%w: lock: %v", ErrHomeDown, err)
	}
	unlock, err := lockFile(path)
	if err != nil {
		return CardResult{}, fmt.Errorf("%w: lock: %v", ErrHomeDown, err)
	}
	defer unlock()

	ensureLabels := func() error {
		if err := f.ensureLabel(ctx, req.Project); err != nil {
			return err
		}
		if req.Move != nil {
			return f.ensureLabelNamed(ctx, req.Project, MoveLabel)
		}
		return nil
	}
	if req.beforeBodyWrite == nil {
		if err := ensureLabels(); err != nil {
			return CardResult{}, err
		}
	}
	noWrite = false // Registry and replay failures can refer to an existing card.
	c, err := f.locate(ctx, req.Key, ident)
	if err != nil {
		return CardResult{}, err
	}
	if c != nil {
		res, err := f.replay(ctx, req, c)
		res.Project = c.ProjectID
		return res, err
	}

	noWrite = true // Registry and search proved this request absent.
	if err := f.CheckUI(req); err != nil {
		return CardResult{}, err
	}
	if req.Owner != "" {
		if err := f.checkOwnerLive(ctx, req.Owner); err != nil {
			return CardResult{}, err
		}
	}
	if req.beforeBodyWrite != nil {
		if err := req.beforeBodyWrite(); err != nil {
			return CardResult{}, err
		}
		if err := ensureLabels(); err != nil {
			return CardResult{}, err
		}
	}
	dir, err := os.MkdirTemp("", "autarch-needsmk-")
	if err != nil {
		return CardResult{}, fmt.Errorf("%w: %v", ErrHomeDown, err)
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, "description.md")
	if err := os.WriteFile(file, []byte(desc), 0o600); err != nil {
		return CardResult{}, fmt.Errorf("%w: %v", ErrHomeDown, err)
	}
	var created struct {
		Task              taskRow           `json:"task"`
		FailedAttachments []json.RawMessage `json:"failedAttachments"`
	}
	createArgs := []string{"tasks", "create", "--project", req.Project, "--title", req.Title, "--description-file", file, "--label", NeedsMkLabel}
	if req.Move != nil {
		createArgs = append(createArgs, "--label", MoveLabel)
	}
	if req.beforeCreate != nil {
		if err := req.beforeCreate(req.Key); err != nil {
			return CardResult{}, err
		}
	}
	noWrite = false // From here even a lost reply can mean the create succeeded.
	r := f.exec(ctx, cardEnv(req.Thread), append(createArgs, "--json")...)
	if r.failed() || json.Unmarshal(r.Stdout, &created) != nil || created.Task.ID == "" {
		// The card may have been written before the answer was lost: look again, under the same lock.
		c, lerr := f.locate(ctx, req.Key, ident)
		switch {
		case lerr != nil && errors.Is(lerr, ErrInvalid):
			return CardResult{}, lerr
		case lerr != nil:
			return CardResult{}, fmt.Errorf("%w: the create call failed (%s) and the card could not be looked up; re-run the same command", ErrOutcomeUnknown, r.text())
		case c == nil:
			return CardResult{}, fmt.Errorf("%w: bb tasks create: %s", ErrHomeDown, r.text())
		}
		res, err := f.replay(ctx, req, c)
		res.Project = c.ProjectID
		return res, err
	}
	res := CardResult{ID: created.Task.ID, Key: req.Key, Project: created.Task.ProjectID}
	if err := f.noteDelivery(req.Key, res); err != nil {
		return res, err
	}
	if len(created.FailedAttachments) > 0 {
		return res, fmt.Errorf("%w: card exists but attachment upload failed; retry the same request with --attach", ErrOutcomeUnknown)
	}
	if err := f.ensureAttachments(ctx, req, res.ID); err != nil {
		return res, err
	}
	if req.Pull {
		return res, nil
	}
	return res, f.comment(ctx, req.routeThread(), created.Task.ID, req.Key)
}

// ---- Filer, Lister and the threadless pull ---------------------------------------------

// wireFromAsk turns a rev-4 ask into the v2 object a card carries.
func wireFromAsk(a Ask) (map[string]any, error) {
	n, err := Normalize(a)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if len(n.Steps) > 0 || n.Machine != nil || n.MentionOf != "" || n.Supersedes != "" {
		return nil, fmt.Errorf("%w: steps, machine, mention_of and supersedes cannot be carried by a card", ErrInvalid)
	}
	raw, err := json.Marshal(n)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	delete(m, "urgent")
	delete(m, "keep_list")
	delete(m, "root_run")
	for k := range v1Only {
		delete(m, k)
	}
	return m, nil
}

func titleOf(a Ask) string {
	if a.Subject != "" {
		return a.Subject
	}
	q := strings.Join(strings.Fields(a.Question), " ")
	if len([]rune(q)) > 80 {
		q = string([]rune(q)[:80])
	}
	return q
}

// tasksProject is the tasks project File files into: the configured binding for
// the Home project, else the configured default. There is no name-matching fallback.
func (f *CardFiler) tasksProject(homeProject string) (string, error) {
	if f.ConfigErr != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalid, f.ConfigErr)
	}
	if p := f.TasksProjects[strings.ToLower(homeProject)]; p != "" {
		return p, nil
	}
	if f.TasksProject != "" {
		return f.TasksProject, nil
	}
	return "", fmt.Errorf("%w: no tasks project is bound to Home project %q: set %s=%s=<tasks project> or %s", ErrInvalid, homeProject, EnvTasksProjects, strings.ToLower(homeProject), EnvTasksProject)
}

// File implements Filer for an ask from a thread: the card is filed and routed to a.Thread. The
// Request key is a.RequestID, else a UUIDv5 of the ask's identity, so a blind retry is idempotent.
// It returns the card's task id, or a HeldError carrying the queued request key.
func (f *CardFiler) File(ctx context.Context, a Ask) (string, error) {
	if a.Asker == "mycroft" {
		return "", fmt.Errorf("%w: legacy threadless asks are refused", ErrInvalid)
	}
	if rr := a.RootRun; rr != nil {
		digest, err := HashRootRunScript(rr.Script)
		if err != nil {
			return "", fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		if rr.SHA256 != digest {
			return "", fmt.Errorf("%w: root-run sha256 does not match the script", ErrInvalid)
		}
	}
	wire, err := wireFromAsk(a)
	if err != nil {
		return "", err
	}
	key := a.RequestID
	if key == "" {
		key = uuid.NewSHA1(needsMkNS, []byte(a.Thread+"\x00"+Identity(a))).String()
	}
	project, err := f.tasksProject(a.Project)
	if err != nil {
		return "", err
	}
	// The check runs on the project the caller gave; the card is filed under the bound name.
	bound, warn, err := f.PrepareAsk(ctx, project, a.Project, a.ProjectRoot)
	if warn != "" && f.Warn != nil {
		f.Warn(warn)
	}
	if err != nil {
		return "", err
	}
	if bound != a.Project {
		a.Project = bound
		if wire, err = wireFromAsk(a); err != nil {
			return "", err
		}
	}
	typ := ""
	if IsMergeAsk(wire) {
		typ = "merge"
	}
	res, err := f.FileCard(ctx, CardRequest{Project: project, Title: titleOf(a), Ask: wire, Key: key, Thread: a.Thread, Type: typ, Urgent: a.Urgent, KeepList: a.KeepList, RootRun: a.RootRun})
	if err == nil && res.Queued {
		return "", &HeldError{RequestKey: res.Key, Reason: res.HoldReason}
	}
	return res.ID, err
}

// needsMkNS is the UUIDv5 namespace of derived Request keys.
var needsMkNS = uuid.NewSHA1(uuid.NameSpaceURL, []byte("https://autarch.invalid/needs-mk"))

// List implements Lister: `bb home list --asker X --json`.
func (f *CardFiler) List(ctx context.Context, asker string) ([]ListRow, error) {
	var rows []ListRow
	if err := f.call(ctx, "", &rows, "home", "list", "--asker", asker, "--json"); err != nil {
		return nil, err
	}
	return rows, nil
}

// ListPull implements CardLister.
func (f *CardFiler) ListPull(ctx context.Context) ([]ListRow, error) {
	var rows []ListRow
	if err := f.call(ctx, "", &rows, "home", "list", "--pull", "mycroft", "--json"); err != nil {
		return nil, err
	}
	return rows, nil
}

// Card implements CardLister.
func (f *CardFiler) Card(ctx context.Context, taskID string) (CardView, error) {
	var v CardView
	err := f.call(ctx, "", &v, "home", "get", "--card", taskID, "--json")
	return v, err
}

// ErrCardProjectMismatch is a permanent invalid-scope outcome, not a Home outage.
var ErrCardProjectMismatch = fmt.Errorf("%w: card project mismatch", ErrInvalid)

// cardInProject checks filing readback against the Tasks project returned by Tasks,
// without requiring a plugin project flag. An empty filed project disables the check.
// Card retains its unscoped interface for fleet readers.
// An empty project_id means Home has not indexed the card yet (ErrHomeDown):
// post-create polling retries it; the update path returns exit 3 so a re-run is safe.
func (f *CardFiler) cardInProject(ctx context.Context, taskID, project string) (CardView, error) {
	var v CardView
	err := f.callEnv(ctx, unscopedEnv(""), &v, "home", "get", "--card", taskID, "--json")
	if err == nil && project != "" && v.ProjectID == "" {
		return v, fmt.Errorf("%w: card %s has no Tasks project in readback", ErrHomeDown, taskID)
	}
	if err == nil && project != "" && v.ProjectID != "" && v.ProjectID != project {
		return v, fmt.Errorf("%w: card %s belongs to Tasks project %q, expected %q", ErrCardProjectMismatch, taskID, v.ProjectID, project)
	}
	return v, err
}

// DerivedKey is the Request key `autarch needs-mk file` uses when --request is absent: the
// UUIDv5 of the asking thread and the request's identity, so a blind retry of the same ask from
// the same thread is idempotent and a different ask never collides.
func DerivedKey(thread, ident string) string {
	return uuid.NewSHA1(needsMkNS, []byte("thread\x00"+thread+"\x00"+ident)).String()
}

// ResolveAskProject checks the ask's project against the Home project the card's tasks project is
// bound to. Home hides a card whose ask project is not the bound one, so a confirmed
// binding is enforced at file time: the tasks key (prefix) is accepted as an alias and replaced by
// the bound name; any other value is refused with the expected one. An unbound, suggested or
// rejected binding leaves the ask alone (Home shows the card flagged) and returns a warning for the
// caller to print; a Home too old to answer leaves it alone silently.
func (f *CardFiler) ResolveAskProject(ctx context.Context, tasksProject, askProject string) (string, string, error) {
	b, ok := f.binding(ctx, tasksProject)
	if !ok {
		return askProject, "", nil
	}
	if b.home == "" {
		// Fails open (the card still shows, flagged with a Bind button), but say so at file time.
		return askProject, fmt.Sprintf("tasks project %q has no confirmed Home project binding; the card will show in Home flagged \"project not bound\" until the vizier runs `bb home bind` or mk clicks Bind", tasksProject), nil
	}
	if askProject == b.home {
		return askProject, "", nil
	}
	if b.prefix != "" && strings.EqualFold(askProject, b.prefix) {
		return b.home, "", nil
	}
	return "", "", fmt.Errorf("%w: ask project %q is not the Home project bound to tasks project %q; expected project %q (the tasks key %q is also accepted)", ErrInvalid, askProject, tasksProject, b.home, b.prefix)
}

// projectBinding is what Home records for a tasks project: home is the confirmed Home project name,
// empty when the binding is unbound, suggested or rejected.
type projectBinding struct{ home, prefix string }

// binding reads the tasks project's Home binding. ok is false when it cannot be read (the tasks
// project is unknown, or Home is too old to answer), so the caller leaves the ask alone.
func (f *CardFiler) binding(ctx context.Context, tasksProject string) (projectBinding, bool) {
	var projects struct {
		Projects []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Prefix string `json:"prefix"`
		} `json:"projects"`
	}
	if err := f.call(ctx, "", &projects, "tasks", "project", "list", "--json"); err != nil {
		return projectBinding{}, false
	}
	id, prefix := "", ""
	for _, p := range projects.Projects {
		if p.ID == tasksProject || strings.EqualFold(p.Prefix, tasksProject) || strings.EqualFold(p.Name, tasksProject) {
			id, prefix = p.ID, p.Prefix
			break
		}
	}
	if id == "" {
		return projectBinding{}, false
	}
	var b struct {
		Home  *string `json:"home_project"`
		State *string `json:"state"`
	}
	if err := f.call(ctx, "", &b, "home", "binding", id); err != nil {
		return projectBinding{}, false
	}
	if b.Home == nil || b.State == nil || *b.State != "confirmed" {
		return projectBinding{prefix: prefix}, true
	}
	return projectBinding{home: *b.Home, prefix: prefix}, true
}
