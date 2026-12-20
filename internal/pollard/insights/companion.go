package insights

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mistakeknot/autarch/pkg/yamlsafe"
)

const (
	// CompanionSchemaV01 is the pollard/0.1 companion record schema version.
	CompanionSchemaV01 = "pollard/0.1"
	// CompanionSchemaV02 is the pollard/0.2 companion record schema version.
	CompanionSchemaV02 = "pollard/0.2"

	// CompanionDecisionPending is the read-only summary status when decision is null.
	CompanionDecisionPending = "pending"
	// CompanionStatusUnknown is the default receipt-locked status for adoption and outcome.
	CompanionStatusUnknown = "UNKNOWN"

	// MaxCompanionRecordBytes caps companion JSON file reads at 16 MiB.
	MaxCompanionRecordBytes int64 = 16 * 1024 * 1024

	maxCompanionJSONDepth = 128
)

var (
	companionIDRe          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	companionRFC3339UTCRe  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$`)
	companionExternalURIRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://`)

	companionSupportedSchemas = map[string]struct{}{
		CompanionSchemaV01: {},
		CompanionSchemaV02: {},
	}
	companionAllowedVisibility = map[string]struct{}{
		"private":  {},
		"internal": {},
		"public":   {},
	}
	companionAllowedAdoptionStatuses = map[string]struct{}{
		"adopted":  {},
		"modified": {},
		"rejected": {},
	}
	companionAllowedOutcomeStatuses = map[string]struct{}{
		"helped":       {},
		"neutral":      {},
		"regressed":    {},
		"inconclusive": {},
	}
)

// CompanionRecordRef is a read-only local metadata pointer from an Autarch
// Insight to an external pollard/0.1 or pollard/0.2 claim-to-outcome JSON
// record. It summarizes metadata and receipt-locked decision/adoption/outcome
// state only; it does not replace full claim, evidence, or source validation
// performed by interflux's scripts/pollard_validate.py.
//
// Per interflux v0.4.0 scripts/pollard_validate.py, a non-null decision receipt
// accepts any non-empty status string (including "pending"). DecisionRecorded
// distinguishes an explicit decision receipt object (true) from decision: null
// (false, omitted in YAML/JSON).
type CompanionRecordRef struct {
	RecordID         string `yaml:"record_id" json:"record_id"`
	SchemaVersion    string `yaml:"schema_version" json:"schema_version"`
	AsOf             string `yaml:"as_of" json:"as_of"`
	Path             string `yaml:"path" json:"path"`
	Visibility       string `yaml:"visibility" json:"visibility"`
	DecisionStatus   string `yaml:"decision_status" json:"decision_status"`
	DecisionRecorded bool   `yaml:"decision_recorded,omitempty" json:"decision_recorded,omitempty"`
	AdoptionStatus   string `yaml:"adoption_status" json:"adoption_status"`
	OutcomeStatus    string `yaml:"outcome_status" json:"outcome_status"`
}

// CompanionFieldMismatch describes a field discrepancy between a stored
// CompanionRecordRef on an Insight and a freshly loaded companion summary.
type CompanionFieldMismatch struct {
	Field  string `json:"field"`
	Stored string `json:"stored"`
	Loaded string `json:"loaded"`
}

// CompanionStatusState classifies a scanned insight's companion verification result.
type CompanionStatusState string

const (
	// CompanionStateOK indicates a linked insight's stored CompanionRecordRef
	// matches the freshly verified companion record on disk.
	CompanionStateOK CompanionStatusState = "ok"
	// CompanionStateDrift indicates a linked insight's companion record is valid
	// on disk, but one or more stored CompanionRecordRef fields have drifted.
	CompanionStateDrift CompanionStatusState = "drift"
	// CompanionStateError indicates a companion verification failure or a
	// malformed/hostile entry encountered under .pollard/insights/.
	CompanionStateError CompanionStatusState = "error"
)

// CompanionStatusEntry summarizes the read-only companion verification result
// for a single linked insight or a malformed/hostile entry under .pollard/insights/.
type CompanionStatusEntry struct {
	InsightID     string                   `json:"insight_id,omitempty"`
	InsightPath   string                   `json:"insight_path"`
	Linked        bool                     `json:"linked"`
	State         CompanionStatusState     `json:"state"`
	StoredRef     *CompanionRecordRef      `json:"stored_companion_record,omitempty"`
	LoadedSummary *CompanionRecordRef      `json:"companion_record,omitempty"`
	Mismatches    []CompanionFieldMismatch `json:"mismatches,omitempty"`
	Error         string                   `json:"error,omitempty"`
}

// CompanionStatusReport summarizes read-only companion record verification
// across .pollard/insights/ (root + immediate category subdirectories).
type CompanionStatusReport struct {
	TotalInsights  int                    `json:"total_insights"`
	LinkedInsights int                    `json:"linked_insights"`
	OKCount        int                    `json:"ok_count"`
	DriftCount     int                    `json:"drift_count"`
	ErrorCount     int                    `json:"error_count"`
	Entries        []CompanionStatusEntry `json:"entries"`
}

type loadedCompanionRecord struct {
	ref        *CompanionRecordRef
	insightRef string
}

// LoadCompanionRecordSummary reads and validates a pollard/0.1 or pollard/0.2
// JSON companion record strictly confined inside projectRoot. It performs a
// read-only companion summary, path-confinement, and receipt-order check
// (offline, deterministic, fail-closed) and does NOT replace full evidence,
// claim, or source validation by interflux's scripts/pollard_validate.py.
func LoadCompanionRecordSummary(projectRoot, relPath string) (*CompanionRecordRef, error) {
	loaded, err := loadCompanionRecord(projectRoot, relPath)
	if err != nil {
		return nil, err
	}
	return loaded.ref, nil
}

// VerifyCompanionRecord reads and validates a pollard/0.1 or pollard/0.2
// companion record strictly confined inside projectRoot and verifies that any
// declared insight_ref matches insight.ID. It is strictly read-only on both
// the Insight struct in memory and the companion file on disk, and does NOT
// replace full evidence/claim validation by interflux's scripts/pollard_validate.py.
func VerifyCompanionRecord(insight *Insight, projectRoot, relPath string) (*CompanionRecordRef, error) {
	loaded, err := verifyCompanionRecord(insight, projectRoot, relPath)
	if err != nil {
		return nil, err
	}
	return loaded.ref, nil
}

