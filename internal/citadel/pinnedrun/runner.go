// Package pinnedrun implements the D3a Hash-Pinned Script Runner (v2 — OS-sandboxed
// and cryptographically authenticated).
//
// Security model:
//   - Production callers supply ONLY (ctx, pinID, args). Pins, Ed25519 allowed_signers,
//     and state live inside the fixed operator-owned DefaultPolicyRoot owned by
//     TrustedPolicyOwnerUID (default root UID 0), distinct from unprivileged agent
//     users, preventing callers from supplying a rogue trust root or resetting max_runs.
//   - Execution runs inside a minimal kernel-enforced bubblewrap (bwrap) sandbox:
//     ONLY explicit read-only system runtime trees (/usr, /bin, /lib, /lib64, ld.so.cache)
//     plus pin-declared AllowedReadPaths (--ro-bind) and (for idempotent_local only)
//     AllowedWritePaths (--bind) are visible. Host /, /home, /root, /run, /var/run,
//     host /tmp, Unix sockets, and user credentials are never mounted.
//   - Full kernel namespace isolation (--unshare-pid --unshare-ipc --unshare-uts
//     --unshare-net --new-session --die-with-parent --clearenv) guarantees scripts
//     cannot see/signal host PIDs, cannot outlive timeout/exit even via setsid,
//     cannot open network connections, and execute already-hashed bytes mounted
//     read-only directly from an anonymous pipe FD (--ro-bind-data 3).
package pinnedrun

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	SchemaVersion       = 2
	ModeReadOnly        = "read_only"
	ModeIdempotentLocal = "idempotent_local"
	MaxTTL              = 14 * 24 * time.Hour
	MaxTimeoutSec       = 600
	MaxScriptBytes      = 1 << 20
	MaxPinBytes         = 1 << 20
	MaxStateBytes       = 1 << 16
	MaxOutputTailBytes  = 4096

	DefaultPolicyRoot     = "/var/lib/autarch/pinnedrun"
	TrustedPolicyOwnerUID = 0
	DefaultStateOwnerUser = "autarch-pinnedrun"
	DefaultSSHKeygenBin   = "/usr/bin/ssh-keygen"
	DefaultBwrapBin       = "/usr/bin/bwrap"
	DefaultReportTellBin  = "/usr/local/bin/report-tell"
	SignerPrincipal       = "autarch-pinnedrun-operator"
	SignerNamespace       = "autarch-pinnedrun-v2"
)

// RefusalError is returned whenever a safety, signature, sandbox, or contract invariant fails.
type RefusalError struct {
	Code    string
	Message string
}

func (e *RefusalError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func refuse(code, format string, args ...any) error {
	return &RefusalError{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Precondition is a structured, non-shell check evaluated before sandbox launch.
type Precondition struct {
	Type string `json:"type"` // "file_exists", "dir_exists", "not_exists"
	Path string `json:"path"`
}

// Pin is the schema-v2 human-signed execution grant stored under <PolicyRoot>/pins/.
type Pin struct {
	SchemaVersion     int             `json:"schema_version"`
	PinID             string          `json:"pin_id"`
	Mode              string          `json:"mode"` // "read_only" or "idempotent_local"
	ScriptPath        string          `json:"script_path"`
	ScriptSHA256      string          `json:"script_sha256"`
	AllowedArgs       []string        `json:"allowed_args"`
	AllowedReadPaths  []string        `json:"allowed_read_paths,omitempty"`
	AllowedWritePaths []string        `json:"allowed_write_paths,omitempty"`
	TargetHost        string          `json:"target_host"`
	Preconditions     *[]Precondition `json:"preconditions"`
	MaxRuns           int             `json:"max_runs"`
	IssuedAt          time.Time       `json:"issued_at"`
	ExpiresAt         time.Time       `json:"expires_at"`
	TimeoutSec        int             `json:"timeout_sec"`
	AutoReportSink    string          `json:"auto_report_sink"` // "stdout" or "report-tell"
}

// RunReceipt is the bounded, redacted structured output emitted after execution.
type RunReceipt struct {
	PinID          string    `json:"pin_id"`
	PinSHA256      string    `json:"pin_sha256"`
	Mode           string    `json:"mode"`
	ScriptSHA256   string    `json:"script_sha256"`
	Host           string    `json:"host"`
	RunNumber      int       `json:"run_number"`
	ExitCode       int       `json:"exit_code"`
	TimedOut       bool      `json:"timed_out"`
	DurationMs     int64     `json:"duration_ms"`
	AutoReportSink string    `json:"auto_report_sink"`
	StdoutTail     string    `json:"stdout_tail"`
	StderrTail     string    `json:"stderr_tail"`
	ExecutedAt     time.Time `json:"executed_at"`
}

type runState struct {
	SchemaVersion *int   `json:"schema_version"`
	PinID         string `json:"pin_id"`
	PinSHA256     string `json:"pin_sha256"`
	Runs          *int   `json:"runs"`
}

type privatePolicy struct {
	ForbiddenPathPrefixes []string `json:"forbidden_path_prefixes"`
}

// execDeps is strictly unexported so production callers cannot supply a trust root
// or override UID, host, or clock.
type execDeps struct {
	policyRoot             string
	policyOwnerUID         int
	stateOwnerUID          int
	stateOwnerLookupFn     func() (int, error)
	nowFn                  func() time.Time
	hostFn                 func() (string, error)
	euidFn                 func() int
	sshKeygenBin           string
	bwrapBin               string
	reportTellBin          string
	onBeforeProvisionFlock func()
	onAfterClaimFlock      func()
}

// defaultDeps wires the production separate-identity boundary (PN-1):
//   - policyRoot, pins/, allowed_signers, policy.json, and scripts are root-owned
//     (policyOwnerUID = 0, read-only to the runner — runner cannot modify pins/signers).
//   - state/ and its lock/state files are owned by the dedicated non-root service account
//     DefaultStateOwnerUser ("autarch-pinnedrun", resolved fail-closed via user.Lookup).
//     Neither root (uid 0) nor unprivileged agent users can touch state or invoke the runner.
func defaultDeps() execDeps {
	return execDeps{
		policyRoot:         DefaultPolicyRoot,
		policyOwnerUID:     TrustedPolicyOwnerUID,
		stateOwnerUID:      -1,
		stateOwnerLookupFn: func() (int, error) { return lookupDedicatedServiceUID(DefaultStateOwnerUser) },
		nowFn:              func() time.Time { return time.Now().UTC() },
		hostFn:             os.Hostname,
		euidFn:             os.Geteuid,
		sshKeygenBin:       DefaultSSHKeygenBin,
		bwrapBin:           DefaultBwrapBin,
		reportTellBin:      DefaultReportTellBin,
	}
}

func lookupDedicatedServiceUID(username string) (int, error) {
	u, err := user.Lookup(username)
	if err != nil {
		return -1, refuse("STATE_OWNER_UNPROVISIONED", "dedicated service account %q is not provisioned: %v", username, err)
	}
	uid, err := strconv.Atoi(u.Uid)
	if err != nil || uid <= 0 {
		return -1, refuse("ROOT_FORBIDDEN", "dedicated service account %q must have non-root uid > 0", username)
	}
	return uid, nil
}

func resolveStateOwnerUID(deps execDeps) (int, error) {
	euid := deps.euidFn()
	if euid == 0 {
		return -1, refuse("ROOT_FORBIDDEN", "hash-pinned runner refuses uid 0")
	}
	uid := deps.stateOwnerUID
	if uid < 0 {
		if deps.stateOwnerLookupFn == nil {
			return -1, refuse("STATE_OWNER_UNPROVISIONED", "state owner lookup function not configured")
		}
		var err error
		uid, err = deps.stateOwnerLookupFn()
		if err != nil {
			return -1, err
		}
	}
	if uid <= 0 {
		return -1, refuse("ROOT_FORBIDDEN", "state owner uid must be a dedicated non-root account (> 0)")
	}
	if euid != uid {
		return -1, refuse("UNSAFE_PERMISSIONS", "runner euid %d does not match dedicated state owner uid %d", euid, uid)
	}
	return uid, nil
}

func (d execDeps) pinDir() string      { return filepath.Join(d.policyRoot, "pins") }
func (d execDeps) stateDir() string    { return filepath.Join(d.policyRoot, "state") }
func (d execDeps) signersFile() string { return filepath.Join(d.policyRoot, "allowed_signers") }
func (d execDeps) policyFile() string  { return filepath.Join(d.policyRoot, "policy.json") }

var (
	pinIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{3,80}$`)
	hex64Re = regexp.MustCompile(`^[0-9a-f]{64}$`)

	// Secondary fail-fast hint only; kernel bwrap isolation + Ed25519 signature are authority.
	advisoryForbiddenRe = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\bsudo\b`),
		regexp.MustCompile(`(?i)(?:^|[;&|\s])su(?:\s|$)`),
		regexp.MustCompile(`(?i)(?:^|[;&|\s])ssh(?:\s|$)`),
		regexp.MustCompile(`(?i)\bgh\b[^\n;|&]*\bpr\s+merge\b`),
		regexp.MustCompile(`(?i)\bgit\b[^\n;|&]*\bpush\b`),
		regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^|\n]*\|\s*(?:/\S+/)?(?:ba)?sh\b`),
		regexp.MustCompile(`(?i)\b(?:passwd|chpasswd)\b`),
	}

	pemBeginRe      = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	pemEndRe        = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	pemPrivateKeyRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	// Allow both underscores and hyphens in secret key names (e.g. x-auth-token, api-key, PN-3).
	jsonSecretRe   = regexp.MustCompile(`(?i)("[a-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|credential)[a-z0-9_-]*"\s*:\s*)"[^"]*"`)
	kvSecretRe     = regexp.MustCompile(`(?i)\b([a-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|credential)[a-z0-9_-]*\s*[=:]\s*)(\S+)`)
	bearerRedactRe = regexp.MustCompile(`(?i)(Bearer\s+)(\S+)`)

	systemProtectedPrefixes = []string{
		"/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var",
	}

	credentialDirNames = map[string]struct{}{
		".ssh": {}, ".gnupg": {}, ".aws": {}, ".claude": {}, ".config": {},
		".kube": {}, ".docker": {}, ".netrc": {}, ".git-credentials": {},
	}
)

