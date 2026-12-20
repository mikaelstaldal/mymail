package repository

import (
	"context"
	"database/sql"
	"errors"

	oas "github.com/mikaelstaldal/mymail/internal/api"
)

// rendererEligibleSQL is the SQL form of renderer eligibility: a browser
// renderer can run for, or be selected on, a message that has stored raw
// content and is outside Drafts (3) and Scheduled (5). It is selected as
// MessageDetail.renderer_eligible and enforced by the mutations below, so
// the two cannot disagree.
const rendererEligibleSQL = `(raw IS NOT NULL AND folder_id NOT IN (3, 5))`

// ErrRendererIneligible is returned when a renderer selection or reapplication
// targets a message without stored raw content, or in Drafts or Scheduled.
var ErrRendererIneligible = errors.New("message is not eligible for a renderer")

// ErrInvalidIDs is returned for an empty or over-long bulk ID list.
var ErrInvalidIDs = errors.New("ids must contain 1 to 1000 ids")

// maxBulkIDs mirrors the maxItems: 1000 bound on every bulk endpoint.
const maxBulkIDs = 1000

// SetRenderer sets (non-nil rendererID) or clears (nil) one message's renderer
// selection. Setting requires an eligible message; clearing is allowed for any
// existing message. Registration of the identifier is the caller's concern —
// the repository has no access to the registry.
func (r *MessageRepository) SetRenderer(ctx context.Context, id int64, rendererID *string) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck
	// Take the writer lock first: upgrading a read snapshot to a write can fail
	// with SQLITE_BUSY instead of waiting when another writer commits between.
	if _, err := tx.ExecContext(ctx, `UPDATE messages SET id = id WHERE 0`); err != nil {
		return err
	}
	var eligible bool
	err = tx.QueryRowContext(ctx, `SELECT `+rendererEligibleSQL+` FROM messages WHERE id = ?`, id).Scan(&eligible)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var value any
	if rendererID != nil {
		if !eligible {
			return ErrRendererIneligible
		}
		value = *rendererID
	}
	if _, err := tx.ExecContext(ctx, `UPDATE messages SET renderer_id = ? WHERE id = ?`, value, id); err != nil {
		return err
	}
	return tx.Commit()
}

// ReapplyRenderers recomputes the renderer selection of every listed message
// from one consistent snapshot of the filters. select_ receives the stored raw
// message and the filters, ordered as at delivery, and returns the selection
// (nil clears it); an error from it aborts the whole request.
//
// All-or-nothing: ids holds 1–1000 entries (duplicates count toward the cap
// but are evaluated once); ErrNotFound if any message is missing and
// ErrRendererIneligible if any is ineligible. Every message is validated and
// every selection computed before the first update, and the whole operation
// runs under the writer lock, so a concurrent deletion either completes first
// (404) or waits until this commits — it can never leave a partial update.
func (r *MessageRepository) ReapplyRenderers(ctx context.Context, ids []int64, select_ func(raw []byte, filters []oas.Filter) (*string, error)) error {
	if len(ids) == 0 || len(ids) > maxBulkIDs {
		return ErrInvalidIDs
	}
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck

	// Take the writer lock before the first read, so the filter snapshot and
	// the messages read below cannot change before commit.
	if _, err := tx.ExecContext(ctx, `UPDATE messages SET id = id WHERE 0`); err != nil {
		return err
	}

	rows, err := tx.QueryContext(ctx, filterSelectSQL+` ORDER BY position ASC, id ASC`)
	if err != nil {
		return err
	}
	var filters []oas.Filter
	for rows.Next() {
		f, err := scanFilter(rows.Scan)
		if err != nil {
			rows.Close()
			return err
		}
		filters = append(filters, f)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}

	type change struct {
		id    int64
		value any
	}
	changes := make([]change, 0, len(ids))
	seen := make(map[int64]bool, len(ids))
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		var raw []byte
		var eligible bool
		err := tx.QueryRowContext(ctx, `SELECT raw, `+rendererEligibleSQL+` FROM messages WHERE id = ?`, id).Scan(&raw, &eligible)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !eligible {
			return ErrRendererIneligible
		}
		selected, err := select_(raw, filters)
		if err != nil {
			return err
		}
		var value any
		if selected != nil {
			value = *selected
		}
		changes = append(changes, change{id, value})
	}

	for _, c := range changes {
		res, err := tx.ExecContext(ctx, `UPDATE messages SET renderer_id = ? WHERE id = ?`, c.value, c.id)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return ErrNotFound
		}
	}
	return tx.Commit()
}
