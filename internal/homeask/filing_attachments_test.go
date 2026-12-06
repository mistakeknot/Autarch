package homeask

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestLargeAttachmentHashUsesBoundedMemory(t *testing.T) {
	p := filepath.Join(t.TempDir(), "clip.mp4")
	file, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Truncate(32 << 20); err != nil {
		t.Fatal(err)
	}
	file.Close()
	f := &CardFiler{Run: func(_ context.Context, _ []string, args ...string) BBResult {
		if args[2] == "list" {
			return okRes(map[string]any{"task": map[string]string{"id": "card", "key": "ONE-1"}, "attachments": []any{}})
		}
		return okRes(map[string]any{})
	}}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	if err = f.ensureAttachments(context.Background(), CardRequest{Attachments: []string{p}}, "card"); err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&after)
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 8<<20 {
		t.Fatalf("hash allocated %d bytes for 32 MiB media", allocated)
	}
}

func TestAttachmentReplayAfterLostUploadAnswer(t *testing.T) {
	ctx := context.Background()
	p := filepath.Join(t.TempDir(), "shot.png")
	os.WriteFile(p, []byte("image"), 0600)
	r := testReq()
	r.Attachments = []string{p}
	stored := ""
	uploads := 0
	f := &CardFiler{Run: func(_ context.Context, _ []string, args ...string) BBResult {
		switch strings.Join(args[:3], " ") {
		case "tasks attachment list":
			return okRes(map[string]any{
				"task":        map[string]string{"id": "card", "key": "ONE-1"},
				"attachments": []any{map[string]any{"fileName": stored}},
			})
		case "tasks attachment add":
			if args[3] != "ONE-1" {
				t.Fatalf("add must use the listed task key: %v", args)
			}
			uploads++
			stored = argFlag(args, "--name")
			return BBResult{Code: 1}
		}
		t.Fatalf("unexpected %v", args)
		return BBResult{}
	}}
	if err := f.ensureAttachments(ctx, r, "card"); err == nil {
		t.Fatal("lost answer not reported")
	}
	if err := f.ensureAttachments(ctx, r, "card"); err != nil {
		t.Fatal(err)
	}
	if uploads != 1 {
		t.Fatal("duplicate uploads", uploads)
	}
}

func TestForeignReplayCannotAttach(t *testing.T) {
	bb := newFake(t, registryOnCreate)
	f := bb.filer()
	r := testReq()
	r.Attachments = []string{"anything.png"}
	_, err := f.replay(context.Background(), r, &found{ID: "card", Comments: []Comment{{Kind: "agent", ThreadID: "thr_foreign", CreatedAt: "1", ID: "1"}}})
	if err == nil || len(bb.calls) != 0 {
		t.Fatalf("err=%v calls=%v", err, bb.calls)
	}
}

func TestAttachmentListMustIdentifyUploadTarget(t *testing.T) {
	const id = "01M94W13TMVFA02DBJFJARD1JN"
	p := filepath.Join(t.TempDir(), "proof.png")
	if err := os.WriteFile(p, []byte("image"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, listedID, listedKey string
	}{
		{"missing key", id, ""},
		{"comment address as key", id, "01M94W8W5ZMB6XNZNC2YEA3GB4"},
		{"wrong task", "01M94W8W5ZMB6XNZNC2YEA3GB4", "ONE-42"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &CardFiler{Run: func(_ context.Context, _ []string, args ...string) BBResult {
				if args[2] != "list" || args[3] != id {
					t.Fatalf("unexpected call %v", args)
				}
				return okRes(map[string]any{
					"task":        map[string]string{"id": tc.listedID, "key": tc.listedKey},
					"attachments": []any{},
				})
			}}
			err := f.ensureAttachments(context.Background(), CardRequest{Attachments: []string{p}}, id)
			if !errors.Is(err, ErrOutcomeUnknown) {
				t.Fatalf("expected retryable filing error, got %v", err)
			}
		})
	}
}