// ProvisionState explicitly initializes the pin-bound run counter under DefaultPolicyRoot.
// Holds the per-pin lock across existence check and create-only publication so concurrent
// provisioners cannot erase committed runs (Astra P1), and records provisioned pins in a
// locked registry to block delete-and-reprovision resets (Opus P2).
func ProvisionState(pinID string) error {
	return provisionStateWithDeps(pinID, defaultDeps())
}

func provisionStateWithDeps(pinID string, deps execDeps) error {
	stateUID, err := resolveStateOwnerUID(deps)
	if err != nil {
		return err
	}
	deps.stateOwnerUID = stateUID
	pin, pinSHA, err := loadAndVerifyPin(pinID, deps)
	if err != nil {
		return err
	}
	if err := checkSafeOwnedDir(deps.stateDir(), "state_dir", deps.stateOwnerUID); err != nil {
		return err
	}
	stateFile, lockFile := derivedStatePaths(deps.stateDir(), pin.PinID, pinSHA)
	if err := ensureLockFile(lockFile, deps.stateOwnerUID); err != nil {
		return err
	}

	lfd, err := syscall.Open(lockFile, syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return refuse("STATE_ERROR", "open provision lock: %v", err)
	}
	defer syscall.Close(lfd)
	if err := checkLockFD(lfd, deps.stateOwnerUID); err != nil {
		return err
	}
	if deps.onBeforeProvisionFlock != nil {
		deps.onBeforeProvisionFlock()
	}
	if err := syscall.Flock(lfd, syscall.LOCK_EX); err != nil {
		return refuse("STATE_ERROR", "flock provision failed: %v", err)
	}
	defer syscall.Flock(lfd, syscall.LOCK_UN)

	// Check both state file existence AND permanent provisioned registry under lock (Astra P1 + Opus P2).
	if _, err := os.Lstat(stateFile); err == nil {
		return refuse("STATE_ALREADY_PROVISIONED", "state already provisioned for pin %s", pin.PinID)
	} else if !os.IsNotExist(err) {
		return refuse("STATE_ERROR", "stat state path: %v", err)
	}

	regKey := pin.PinID + ":" + pinSHA
	if err := checkAndRecordProvisionedRegistry(deps.stateDir(), regKey, deps.stateOwnerUID); err != nil {
		return err
	}

	sv := SchemaVersion
	zero := 0
	initSt := runState{
		SchemaVersion: &sv,
		PinID:         pin.PinID,
		PinSHA256:     pinSHA,
		Runs:          &zero,
	}
	encoded, err := json.Marshal(initSt)
	if err != nil {
		return refuse("STATE_ERROR", "marshal initial state failed: %v", err)
	}
	encoded = append(encoded, '\n')

	// Create-only (O_CREAT|O_EXCL) publication under lock + fsync file + fsync dir (Astra P1).
	fd, err := syscall.Open(stateFile, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		if errors.Is(err, syscall.EEXIST) {
			return refuse("STATE_ALREADY_PROVISIONED", "state already exists for pin %s", pin.PinID)
		}
		return refuse("STATE_ERROR", "create state file: %v", err)
	}
	f := os.NewFile(uintptr(fd), stateFile)
	if _, err := f.Write(encoded); err != nil {
		_ = f.Close()
		_ = os.Remove(stateFile)
		return refuse("STATE_ERROR", "write initial state: %v", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(stateFile)
		return refuse("STATE_ERROR", "fsync initial state: %v", err)
	}
	if err := f.Close(); err != nil {
		return refuse("STATE_ERROR", "close initial state: %v", err)
	}
	return fsyncDir(deps.stateDir())
}

func checkAndRecordProvisionedRegistry(stateDir, regKey string, ownerUID int) error {
	regLockPath := filepath.Join(stateDir, "provisioned.lock")
	if err := ensureLockFile(regLockPath, ownerUID); err != nil {
		return err
	}
	rlfd, err := syscall.Open(regLockPath, syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return refuse("STATE_ERROR", "open registry lock: %v", err)
	}
	defer syscall.Close(rlfd)
	if err := syscall.Flock(rlfd, syscall.LOCK_EX); err != nil {
		return refuse("STATE_ERROR", "flock registry: %v", err)
	}
	defer syscall.Flock(rlfd, syscall.LOCK_UN)

	regPath := filepath.Join(stateDir, "provisioned-pins.log")
	rfd, err := syscall.Open(regPath, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return refuse("STATE_ERROR", "open provisioned registry: %v", err)
	}
	rf := os.NewFile(uintptr(rfd), regPath)
	defer rf.Close()

	// Reject a truncated/unterminated nonempty registry before scanning or appending so an
	// interrupted write cannot fuse two keys onto one unreadable line (Astra P-registry).
	regStat, err := rf.Stat()
	if err != nil {
		return refuse("STATE_ERROR", "stat provisioned registry: %v", err)
	}
	if regStat.Size() > 0 {
		var tail [1]byte
		if _, err := rf.ReadAt(tail[:], regStat.Size()-1); err != nil {
			return refuse("STATE_ERROR", "read provisioned registry tail: %v", err)
		}
		if tail[0] != '\n' {
			return refuse("CORRUPT_STATE", "provisioned registry is unterminated (missing trailing newline)")
		}
	}

	// Stream-scan complete records through real EOF (no truncation cap that hides later entries, Astra P7).
	scanner := bufio.NewScanner(rf)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	for scanner.Scan() {
		if strings.TrimSpace(scanner.Text()) == regKey {
			return refuse("PIN_ALREADY_PROVISIONED", "pin %s was already provisioned; cannot reset max_runs", regKey)
		}
	}
	if err := scanner.Err(); err != nil {
		return refuse("STATE_ERROR", "scan provisioned registry: %v", err)
	}
	if _, err := rf.Seek(0, io.SeekEnd); err != nil {
		return refuse("STATE_ERROR", "seek provisioned registry: %v", err)
	}
	if _, err := rf.WriteString(regKey + "\n"); err != nil {
		return refuse("STATE_ERROR", "append provisioned registry: %v", err)
	}
	if err := rf.Sync(); err != nil {
		return refuse("STATE_ERROR", "fsync provisioned registry: %v", err)
	}
	return fsyncDir(stateDir)
}

// ExecuteByID loads and verifies an operator-signed pin from DefaultPolicyRoot,
// evaluates preconditions, claims a run slot atomically under a cancellable lock,
// runs the verified script inside a minimal namespace-isolated bwrap sandbox,
// and delivers the receipt per auto_report_sink.
func ExecuteByID(ctx context.Context, pinID string, args []string) (*RunReceipt, error) {
	return executeByIDWithDeps(ctx, pinID, args, defaultDeps())
}

func executeByIDWithDeps(ctx context.Context, pinID string, args []string, deps execDeps) (*RunReceipt, error) {
	// Reject already-canceled contexts before doing any work or consuming a run slot (Astra P2).
	if err := ctx.Err(); err != nil {
		return nil, refuse("CANCELED", "context already canceled before execution: %v", err)
	}
	stateUID, err := resolveStateOwnerUID(deps)
	if err != nil {
		return nil, err
	}
	deps.stateOwnerUID = stateUID
	if !pinIDRe.MatchString(pinID) {
		return nil, refuse("INVALID_PIN", "malformed pin_id")
	}

	// Optional private policy file inside policyRoot (fail-closed if present and invalid/unsafe).
	var extraForbiddenPrefixes []string
	if _, statErr := os.Lstat(deps.policyFile()); statErr == nil {
		rawPol, err := readSafeRegularFile(deps.policyFile(), "policy_file", deps.policyOwnerUID, MaxPinBytes, false)
		if err != nil {
			return nil, err
		}
		var pol privatePolicy
		if err := decodeStrictJSON(rawPol, &pol); err != nil {
			return nil, refuse("INVALID_POLICY", "private policy file invalid: %v", err)
		}
		extraForbiddenPrefixes = pol.ForbiddenPathPrefixes
	} else if !os.IsNotExist(statErr) {
		return nil, refuse("INVALID_POLICY", "cannot stat private policy file: %v", statErr)
	}

	// 1. Load & cryptographically verify the Ed25519-signed pin from policyRoot.
	pin, pinSHA, err := loadAndVerifyPin(pinID, deps)
	if err != nil {
		return nil, err
	}

	// 2. Validate pin contract, canonicalized read/write path non-overlap, host, args, timeout, sink.
	canonReadPaths, canonWritePaths, err := validatePinContract(pin, args, deps, extraForbiddenPrefixes)
	if err != nil {
		return nil, err
	}
	host, err := deps.hostFn()
	if err != nil || strings.TrimSpace(host) == "" {
		return nil, refuse("HOST_ERROR", "cannot determine local hostname")
	}

	// 3. Evaluate structured preconditions before claiming a run slot.
	if err := evaluatePreconditions(*pin.Preconditions); err != nil {
		return nil, err
	}

	// 4. Read and hash-verify immutable script bytes safely (O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC).
	scriptBytes, err := readVerifiedScript(pin.ScriptPath, pin.ScriptSHA256, deps.policyOwnerUID)
	if err != nil {
		return nil, err
	}
	if err := checkAdvisoryHint(string(scriptBytes), args); err != nil {
		return nil, err
	}

	// 5. Verify bwrap (and report-tell if selected) exist BEFORE claiming a run slot.
	if st, err := os.Stat(deps.bwrapBin); err != nil || st.IsDir() || st.Mode().Perm()&0o111 == 0 {
		return nil, refuse("SANDBOX_UNAVAILABLE", "bwrap sandbox binary unavailable at %s", deps.bwrapBin)
	}
	if pin.AutoReportSink == "report-tell" {
		if st, err := os.Stat(deps.reportTellBin); err != nil || st.IsDir() || st.Mode().Perm()&0o111 == 0 {
			return nil, refuse("REPORT_DELIVERY_FAILED", "report-tell binary unavailable at %s", deps.reportTellBin)
		}
	}

	// 6. Cancellable lock + under-lock ctx & expiry recheck + atomic crash-safe run increment.
	runNumber, launchTime, err := claimProvisionedRunSlot(ctx, deps.stateDir(), pin, pinSHA, deps)
	if err != nil {
		return nil, err
	}

	// 7. Execute inside minimal namespace-isolated bwrap sandbox (Opus P3/P4/P5).
	timeout := time.Duration(pin.TimeoutSec) * time.Second
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	pr, pw, err := os.Pipe()
	if err != nil {
		return nil, refuse("EXEC_PREP_ERROR", "create script pipe: %v", err)
	}
	writeErrCh := make(chan error, 1)
	go func() {
		defer pw.Close()
		_, werr := pw.Write(scriptBytes)
		writeErrCh <- werr
	}()

	bwrapArgs := buildMinimalBwrapArgs(canonReadPaths, canonWritePaths, pin.Mode, args)
	cmd := exec.Command(deps.bwrapBin, bwrapArgs...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	cmd.ExtraFiles = []*os.File{pr} // FD 3 in bwrap
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 2 * time.Second

	stdoutBuf := newRedactingRollingBuffer(MaxOutputTailBytes)
	stderrBuf := newRedactingRollingBuffer(MaxOutputTailBytes)
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	start := time.Now()
	if err := cmd.Start(); err != nil {
		_ = pr.Close()
		return nil, refuse("EXEC_ERROR", "sandbox launch failed: %v", err)
	}
	_ = pr.Close()

	waitDone := make(chan struct{})
	var timedOut bool
	var mu sync.Mutex
	go func() {
		select {
		case <-runCtx.Done():
			mu.Lock()
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
				timedOut = true
			}
			mu.Unlock()
			if cmd.Process != nil {
				// Killing bwrap PID 1 tears down the entire --unshare-pid namespace atomically
				// so even setsid/double-forked descendants die immediately (Opus P5).
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				_ = cmd.Process.Kill()
			}
		case <-waitDone:
		}
	}()

	runErr := cmd.Wait()
	close(waitDone)
	dur := time.Since(start)
	<-writeErrCh

	mu.Lock()
	wasTimeout := timedOut
	mu.Unlock()

	exitCode := 0
	if runErr != nil {
		var ee *exec.ExitError
		if errors.As(runErr, &ee) {
			exitCode = ee.ExitCode()
		} else if !wasTimeout {
			return nil, refuse("EXEC_ERROR", "sandbox wait failed: %v", runErr)
		} else {
			exitCode = -1
		}
	}

	// Flush streaming redacting buffers and re-apply UTF-8-safe MaxOutputTailBytes cap (Opus PN-3 + Astra P3).
	stdoutTail := truncateTailUTF8(redactSecrets(stdoutBuf.String()), MaxOutputTailBytes)
	stderrTail := truncateTailUTF8(redactSecrets(stderrBuf.String()), MaxOutputTailBytes)

	receipt := &RunReceipt{
		PinID:          pin.PinID,
		PinSHA256:      pinSHA,
		Mode:           pin.Mode,
		ScriptSHA256:   pin.ScriptSHA256,
		Host:           host,
		RunNumber:      runNumber,
		ExitCode:       exitCode,
		TimedOut:       wasTimeout,
		DurationMs:     dur.Milliseconds(),
		AutoReportSink: pin.AutoReportSink,
		StdoutTail:     stdoutTail,
		StderrTail:     stderrTail,
		ExecutedAt:     launchTime,
	}

	if pin.AutoReportSink == "report-tell" {
		if delErr := deliverReportTell(ctx, deps.reportTellBin, pin.ScriptPath, receipt); delErr != nil {
			return receipt, delErr
		}
	}

	if wasTimeout {
		return receipt, refuse("TIMEOUT", "pinned script %s exceeded timeout of %ds", pin.PinID, pin.TimeoutSec)
	}
	if errors.Is(runCtx.Err(), context.Canceled) {
		return receipt, refuse("CANCELED", "pinned script %s canceled", pin.PinID)
	}
	return receipt, nil
}

func buildMinimalBwrapArgs(readPaths, writePaths []string, mode string, args []string) []string {
	bwrapArgs := []string{
		"--ro-bind", "/usr", "/usr",
	}
	// Support both merged-/usr symlinks and separate /bin, /lib, /lib64 directories.
	for _, sysDir := range []string{"/bin", "/lib", "/lib64"} {
		st, err := os.Lstat(sysDir)
		if err != nil {
			continue
		}
		if st.Mode()&os.ModeSymlink != 0 {
			if target, err := os.Readlink(sysDir); err == nil {
				bwrapArgs = append(bwrapArgs, "--symlink", target, sysDir)
			}
		} else if st.IsDir() {
			bwrapArgs = append(bwrapArgs, "--ro-bind", sysDir, sysDir)
		}
	}
	for _, roOpt := range []string{
		"/etc/ld.so.cache",
		"/etc/ld.so.conf",
		"/etc/ld.so.conf.d",
		"/etc/alternatives",
		"/etc/ssl/certs",
	} {
		bwrapArgs = append(bwrapArgs, "--ro-bind-try", roOpt, roOpt)
	}

	// Minimal private runtime + full namespace isolation (NO host /, /home, /root, /run, /var, /tmp!).
	bwrapArgs = append(bwrapArgs,
		"--dev", "/dev",
		"--proc", "/proc",
		"--tmpfs", "/tmp",
		"--perms", "0500",
		"--ro-bind-data", "3", "/tmp/pinnedrun-script",
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		"--unshare-net",
		"--new-session",
		"--die-with-parent",
		"--clearenv",
		"--setenv", "PATH", "/usr/bin:/bin",
		"--setenv", "LC_ALL", "C",
		"--setenv", "HOME", "/tmp",
		"--chdir", "/",
	)

	for _, rp := range readPaths {
		bwrapArgs = append(bwrapArgs, "--ro-bind", rp, rp)
	}
	if mode == ModeIdempotentLocal {
		for _, wp := range writePaths {
			bwrapArgs = append(bwrapArgs, "--bind", wp, wp)
		}
	}

	bwrapArgs = append(bwrapArgs, "--", "/tmp/pinnedrun-script")
	bwrapArgs = append(bwrapArgs, args...)
	return bwrapArgs
}

func deliverReportTell(ctx context.Context, reportTellBin, scriptPath string, receipt *RunReceipt) error {
	result := "ok"
	if receipt.TimedOut || receipt.ExitCode != 0 {
		result = "failed"
	}
	body := fmt.Sprintf("pinnedrun %s (%s) run=%d exit=%d timed_out=%v dur=%dms\nstdout:\n%s\nstderr:\n%s\n",
		receipt.PinID, receipt.Mode, receipt.RunNumber, receipt.ExitCode, receipt.TimedOut, receipt.DurationMs,
		receipt.StdoutTail, receipt.StderrTail)
	tmp, err := os.CreateTemp("", "pinnedrun-report-*.txt")
	if err != nil {
		return refuse("REPORT_DELIVERY_FAILED", "create report temp: %v", err)
	}
	defer os.Remove(tmp.Name())
	_ = tmp.Chmod(0o600)
	if _, err := tmp.WriteString(body); err != nil {
		_ = tmp.Close()
		return refuse("REPORT_DELIVERY_FAILED", "write report temp: %v", err)
	}
	if err := tmp.Close(); err != nil {
		return refuse("REPORT_DELIVERY_FAILED", "close report temp: %v", err)
	}
	rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(rctx, reportTellBin,
		"--title", receipt.PinID,
		"--message-file", tmp.Name(),
		"--script", scriptPath,
		"--result", result,
	)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	if err := cmd.Run(); err != nil {
		return refuse("REPORT_DELIVERY_FAILED", "report-tell exited with error: %v", err)
	}
	return nil
}

func loadAndVerifyPin(pinID string, deps execDeps) (Pin, string, error) {
	if err := checkSafeOwnedDir(deps.policyRoot, "policy_root", deps.policyOwnerUID); err != nil {
		return Pin{}, "", err
	}
	if err := checkSafeOwnedDir(deps.pinDir(), "pin_dir", deps.policyOwnerUID); err != nil {
		return Pin{}, "", err
	}
	signersBytes, err := readSafeRegularFile(deps.signersFile(), "allowed_signers", deps.policyOwnerUID, MaxPinBytes, false)
	if err != nil {
		return Pin{}, "", err
	}
	if err := validateEd25519Signers(signersBytes); err != nil {
		return Pin{}, "", err
	}

	pinPath := filepath.Join(deps.pinDir(), pinID+".json")
	sigPath := filepath.Join(deps.pinDir(), pinID+".json.sig")
	pinBytes, err := readSafeRegularFile(pinPath, "pin_file", deps.policyOwnerUID, MaxPinBytes, false)
	if err != nil {
		return Pin{}, "", err
	}
	sigBytes, err := readSafeRegularFile(sigPath, "pin_sig", deps.policyOwnerUID, MaxPinBytes, false)
	if err != nil {
		return Pin{}, "", err
	}

	if err := verifyDetachedSSHSig(pinBytes, sigBytes, signersBytes, deps.sshKeygenBin); err != nil {
		return Pin{}, "", err
	}

	var pin Pin
	if err := decodeStrictJSON(pinBytes, &pin); err != nil {
		return Pin{}, "", refuse("INVALID_PIN", "strict pin JSON parse failed: %v", err)
	}
	if pin.SchemaVersion != SchemaVersion {
		return Pin{}, "", refuse("INVALID_PIN", "pin schema_version must be %d", SchemaVersion)
	}
	if pin.PinID != pinID {
		return Pin{}, "", refuse("INVALID_PIN", "pin_id inside signed pin does not match requested ID")
	}
	if pin.Preconditions == nil {
		return Pin{}, "", refuse("INVALID_PIN", "pin must explicitly declare preconditions array")
	}

	sum := sha256.Sum256(pinBytes)
	return pin, hex.EncodeToString(sum[:]), nil
}

func validateEd25519Signers(raw []byte) error {
	count := 0
	for _, line := range strings.Split(string(raw), "\n") {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "#") {
			continue
		}
		fields := strings.Fields(s)
		if len(fields) < 3 || fields[0] != SignerPrincipal || fields[1] != "ssh-ed25519" {
			return refuse("SIGNER_VERIFICATION_FAILED", "allowed_signers requires ssh-ed25519 keys for %s", SignerPrincipal)
		}
		count++
	}
	if count == 0 {
		return refuse("SIGNER_VERIFICATION_FAILED", "allowed_signers contains no valid ssh-ed25519 entries")
	}
	return nil
}

