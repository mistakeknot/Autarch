package homeask

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Match the task key syntax accepted by BB attachment add.
var attachmentTaskKey = regexp.MustCompile(`^[A-Z][A-Z0-9]{0,9}-[0-9]+$`)

// Content-addressed names let retries observe a successful upload after a lost answer.
func (f *CardFiler) ensureAttachments(ctx context.Context, r CardRequest, id string) error {
	if len(r.Attachments) == 0 {
		return nil
	}
	if err := f.CheckUI(CardRequest{Attachments: r.Attachments}); err != nil {
		return err
	}
	var listed struct {
		Task struct {
			ID  string `json:"id"`
			Key string `json:"key"`
		} `json:"task"`
		Attachments []struct {
			Name     string `json:"name"`
			FileName string `json:"fileName"`
		}
	}
	if err := f.call(ctx, r.Thread, &listed, "tasks", "attachment", "list", id, "--json"); err != nil {
		return err
	}
	if listed.Task.ID != id {
		return fmt.Errorf("%w: attachment list did not identify task %s", ErrOutcomeUnknown, id)
	}
	names := map[string]bool{}
	for _, a := range listed.Attachments {
		names[a.Name] = true
		names[a.FileName] = true
	}
	for _, path := range r.Attachments {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		hash := sha256.New()
		_, copyErr := io.Copy(hash, file)
		closeErr := file.Close()
		if err := errors.Join(copyErr, closeErr); err != nil {
			return err
		}
		name := fmt.Sprintf("proof-%x%s", hash.Sum(nil), strings.ToLower(filepath.Ext(path)))
		if names[name] {
			continue
		}
		// BB interprets a ULID passed to attachment add as a comment address.
		if !attachmentTaskKey.MatchString(listed.Task.Key) {
			return fmt.Errorf("%w: attachment list returned no usable task key for %s", ErrOutcomeUnknown, id)
		}
		if err = f.call(ctx, r.Thread, nil, "tasks", "attachment", "add", listed.Task.Key, "--file", path, "--name", name, "--json"); err != nil {
			return fmt.Errorf("%w: attachment outcome unknown; retry same request: %v", ErrOutcomeUnknown, err)
		}
		names[name] = true
	}
	return nil
}
