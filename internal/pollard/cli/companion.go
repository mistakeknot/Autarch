package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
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

func writeCompanionJSON(w io.Writer, report companionCheckOutput) error {
	raw, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	escaped := escapeJSONControlAndFormat(raw)
	escaped = append(escaped, '\n')
	_, err = w.Write(escaped)
	return err
}

// escapeJSONControlAndFormat rewrites any raw Unicode Cc (control) or Cf
// (format/bidi) rune inside JSON string literals as \uXXXX (or a UTF-16
// surrogate pair for non-BMP runes) so terminal-unsafe bytes never appear raw
// in JSON output while remaining valid RFC 8259 JSON.
func escapeJSONControlAndFormat(data []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(data))
	inString := false
	escaped := false
	for i := 0; i < len(data); {
		r, size := utf8.DecodeRune(data[i:])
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
	for _, r := range s {
		if isControlOrFormatRune(r) {
			if r <= 0xFFFF {
				fmt.Fprintf(&b, "\\u%04x", r)
			} else {
				fmt.Fprintf(&b, "\\U%08x", r)
			}
			continue
		}
		b.WriteRune(r)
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
