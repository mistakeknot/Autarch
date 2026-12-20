package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/mistakeknot/autarch/internal/pollard/insights"
)

type companionCheckOutput struct {
	OK                 bool                              `json:"ok"`
	InsightID          string                            `json:"insight_id"`
	HasDecisionReceipt bool                              `json:"has_decision_receipt"`
	CompanionRecord    *insights.CompanionRecordRef      `json:"companion_record,omitempty"`
	StoredRecord       *insights.CompanionRecordRef      `json:"stored_companion_record,omitempty"`
	Mismatches         []insights.CompanionFieldMismatch `json:"mismatches,omitempty"`
	Error              string                            `json:"error,omitempty"`
}

type companionStatusOutput struct {
	OK             bool                            `json:"ok"`
	TotalInsights  int                             `json:"total_insights"`
	LinkedInsights int                             `json:"linked_insights"`
	OKCount        int                             `json:"ok_count"`
	DriftCount     int                             `json:"drift_count"`
	ErrorCount     int                             `json:"error_count"`
	Entries        []insights.CompanionStatusEntry `json:"entries"`
	Error          string                          `json:"error,omitempty"`
}

func companionCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "companion",
		Short: "Inspect read-only pollard/0.1 and pollard/0.2 companion summaries",
		Long: `Perform offline, read-only summary and receipt-order checks on external
pollard/0.1 or pollard/0.2 JSON companion records associated with Pollard
insights. Both the insight YAML and the companion JSON file are strictly
read-only.

Scope note: this command checks path confinement, companion summary metadata,
as_of and receipt-order invariants, insight_ref, and stored-pointer consistency.
It does NOT replace full evidence, source-hash, pointer, or claim validation by
interflux's scripts/pollard_validate.py.`,
	}
	cmd.AddCommand(companionCheckCmd())
	cmd.AddCommand(companionStatusCmd())
	return cmd
}

