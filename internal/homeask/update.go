package homeask

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// FileOrUpdateCard is the CLI's ask-key editing lane. Request lines and routing
// comments are immutable: Home uses them to recognize a valid new generation.
// Other filers retain FileCard's exact-request replay protocol.
func (f *CardFiler) FileOrUpdateCard(ctx context.Context, req CardRequest, supersedes string) (CardResult, error) {
	return f.submit(ctx, req, supersedes, true)
}

func (f *CardFiler) fileOrUpdateCard(ctx context.Context, req CardRequest, supersedes string) (CardResult, error) {
	if err := f.PreflightOnPick(ctx, req); err != nil {
		return CardResult{}, errors.Join(errNoCardWritten, err)
	}
	if err := CheckStopped(req.Ask); err != nil {
		return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: %v", ErrInvalid, err))
	}
	key, _ := req.Ask["ask_key"].(string)
	if key == "" && supersedes == "" {
		return f.fileCardReadback(ctx, req)
	}
	if req.Owner != "" {
		if err := f.checkOwnerLive(ctx, req.Owner); err != nil {
			return CardResult{}, errors.Join(errNoCardWritten, err)
		}
	}
	desc, ident, err := req.Description()
	if err != nil {
		return CardResult{}, errors.Join(errNoCardWritten, err)
	}
	var projects struct {
		Projects []struct{ ID, Name, Prefix string }
	}
	if err = f.call(ctx, "", &projects, "tasks", "project", "list", "--json"); err != nil {
		return CardResult{}, err
	}
	project := ""
	for _, p := range projects.Projects {
		if p.ID == req.Project || strings.EqualFold(p.Name, req.Project) || strings.EqualFold(p.Prefix, req.Project) {
			project = p.ID
			break
		}
	}
	if project == "" {
		return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: unknown tasks project", ErrInvalid))
	}
	lockKey := fmt.Sprintf("edit-%x", sha256.Sum256([]byte(project)))
	path, err := f.lockPath(lockKey)
	if err != nil {
		return CardResult{}, err
	}
	unlock, err := lockFile(path)
	if err != nil {
		return CardResult{}, err
	}
	defer unlock()
	var candidates []shown
	if supersedes != "" {
		s, e := f.show(ctx, supersedes)
		if e != nil {
			if errors.Is(e, errTaskGone) {
				return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: --supersedes card unavailable: %v", ErrInvalid, e))
			}
			return CardResult{}, e
		}
		candidates = append(candidates, s)
	} else {
		encodedKey, _ := json.Marshal(key)
		searchText := string(encodedKey[1 : len(encodedKey)-1])
		cursor := ""
		seen := map[string]bool{}
		for page := 0; ; page++ {
			if page >= maxPages {
				return CardResult{}, fmt.Errorf("%w: tasks search did not finish", ErrHomeDown)
			}
			args := []string{"tasks", "list", "--status", searchStatuses, "--project", project, "--search", searchText, "--limit", pageLimit, "--json"}
			if cursor != "" {
				args = append(args, "--cursor", cursor)
			}
			var rows struct {
				Tasks      []taskRow
				NextCursor *string
			}
			if err = f.call(ctx, "", &rows, args...); err != nil {
				return CardResult{}, err
			}
			for _, r := range rows.Tasks {
				s, e := f.show(ctx, r.ID)
				if errors.Is(e, errTaskGone) {
					continue
				}
				if e != nil {
					return CardResult{}, e
				}
				c, e := ParseCard(s.Task.Description)
				if e != nil {
					continue
				}
				if c.Ask["ask_key"] == key && s.Task.ProjectID == project {
					candidates = append(candidates, s)
				}
			}
			if rows.NextCursor == nil || *rows.NextCursor == "" {
				break
			}
			cursor = *rows.NextCursor
			if seen[cursor] {
				return CardResult{}, fmt.Errorf("%w: tasks cursor did not advance", ErrHomeDown)
			}
			seen[cursor] = true
		}
	}
	var closed *taskRow
	for _, s := range candidates {
		c, e := ParseCard(s.Task.Description)
		if e != nil || c.Pull != "" || s.Task.ProjectID != project {
			return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: --supersedes must name a Home card in the same project", ErrInvalid))
		}
		// Preserve Home's immutable registry identity, even for --supersedes.
		fresh, _ := ParseCard(desc)
		edited := strings.Replace(desc, fmt.Sprintf("Request: %s sha256:%s", fresh.Request.Key, fresh.Request.Identity), fmt.Sprintf("Request: %s sha256:%s", c.Request.Key, c.Request.Identity), 1)
		unchanged := descriptionWithoutEvidence(edited) == descriptionWithoutEvidence(s.Task.Description) && req.Title == s.Task.Title
		// An exit-4 filing may not be indexed by Home until its first routing
		// comment exists. Repair via replay, using the candidate's persisted key
		// before asking Home for its state. A matching ask_key alone never
		// authorizes a caller to claim an unrouted card.
		agent := false
		for _, cm := range s.Comments {
			if cm.Kind == "agent" {
				agent = true
				break
			}
		}
		repaired := false
		if !agent && supersedes == "" && s.Task.Status != "done" && s.Task.Status != "canceled" {
			matches := c.Request.Key == req.Key && c.Request.Identity == ident
			matches = matches || c.Request.Key == DerivedKey(req.Thread, c.Request.Identity)
			matches = matches || matchesRefileRequestKey(c.Request.Key, req.Thread, c.Request.Identity)
			for _, previous := range candidates {
				// Legacy keys need the predecessor; new keys retain its digest.
				matches = matches || c.Request.Key == DerivedKey(req.Thread, c.Request.Identity+"\x00closed:"+previous.Task.ID)
			}
			if !matches {
				return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: card %s has an unrouted Request from another filing; re-run its original command", ErrInvalid, s.Task.ID))
			}
			if !unchanged && req.beforeBodyWrite != nil {
				if err := req.beforeBodyWrite(); err != nil {
					return CardResult{}, errors.Join(errNoCardWritten, err)
				}
			}
			repair := req
			repair.Key = c.Request.Key
			if _, err := f.replay(ctx, repair, &found{ID: s.Task.ID, ProjectID: s.Task.ProjectID, Req: c.Request, Comments: s.Comments}); err != nil {
				return CardResult{}, err
			}
			repaired = true
			s.Comments = append(s.Comments, Comment{Kind: "agent", ThreadID: req.routeThread()})
		}
		// A just-repaired card may not yet have a Home generation. Its original
		// missing routing comment prevented a pick; apply the edits now and
		// retain the normal post-write pick check instead of requiring a third run.
		v := CardView{State: "open"}
		if !repaired {
			v, e = f.cardInProject(ctx, s.Task.ID, project)
			if e != nil {
				return CardResult{}, fmt.Errorf("read card before edit: %w", e)
			}
		}
		picked := v.State == "ruled" || v.DecisionState == "ruled" || v.DecisionState == "picked"
		if picked {
			return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: card %s", ErrAlreadyRuled, s.Task.ID))
		}
		if recent, unreadable := f.recentPick(s.Comments); recent && sameDecision(req, c) {
			reason := "already answered within 24 hours"
			if unreadable {
				reason = "pick time is unreadable"
			}
			return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: card %s %s; change the ask or pinned head before re-filing", ErrAlreadyRuled, s.Task.ID, reason))
		}
		if s.Task.Status == "done" || s.Task.Status == "canceled" || v.State == "closed" {
			if supersedes != "" {
				return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: --supersedes requires an open card", ErrInvalid))
			}
			if closed == nil || s.Task.CreatedAt > closed.CreatedAt || (s.Task.CreatedAt == closed.CreatedAt && s.Task.ID > closed.ID) {
				snapshot := s.Task
				closed = &snapshot
			}
			continue
		}
		owner := AskingThread(s.Comments)
		if owner == "" || (owner != req.Thread && owner != req.Owner) {
			return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: card must belong to the filing thread or --owner-thread", ErrInvalid))
		}
		if v.State != "open" {
			return CardResult{}, fmt.Errorf("%w: card state unavailable", ErrHomeDown)
		}
		if _, e = ParseCard(edited); e != nil {
			return CardResult{}, errors.Join(errNoCardWritten, fmt.Errorf("%w: updated card does not parse: %v", ErrInvalid, e))
		}
		res := CardResult{ID: s.Task.ID, Key: c.Request.Key, Project: project, Replay: true}
		if unchanged {
			if f.ReadbackTimeout > 0 {
				return f.withCardKey(ctx, res)
			}
			return res, nil
		}
		if err := f.CheckUI(req); err != nil {
			return res, errors.Join(errNoCardWritten, err)
		}
		if req.beforeBodyWrite != nil {
			if err := req.beforeBodyWrite(); err != nil {
				return CardResult{}, errors.Join(errNoCardWritten, err)
			}
		}
		if err := f.ensureAttachments(ctx, req, s.Task.ID); err != nil {
			return res, err
		}

		if req.Move != nil {
			if e = f.ensureLabelNamed(ctx, project, MoveLabel); e != nil {
				return CardResult{}, e
			}
		}
		dir, e := os.MkdirTemp("", "autarch-needsmk-")
		if e != nil {
			return CardResult{}, e
		}
		defer os.RemoveAll(dir)
		file := filepath.Join(dir, "description.md")
		if e = os.WriteFile(file, []byte(edited), 0600); e != nil {
			return CardResult{}, e
		}
		args := []string{"tasks", "update", s.Task.ID, "--title", req.Title, "--description-file", file, "--json"}
		if req.Move != nil {
			args = append(args, "--add-label", MoveLabel)
		} else if c.Move != nil {
			args = append(args, "--remove-label", MoveLabel)
		}
		if e = f.call(ctx, req.Thread, nil, args...); e != nil {
			return CardResult{}, e
		}
		res.Updated = true
		if req.afterUpdate != nil {
			if err := req.afterUpdate(res); err != nil {
				return res, fmt.Errorf("%w: card %s updated but delivery state could not be recorded: %v", ErrOutcomeUnknown, s.Task.ID, err)
			}
		}
		// Tasks has no conditional update tied to Home's pick. Detect a pick
		// observed after the write and report it; never roll back over that pick.
		if repaired {
			// The routing comment was just restored, so Home may not have
			// indexed this card yet. Wait before checking its ruling state.
			// Even callers that disable ordinary key readback need this wait.
			readback := *f
			if readback.ReadbackTimeout <= 0 {
				readback.ReadbackTimeout = f.timeout()
			}
			var callerDeadline bool
			res.CardKey, callerDeadline, e = readback.awaitCardKey(ctx, res.ID, res.Project)
			if e != nil {
				return res, fmt.Errorf("%w: card %s updated but Home could not confirm its ruling state: %v", ErrOutcomeUnknown, res.ID, e)
			}
			if res.CardKey == "" {
				if errors.Is(ctx.Err(), context.Canceled) {
					return res, fmt.Errorf("%w: card %s updated but Home could not confirm its card or ruling state: wait was cancelled", ErrOutcomeUnknown, res.ID)
				}
				if callerDeadline || errors.Is(ctx.Err(), context.DeadlineExceeded) {
					return res, fmt.Errorf("%w: card %s updated but Home could not confirm its card or ruling state before the caller's deadline", ErrOutcomeUnknown, res.ID)
				}
				return res, fmt.Errorf("%w: card %s updated but Home could not confirm its card or ruling state within %s", ErrOutcomeUnknown, res.ID, readback.ReadbackTimeout)
			}
		}
		after, readErr := f.cardInProject(ctx, s.Task.ID, project)
		if readErr != nil {
			return CardResult{}, fmt.Errorf("%w: card %s updated but Home could not confirm its ruling state: %v", ErrOutcomeUnknown, s.Task.ID, readErr)
		}
		if after.State == "ruled" || after.DecisionState == "ruled" || after.DecisionState == "picked" {
			return CardResult{}, fmt.Errorf("%w: card %s was updated while a pick was recorded; inspect the card before further edits", ErrAlreadyRuled, s.Task.ID)
		}
		if after.State == "closed" {
			return res, fmt.Errorf("%w: card %s was updated while Home closed it; inspect the card before further edits", ErrOutcomeUnknown, s.Task.ID)
		}
		if f.ReadbackTimeout > 0 && res.CardKey == "" {
			return f.withCardKey(ctx, res)
		}
		return res, nil
	}
	if closed != nil {
		req.Key = refileRequestKey(req.Thread, ident, closed.ID)
	}
	return f.fileCardReadback(ctx, req)
}

// refileRequestKey binds the new generation to its filing thread and the closed
// predecessor. Unlike a random key it proves who may repair missing routing,
// even when that caller's next attempt changes the content.
func refileRequestKey(thread, ident, predecessor string) string {
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(predecessor)))
	return refileKeyWithDigest(thread, ident, digest)
}

// Keep the predecessor digest in the key so deleting the closed task cannot
// erase the repair proof. The derived part still binds the thread and immutable
// request identity; the digest alone never authorizes repair.
func refileKeyWithDigest(thread, ident, digest string) string {
	return DerivedKey(thread, ident+"\x00closed:"+digest) + ":closed:" + digest
}

func matchesRefileRequestKey(key, thread, ident string) bool {
	_, digest, ok := strings.Cut(key, ":closed:")
	return ok && len(digest) == 64 && key == refileKeyWithDigest(thread, ident, digest)
}