// LinkCompanionRecord loads a pollard/0.1 or pollard/0.2 companion record
// strictly confined inside projectRoot, verifies that any declared insight_ref
// matches insight.ID, and attaches the read-only CompanionRecordRef to insight.
// On error, insight.CompanionRef is left unchanged. The companion file is never
// modified. Like LoadCompanionRecordSummary, this performs a companion summary
// and receipt-order check and does NOT replace full evidence/claim validation
// by interflux's scripts/pollard_validate.py.
//
// Persistence note: Insight.Save always writes flat .pollard/insights/<id>.yaml.
// When persisting a linked CompanionRef for an insight that lives in a category
// subdirectory (.pollard/insights/<category>/<id>.yaml), update that existing
// file in place rather than calling Insight.Save, which would write a second
// copy at the flat root and cause duplicate-ID ambiguity for LoadInsightConfined.
func LinkCompanionRecord(insight *Insight, projectRoot, relPath string) (*CompanionRecordRef, error) {
	loaded, err := verifyCompanionRecord(insight, projectRoot, relPath)
	if err != nil {
		return nil, err
	}
	insight.CompanionRef = loaded.ref
	return loaded.ref, nil
}

// CompareCompanionRecordRef compares every stored summary field on stored
// against loaded in deterministic order, returning every mismatch.
// Path comparison normalizes both paths via normalizeCompanionRelPath so
// equivalent relative forms (such as "./r.json" and "r.json") match cleanly,
// while any invalid or escaping path fails closed as a "path" mismatch.
func CompareCompanionRecordRef(stored, loaded *CompanionRecordRef) []CompanionFieldMismatch {
	if stored == nil || loaded == nil {
		return nil
	}
	var mismatches []CompanionFieldMismatch
	addIfDiff := func(field, sVal, lVal string) {
		if sVal != lVal {
			mismatches = append(mismatches, CompanionFieldMismatch{
				Field:  field,
				Stored: sVal,
				Loaded: lVal,
			})
		}
	}

	normStoredPath, storedPathErr := normalizeCompanionRelPath(stored.Path)
	normLoadedPath, loadedPathErr := normalizeCompanionRelPath(loaded.Path)
	if storedPathErr != nil || loadedPathErr != nil || normStoredPath != normLoadedPath {
		mismatches = append(mismatches, CompanionFieldMismatch{
			Field:  "path",
			Stored: stored.Path,
			Loaded: loaded.Path,
		})
	}
	addIfDiff("schema_version", stored.SchemaVersion, loaded.SchemaVersion)
	addIfDiff("record_id", stored.RecordID, loaded.RecordID)
	addIfDiff("as_of", stored.AsOf, loaded.AsOf)
	addIfDiff("visibility", stored.Visibility, loaded.Visibility)
	addIfDiff("decision_status", stored.DecisionStatus, loaded.DecisionStatus)
	addIfDiff("decision_recorded", strconv.FormatBool(stored.DecisionRecorded), strconv.FormatBool(loaded.DecisionRecorded))
	addIfDiff("adoption_status", stored.AdoptionStatus, loaded.AdoptionStatus)
	addIfDiff("outcome_status", stored.OutcomeStatus, loaded.OutcomeStatus)
	return mismatches
}

// CheckExplicitCompanionConflict checks whether an explicitly loaded companion
// record conflicts with an existing stored CompanionRecordRef on an Insight.
// It fails closed on empty stored record_id, record_id mismatch, or invalid /
// mismatched normalized path.
func CheckExplicitCompanionConflict(stored, loaded *CompanionRecordRef) []CompanionFieldMismatch {
	if stored == nil || loaded == nil {
		return nil
	}
	var conflicts []CompanionFieldMismatch
	if strings.TrimSpace(stored.RecordID) == "" || stored.RecordID != loaded.RecordID {
		conflicts = append(conflicts, CompanionFieldMismatch{
			Field:  "record_id",
			Stored: stored.RecordID,
			Loaded: loaded.RecordID,
		})
	}
	normStoredPath, err := normalizeCompanionRelPath(stored.Path)
	normLoadedPath, loadedErr := normalizeCompanionRelPath(loaded.Path)
	if err != nil || loadedErr != nil || normStoredPath != normLoadedPath {
		conflicts = append(conflicts, CompanionFieldMismatch{
			Field:  "path",
			Stored: stored.Path,
			Loaded: loaded.Path,
		})
	}
	return conflicts
}