func companionCheckCmd() *cobra.Command {
	var (
		projectRoot string
		asJSON      bool
	)

	cmd := &cobra.Command{
		Use:   "check <insight-id> [record.json]",
		Short: "Read-only companion summary and receipt-order check (not full claim validation)",
		Long: `Perform an offline, strictly read-only companion summary and receipt-order check
for an external pollard/0.1 or pollard/0.2 JSON companion record strictly
confined inside the project root against an Autarch Pollard insight.

If [record.json] is omitted, the insight's stored companion_record pointer is
re-verified against disk and every stored summary field (normalized path,
schema_version, record_id, as_of, visibility, decision_status,
decision_recorded, adoption_status, outcome_status) must match the freshly
loaded record.

If [record.json] is supplied on an already-linked insight, the loaded record is
checked for pointer conflicts (empty stored record_id, record_id mismatch, or
normalized path mismatch) and fails closed on conflict.

Scope note: this command checks companion summary metadata and receipt ordering
only. It does NOT replace full evidence, source-hash, line-pointer, or claim
validation performed by interflux's scripts/pollard_validate.py.`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			cmd.SilenceUsage = true

			out := cmd.OutOrStdout()
			insightID := args[0]

			emitFailure := func(report companionCheckOutput, err error) error {
				safeErr := sanitizeTerminalError(err)
				if asJSON {
					report.OK = false
					if report.InsightID == "" {
						report.InsightID = insightID
					}
					report.Error = safeErr.Error()
					_ = writeCompanionJSON(out, report)
				}
				return safeErr
			}

			if err := insights.ValidateInsightID(insightID); err != nil {
				return emitFailure(companionCheckOutput{InsightID: insightID}, err)
			}

			root := projectRoot
			if strings.TrimSpace(root) == "" {
				cwd, err := os.Getwd()
				if err != nil {
					return emitFailure(companionCheckOutput{InsightID: insightID}, err)
				}
				root = cwd
			}

			insight, _, err := insights.LoadInsightConfined(root, insightID)
			if err != nil {
				return emitFailure(companionCheckOutput{InsightID: insightID}, err)
			}

			storedRef := insight.CompanionRef
			explicitPath := len(args) == 2

			var relPath string
			if explicitPath {
				relPath = args[1]
			} else {
				if storedRef == nil {
					return emitFailure(
						companionCheckOutput{InsightID: insight.ID},
						fmt.Errorf("insight %q has no linked companion_record; pass a relative <record.json> path", insightID),
					)
				}
				if strings.TrimSpace(storedRef.Path) == "" {
					var missing []string
					var mismatches []insights.CompanionFieldMismatch
					missing = append(missing, "path")
					mismatches = append(mismatches, insights.CompanionFieldMismatch{
						Field:  "path",
						Stored: storedRef.Path,
						Loaded: "",
					})
					if strings.TrimSpace(storedRef.RecordID) == "" {
						missing = append(missing, "record_id")
						mismatches = append(mismatches, insights.CompanionFieldMismatch{
							Field:  "record_id",
							Stored: storedRef.RecordID,
							Loaded: "",
						})
					}
					return emitFailure(
						companionCheckOutput{
							InsightID:    insight.ID,
							StoredRecord: storedRef,
							Mismatches:   mismatches,
						},
						fmt.Errorf(
							"insight %q has invalid stored companion_record: empty %s",
							insightID, strings.Join(missing, " and "),
						),
					)
				}
				relPath = storedRef.Path
			}

			loadedRef, err := insights.VerifyCompanionRecord(insight, root, relPath)
			if err != nil {
				if storedRef != nil && strings.TrimSpace(storedRef.RecordID) == "" {
					err = fmt.Errorf("stored companion_record has empty record_id; %w", err)
				}
				return emitFailure(
					companionCheckOutput{
						InsightID:    insight.ID,
						StoredRecord: storedRef,
					},
					err,
				)
			}

			if !explicitPath && storedRef != nil {
				mismatches := insights.CompareCompanionRecordRef(storedRef, loadedRef)
				if len(mismatches) > 0 {
					msg := formatStoredDriftError(insight.ID, storedRef, mismatches)
					return emitFailure(
						companionCheckOutput{
							InsightID:          insight.ID,
							HasDecisionReceipt: loadedRef.DecisionRecorded,
							CompanionRecord:    loadedRef,
							StoredRecord:       storedRef,
							Mismatches:         mismatches,
						},
						errors.New(msg),
					)
				}
			}

			if explicitPath && storedRef != nil {
				conflicts := insights.CheckExplicitCompanionConflict(storedRef, loadedRef)
				if len(conflicts) > 0 {
					msg := formatExplicitConflictError(insight.ID, loadedRef.Path, storedRef, conflicts)
					return emitFailure(
						companionCheckOutput{
							InsightID:          insight.ID,
							HasDecisionReceipt: loadedRef.DecisionRecorded,
							CompanionRecord:    loadedRef,
							StoredRecord:       storedRef,
							Mismatches:         conflicts,
						},
						errors.New(msg),
					)
				}
			}

			if asJSON {
				return writeCompanionJSON(out, companionCheckOutput{
					OK:                 true,
					InsightID:          insight.ID,
					HasDecisionReceipt: loadedRef.DecisionRecorded,
					CompanionRecord:    loadedRef,
				})
			}

			fmt.Fprintf(out, "Insight:    %s\n", formatSafeTextValue(insight.ID))
			fmt.Fprintf(out, "Record:     %s (%s)\n", formatSafeTextValue(loadedRef.RecordID), formatSafeTextValue(loadedRef.SchemaVersion))
			fmt.Fprintf(out, "As Of:      %s\n", formatSafeTextValue(loadedRef.AsOf))
			fmt.Fprintf(out, "Path:       %s\n", formatSafeTextValue(loadedRef.Path))
			fmt.Fprintf(out, "Visibility: %s\n", formatSafeTextValue(loadedRef.Visibility))
			if loadedRef.DecisionRecorded {
				fmt.Fprintf(out, "Decision:   %s (receipt recorded)\n", formatSafeTextValue(loadedRef.DecisionStatus))
			} else {
				fmt.Fprintf(out, "Decision:   %s (no receipt)\n", formatSafeTextValue(loadedRef.DecisionStatus))
			}
			fmt.Fprintf(out, "Adoption:   %s\n", formatSafeTextValue(loadedRef.AdoptionStatus))
			fmt.Fprintf(out, "Outcome:    %s\n", formatSafeTextValue(loadedRef.OutcomeStatus))
			return nil
		},
	}

	cmd.Flags().StringVar(&projectRoot, "project", "", "Project root directory (default: current working directory)")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Output verified companion summary as JSON")
	return cmd
}

