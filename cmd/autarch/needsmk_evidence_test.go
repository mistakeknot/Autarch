package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mistakeknot/autarch/internal/homeask"
	"github.com/spf13/cobra"
)

func TestNeedsMkEvidenceImport(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	t.Setenv("AUTARCH_HOME_EVIDENCE", filepath.Join(t.TempDir(), "store"))
	image := filepath.Join(t.TempDir(), "picture.bin")
	os.WriteFile(image, []byte("GIF89a"), 0600)
	p := writeAsk(t)
	raw, _ := os.ReadFile(p)
	var ask map[string]any
	json.Unmarshal(raw, &ask)
	ask["ask_key"] = "same-ask"
	ask["evidence"] = []any{map[string]any{"caption": "Picture", "image_path": image}}
	raw, _ = json.Marshal(ask)
	os.WriteFile(p, raw, 0600)
	s := &stubBB{}
	args := []string{"file", "--project", "P1", "--title", "Ship?", "--ask-file", p}
	if _, err := runNeedsMk(t, s, args...); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(s.desc, image) || strings.Contains(s.desc, "image_path") || !strings.Contains(s.desc, "image/gif") {
		t.Fatal("stored ask did not replace path with image reference")
	}
}

func TestNeedsMkFileWarnsAboutUnattachedPictures(t *testing.T) {
	t.Setenv("BB_THREAD_ID", "thr_x")
	t.Setenv("HOME_MOVE_READ_HOSTS", "example.org")
	image := filepath.Join(t.TempDir(), "evidence.gif")
	picture := []byte("GIF89a")
	if err := os.WriteFile(image, picture, 0600); err != nil {
		t.Fatal(err)
	}
	store := filepath.Join(t.TempDir(), "evidence")
	t.Setenv("AUTARCH_HOME_EVIDENCE", store)
	if err := os.Mkdir(store, 0700); err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(picture))
	if err := os.WriteFile(filepath.Join(store, hash), picture, 0600); err != nil {
		t.Fatal(err)
	}
	path := map[string]any{"image_path": image}
	stagedImage := filepath.Join(t.TempDir(), "staged.gif")
	stagedPicture := []byte("GIF89a-staged")
	if err := os.WriteFile(stagedImage, stagedPicture, 0600); err != nil {
		t.Fatal(err)
	}
	stagedHash := fmt.Sprintf("%x", sha256.Sum256(stagedPicture))
	ref := map[string]any{"image": map[string]any{"sha256": hash, "mime": "image/gif"}}
	link := map[string]any{"url": "https://example.org/notes"}
	contextMove := `{"schema":"home-move/v1","kind":"context","context":{"need":"Inspect ./review/capture.WebP"}}`
	for _, tc := range []struct {
		name, question, move  string
		askFields             string
		flags                 []string
		evidence              map[string]any
		moveOnly, check, warn bool
		refusedField          string
		staged                bool
	}{
		{name: "absolute Markdown path", question: "Use [this](/fixture/capture.PNG)?", warn: true},
		{name: "relative filename", question: "Review screenshot.jpg.", warn: true},
		{name: "spaces and parentheses", question: "Review `/fixture/screen capture (1).png`", warn: true},
		{name: "plus at end of basename", question: "Review file+.png", warn: true},
		{name: "bold Markdown", question: "**shot.png**", warn: true},
		{name: "underscore emphasis", question: "_shot.png_", warn: true},
		{name: "table cell", question: "|shot.png|", warn: true},
		{name: "local fragment", question: "shot.png#frame", warn: true},
		{name: "title with ask file", question: "Proceed?", flags: []string{"--title", "Review shot.png"}, warn: true},
		{name: "subject", question: "Proceed?", askFields: `{"subject":"Review shot.png"}`, warn: true},
		{name: "stopped flag", question: "Proceed?", flags: []string{"--urgency", "blocker", "--stopped", "Review shot.png"}, warn: true},
		{name: "recommendation at preflight", question: "Proceed?", askFields: `{"recommendation":"Proceed after reviewing shot.png"}`, check: true, refusedField: "recommendation must name an option", warn: true},
		{name: "option label", question: "Proceed?", askFields: `{"options":[{"id":"a","label":"Proceed after shot.png"},{"id":"b","label":"Wait"}]}`, warn: true},
		{name: "option instruction", question: "Proceed?", askFields: `{"options":[{"id":"a","label":"Proceed","instruction":"Review shot.png"},{"id":"b","label":"Wait"}]}`, warn: true},
		{name: "nested prompt", question: "Proceed?", askFields: `{"options":null,"questions":[{"id":"q1","prompt":"Review shot.png?","options":[{"id":"a","label":"Proceed"},{"id":"b","label":"Wait"}]}]}`, warn: true},
		{name: "nested recommendation at preflight", question: "Proceed?", askFields: `{"options":null,"questions":[{"id":"q1","prompt":"Which?","recommendation":"Review shot.png","options":[{"id":"a","label":"Proceed"},{"id":"b","label":"Wait"}]}]}`, check: true, refusedField: "recommendation must be the id", warn: true},
		{name: "nested option label", question: "Proceed?", askFields: `{"options":null,"questions":[{"id":"q1","prompt":"Which?","options":[{"id":"a","label":"Review shot.png"},{"id":"b","label":"Wait"}]}]}`, warn: true},
		{name: "nested option detail", question: "Proceed?", askFields: `{"options":null,"questions":[{"id":"q1","prompt":"Which?","options":[{"id":"a","label":"Proceed","detail":"Review shot.png"},{"id":"b","label":"Wait"}]}]}`, warn: true},
		{name: "legacy steps at preflight", question: "Proceed?", askFields: `{"steps":["Review shot.png"]}`, check: true, refusedField: "v1-only field \"steps\"", warn: true},
		{name: "legacy machine detail at preflight", question: "Proceed?", askFields: `{"machine":{"class":"other","detail":"Review shot.png"}}`, check: true, refusedField: "v1-only field \"machine\"", warn: true},
		{name: "metadata is outside prose", question: "Proceed?", askFields: `{"ask_key":"shot.png","project_root":"/fixture/shot.gif","group":{"key":"shot.webp","order":1}}`},
		{name: "home path with text evidence", question: "Compare `~/pictures/capture.jpeg`?", evidence: link, warn: true},
		{name: "link-only pair", question: "See ../before.gif", evidence: map[string]any{"before": link, "after": link}, warn: true},
		{name: "local picture only in URL evidence captions", question: "Proceed?", askFields: `{"evidence":[{"caption":"Review ./capture.png","url":"https://example.org/notes"},{"caption":"Compare ./capture.gif","url":"https://example.org/diff"}]}`, warn: true},
		{name: "local picture in URL pair caption", question: "Proceed?", evidence: map[string]any{"caption": "Compare ./before.gif", "before": link, "after": link}, warn: true},
		{name: "image in later item suppresses caption warning", question: "Proceed?", askFields: fmt.Sprintf(`{"evidence":[{"caption":"Review ./capture.png","url":"https://example.org/notes"},{"caption":"Attached capture","image_path":%q}]}`, image)},
		{name: "image in pair suppresses caption warning", question: "Proceed?", evidence: map[string]any{"caption": "Compare ./before.gif", "before": path, "after": link}},
		{name: "ordinary URL evidence caption", question: "Proceed?", evidence: map[string]any{"caption": "Release notes", "url": "https://example.org/capture.png"}},
		{name: "hosted picture in URL evidence caption", question: "Proceed?", evidence: map[string]any{"caption": "See https://example.org/capture.png", "url": link["url"]}},
		{name: "explicit move", question: "Proceed?", move: contextMove, warn: true},
		{name: "move only", move: contextMove, moveOnly: true, warn: true},
		{name: "script argument", question: "Proceed?", move: `{"schema":"home-move/v1","kind":"script","script":{"path":"/fixture/report.sh","sha256":"` + strings.Repeat("a", 64) + `","args":["--input=/fixture/result.GIF"]}}`, warn: true},
		{name: "script recovery path", question: "Proceed?", move: `{"schema":"home-move/v1","kind":"script","script":{"path":"/fixture/report.sh","sha256":"` + strings.Repeat("a", 64) + `","recover":{"path":"/fixture/rollback.gif","sha256":"` + strings.Repeat("b", 64) + `"}}}`, warn: true},
		{name: "preflight", question: "Review file:///fixture/capture.png", check: true, warn: true},
		{name: "imported image", question: "See /fixture/capture.gif", evidence: path},
		{name: "stored image", question: "See /fixture/capture.gif", evidence: ref},
		{name: "expected outcome with staged image", question: "See /fixture/capture.gif", evidence: map[string]any{"image_path": stagedImage}, staged: true},
		{name: "expected outcome with staged URL evidence", question: "See /fixture/capture.gif", evidence: link, staged: true, warn: true},
		{name: "image in pair", question: "Proceed?", move: contextMove, evidence: map[string]any{"before": link, "after": path}},
		{name: "hosted URLs", question: "Review ![preview](https://example.org/view.png?file=/remote/frame.jpg) and <http://example.org/live.gif> and //example.org/a.webp"},
		{name: "URL after colon", question: "Preview:https://example.org/a.png"},
		{name: "URL after comma", question: "Preview,https://example.org/a.png"},
		{name: "URL after table delimiter", question: "|https://example.org/a.png|"},
		{name: "object storage URL", question: "Preview:s3://bucket/a.png"},
		{name: "hosted URL with parentheses", question: "[remote](https://example.org/capture(1).png)"},
		{name: "URL next to local link", question: "[remote](https://example.org/a.png)[local](shot.png)", warn: true},
		{name: "local file URI with host", question: "Preview:file://localhost/fixture/shot.png", warn: true},
		{name: "local file URI after em dash", question: "Preview—file://localhost/fixture/shot.png", warn: true},
		{name: "local file URI after dotted word", question: "Preview.v2.FILE://localhost/fixture/shot.png", warn: true},
		{name: "hosted URL after em dash", question: "Preview—https://example.org/shot.png"},
		{name: "schemeless hosted URL after em dash", question: "Preview—//example.org/shot.png"},
		{name: "hosted URL after dotted word", question: "Preview.v2.https://example.org/shot.png"},
		{name: "hosted read move", move: `{"schema":"home-move/v1","kind":"read","read":{"url":"https://example.org/view.jpeg"}}`, moveOnly: true},
		{name: "ordinary ask", question: "Choose PNG, draft.png.txt or shot.png_backup?"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stub := &stubBB{}
			if tc.staged {
				stub.expectedOutcomeCapability = `{"schema":1,"expected_outcome":[1]}`
			}
			oldFiler, oldCheck := newCardFiler, checkFilingPreconditions
			newCardFiler = func() *homeask.CardFiler {
				return &homeask.CardFiler{Now: filingTestNow, Run: stub.run, LockDir: t.TempDir()}
			}
			checkFilingPreconditions = func(string, string) error { return nil }
			t.Cleanup(func() { newCardFiler, checkFilingPreconditions = oldFiler, oldCheck })

			args := []string{"needs-mk", "file", "--project", "P1", "--title", "Choose"}
			if !tc.moveOnly {
				ask := map[string]any{
					"project": "autarch", "project_root": "/fixture", "question": tc.question,
					"options": []map[string]string{{"id": "a", "label": "Proceed"}, {"id": "b", "label": "Wait"}},
				}
				if tc.askFields != "" {
					if err := json.Unmarshal([]byte(tc.askFields), &ask); err != nil {
						t.Fatal(err)
					}
					if ask["options"] == nil {
						delete(ask, "options")
					}
				}
				if tc.staged {
					ask["review_by"] = "2026-01-01T00:00:00Z"
				}
				if tc.evidence != nil {
					item := map[string]any{"caption": "Evidence"}
					for key, value := range tc.evidence {
						item[key] = value
					}
					ask["evidence"] = []any{item}
				}
				raw, err := json.Marshal(ask)
				if err != nil {
					t.Fatal(err)
				}
				args = append(args, "--ask-file", writeAskBody(t, string(raw)))
			}
			if tc.move != "" {
				args = append(args, "--move", writeAskBody(t, tc.move))
			}
			if tc.check {
				args = append(args, "--check")
			}
			args = append(args, tc.flags...)

			root := &cobra.Command{Use: "autarch", SilenceErrors: true}
			root.AddCommand(needsMkCmd())
			var stdout, stderr bytes.Buffer
			root.SetOut(&stdout)
			root.SetErr(&stderr)
			root.SetArgs(filingOwnerArgs(args))
			err := root.Execute()
			const pictureWarning = "warning: card text mentions a local image path without image evidence. Attach the picture in --ask-file using evidence with a caption and image_path."
			wantWarnings := 0
			if tc.warn {
				wantWarnings = 1
			}
			if got := strings.Count(stderr.String(), pictureWarning); got != wantWarnings {
				t.Errorf("picture warnings = %d, want %d; stderr=%q", got, wantWarnings, &stderr)
			}
			if tc.refusedField != "" {
				if err == nil || !strings.Contains(err.Error(), tc.refusedField) || stub.creates != 0 || stdout.Len() != 0 {
					t.Fatalf("expected %s refusal without a filing, got %v; stdout: %s", tc.refusedField, err, &stdout)
				}
				return
			}
			if err != nil {
				t.Fatalf("execute: %v; stderr: %s", err, &stderr)
			}
			var output struct {
				CardKey string `json:"card_key"`
				Checked bool   `json:"checked"`
			}
			if err := json.Unmarshal(stdout.Bytes(), &output); err != nil {
				t.Fatalf("stdout is not filing JSON: %v: %q", err, &stdout)
			}
			if tc.check {
				if !output.Checked || stub.creates != 0 {
					t.Fatalf("check output=%+v creates=%d", output, stub.creates)
				}
			} else if output.CardKey != "P1-1" || stub.creates != 1 {
				t.Fatalf("filing output=%+v creates=%d", output, stub.creates)
			}
			if tc.staged && !tc.warn {
				if !strings.Contains(stub.desc, stagedHash) || strings.Contains(stub.desc, "image_path") {
					t.Fatal("filed staged evidence did not replace image_path with the image reference")
				}
				saved, err := os.ReadFile(filepath.Join(store, stagedHash))
				if err != nil || !bytes.Equal(saved, stagedPicture) {
					t.Fatalf("filed staged image was not saved: %v", err)
				}
			}
		})
	}
}