func verifyDetachedSSHSig(payload, sig, signers []byte, sshKeygenBin string) error {
	if len(bytes.TrimSpace(sig)) == 0 {
		return refuse("SIGNER_VERIFICATION_FAILED", "empty pin signature")
	}
	if st, err := os.Stat(sshKeygenBin); err != nil || st.IsDir() || st.Mode().Perm()&0o111 == 0 {
		return refuse("SIGNER_VERIFICATION_FAILED", "trusted ssh-keygen verifier unavailable")
	}
	tmp, err := os.MkdirTemp("", "pinnedrun-verify-*")
	if err != nil {
		return refuse("SIGNER_VERIFICATION_FAILED", "create verify temp dir: %v", err)
	}
	defer os.RemoveAll(tmp)
	_ = os.Chmod(tmp, 0o700)

	sigPath := filepath.Join(tmp, "pin.sig")
	signersPath := filepath.Join(tmp, "allowed_signers")
	if err := os.WriteFile(sigPath, sig, 0o600); err != nil {
		return refuse("SIGNER_VERIFICATION_FAILED", "write sig temp: %v", err)
	}
	if err := os.WriteFile(signersPath, signers, 0o600); err != nil {
		return refuse("SIGNER_VERIFICATION_FAILED", "write signers temp: %v", err)
	}

	cmd := exec.Command(sshKeygenBin, "-Y", "verify", "-f", signersPath, "-I", SignerPrincipal, "-n", SignerNamespace, "-s", sigPath)
	cmd.Stdin = bytes.NewReader(payload)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	if err := cmd.Run(); err != nil {
		return refuse("SIGNER_VERIFICATION_FAILED", "pin Ed25519 signature rejected")
	}
	return nil
}

