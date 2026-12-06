package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/spf13/cobra"

	"github.com/mistakeknot/autarch/internal/homeask"
)

func attachmentFixture(t *testing.T, shade uint8) (path, name string) {
	t.Helper()
	img := image.NewGray(image.Rect(0, 0, 2, 2))
	img.SetGray(0, 0, color.Gray{Y: shade})
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(t.TempDir(), "proof.PNG")
	if err := os.WriteFile(path, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return path, fmt.Sprintf("proof-%x.png", sha256.Sum256(data.Bytes()))
}

func TestNeedsMkFileAttachmentTarget(t *testing.T) {
	const taskID = "01M94W13TMVFA02DBJFJARD1JN"
	const taskKey = "ONE-41"
	const title = "Ship?"
	for _, partial := range []bool{false, true} {
		mode := "fresh"
		if partial {
			mode = "partial retry"
		}
		t.Run(mode, func(t *testing.T) {
			t.Setenv("BB_THREAD_ID", "thread-x")
			first, firstName := attachmentFixture(t, 1)
			second, secondName := attachmentFixture(t, 2)
			proofs := map[string]string{first: firstName}
			ask := writeAskBody(t, `{"project":"autarch","project_root":"/srv/autarch","ask_key":"proof","question":"Ship it?","options":[{"id":"a","label":"A","kind":"ruling-only"},{"id":"b","label":"B","kind":"ruling-only"}]}`)
			args := []string{"file", "--project", "P1", "--title", title, "--ask-file", ask, "--card-type", "play", "--ui", "--request", "proof-request", "--attach", first}
			if partial {
				args = append(args, "--attach", second)
				proofs[second] = secondName
			}
			stub := &stubBB{title: title}
			var stored []map[string]string
			var attempts []string
			lists, routes, reads := 0, 0, 0
			failSecond := partial
			runner := func(ctx context.Context, env []string, args ...string) homeask.BBResult {
				switch strings.Join(args[:min(len(args), 3)], " ") {
				case "tasks attachment list":
					lists++
					if args[3] != taskID || stub.creates != 1 {
						t.Fatalf("list %v after %d creates", args, stub.creates)
					}
					out, err := json.Marshal(map[string]any{
						"task": map[string]string{"id": taskID, "key": taskKey}, "attachments": stored,
					})
					if err != nil {
						t.Fatal(err)
					}
					return homeask.BBResult{Stdout: out}
				case "tasks attachment add":
					if args[3] == taskID {
						return homeask.BBResult{Code: 1, Stderr: []byte("comment not found: " + taskID)}
					}
					path, name := args[5], args[7]
					if args[3] != taskKey || args[4] != "--file" || args[6] != "--name" || proofs[path] != name || name == "" {
						t.Fatalf("unexpected add %v", args)
					}
					attempts = append(attempts, name)
					if path == second && failSecond {
						failSecond = false
						return homeask.BBResult{Code: 1, Stderr: []byte("upload failed before storage")}
					}
					stored = append(stored, map[string]string{"fileName": name})
					return homeask.BBResult{Stdout: []byte(`{}`)}
				case "tasks comment " + taskID:
					routes++
					if len(stored) != len(proofs) {
						t.Fatalf("routing with %d of %d proofs stored", len(stored), len(proofs))
					}
				case "home get --card":
					reads++
					if !stub.commented || args[3] != taskID {
						t.Fatalf("unexpected Home readback %v after %d routes", args, routes)
					}
				}
				// The shared filing stub uses T1 for its task identity.
				stubArgs := slices.Clone(args)
				for i, arg := range stubArgs {
					if arg == taskID {
						stubArgs[i] = "T1"
					}
				}
				res := stub.run(ctx, env, stubArgs...)
				res.Stdout = bytes.ReplaceAll(res.Stdout, []byte(`"T1"`), []byte(`"`+taskID+`"`))
				return res
			}
			dir := t.TempDir()
			oldFiler, oldCheck := newCardFiler, checkFilingPreconditions
			newCardFiler = func() *homeask.CardFiler {
				return &homeask.CardFiler{Now: filingTestNow, Run: runner, LockDir: dir}
			}
			checkFilingPreconditions = func(string, string) error { return nil }
			t.Cleanup(func() { newCardFiler, checkFilingPreconditions = oldFiler, oldCheck })
			file := func() (string, error) {
				root := &cobra.Command{Use: "autarch", SilenceErrors: true}
				root.AddCommand(needsMkCmd())
				var out, stderr bytes.Buffer
				root.SetOut(&out)
				root.SetErr(&stderr)
				root.SetArgs(append([]string{"needs-mk"}, filingOwnerArgs(args)...))
				err := root.Execute()
				return out.String(), err
			}
			expectedAttempts := []string{firstName}
			expectedLists := 1
			if partial {
				out, err := file()
				if exitCode(err) != 4 || !strings.Contains(fmt.Sprint(err), "upload failed before storage") || out != "" {
					t.Fatalf("first filing: output=%q exit=%d err=%v", out, exitCode(err), err)
				}
				if stub.creates != 1 || lists != 1 || routes != 0 || reads != 0 || len(stored) != 1 || !slices.Equal(attempts, []string{firstName, secondName}) {
					t.Fatalf("partial filing: creates=%d lists=%d routes=%d reads=%d stored=%v attempts=%v", stub.creates, lists, routes, reads, stored, attempts)
				}
				expectedAttempts = append(expectedAttempts, secondName, secondName)
				expectedLists++
			}
			out, err := file()
			if err != nil {
				t.Fatal(err)
			}
			var result homeask.CardResult
			if err := json.Unmarshal([]byte(out), &result); err != nil || result.ID != taskID || result.CardKey != "P1-1" || result.Key != "proof-request" || result.Replay != partial {
				t.Fatalf("filing result %q: %v", out, err)
			}
			if stub.creates != 1 || lists != expectedLists || routes != 1 || reads != 1 || !slices.Equal(attempts, expectedAttempts) {
				t.Fatalf("creates=%d lists=%d routes=%d reads=%d attempts=%v", stub.creates, lists, routes, reads, attempts)
			}
		})
	}
}
