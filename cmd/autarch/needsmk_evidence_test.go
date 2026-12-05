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
	ref := map[string]any{"image": map[string]any{"sha256": hash, "mime": "image/gif"}}
	link := map[string]any{"url": "https://example.org/notes"}
	contextMove := `{"schema":"home-move/v1","kind":"context","context":{"need":"Inspect ./review/capture.WebP"}}`
	for _, tc := range []struct {
		name, question, move  string
		evidence              map[string]any
		moveOnly, check, warn bool
	}{
		{name: "absolute Markdown path", question: "Use [this](/fixture/capture.PNG)?", warn: true},
		{name: "relative filename", question: "Review screenshot.jpg.", warn: true},
		{name: "home path with text evidence", question: "Compare `~/pictures/capture.jpeg`?", evidence: link, warn: true},
		{name: "link-only pair", question: "See ../before.gif", evidence: map[string]any{"before": link, "after": link}, warn: true},
		{name: "explicit move", question: "Proceed?", move: contextMove, warn: true},
		{name: "move only", move: contextMove, moveOnly: true, warn: true},
		{name: "script argument", question: "Proceed?", move: `{"schema":"home-move/v1","kind":"script","script":{"path":"/fixture/report.sh","sha256":"` + strings.Repeat("a", 64) + `","args":["--input=/fixture/result.GIF"]}}`, warn: true},
		{name: "preflight", question: "Review file:///fixture/capture.png", check: true, warn: true},
		{name: "imported image", question: "See /fixture/capture.gif", evidence: path},
		{name: "stored image", question: "See /fixture/capture.gif", evidence: ref},
		{name: "image in pair", question: "Proceed?", move: contextMove, evidence: map[string]any{"before": link, "after": path}},
		{name: "hosted URLs", question: "Review ![preview](https://example.org/view.png?file=/remote/frame.jpg) and <http://example.org/live.gif> and //example.org/a.webp"},
		{name: "hosted read move", move: `{"schema":"home-move/v1","kind":"read","read":{"url":"https://example.org/view.jpeg"}}`, moveOnly: true},
		{name: "ordinary ask", question: "Choose PNG or draft.png.txt?"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stub := &stubBB{}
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

			root := &cobra.Command{Use: "autarch", SilenceErrors: true}
			root.AddCommand(needsMkCmd())
			var stdout, stderr bytes.Buffer
			root.SetOut(&stdout)
			root.SetErr(&stderr)
			root.SetArgs(filingOwnerArgs(args))
			if err := root.Execute(); err != nil {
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
			if got := strings.Contains(stderr.String(), "image_path"); got != tc.warn {
				t.Fatalf("want picture warning=%v, stderr=%q", tc.warn, &stderr)
			}
		})
	}
}