func validatePinContract(pin Pin, args []string, deps execDeps, extraForbiddenPrefixes []string) ([]string, []string, error) {
	if pin.Mode != ModeReadOnly && pin.Mode != ModeIdempotentLocal {
		return nil, nil, refuse("FORBIDDEN_MODE", "mode %q not allowed", pin.Mode)
	}
	if !hex64Re.MatchString(pin.ScriptSHA256) {
		return nil, nil, refuse("INVALID_HASH", "script_sha256 must be 64 lowercase hex chars")
	}
	if pin.MaxRuns < 1 {
		return nil, nil, refuse("INVALID_MAX_RUNS", "max_runs must be >= 1")
	}
	if pin.TimeoutSec < 1 || pin.TimeoutSec > MaxTimeoutSec {
		return nil, nil, refuse("INVALID_TIMEOUT", "timeout_sec must be between 1 and %d", MaxTimeoutSec)
	}
	if pin.AutoReportSink != "stdout" && pin.AutoReportSink != "report-tell" {
		return nil, nil, refuse("INVALID_SINK", "auto_report_sink must be 'stdout' or 'report-tell'")
	}
	ttl := pin.ExpiresAt.Sub(pin.IssuedAt)
	if ttl <= 0 || ttl > MaxTTL {
		return nil, nil, refuse("INVALID_TTL", "TTL %s must be >0 and <=14d", ttl)
	}
	now := deps.nowFn().UTC()
	if now.Before(pin.IssuedAt) {
		return nil, nil, refuse("PIN_NOT_YET_VALID", "pin issued_at is in the future")
	}
	if !now.Before(pin.ExpiresAt) {
		return nil, nil, refuse("PIN_EXPIRED", "pin expired at %s", pin.ExpiresAt.Format(time.RFC3339))
	}

	host, err := deps.hostFn()
	if err != nil || strings.TrimSpace(host) == "" {
		return nil, nil, refuse("HOST_ERROR", "cannot determine local hostname")
	}
	if host != pin.TargetHost {
		return nil, nil, refuse("HOST_MISMATCH", "local host %q != pin target_host %q", host, pin.TargetHost)
	}
	if !slices.Equal(args, pin.AllowedArgs) {
		return nil, nil, refuse("ARGS_MISMATCH", "invocation args do not match pin allowed_args")
	}

	// Build full protected paths list (canonicalized) for bidirectional overlap check (Opus P7).
	protected := make([]string, 0, len(systemProtectedPrefixes)+len(extraForbiddenPrefixes)+4)
	protected = append(protected, systemProtectedPrefixes...)
	protected = append(protected, deps.policyRoot, filepath.Dir(pin.ScriptPath), pin.ScriptPath)
	for _, fp := range extraForbiddenPrefixes {
		if strings.TrimSpace(fp) != "" {
			protected = append(protected, fp)
		}
	}
	canonProtected := canonicalizeListBestEffort(protected)

	canonRead := make([]string, 0, len(pin.AllowedReadPaths))
	for _, rp := range pin.AllowedReadPaths {
		cp, err := validateBoundTarget(rp, false, deps.euidFn(), canonProtected)
		if err != nil {
			return nil, nil, err
		}
		canonRead = append(canonRead, cp)
	}

	if pin.Mode == ModeReadOnly && len(pin.AllowedWritePaths) > 0 {
		return nil, nil, refuse("FORBIDDEN_MODE", "read_only pin must not declare allowed_write_paths")
	}
	var canonWrite []string
	if pin.Mode == ModeIdempotentLocal {
		if len(pin.AllowedWritePaths) == 0 {
			return nil, nil, refuse("INVALID_PIN", "idempotent_local pin requires explicit allowed_write_paths")
		}
		canonWrite = make([]string, 0, len(pin.AllowedWritePaths))
		for _, wp := range pin.AllowedWritePaths {
			cp, err := validateBoundTarget(wp, true, deps.euidFn(), canonProtected)
			if err != nil {
				return nil, nil, err
			}
			for _, rp := range canonRead {
				if pathsOverlap(cp, rp) {
					return nil, nil, refuse("FORBIDDEN_WRITE_TARGET", "allowed_write_path overlaps allowed_read_path")
				}
			}
			canonWrite = append(canonWrite, cp)
		}
	}
	return canonRead, canonWrite, nil
}