func companionStatusCmd() *cobra.Command {
	var (
		projectRoot string
		asJSON      bool
		strict      bool
	)

	cmd := &cobra.Command{
		Use:   "status",
		Short: "Read-only summary of linked pollard/0.1 and pollard/0.2 companion records (not full claim validation)",
		Long: `Scan .pollard/insights/ (root and immediate category subdirectories) strictly
confined inside the project root and report a read-only summary of all linked
pollard/0.1 and pollard/0.2 companion records, stored-pointer drift, and any
malformed or hostile insight entries. Neither insight YAML files nor companion
JSON files are ever modified.

Exit code behavior:
  - Default (--strict=false): renders the full summary table or JSON report and
    exits 0 even when drift or per-entry errors exist, so dashboards and
    operators can inspect every row. Fatal project/directory confinement errors
    still exit non-zero.
  - With --strict: prints the full report and exits non-zero (1) whenever
    drift_count > 0 or error_count > 0 (for CI gates).

Scope note: this is a read-only summary and receipt-order status check only.
It does NOT replace full evidence, source-hash, line-pointer, or claim
validation performed by interflux's scripts/pollard_validate.py.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmd.SilenceUsage = true

			out := cmd.OutOrStdout()
			root := projectRoot
			if strings.TrimSpace(root) == "" {
				cwd, err := os.Getwd()
				if err != nil {
					safeErr := sanitizeTerminalError(err)
					if asJSON {
						_ = writeCompanionJSON(out, companionStatusOutput{
							OK:      false,
							Entries: []insights.CompanionStatusEntry{},
							Error:   safeErr.Error(),
						})
					}
					return safeErr
				}
				root = cwd
			}

			report, err := insights.ScanCompanionStatuses(root)
			if err != nil {
				safeErr := sanitizeTerminalError(err)
				if asJSON {
					_ = writeCompanionJSON(out, companionStatusOutput{
						OK:      false,
						Entries: []insights.CompanionStatusEntry{},
						Error:   safeErr.Error(),
					})
				}
				return safeErr
			}

			entries := make([]insights.CompanionStatusEntry, len(report.Entries))
			for i, e := range report.Entries {
				if e.Error != "" {
					e.Error = escapeTerminalControlAndFormat(e.Error)
				}
				entries[i] = e
			}

			allClean := report.DriftCount == 0 && report.ErrorCount == 0
			if asJSON {
				if err := writeCompanionJSON(out, companionStatusOutput{
					OK:             allClean,
					TotalInsights:  report.TotalInsights,
					LinkedInsights: report.LinkedInsights,
					OKCount:        report.OKCount,
					DriftCount:     report.DriftCount,
					ErrorCount:     report.ErrorCount,
					Entries:        entries,
				}); err != nil {
					return sanitizeTerminalError(err)
				}
			} else {
				if err := renderCompanionStatusText(out, report, entries); err != nil {
					return sanitizeTerminalError(err)
				}
			}

			if strict && !allClean {
				return fmt.Errorf(
					"companion status strict check failed: %d drift, %d error",
					report.DriftCount, report.ErrorCount,
				)
			}
			return nil
		},
	}

	cmd.Flags().StringVar(&projectRoot, "project", "", "Project root directory (default: current working directory)")
	cmd.Flags().BoolVar(&asJSON, "json", false, "Output companion status summary as JSON")
	cmd.Flags().BoolVar(&strict, "strict", false, "Exit non-zero when any drift or error entries are present")
	return cmd
}

func renderCompanionStatusText(out io.Writer, report *insights.CompanionStatusReport, entries []insights.CompanionStatusEntry) error {
	if _, err := fmt.Fprintf(
		out,
		"Companion Records: %d linked (%d ok, %d drift, %d error) out of %d insights\n",
		report.LinkedInsights,
		report.OKCount,
		report.DriftCount,
		report.ErrorCount,
		report.TotalInsights,
	); err != nil {
		return err
	}
	if len(entries) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(out); err != nil {
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	for _, entry := range entries {
		badge := companionStateBadge(entry.State)
		idCol := entry.InsightID
		if idCol == "" {
			idCol = entry.InsightPath
		}
		idCol = formatSafeTextValue(idCol)

		ref := entry.LoadedSummary
		if ref == nil {
			ref = entry.StoredRef
		}

		recordID := "-"
		decisionCol := "decision=-"
		adoptionCol := "adoption=-"
		outcomeCol := "outcome=-"
		if ref != nil {
			if strings.TrimSpace(ref.RecordID) != "" {
				recordID = formatSafeTextValue(ref.RecordID)
			}
			if strings.TrimSpace(ref.DecisionStatus) != "" {
				if ref.DecisionRecorded {
					decisionCol = fmt.Sprintf("decision=%s(receipt)", formatSafeTextValue(ref.DecisionStatus))
				} else {
					decisionCol = fmt.Sprintf("decision=%s(no-receipt)", formatSafeTextValue(ref.DecisionStatus))
				}
			}
			if strings.TrimSpace(ref.AdoptionStatus) != "" {
				adoptionCol = fmt.Sprintf("adoption=%s", formatSafeTextValue(ref.AdoptionStatus))
			}
			if strings.TrimSpace(ref.OutcomeStatus) != "" {
				outcomeCol = fmt.Sprintf("outcome=%s", formatSafeTextValue(ref.OutcomeStatus))
			}
		}

		detailCol := formatCompanionEntryDetail(entry)
		if detailCol != "" {
			if _, err := fmt.Fprintf(
				tw,
				"%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
				badge, idCol, recordID, decisionCol, adoptionCol, outcomeCol, detailCol,
			); err != nil {
				return err
			}
		} else {
			if _, err := fmt.Fprintf(
				tw,
				"%s\t%s\t%s\t%s\t%s\t%s\n",
				badge, idCol, recordID, decisionCol, adoptionCol, outcomeCol,
			); err != nil {
				return err
			}
		}
	}
	return tw.Flush()
}

func companionStateBadge(state insights.CompanionStatusState) string {
	switch state {
	case insights.CompanionStateOK:
		return "[OK]"
	case insights.CompanionStateDrift:
		return "[DRIFT]"
	default:
		return "[ERROR]"
	}
}

func formatCompanionEntryDetail(entry insights.CompanionStatusEntry) string {
	switch entry.State {
	case insights.CompanionStateDrift:
		fields := make([]string, len(entry.Mismatches))
		for i, m := range entry.Mismatches {
			fields[i] = formatSafeTextValue(m.Field)
		}
		if len(fields) == 0 {
			return "drift"
		}
		return "drift: " + strings.Join(fields, ", ")
	case insights.CompanionStateError:
		return "error: " + escapeTerminalControlAndFormat(entry.Error)
	default:
		return ""
	}
}

// printRootCompanionSummary prints a compact 2-3 line Companion Records block
// inside root `pollard` status output only when .pollard/insights/ exists and
// at least one linked companion record or scan error is present.
func printRootCompanionSummary(out io.Writer, projectRoot string) {
	insightsPath := filepath.Join(projectRoot, ".pollard", "insights")
	if _, err := os.Lstat(insightsPath); err != nil && os.IsNotExist(err) {
		return
	}

	report, err := insights.ScanCompanionStatuses(projectRoot)
	if err != nil {
		fmt.Fprintln(out, "Companion Records:")
		fmt.Fprintf(out, "  • [ERROR] %s\n", escapeTerminalControlAndFormat(err.Error()))
		fmt.Fprintln(out, "  • Run 'pollard companion status' for details")
		fmt.Fprintln(out)
		return
	}
	if report.LinkedInsights == 0 && report.ErrorCount == 0 {
		return
	}

	fmt.Fprintf(
		out,
		"Companion Records: %d linked (%d ok, %d drift, %d error) out of %d insights\n",
		report.LinkedInsights,
		report.OKCount,
		report.DriftCount,
		report.ErrorCount,
		report.TotalInsights,
	)
	if report.DriftCount > 0 || report.ErrorCount > 0 {
		var warnings []string
		if report.DriftCount > 0 {
			warnings = append(warnings, fmt.Sprintf("[DRIFT] %d drifted", report.DriftCount))
		}
		if report.ErrorCount > 0 {
			warnings = append(warnings, fmt.Sprintf("[ERROR] %d error", report.ErrorCount))
		}
		fmt.Fprintf(out, "  • WARNING: %s\n", strings.Join(warnings, ", "))
		fmt.Fprintln(out, "  • Run 'pollard companion status' for details")
	} else {
		fmt.Fprintln(out, "  • Run 'pollard companion status' to inspect companion summaries")
	}
	fmt.Fprintln(out)
}

func writeCompanionJSON(w io.Writer, report any) error {
	raw, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	escaped := escapeJSONControlAndFormat(raw)
	escaped = append(escaped, '\n')
	_, err = w.Write(escaped)
	return err
}

// escapeJSONControlAndFormat rewrites any raw Unicode Cc (control), Cf
// (format/bidi), or invalid UTF-8 byte inside JSON string literals as \uXXXX
// (or a UTF-16 surrogate pair for non-BMP runes, or \ufffd for invalid UTF-8
// bytes) so terminal-unsafe bytes never appear raw in JSON output while
// remaining valid RFC 8259 JSON.
func escapeJSONControlAndFormat(data []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(data))
	inString := false
	escaped := false
	for i := 0; i < len(data); {
		r, size := utf8.DecodeRune(data[i:])
		if r == utf8.RuneError && size == 1 {
			if inString {
				escaped = false
				out.WriteString("\\ufffd")
			} else {
				out.WriteRune(utf8.RuneError)
			}
			i++
			continue
		}
		if !inString {
			if r == '"' {
				inString = true
			}
			out.Write(data[i : i+size])
			i += size
			continue
		}
		if escaped {
			escaped = false
			out.Write(data[i : i+size])
			i += size
			continue
		}
		if r == '\\' {
			escaped = true
			out.WriteByte('\\')
			i += size
			continue
		}
		if r == '"' {
			inString = false
			out.WriteByte('"')
			i += size
			continue
		}
		if isControlOrFormatRune(r) {
			if r <= 0xFFFF {
				fmt.Fprintf(&out, "\\u%04x", r)
			} else {
				r1, r2 := utf16.EncodeRune(r)
				fmt.Fprintf(&out, "\\u%04x\\u%04x", r1, r2)
			}
			i += size
			continue
		}
		out.Write(data[i : i+size])
		i += size
	}
	return out.Bytes()
}

func isControlOrFormatRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
}

func containsControlOrFormat(s string) bool {
	if !utf8.ValidString(s) {
		return true
	}
	for _, r := range s {
		if isControlOrFormatRune(r) {
			return true
		}
	}
	return false
}

func formatSafeTextValue(s string) string {
	if !containsControlOrFormat(s) {
		return s
	}
	return fmt.Sprintf("%q", s)
}

func escapeTerminalControlAndFormat(s string) string {
	if !containsControlOrFormat(s) {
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
		if isControlOrFormatRune(r) {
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

func sanitizeTerminalError(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	if !containsControlOrFormat(msg) {
		return err
	}
	return errors.New(escapeTerminalControlAndFormat(msg))
}

func formatFieldMismatches(mismatches []insights.CompanionFieldMismatch) string {
	parts := make([]string, len(mismatches))
	for i, m := range mismatches {
		parts[i] = fmt.Sprintf("%s (stored=%q, loaded=%q)", m.Field, m.Stored, m.Loaded)
	}
	return strings.Join(parts, "; ")
}

func formatStoredDriftError(insightID string, stored *insights.CompanionRecordRef, mismatches []insights.CompanionFieldMismatch) string {
	prefix := fmt.Sprintf(
		"stored companion_record drift for insight %q (%d mismatched field(s))",
		insightID, len(mismatches),
	)
	if stored != nil && strings.TrimSpace(stored.RecordID) == "" {
		prefix += " [empty stored record_id]"
	}
	return prefix + ": " + formatFieldMismatches(mismatches)
}

func formatExplicitConflictError(insightID, loadedPath string, stored *insights.CompanionRecordRef, conflicts []insights.CompanionFieldMismatch) string {
	prefix := fmt.Sprintf(
		"explicit companion record %q conflicts with stored companion_record on insight %q",
		loadedPath, insightID,
	)
	if stored != nil && strings.TrimSpace(stored.RecordID) == "" {
		prefix += " [empty stored record_id]"
	}
	return prefix + ": " + formatFieldMismatches(conflicts)
}