// LoadInsightConfined loads an insight by ID from .pollard/insights/ or an
// immediate category subdirectory strictly confined inside projectRoot via
// os.OpenRoot. Symlinked directories/files and ambiguous duplicate IDs across
// directories fail closed.
func LoadInsightConfined(projectRoot, insightID string) (*Insight, string, error) {
	if err := ValidateInsightID(insightID); err != nil {
		return nil, "", err
	}
	resolvedRoot, err := resolveConfinedRoot(projectRoot)
	if err != nil {
		return nil, "", err
	}

	projRoot, err := os.OpenRoot(resolvedRoot)
	if err != nil {
		return nil, "", fmt.Errorf("companion root: cannot open confined root: %w", err)
	}
	defer projRoot.Close()

	for _, dirRel := range []string{".pollard", ".pollard/insights"} {
		info, err := projRoot.Lstat(dirRel)
		if err != nil {
			return nil, "", fmt.Errorf("failed to load insight %q: %w", insightID, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, "", fmt.Errorf("refusing symlinked insights directory %q", dirRel)
		}
		if !info.IsDir() {
			return nil, "", fmt.Errorf("insights path %q is not a directory", dirRel)
		}
	}

	insightsRoot, err := projRoot.OpenRoot(".pollard/insights")
	if err != nil {
		return nil, "", fmt.Errorf("failed to open confined insights directory: %w", err)
	}
	defer insightsRoot.Close()

	targetName := insightID + ".yaml"
	type candidate struct {
		rel  string
		info os.FileInfo
	}
	var matches []candidate

	if info, err := insightsRoot.Lstat(targetName); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, "", fmt.Errorf("refusing symlinked insight file %q", path.Join(".pollard/insights", targetName))
		}
		if !info.Mode().IsRegular() {
			return nil, "", fmt.Errorf("insight path %q is not a regular file", path.Join(".pollard/insights", targetName))
		}
		matches = append(matches, candidate{rel: targetName, info: info})
	} else if !os.IsNotExist(err) {
		return nil, "", fmt.Errorf("failed to inspect insight %q: %w", insightID, err)
	}

	dirFile, err := insightsRoot.Open(".")
	if err != nil {
		return nil, "", fmt.Errorf("failed to read insights directory: %w", err)
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return nil, "", fmt.Errorf("failed to read insights directory: %w", err)
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})

	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		subName := entry.Name()
		if hasControlOrFormatChar(subName) {
			return nil, "", fmt.Errorf("refusing insights subdirectory %q: contains invalid UTF-8 or control or format characters", subName)
		}
		subDirInfo, err := insightsRoot.Lstat(subName)
		if err != nil {
			return nil, "", fmt.Errorf("failed to inspect insights subdirectory %q: %w", subName, err)
		}
		if subDirInfo.Mode()&os.ModeSymlink != 0 || !subDirInfo.IsDir() {
			continue
		}

		subRoot, err := insightsRoot.OpenRoot(subName)
		if err != nil {
			return nil, "", fmt.Errorf("failed to open confined insights subdirectory %q: %w", subName, err)
		}
		candRel := path.Join(subName, targetName)
		info, lstatErr := subRoot.Lstat(targetName)
		_ = subRoot.Close()
		if lstatErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return nil, "", fmt.Errorf("refusing symlinked insight file %q", path.Join(".pollard/insights", candRel))
			}
			if !info.Mode().IsRegular() {
				return nil, "", fmt.Errorf("insight path %q is not a regular file", path.Join(".pollard/insights", candRel))
			}
			matches = append(matches, candidate{rel: candRel, info: info})
		} else if !os.IsNotExist(lstatErr) {
			return nil, "", fmt.Errorf("failed to inspect insight %q in %q: %w", insightID, subName, lstatErr)
		}
	}

	if len(matches) == 0 {
		return nil, "", fmt.Errorf("failed to load insight %q: not found in .pollard/insights", insightID)
	}
	if len(matches) > 1 {
		paths := make([]string, len(matches))
		for i, m := range matches {
			paths[i] = fmt.Sprintf("%q", path.Join(".pollard/insights", m.rel))
		}
		return nil, "", fmt.Errorf(
			"ambiguous insight ID %q matches multiple files: %s",
			insightID, strings.Join(paths, ", "),
		)
	}

	chosen := matches[0]
	displayRel := path.Join(".pollard/insights", chosen.rel)
	data, err := readConfinedYAMLFile(insightsRoot, chosen.rel, chosen.info)
	if err != nil {
		return nil, "", fmt.Errorf("failed to load insight %q (%q): %w", insightID, displayRel, err)
	}

	insight, err := decodeInsightYAMLBytes(data, insightID, displayRel)
	if err != nil {
		return nil, "", fmt.Errorf("failed to load insight %q (%q): %w", insightID, displayRel, err)
	}
	if insight.ID != insightID {
		return nil, "", fmt.Errorf("insight file %q declares id %q, expected %q", displayRel, insight.ID, insightID)
	}
	return insight, displayRel, nil
}