func canonicalizeListBestEffort(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		c := filepath.Clean(p)
		if resolved, err := filepath.EvalSymlinks(c); err == nil {
			c = filepath.Clean(resolved)
		}
		out = append(out, c)
	}
	return out
}

// pathsOverlap returns true if a == b, a is "/", a is an ancestor of b, OR b is an ancestor of a (Opus P7).
// When b == "/", only a == "/" overlaps (blocking binding root "/" itself without blocking all absolute paths).
func pathsOverlap(a, b string) bool {
	a = filepath.Clean(a)
	b = filepath.Clean(b)
	if a == b || a == "/" {
		return true
	}
	if b == "/" {
		return false
	}
	return strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func containsCredentialComponent(p string) bool {
	for _, seg := range strings.Split(filepath.Clean(p), string(filepath.Separator)) {
		if _, bad := credentialDirNames[strings.ToLower(seg)]; bad {
			return true
		}
	}
	return false
}

// containsOrIsCredentialAncestor refuses binding /home, the runner's $HOME directory
// (or any ancestor of $HOME), or any directory tree containing a credential directory/file
// such as .ssh, .gnupg, .aws, .claude, .config, .kube, .docker, or .netrc (Opus PN-2).
func containsOrIsCredentialAncestor(canon string) error {
	if canon == "/home" || containsCredentialComponent(canon) {
		return refuse("FORBIDDEN_WRITE_TARGET", "credential path or /home cannot be bound into sandbox")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		canonHome := filepath.Clean(home)
		if resolvedHome, rerr := filepath.EvalSymlinks(canonHome); rerr == nil {
			canonHome = filepath.Clean(resolvedHome)
		}
		if canon == canonHome || strings.HasPrefix(canonHome, canon+"/") {
			return refuse("FORBIDDEN_WRITE_TARGET", "home directory or its ancestor cannot be bound into sandbox")
		}
		for cred := range credentialDirNames {
			credPath := filepath.Join(canonHome, cred)
			if pathsOverlap(canon, credPath) {
				return refuse("FORBIDDEN_WRITE_TARGET", "path overlaps user credential location")
			}
		}
	}
	// Walk the full directory tree without any depth cutoff so nested credential dirs at
	// depth 4+ (e.g. a/b/c/.ssh) are refused; fail closed on read error or entry limit (Opus PN-2a).
	const maxCredentialWalkEntries = 100000
	st, err := os.Lstat(canon)
	if err == nil && st.IsDir() {
		var walkFailure error
		entries := 0
		_ = filepath.WalkDir(canon, func(path string, d fs.DirEntry, werr error) error {
			if werr != nil {
				walkFailure = refuse("FORBIDDEN_WRITE_TARGET", "cannot inspect bound subtree for credentials: %v", werr)
				return filepath.SkipAll
			}
			if path == canon {
				return nil
			}
			entries++
			if entries > maxCredentialWalkEntries {
				walkFailure = refuse("FORBIDDEN_WRITE_TARGET", "bound directory exceeds credential scan entry limit")
				return filepath.SkipAll
			}
			if _, bad := credentialDirNames[strings.ToLower(d.Name())]; bad {
				walkFailure = refuse("FORBIDDEN_WRITE_TARGET", "directory containing credential files cannot be bound into sandbox")
				return filepath.SkipAll
			}
			return nil
		})
		if walkFailure != nil {
			return walkFailure
		}
	}
	return nil
}

func validateBoundTarget(rawPath string, forWrite bool, euid int, canonProtected []string) (string, error) {
	if !filepath.IsAbs(rawPath) || filepath.Clean(rawPath) != rawPath {
		return "", refuse("UNSAFE_PATH", "bound path must be a clean absolute path")
	}
	// Resolve symlinks across the entire path before checking overlaps (Opus P7 Trace B).
	resolved, err := filepath.EvalSymlinks(rawPath)
	if err != nil {
		return "", refuse("UNSAFE_PATH", "bound path missing or unresolvable: %v", err)
	}
	canon := filepath.Clean(resolved)
	if canon != rawPath {
		return "", refuse("UNSAFE_PATH", "bound path traverses a symlink (%s -> %s)", rawPath, canon)
	}
	if err := containsOrIsCredentialAncestor(canon); err != nil {
		return "", err
	}
	for _, prot := range canonProtected {
		if pathsOverlap(canon, prot) {
			return "", refuse("FORBIDDEN_WRITE_TARGET", "bound path overlaps protected prefix")
		}
	}

	st, err := os.Lstat(canon)
	if err != nil {
		return "", refuse("UNSAFE_PATH", "bound path stat failed: %v", err)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return "", refuse("UNSAFE_PATH", "bound path must not be a symlink")
	}
	if forWrite {
		if !st.IsDir() {
			return "", refuse("UNSAFE_PATH", "allowed_write_path must be an existing directory")
		}
		sysSt, ok := st.Sys().(*syscall.Stat_t)
		if !ok || int(sysSt.Uid) != euid {
			return "", refuse("UNSAFE_PERMISSIONS", "allowed_write_path must be owned by current user")
		}
		if st.Mode().Perm()&0o022 != 0 {
			return "", refuse("UNSAFE_PERMISSIONS", "allowed_write_path must not be group/world writable")
		}
	} else if !st.IsDir() && !st.Mode().IsRegular() {
		return "", refuse("UNSAFE_PATH", "allowed_read_path must be a regular file or directory")
	}
	return canon, nil
}

func evaluatePreconditions(preconds []Precondition) error {
	for i, pc := range preconds {
		if !filepath.IsAbs(pc.Path) {
			return refuse("INVALID_PRECONDITION", "precondition[%d] path must be absolute", i)
		}
		st, err := os.Lstat(pc.Path)
		switch pc.Type {
		case "file_exists":
			if err != nil || !st.Mode().IsRegular() {
				return refuse("PRECONDITION_FAILED", "precondition file_exists failed for %s", pc.Path)
			}
		case "dir_exists":
			if err != nil || !st.IsDir() {
				return refuse("PRECONDITION_FAILED", "precondition dir_exists failed for %s", pc.Path)
			}
		case "not_exists":
			if err == nil {
				return refuse("PRECONDITION_FAILED", "precondition not_exists failed for %s", pc.Path)
			}
			if !os.IsNotExist(err) {
				return refuse("PRECONDITION_FAILED", "precondition not_exists stat error for %s", pc.Path)
			}
		default:
			return refuse("INVALID_PRECONDITION", "unknown precondition type %q", pc.Type)
		}
	}
	return nil
}

func checkAdvisoryHint(script string, args []string) error {
	for _, rx := range advisoryForbiddenRe {
		if rx.MatchString(script) {
			return refuse("FORBIDDEN_OPERATION", "script matched excluded operation hint")
		}
		for _, a := range args {
			if rx.MatchString(a) {
				return refuse("FORBIDDEN_OPERATION", "argument matched excluded operation hint")
			}
		}
	}
	return nil
}

func checkAncestorDirsSafe(path string) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return refuse("UNSAFE_PATH", "resolve path: %v", err)
	}
	dir := filepath.Dir(abs)
	var parts []string
	for cur := dir; cur != "/" && cur != "."; cur = filepath.Dir(cur) {
		parts = append(parts, cur)
	}
	for i := len(parts) - 1; i >= 0; i-- {
		st, err := os.Lstat(parts[i])
		if err != nil {
			return refuse("UNSAFE_PATH", "cannot stat ancestor directory")
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return refuse("UNSAFE_PATH", "ancestor is symlink or non-directory")
		}
		if st.Mode().Perm()&0o022 != 0 && st.Mode()&os.ModeSticky == 0 {
			return refuse("UNSAFE_PERMISSIONS", "ancestor directory is group/world writable without sticky bit")
		}
	}
	return nil
}

func checkSafeOwnedDir(dirPath, label string, expectedUID int) error {
	if !filepath.IsAbs(dirPath) {
		return refuse("UNSAFE_PATH", "%s must be absolute", label)
	}
	if err := checkAncestorDirsSafe(filepath.Join(dirPath, "x")); err != nil {
		return err
	}
	st, err := os.Lstat(dirPath)
	if err != nil {
		return refuse("UNSAFE_PATH", "%s missing or unreadable", label)
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return refuse("UNSAFE_PATH", "%s is not a real directory", label)
	}
	sysSt, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(sysSt.Uid) != expectedUID {
		return refuse("UNSAFE_TRUST_ROOT_OWNER", "%s owner uid mismatch (want %d)", label, expectedUID)
	}
	if st.Mode().Perm()&0o022 != 0 {
		return refuse("UNSAFE_PERMISSIONS", "%s is group/world writable", label)
	}
	return nil
}

func readSafeRegularFile(path, label string, expectedUID int, maxBytes int, requireReadOnly bool) ([]byte, error) {
	if !filepath.IsAbs(path) {
		return nil, refuse("UNSAFE_PATH", "%s must be absolute", label)
	}
	if err := checkAncestorDirsSafe(path); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, refuse("UNSAFE_PATH", "%s is a symlink", label)
		}
		if errors.Is(err, syscall.ENOENT) {
			return nil, refuse("MISSING_FILE", "%s missing", label)
		}
		return nil, refuse("UNSAFE_PATH", "cannot open %s safely", label)
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()

	var sysSt syscall.Stat_t
	if err := syscall.Fstat(fd, &sysSt); err != nil {
		return nil, refuse("UNSAFE_PATH", "fstat %s failed", label)
	}
	if (sysSt.Mode & syscall.S_IFMT) != syscall.S_IFREG {
		return nil, refuse("UNSAFE_PATH", "%s is not a regular file", label)
	}
	if int(sysSt.Uid) != expectedUID {
		return nil, refuse("UNSAFE_TRUST_ROOT_OWNER", "%s owner uid mismatch", label)
	}
	if sysSt.Nlink != 1 {
		return nil, refuse("UNSAFE_PATH", "%s must not have multiple hard links", label)
	}
	perm := os.FileMode(sysSt.Mode & 0o777)
	if requireReadOnly {
		if perm&0o222 != 0 {
			return nil, refuse("UNSAFE_PERMISSIONS", "%s must be read-only (got %04o)", label, perm)
		}
	} else if perm&0o022 != 0 {
		return nil, refuse("UNSAFE_PERMISSIONS", "%s is group/world writable (%04o)", label, perm)
	}

	raw, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)+1))
	if err != nil {
		return nil, refuse("READ_ERROR", "read %s failed", label)
	}
	if len(raw) > maxBytes {
		return nil, refuse("FILE_TOO_LARGE", "%s exceeds size limit", label)
	}
	return raw, nil
}