// ScanCompanionStatuses walks .pollard/insights/ (root and immediate category
// subdirectories) strictly confined inside projectRoot via os.OpenRoot,
// loading native and watch-format insights read-only, verifying every linked
// companion record via VerifyCompanionRecord, detecting stored-pointer drift,
// and reporting any malformed, duplicate-ID, or hostile entries fail-closed as
// explicit "error" entries.
//
// Neither insight YAML files nor companion JSON files are ever modified. This
// performs a companion summary and receipt-order check and does NOT replace
// full evidence, source-hash, line-pointer, or claim validation by interflux's
// scripts/pollard_validate.py.
func ScanCompanionStatuses(projectRoot string) (*CompanionStatusReport, error) {
	resolvedRoot, err := resolveConfinedRoot(projectRoot)
	if err != nil {
		return nil, err
	}

	projRoot, err := os.OpenRoot(resolvedRoot)
	if err != nil {
		return nil, fmt.Errorf("companion root: cannot open confined root: %w", err)
	}
	defer projRoot.Close()

	var insightsDirInfo os.FileInfo
	for _, dirRel := range []string{".pollard", ".pollard/insights"} {
		info, err := projRoot.Lstat(dirRel)
		if err != nil {
			if os.IsNotExist(err) {
				return &CompanionStatusReport{Entries: []CompanionStatusEntry{}}, nil
			}
			return nil, fmt.Errorf("failed to inspect insights directory %q: %w", dirRel, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("refusing symlinked insights directory %q", dirRel)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("insights path %q is not a directory", dirRel)
		}
		insightsDirInfo = info
	}

	insightsRoot, err := projRoot.OpenRoot(".pollard/insights")
	if err != nil {
		return nil, fmt.Errorf("failed to open confined insights directory: %w", err)
	}
	defer insightsRoot.Close()

	dirFile, err := insightsRoot.Open(".")
	if err != nil {
		return nil, fmt.Errorf("failed to read insights directory: %w", err)
	}
	dirFdInfo, statErr := dirFile.Stat()
	rootEntries, readErr := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if statErr != nil || !os.SameFile(insightsDirInfo, dirFdInfo) {
		return nil, errors.New("insights directory \".pollard/insights\" changed during confined open")
	}
	if readErr != nil {
		return nil, fmt.Errorf("failed to read insights directory: %w", readErr)
	}
	sort.Slice(rootEntries, func(i, j int) bool {
		return rootEntries[i].Name() < rootEntries[j].Name()
	})

	type loadedInsightCandidate struct {
		insight    *Insight
		displayRel string
	}
	var loaded []loadedInsightCandidate
	var errEntries []CompanionStatusEntry

	addErrEntry := func(insightID, displayRel string, errMsg string) {
		errEntries = append(errEntries, CompanionStatusEntry{
			InsightID:   sanitizeDisplayString(insightID),
			InsightPath: sanitizeDisplayString(displayRel),
			Linked:      false,
			State:       CompanionStateError,
			Error:       sanitizeDisplayString(errMsg),
		})
	}

	scanInsightFile := func(root *os.Root, relInRoot, name, displayRel string, info os.FileInfo) {
		baseID := strings.TrimSuffix(name, ".yaml")
		if err := ValidateInsightID(baseID); err != nil {
			addErrEntry("", displayRel, err.Error())
			return
		}
		data, err := readConfinedYAMLFile(root, relInRoot, info)
		if err != nil {
			addErrEntry(baseID, displayRel, fmt.Sprintf("failed to load insight %q (%q): %v", baseID, displayRel, err))
			return
		}
		ins, err := decodeInsightYAMLBytes(data, baseID, displayRel)
		if err != nil {
			addErrEntry(baseID, displayRel, fmt.Sprintf("failed to load insight %q (%q): %v", baseID, displayRel, err))
			return
		}
		if ins.ID != baseID {
			addErrEntry(baseID, displayRel, fmt.Sprintf("insight file %q declares id %q, expected %q", displayRel, ins.ID, baseID))
			return
		}
		loaded = append(loaded, loadedInsightCandidate{
			insight:    ins,
			displayRel: displayRel,
		})
	}

	scanCategoryDir := func(subName string, subDirInfo os.FileInfo) {
		subDisplayDir := path.Join(".pollard/insights", subName)
		subRoot, err := insightsRoot.OpenRoot(subName)
		if err != nil {
			addErrEntry("", subDisplayDir, fmt.Sprintf("failed to open confined insights subdirectory %q: %v", subDisplayDir, err))
			return
		}
		defer subRoot.Close()

		subFile, err := subRoot.Open(".")
		if err != nil {
			addErrEntry("", subDisplayDir, fmt.Sprintf("failed to read insights subdirectory %q: %v", subDisplayDir, err))
			return
		}
		subFdInfo, subStatErr := subFile.Stat()
		subEntries, subReadErr := subFile.ReadDir(-1)
		_ = subFile.Close()
		if subStatErr != nil || !os.SameFile(subDirInfo, subFdInfo) {
			addErrEntry("", subDisplayDir, fmt.Sprintf("insights subdirectory %q changed during confined open", subDisplayDir))
			return
		}
		if subReadErr != nil {
			addErrEntry("", subDisplayDir, fmt.Sprintf("failed to read insights subdirectory %q: %v", subDisplayDir, subReadErr))
			return
		}
		sort.Slice(subEntries, func(i, j int) bool {
			return subEntries[i].Name() < subEntries[j].Name()
		})

		for _, subEntry := range subEntries {
			name := subEntry.Name()
			displayRel := path.Join(subDisplayDir, name)
			if hasControlOrFormatChar(name) {
				addErrEntry("", displayRel, fmt.Sprintf("refusing insights entry %q: contains invalid UTF-8 or control or format characters", displayRel))
				continue
			}
			info, err := subRoot.Lstat(name)
			if err != nil {
				addErrEntry("", displayRel, fmt.Sprintf("failed to inspect insights entry %q: %v", displayRel, err))
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 {
				addErrEntry("", displayRel, fmt.Sprintf("refusing symlinked insights entry %q", displayRel))
				continue
			}
			if info.IsDir() {
				if strings.HasSuffix(name, ".yaml") {
					addErrEntry("", displayRel, fmt.Sprintf("insight path %q is not a regular file", displayRel))
				}
				continue
			}
			if !info.Mode().IsRegular() {
				addErrEntry("", displayRel, fmt.Sprintf("insight path %q is not a regular file", displayRel))
				continue
			}
			if !strings.HasSuffix(name, ".yaml") {
				continue
			}
			scanInsightFile(subRoot, name, name, displayRel, info)
		}
	}

	for _, entry := range rootEntries {
		name := entry.Name()
		displayRel := path.Join(".pollard/insights", name)
		if hasControlOrFormatChar(name) {
			addErrEntry("", displayRel, fmt.Sprintf("refusing insights entry %q: contains invalid UTF-8 or control or format characters", displayRel))
			continue
		}
		info, err := insightsRoot.Lstat(name)
		if err != nil {
			addErrEntry("", displayRel, fmt.Sprintf("failed to inspect insights entry %q: %v", displayRel, err))
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			addErrEntry("", displayRel, fmt.Sprintf("refusing symlinked insights entry %q", displayRel))
			continue
		}
		if info.IsDir() {
			if strings.HasSuffix(name, ".yaml") {
				addErrEntry("", displayRel, fmt.Sprintf("insight path %q is not a regular file", displayRel))
				continue
			}
			scanCategoryDir(name, info)
			continue
		}
		if !info.Mode().IsRegular() {
			addErrEntry("", displayRel, fmt.Sprintf("insight path %q is not a regular file", displayRel))
			continue
		}
		if !strings.HasSuffix(name, ".yaml") {
			continue
		}
		scanInsightFile(insightsRoot, name, name, displayRel, info)
	}

	pathsByID := make(map[string][]string, len(loaded))
	for _, cand := range loaded {
		pathsByID[cand.insight.ID] = append(pathsByID[cand.insight.ID], cand.displayRel)
	}
	for id := range pathsByID {
		if len(pathsByID[id]) > 1 {
			sort.Strings(pathsByID[id])
		}
	}

	report := &CompanionStatusReport{
		TotalInsights: len(loaded),
		Entries:       make([]CompanionStatusEntry, 0, len(errEntries)+len(loaded)),
	}
	report.Entries = append(report.Entries, errEntries...)

	for _, cand := range loaded {
		ins := cand.insight
		linked := ins.CompanionRef != nil
		if linked {
			report.LinkedInsights++
		}

		dupPaths := pathsByID[ins.ID]
		if len(dupPaths) > 1 {
			quoted := make([]string, len(dupPaths))
			for i, p := range dupPaths {
				quoted[i] = fmt.Sprintf("%q", p)
			}
			report.Entries = append(report.Entries, CompanionStatusEntry{
				InsightID:   ins.ID,
				InsightPath: cand.displayRel,
				Linked:      linked,
				State:       CompanionStateError,
				StoredRef:   ins.CompanionRef,
				Error: fmt.Sprintf(
					"ambiguous insight ID %q matches multiple files: %s",
					ins.ID, strings.Join(quoted, ", "),
				),
			})
			continue
		}

		if !linked {
			continue
		}

		storedRef := ins.CompanionRef
		if strings.TrimSpace(storedRef.Path) == "" {
			var missing []string
			var mismatches []CompanionFieldMismatch
			missing = append(missing, "path")
			mismatches = append(mismatches, CompanionFieldMismatch{
				Field:  "path",
				Stored: storedRef.Path,
				Loaded: "",
			})
			if strings.TrimSpace(storedRef.RecordID) == "" {
				missing = append(missing, "record_id")
				mismatches = append(mismatches, CompanionFieldMismatch{
					Field:  "record_id",
					Stored: storedRef.RecordID,
					Loaded: "",
				})
			}
			report.Entries = append(report.Entries, CompanionStatusEntry{
				InsightID:   ins.ID,
				InsightPath: cand.displayRel,
				Linked:      true,
				State:       CompanionStateError,
				StoredRef:   storedRef,
				Mismatches:  mismatches,
				Error: sanitizeDisplayString(fmt.Sprintf(
					"insight %q has invalid stored companion_record: empty %s",
					ins.ID, strings.Join(missing, " and "),
				)),
			})
			continue
		}

		loadedRef, err := VerifyCompanionRecord(ins, resolvedRoot, storedRef.Path)
		if err != nil {
			errMsg := err.Error()
			if strings.TrimSpace(storedRef.RecordID) == "" {
				errMsg = "stored companion_record has empty record_id; " + errMsg
			}
			report.Entries = append(report.Entries, CompanionStatusEntry{
				InsightID:   ins.ID,
				InsightPath: cand.displayRel,
				Linked:      true,
				State:       CompanionStateError,
				StoredRef:   storedRef,
				Error:       sanitizeDisplayString(errMsg),
			})
			continue
		}

		mismatches := CompareCompanionRecordRef(storedRef, loadedRef)
		if len(mismatches) > 0 {
			report.Entries = append(report.Entries, CompanionStatusEntry{
				InsightID:     ins.ID,
				InsightPath:   cand.displayRel,
				Linked:        true,
				State:         CompanionStateDrift,
				StoredRef:     storedRef,
				LoadedSummary: loadedRef,
				Mismatches:    mismatches,
			})
			continue
		}

		report.Entries = append(report.Entries, CompanionStatusEntry{
			InsightID:     ins.ID,
			InsightPath:   cand.displayRel,
			Linked:        true,
			State:         CompanionStateOK,
			StoredRef:     storedRef,
			LoadedSummary: loadedRef,
		})
	}

	sort.Slice(report.Entries, func(i, j int) bool {
		if report.Entries[i].InsightPath != report.Entries[j].InsightPath {
			return report.Entries[i].InsightPath < report.Entries[j].InsightPath
		}
		return report.Entries[i].InsightID < report.Entries[j].InsightID
	})

	for _, e := range report.Entries {
		switch e.State {
		case CompanionStateOK:
			report.OKCount++
		case CompanionStateDrift:
			report.DriftCount++
		case CompanionStateError:
			report.ErrorCount++
		}
	}

	return report, nil
}

// ValidateInsightID checks that an insight ID is a safe single-segment
// identifier without invalid UTF-8, path separators, control chars, or Unicode
// format/bidi chars.
func ValidateInsightID(id string) error {
	if !utf8.ValidString(id) {
		return fmt.Errorf("invalid insight ID %q: contains invalid UTF-8", id)
	}
	if !isNonEmptyText(id) {
		return errors.New("insight ID must be non-empty")
	}
	if id == "." || id == ".." {
		return fmt.Errorf("invalid insight ID %q", id)
	}
	for _, r := range id {
		if r == '/' || r == '\\' || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return fmt.Errorf("invalid insight ID %q: contains forbidden path, control, or format characters", id)
		}
	}
	return nil
}

func readConfinedYAMLFile(insightsRoot *os.Root, rel string, lstatInfo os.FileInfo) ([]byte, error) {
	if lstatInfo.Mode().Perm()&0o022 != 0 {
		return nil, fmt.Errorf("refusing to read writable yaml: %q", rel)
	}
	if lstatInfo.Size() > yamlsafe.DefaultMaxBytes {
		return nil, fmt.Errorf("yaml file too large: %d bytes (limit %d)", lstatInfo.Size(), yamlsafe.DefaultMaxBytes)
	}

	f, err := insightsRoot.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	fdInfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(lstatInfo, fdInfo) {
		return nil, fmt.Errorf("insight file %q changed during confined open", rel)
	}
	if !fdInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing to read non-regular yaml: %q", rel)
	}
	if fdInfo.Mode().Perm()&0o022 != 0 {
		return nil, fmt.Errorf("refusing to read writable yaml: %q", rel)
	}
	if fdInfo.Size() > yamlsafe.DefaultMaxBytes {
		return nil, fmt.Errorf("yaml file too large: %d bytes (limit %d)", fdInfo.Size(), yamlsafe.DefaultMaxBytes)
	}

	data, err := io.ReadAll(io.LimitReader(f, yamlsafe.DefaultMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > yamlsafe.DefaultMaxBytes {
		return nil, fmt.Errorf("yaml file too large: %d bytes (limit %d)", len(data), yamlsafe.DefaultMaxBytes)
	}
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("insight file %q: invalid UTF-8 encoding", rel)
	}
	return data, nil
}

func decodeInsightYAMLBytes(data []byte, baseID, displayRel string) (*Insight, error) {
	var insight Insight
	if err := yamlsafe.Decode(data, &insight); err != nil {
		return nil, err
	}
	if insight.ID != "" || insight.Title != "" {
		return &insight, nil
	}

	var comp watchCompetitorFile
	if err := yamlsafe.Decode(data, &comp); err == nil && comp.Competitor != "" {
		out := &Insight{
			ID:           baseID,
			Title:        comp.Competitor + " — competitive watch",
			Category:     CategoryCompetitive,
			CollectedAt:  comp.CollectedAt,
			Sources:      []Source{{URL: comp.ChangelogURL, Type: "product"}},
			CompanionRef: insight.CompanionRef,
		}
		for _, c := range comp.Changes {
			if c.Relevance == "low" {
				continue
			}
			out.Findings = append(out.Findings, Finding{
				Title:     c.Title,
				Relevance: Relevance(c.Relevance),
			})
			if c.Recommendation != nil {
				out.Recommendations = append(out.Recommendations, *c.Recommendation)
			}
		}
		return out, nil
	}

	var trends watchTrendsFile
	if err := yamlsafe.Decode(data, &trends); err == nil && len(trends.Trends) > 0 {
		out := &Insight{
			ID:           baseID,
			Title:        "Trends — " + baseID,
			Category:     CategoryTrends,
			CollectedAt:  trends.CollectedAt,
			CompanionRef: insight.CompanionRef,
		}
		for _, tr := range trends.Trends {
			if tr.Relevance == "low" {
				continue
			}
			out.Findings = append(out.Findings, Finding{
				Title:       tr.Title,
				Relevance:   Relevance(tr.Relevance),
				Description: tr.Signal,
			})
			out.Sources = append(out.Sources, Source{URL: tr.URL, Type: tr.Source})
		}
		return out, nil
	}

	return nil, fmt.Errorf("unrecognized insight format: %q", displayRel)
}

func verifyCompanionRecord(insight *Insight, projectRoot, relPath string) (*loadedCompanionRecord, error) {
	if insight == nil {
		return nil, errors.New("companion link: insight must not be nil")
	}
	if !isNonEmptyText(insight.ID) {
		return nil, errors.New("companion link: insight ID must be non-empty")
	}
	if hasControlOrFormatChar(insight.ID) {
		return nil, fmt.Errorf("companion link: insight ID %q contains control or format characters", insight.ID)
	}

	loaded, err := loadCompanionRecord(projectRoot, relPath)
	if err != nil {
		return nil, err
	}
	if loaded.insightRef != "" && loaded.insightRef != insight.ID {
		return nil, fmt.Errorf(
			"companion record %q declares insight_ref %q, which does not match insight ID %q",
			loaded.ref.RecordID, loaded.insightRef, insight.ID,
		)
	}
	return loaded, nil
}

func loadCompanionRecord(projectRoot, relPath string) (*loadedCompanionRecord, error) {
	cleanRel, err := normalizeCompanionRelPath(relPath)
	if err != nil {
		return nil, err
	}

	data, err := readConfinedCompanionFile(projectRoot, cleanRel)
	if err != nil {
		return nil, err
	}

	return parseCompanionRecordSummary(data, cleanRel)
}

func normalizeCompanionRelPath(relPath string) (string, error) {
	if !isNonEmptyText(relPath) {
		return "", errors.New("companion path: must be a non-empty relative path")
	}
	if hasControlOrFormatChar(relPath) {
		return "", fmt.Errorf("companion path %q: contains invalid UTF-8 or control or format characters", relPath)
	}
	if companionExternalURIRe.MatchString(relPath) {
		return "", fmt.Errorf("companion path %q: external URI is not allowed", relPath)
	}
	if strings.Contains(relPath, `\`) {
		return "", fmt.Errorf("companion path %q: backslash is not allowed", relPath)
	}
	if filepath.VolumeName(relPath) != "" || filepath.IsAbs(relPath) || strings.HasPrefix(relPath, "/") {
		return "", fmt.Errorf("companion path %q: absolute path is not allowed", relPath)
	}
	if strings.HasSuffix(relPath, "/") {
		return "", fmt.Errorf("companion path %q: must reference a regular file, not a directory", relPath)
	}

	for _, seg := range strings.Split(relPath, "/") {
		if seg == ".." {
			return "", fmt.Errorf("companion path %q: parent directory traversal '..' is not allowed", relPath)
		}
	}

	cleaned := path.Clean(relPath)
	if cleaned == "." || cleaned == "" || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("companion path %q: invalid relative file path", relPath)
	}
	return cleaned, nil
}

func resolveConfinedRoot(projectRoot string) (string, error) {
	if !isNonEmptyText(projectRoot) {
		return "", errors.New("companion root: projectRoot must be non-empty")
	}
	if hasControlOrFormatChar(projectRoot) {
		return "", errors.New("companion root: projectRoot contains control or format characters")
	}

	absRoot, err := filepath.Abs(projectRoot)
	if err != nil {
		return "", fmt.Errorf("companion root: cannot resolve absolute path: %w", err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("companion root: cannot resolve projectRoot: %w", err)
	}
	if hasControlOrFormatChar(resolvedRoot) {
		return "", errors.New("companion root: resolved projectRoot contains control or format characters")
	}
	rootInfo, err := os.Stat(resolvedRoot)
	if err != nil {
		return "", fmt.Errorf("companion root: cannot stat projectRoot: %w", err)
	}
	if !rootInfo.IsDir() {
		return "", errors.New("companion root: projectRoot must be a directory")
	}
	return resolvedRoot, nil
}

func readConfinedCompanionFile(projectRoot, cleanRel string) ([]byte, error) {
	resolvedRoot, err := resolveConfinedRoot(projectRoot)
	if err != nil {
		return nil, err
	}

	root, err := os.OpenRoot(resolvedRoot)
	if err != nil {
		return nil, fmt.Errorf("companion root: cannot open confined root: %w", err)
	}
	defer root.Close()

	// Stat through os.Root first to reject escaping symlinks, directories, FIFOs,
	// and oversized files before opening.
	info, err := root.Stat(cleanRel)
	if err != nil {
		return nil, fmt.Errorf("companion path %q: %w", cleanRel, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("companion path %q: must be a regular file", cleanRel)
	}
	if info.Size() > MaxCompanionRecordBytes {
		return nil, fmt.Errorf(
			"companion path %q: file size %d bytes exceeds maximum %d bytes",
			cleanRel, info.Size(), MaxCompanionRecordBytes,
		)
	}

	f, err := root.Open(cleanRel)
	if err != nil {
		return nil, fmt.Errorf("companion path %q: %w", cleanRel, err)
	}
	defer f.Close()

	fdInfo, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("companion path %q: cannot stat open file: %w", cleanRel, err)
	}
	if !fdInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("companion path %q: must be a regular file", cleanRel)
	}
	if fdInfo.Size() > MaxCompanionRecordBytes {
		return nil, fmt.Errorf(
			"companion path %q: file size %d bytes exceeds maximum %d bytes",
			cleanRel, fdInfo.Size(), MaxCompanionRecordBytes,
		)
	}

	data, err := io.ReadAll(io.LimitReader(f, MaxCompanionRecordBytes+1))
	if err != nil {
		return nil, fmt.Errorf("companion path %q: read failed: %w", cleanRel, err)
	}
	if int64(len(data)) > MaxCompanionRecordBytes {
		return nil, fmt.Errorf(
			"companion path %q: file size exceeds maximum %d bytes",
			cleanRel, MaxCompanionRecordBytes,
		)
	}
	return data, nil
}

func parseCompanionRecordSummary(data []byte, cleanRel string) (*loadedCompanionRecord, error) {
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("companion record %q: invalid UTF-8 encoding", cleanRel)
	}
	if err := validateStrictJSONObject(data); err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil {
		return nil, fmt.Errorf("companion record %q: malformed JSON object: %w", cleanRel, err)
	}
	if top == nil {
		return nil, fmt.Errorf("companion record %q: top-level JSON value must be an object", cleanRel)
	}

	schemaVersion, err := decodeRequiredJSONString(top, "schema_version")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if hasControlOrFormatChar(schemaVersion) {
		return nil, fmt.Errorf("companion record %q: schema_version contains control or format characters", cleanRel)
	}
	if _, ok := companionSupportedSchemas[schemaVersion]; !ok {
		return nil, fmt.Errorf(
			"companion record %q: unsupported schema_version %q (expected %q or %q)",
			cleanRel, schemaVersion, CompanionSchemaV01, CompanionSchemaV02,
		)
	}

	recordID, err := decodeRequiredJSONString(top, "id")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if hasControlOrFormatChar(recordID) {
		return nil, fmt.Errorf("companion record %q: id contains control or format characters", cleanRel)
	}
	if !companionIDRe.MatchString(recordID) {
		return nil, fmt.Errorf("companion record %q: invalid id %q", cleanRel, recordID)
	}

	visibility, err := decodeRequiredJSONString(top, "visibility")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if hasControlOrFormatChar(visibility) {
		return nil, fmt.Errorf("companion record %q: visibility contains control or format characters", cleanRel)
	}
	if _, ok := companionAllowedVisibility[visibility]; !ok {
		return nil, fmt.Errorf(
			"companion record %q: invalid visibility %q (expected private, internal, or public)",
			cleanRel, visibility,
		)
	}

	asOfRaw, err := decodeRequiredJSONString(top, "as_of")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	asOf, err := parseStrictUTC(asOfRaw, "as_of")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}

	insightRef, err := decodeOptionalNullableString(top, "insight_ref")
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}

	rawDecision, ok := top["decision"]
	if !ok {
		return nil, fmt.Errorf("companion record %q: decision: required field is missing", cleanRel)
	}
	decisionStatus, decisionTime, decisionRecorded, err := parseDecisionField(rawDecision)
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if decisionRecorded && decisionTime.After(asOf) {
		return nil, fmt.Errorf("companion record %q: decision.decided_at cannot postdate as_of", cleanRel)
	}

	rawAdoption, ok := top["adoption"]
	if !ok {
		return nil, fmt.Errorf("companion record %q: adoption: required field is missing", cleanRel)
	}
	adoptionStatus, adoptionTime, hasAdoptionTime, err := parseReceiptStateField(
		rawAdoption, "adoption", companionAllowedAdoptionStatuses,
	)
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if hasAdoptionTime && adoptionTime.After(asOf) {
		return nil, fmt.Errorf("companion record %q: adoption.observed_at cannot postdate as_of", cleanRel)
	}

	rawOutcome, ok := top["outcome"]
	if !ok {
		return nil, fmt.Errorf("companion record %q: outcome: required field is missing", cleanRel)
	}
	outcomeStatus, outcomeTime, hasOutcomeTime, err := parseReceiptStateField(
		rawOutcome, "outcome", companionAllowedOutcomeStatuses,
	)
	if err != nil {
		return nil, fmt.Errorf("companion record %q: %w", cleanRel, err)
	}
	if hasOutcomeTime && outcomeTime.After(asOf) {
		return nil, fmt.Errorf("companion record %q: outcome.observed_at cannot postdate as_of", cleanRel)
	}

	if adoptionStatus == CompanionStatusUnknown && outcomeStatus != CompanionStatusUnknown {
		return nil, fmt.Errorf(
			"companion record %q: outcome cannot leave %q while adoption is %q",
			cleanRel, CompanionStatusUnknown, CompanionStatusUnknown,
		)
	}
	if adoptionStatus == "rejected" && outcomeStatus == "helped" {
		return nil, fmt.Errorf(
			"companion record %q: outcome cannot claim \"helped\" when adoption status is \"rejected\"",
			cleanRel,
		)
	}
	if hasAdoptionTime && hasOutcomeTime && outcomeTime.Before(adoptionTime) {
		return nil, fmt.Errorf(
			"companion record %q: outcome.observed_at cannot predate adoption.observed_at",
			cleanRel,
		)
	}

	return &loadedCompanionRecord{
		ref: &CompanionRecordRef{
			RecordID:         recordID,
			SchemaVersion:    schemaVersion,
			AsOf:             asOfRaw,
			Path:             cleanRel,
			Visibility:       visibility,
			DecisionStatus:   decisionStatus,
			DecisionRecorded: decisionRecorded,
			AdoptionStatus:   adoptionStatus,
			OutcomeStatus:    outcomeStatus,
		},
		insightRef: insightRef,
	}, nil
}

func parseDecisionField(raw json.RawMessage) (string, time.Time, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "", time.Time{}, false, errors.New("decision: required field is missing")
	}
	if bytes.Equal(trimmed, []byte("null")) {
		return CompanionDecisionPending, time.Time{}, false, nil
	}
	if trimmed[0] != '{' {
		return "", time.Time{}, false, errors.New("decision: must be null or a decision receipt object")
	}

	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return "", time.Time{}, false, errors.New("decision: must be null or a valid JSON object")
	}

	if _, err := decodeRequiredNonEmptyText(obj, "decision.receipt_id", "receipt_id"); err != nil {
		return "", time.Time{}, false, err
	}
	status, err := decodeRequiredNonEmptyText(obj, "decision.status", "status")
	if err != nil {
		return "", time.Time{}, false, err
	}
	if _, err := decodeRequiredNonEmptyText(obj, "decision.authority", "authority"); err != nil {
		return "", time.Time{}, false, err
	}
	decidedAtRaw, err := decodeRequiredNonEmptyText(obj, "decision.decided_at", "decided_at")
	if err != nil {
		return "", time.Time{}, false, err
	}
	decidedAt, err := parseStrictUTC(decidedAtRaw, "decision.decided_at")
	if err != nil {
		return "", time.Time{}, false, err
	}

	return strings.TrimSpace(status), decidedAt, true, nil
}

func parseReceiptStateField(
	raw json.RawMessage,
	fieldName string,
	allowedStatuses map[string]struct{},
) (string, time.Time, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "", time.Time{}, false, fmt.Errorf("%s: required field is missing", fieldName)
	}

	switch trimmed[0] {
	case '"':
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return "", time.Time{}, false, fmt.Errorf("%s: invalid JSON string: %w", fieldName, err)
		}
		if hasControlOrFormatChar(s) {
			return "", time.Time{}, false, fmt.Errorf("%s: control or format characters are not allowed", fieldName)
		}
		if s == CompanionStatusUnknown {
			return CompanionStatusUnknown, time.Time{}, false, nil
		}
		return "", time.Time{}, false, fmt.Errorf(
			"%s: must be %q or a structured receipt object (bare string %q rejected)",
			fieldName, CompanionStatusUnknown, s,
		)

	case '{':
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
			return "", time.Time{}, false, fmt.Errorf("%s: invalid receipt object", fieldName)
		}
		status, err := decodeRequiredNonEmptyText(obj, fieldName+".status", "status")
		if err != nil {
			return "", time.Time{}, false, err
		}
		if _, ok := allowedStatuses[status]; !ok {
			return "", time.Time{}, false, fmt.Errorf("%s.status: unsupported status %q", fieldName, status)
		}
		if _, err := decodeRequiredNonEmptyText(obj, fieldName+".receipt_id", "receipt_id"); err != nil {
			return "", time.Time{}, false, err
		}
		obsRaw, err := decodeRequiredNonEmptyText(obj, fieldName+".observed_at", "observed_at")
		if err != nil {
			return "", time.Time{}, false, err
		}
		obsAt, err := parseStrictUTC(obsRaw, fieldName+".observed_at")
		if err != nil {
			return "", time.Time{}, false, err
		}
		if _, err := decodeRequiredNonEmptyText(obj, fieldName+".evidence_ref", "evidence_ref"); err != nil {
			return "", time.Time{}, false, err
		}
		return status, obsAt, true, nil

	default:
		return "", time.Time{}, false, fmt.Errorf(
			"%s: must be %q or a structured receipt object",
			fieldName, CompanionStatusUnknown,
		)
	}
}

func validateStrictJSONObject(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()

	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("malformed JSON: %w", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return errors.New("top-level JSON value must be an object")
	}

	if err := validateJSONObjectBody(dec, 1); err != nil {
		return err
	}

	if _, err := dec.Token(); err != io.EOF {
		if err == nil {
			return errors.New("malformed JSON: unexpected trailing data")
		}
		return fmt.Errorf("malformed JSON: %w", err)
	}
	return nil
}

func validateJSONObjectBody(dec *json.Decoder, depth int) error {
	if depth > maxCompanionJSONDepth {
		return fmt.Errorf("malformed JSON: nesting depth exceeds %d", maxCompanionJSONDepth)
	}
	seen := make(map[string]struct{})
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return fmt.Errorf("malformed JSON: %w", err)
		}
		key, ok := keyTok.(string)
		if !ok {
			return errors.New("malformed JSON: object key must be a string")
		}
		if _, dup := seen[key]; dup {
			return fmt.Errorf("malformed JSON: duplicate object key %q", key)
		}
		seen[key] = struct{}{}

		if err := validateJSONValue(dec, depth+1); err != nil {
			return err
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("malformed JSON: %w", err)
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return errors.New("malformed JSON: expected closing '}'")
	}
	return nil
}

func validateJSONValue(dec *json.Decoder, depth int) error {
	if depth > maxCompanionJSONDepth {
		return fmt.Errorf("malformed JSON: nesting depth exceeds %d", maxCompanionJSONDepth)
	}
	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("malformed JSON: %w", err)
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		return validateJSONObjectBody(dec, depth)
	case '[':
		for dec.More() {
			if err := validateJSONValue(dec, depth+1); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil {
			return fmt.Errorf("malformed JSON: %w", err)
		}
		if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
			return errors.New("malformed JSON: expected closing ']'")
		}
		return nil
	default:
		return fmt.Errorf("malformed JSON: unexpected delimiter %q", delim)
	}
}

func decodeRequiredJSONString(obj map[string]json.RawMessage, key string) (string, error) {
	raw, ok := obj[key]
	if !ok {
		return "", fmt.Errorf("%s: required field is missing", key)
	}
	return decodeStrictJSONString(raw, key)
}

func decodeRequiredNonEmptyText(obj map[string]json.RawMessage, label, key string) (string, error) {
	raw, ok := obj[key]
	if !ok {
		return "", fmt.Errorf("%s: required non-empty string is missing", label)
	}
	s, err := decodeStrictJSONString(raw, label)
	if err != nil {
		return "", err
	}
	if hasControlOrFormatChar(s) {
		return "", fmt.Errorf("%s: control or format characters are not allowed", label)
	}
	if !isNonEmptyText(s) {
		return "", fmt.Errorf("%s: required non-empty string", label)
	}
	return s, nil
}

func decodeOptionalNullableString(obj map[string]json.RawMessage, key string) (string, error) {
	raw, ok := obj[key]
	if !ok {
		return "", nil
	}
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return "", nil
	}
	s, err := decodeStrictJSONString(trimmed, key)
	if err != nil {
		return "", err
	}
	if hasControlOrFormatChar(s) {
		return "", fmt.Errorf("%s: control or format characters are not allowed", key)
	}
	if !isNonEmptyText(s) {
		return "", fmt.Errorf("%s: must be null or a non-empty string", key)
	}
	return s, nil
}

func decodeStrictJSONString(raw json.RawMessage, label string) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", fmt.Errorf("%s: must be a string", label)
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", fmt.Errorf("%s: invalid JSON string: %w", label, err)
	}
	return s, nil
}

func parseStrictUTC(value, label string) (time.Time, error) {
	if !companionRFC3339UTCRe.MatchString(value) {
		return time.Time{}, fmt.Errorf("%s: must be a strict RFC 3339 UTC timestamp", label)
	}
	ts, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return time.Time{}, fmt.Errorf("%s: invalid RFC 3339 UTC timestamp: %w", label, err)
	}
	utc := ts.UTC()
	if utc.Year() <= 0 {
		return time.Time{}, fmt.Errorf("%s: timestamp year must be >= 0001 (got %04d)", label, utc.Year())
	}
	return utc, nil
}

func isNonEmptyText(s string) bool {
	for _, r := range s {
		if !unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r) {
			return true
		}
	}
	return false
}

func hasControlOrFormatChar(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return true
		}
	}
	return false
}

func sanitizeDisplayString(s string) string {
	if !hasControlOrFormatChar(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			fmt.Fprintf(&b, "\\x%02x", s[i])
			i++
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			if r <= 0xFFFF {
				fmt.Fprintf(&b, "\\u%04x", r)
			} else {
				fmt.Fprintf(&b, "\\U%08x", r)
			}
			i += size
			continue
		}
		b.WriteRune(r)
		i += size
	}
	return b.String()
}