func readVerifiedScript(scriptPath, wantSHA string, expectedUID int) ([]byte, error) {
	raw, err := readSafeRegularFile(scriptPath, "script", expectedUID, MaxScriptBytes, true)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	got := hex.EncodeToString(sum[:])
	if got != wantSHA {
		return nil, refuse("HASH_MISMATCH", "script sha256 %s != pinned %s", got, wantSHA)
	}
	return raw, nil
}

func derivedStatePaths(stateDir, pinID, pinSHA string) (string, string) {
	h := sha256.Sum256([]byte(pinID + "|" + pinSHA))
	stem := "pin-" + hex.EncodeToString(h[:16])
	return filepath.Join(stateDir, stem+".state.json"), filepath.Join(stateDir, stem+".lock")
}

func ensureLockFile(lockPath string, expectedUID int) error {
	fd, err := syscall.Open(lockPath, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return refuse("STATE_ERROR", "cannot open lock file: %v", err)
	}
	defer syscall.Close(fd)
	return checkLockFD(fd, expectedUID)
}

func checkLockFD(fd int, expectedUID int) error {
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil || (st.Mode&syscall.S_IFMT) != syscall.S_IFREG || int(st.Uid) != expectedUID || st.Nlink != 1 || (st.Mode&0o022) != 0 {
		return refuse("UNSAFE_PATH", "lock file failed safety checks")
	}
	return nil
}

func claimProvisionedRunSlot(ctx context.Context, stateDir string, pin Pin, pinSHA string, deps execDeps) (int, time.Time, error) {
	if err := ctx.Err(); err != nil {
		return 0, time.Time{}, refuse("CANCELED", "context canceled before claiming run slot")
	}
	if err := checkSafeOwnedDir(stateDir, "state_dir", deps.stateOwnerUID); err != nil {
		return 0, time.Time{}, err
	}
	stateFile, lockFile := derivedStatePaths(stateDir, pin.PinID, pinSHA)

	lfd, err := syscall.Open(lockFile, syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return 0, time.Time{}, refuse("STATE_NOT_PROVISIONED", "state lock missing; run ProvisionState first")
		}
		return 0, time.Time{}, refuse("UNSAFE_PATH", "cannot open state lock: %v", err)
	}
	defer syscall.Close(lfd)
	if err := checkLockFD(lfd, deps.stateOwnerUID); err != nil {
		return 0, time.Time{}, err
	}

	for {
		if err := ctx.Err(); err != nil {
			return 0, time.Time{}, refuse("CANCELED", "context canceled before lock acquisition")
		}
		err := syscall.Flock(lfd, syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			return 0, time.Time{}, refuse("STATE_ERROR", "flock failed: %v", err)
		}
		select {
		case <-ctx.Done():
			return 0, time.Time{}, refuse("CANCELED", "context canceled while waiting for state lock")
		case <-time.After(10 * time.Millisecond):
		}
	}
	defer syscall.Flock(lfd, syscall.LOCK_UN)
	if deps.onAfterClaimFlock != nil {
		deps.onAfterClaimFlock()
	}

	// Recheck ctx AND expiry UNDER lock right before committing increment (Astra P2 + A09).
	if err := ctx.Err(); err != nil {
		return 0, time.Time{}, refuse("CANCELED", "context canceled after acquiring lock")
	}
	now := deps.nowFn().UTC()
	if now.Before(pin.IssuedAt) {
		return 0, time.Time{}, refuse("PIN_NOT_YET_VALID", "pin issued_at is in the future")
	}
	if !now.Before(pin.ExpiresAt) {
		return 0, time.Time{}, refuse("PIN_EXPIRED", "pin expired while waiting for lock")
	}

	raw, err := readSafeRegularFile(stateFile, "state_file", deps.stateOwnerUID, MaxStateBytes, false)
	if err != nil {
		var re *RefusalError
		if errors.As(err, &re) && re.Code == "MISSING_FILE" {
			return 0, time.Time{}, refuse("STATE_NOT_PROVISIONED", "provisioned state missing; refusing fail-closed")
		}
		return 0, time.Time{}, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return 0, time.Time{}, refuse("CORRUPT_STATE", "state file is empty; failing closed")
	}

	var st runState
	if err := decodeStrictJSON(raw, &st); err != nil {
		return 0, time.Time{}, refuse("CORRUPT_STATE", "state JSON corrupt: %v", err)
	}
	if st.SchemaVersion == nil || *st.SchemaVersion != SchemaVersion || st.Runs == nil || *st.Runs < 0 {
		return 0, time.Time{}, refuse("CORRUPT_STATE", "state missing required fields or negative runs")
	}
	if st.PinID != pin.PinID || st.PinSHA256 != pinSHA {
		return 0, time.Time{}, refuse("STATE_BINDING_MISMATCH", "state file does not match pin_id/pin_sha256")
	}
	if *st.Runs >= pin.MaxRuns {
		return 0, time.Time{}, refuse("MAX_RUNS_EXCEEDED", "pin reached max_runs=%d", pin.MaxRuns)
	}

	next := *st.Runs + 1
	st.Runs = &next
	encoded, err := json.Marshal(st)
	if err != nil {
		return 0, time.Time{}, refuse("STATE_ERROR", "marshal state failed: %v", err)
	}
	encoded = append(encoded, '\n')
	if err := atomicWriteAndSyncFile(stateDir, stateFile, encoded); err != nil {
		return 0, time.Time{}, err
	}
	return next, now, nil
}

func atomicWriteAndSyncFile(dirPath, targetPath string, data []byte) error {
	tmp, err := os.CreateTemp(dirPath, ".state-*.tmp")
	if err != nil {
		return refuse("STATE_ERROR", "create temp state file: %v", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return refuse("STATE_ERROR", "chmod temp state file: %v", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return refuse("STATE_ERROR", "write temp state file: %v", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return refuse("STATE_ERROR", "fsync temp state file: %v", err)
	}
	if err := tmp.Close(); err != nil {
		return refuse("STATE_ERROR", "close temp state file: %v", err)
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return refuse("STATE_ERROR", "atomic rename state file: %v", err)
	}
	cleanup = false
	return fsyncDir(dirPath)
}

func fsyncDir(dirPath string) error {
	dfd, err := syscall.Open(dirPath, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return refuse("STATE_ERROR", "open dir for fsync: %v", err)
	}
	defer syscall.Close(dfd)
	if err := syscall.Fsync(dfd); err != nil {
		return refuse("STATE_ERROR", "fsync dir: %v", err)
	}
	return nil
}

func decodeStrictJSON(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return errors.New("empty or null JSON")
	}
	if err := checkNoDuplicateJSONKeys(trimmed); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return errors.New("trailing JSON data")
	}
	return nil
}

func checkNoDuplicateJSONKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return walkNoDupKeys(dec)
}

func walkNoDupKeys(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			kt, err := dec.Token()
			if err != nil {
				return err
			}
			k, ok := kt.(string)
			if !ok {
				return errors.New("non-string JSON key")
			}
			// Reject both exact and case-insensitive duplicate keys.
			lower := strings.ToLower(k)
			if _, dup := seen[lower]; dup {
				return fmt.Errorf("duplicate JSON key %q", k)
			}
			seen[lower] = struct{}{}
			if err := walkNoDupKeys(dec); err != nil {
				return err
			}
		}
		_, err := dec.Token()
		return err
	case '[':
		for dec.More() {
			if err := walkNoDupKeys(dec); err != nil {
				return err
			}
		}
		_, err := dec.Token()
		return err
	default:
		return nil
	}
}

// redactingRollingBuffer redacts PEM private-key blocks (even >4 KiB or unterminated)
// and secret key/value or JSON tokens BEFORE storing bytes in the bounded tail ring,
// preventing large keys from losing their BEGIN marker before redaction (Opus PN-3).
type redactingRollingBuffer struct {
	mu           sync.Mutex
	ring         *rollingBuffer
	pending      []byte
	inPrivateKey bool
}

func newRedactingRollingBuffer(limit int) *redactingRollingBuffer {
	return &redactingRollingBuffer{
		ring: newRollingBuffer(limit),
	}
}

func (rb *redactingRollingBuffer) Write(p []byte) (int, error) {
	rb.mu.Lock()
	defer rb.mu.Unlock()
	rb.pending = append(rb.pending, p...)
	for {
		idx := bytes.IndexByte(rb.pending, '\n')
		if idx < 0 {
			// Cap single unterminated line accumulation at 16 KiB to keep memory bounded.
			if len(rb.pending) > 16384 {
				rb.processLineLocked(string(rb.pending))
				rb.pending = rb.pending[:0]
			}
			break
		}
		line := string(rb.pending[:idx+1])
		rb.pending = rb.pending[idx+1:]
		rb.processLineLocked(line)
	}
	return len(p), nil
}

func (rb *redactingRollingBuffer) processLineLocked(line string) {
	if rb.inPrivateKey {
		if pemEndRe.MatchString(line) {
			rb.inPrivateKey = false
		}
		return
	}
	if pemBeginRe.MatchString(line) {
		if !pemEndRe.MatchString(line) {
			rb.inPrivateKey = true
		}
		_, _ = rb.ring.Write([]byte("[REDACTED_PRIVATE_KEY]\n"))
		return
	}
	if pemEndRe.MatchString(line) {
		_, _ = rb.ring.Write([]byte("[REDACTED_PRIVATE_KEY]\n"))
		return
	}
	redacted := redactSecrets(line)
	_, _ = rb.ring.Write([]byte(redacted))
}

func (rb *redactingRollingBuffer) String() string {
	rb.mu.Lock()
	defer rb.mu.Unlock()
	if len(rb.pending) > 0 {
		rb.processLineLocked(string(rb.pending))
		rb.pending = rb.pending[:0]
	}
	return rb.ring.String()
}

type rollingBuffer struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func newRollingBuffer(limit int) *rollingBuffer {
	return &rollingBuffer{limit: limit}
}

func (r *rollingBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(p)
	if r.limit <= 0 {
		return n, nil
	}
	if len(p) >= r.limit {
		r.buf = append(r.buf[:0], p[len(p)-r.limit:]...)
		return n, nil
	}
	if len(r.buf)+len(p) > r.limit {
		drop := len(r.buf) + len(p) - r.limit
		r.buf = append(r.buf[drop:], p...)
	} else {
		r.buf = append(r.buf, p...)
	}
	return n, nil
}

func (r *rollingBuffer) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return truncateTailUTF8(string(r.buf), r.limit)
}

// truncateTailUTF8 caps s to at most limit bytes AND always trims any leading partial
// UTF-8 continuation bytes even when len(s) <= limit (Astra P3).
func truncateTailUTF8(s string, limit int) string {
	if limit <= 0 {
		return ""
	}
	b := []byte(s)
	if len(b) > limit {
		b = b[len(b)-limit:]
	}
	for len(b) > 0 && (b[0]&0xC0) == 0x80 {
		b = b[1:]
	}
	if !utf8.Valid(b) {
		// Trim any remaining invalid leading bytes (e.g. truncated multi-byte starter).
		for len(b) > 0 && !utf8.Valid(b) {
			b = b[1:]
		}
	}
	return string(b)
}

func redactSecrets(s string) string {
	s = pemPrivateKeyRe.ReplaceAllString(s, "[REDACTED_PRIVATE_KEY]")
	s = jsonSecretRe.ReplaceAllString(s, `${1}"[REDACTED]"`)
	s = kvSecretRe.ReplaceAllString(s, "${1}[REDACTED]")
	s = bearerRedactRe.ReplaceAllString(s, "${1}[REDACTED]")
	return s
}
