package repository

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	oas "github.com/mikaelstaldal/mymail/internal/api"
)

// insertRendererMsg inserts a message with the given folder, raw content
// (nil for none) and renderer selection ("" for none).
func insertRendererMsg(t *testing.T, db *sql.DB, folderID int, raw []byte, renderer string) int64 {
	t.Helper()
	var sel any
	if renderer != "" {
		sel = renderer
	}
	res, err := db.Exec(`INSERT INTO messages(folder_id, from_addr, to_addr, subject, date, raw, created_at, updated_at, renderer_id)
		VALUES (?, 'a@example.com', 'b@example.com', 's', '2026-01-01T00:00:00Z', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
		folderID, raw, sel)
	require.NoError(t, err)
	id, err := res.LastInsertId()
	require.NoError(t, err)
	return id
}

func rendererOf(t *testing.T, db *sql.DB, id int64) sql.NullString {
	t.Helper()
	var s sql.NullString
	require.NoError(t, db.QueryRow(`SELECT renderer_id FROM messages WHERE id = ?`, id).Scan(&s))
	return s
}

var rawMsg = []byte("From: a@example.com\r\nSubject: s\r\n\r\nbody\r\n")

func TestRendererEligibilityInMessageDetail(t *testing.T) {
	db := openTestDB(t)
	r := NewMessageRepository(db)
	for _, tc := range []struct {
		name     string
		folder   int
		raw      []byte
		eligible bool
	}{
		{"inbox with raw", 1, rawMsg, true},
		{"sent with raw", 2, rawMsg, true},
		{"trash with raw", 4, rawMsg, true},
		{"junk with raw", 7, rawMsg, true},
		{"inbox without raw", 1, nil, false},
		{"drafts", 3, nil, false},
		{"drafts even with raw", 3, rawMsg, false},
		{"scheduled", 5, rawMsg, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := insertRendererMsg(t, db, tc.folder, tc.raw, "dmarc")
			m, err := r.GetMessageDetail(context.Background(), id)
			require.NoError(t, err)
			assert.Equal(t, tc.eligible, m.RendererEligible)
			assert.Equal(t, "dmarc", m.RendererID.String, "selection is reported regardless of eligibility")
			full, err := r.GetMessage(context.Background(), id)
			require.NoError(t, err)
			assert.Equal(t, tc.eligible, full.RendererEligible)
		})
	}
}

func TestSetRenderer(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	r := NewMessageRepository(db)
	inbox := insertRendererMsg(t, db, 1, rawMsg, "")
	draft := insertRendererMsg(t, db, 3, nil, "stale")
	scheduled := insertRendererMsg(t, db, 5, rawMsg, "")

	require.NoError(t, r.SetRenderer(ctx, inbox, ptr("dmarc")))
	assert.Equal(t, "dmarc", rendererOf(t, db, inbox).String)
	require.NoError(t, r.SetRenderer(ctx, inbox, nil))
	assert.False(t, rendererOf(t, db, inbox).Valid)

	assert.ErrorIs(t, r.SetRenderer(ctx, draft, ptr("dmarc")), ErrRendererIneligible)
	assert.ErrorIs(t, r.SetRenderer(ctx, scheduled, ptr("dmarc")), ErrRendererIneligible)
	assert.Equal(t, "stale", rendererOf(t, db, draft).String)
	require.NoError(t, r.SetRenderer(ctx, draft, nil), "clearing is allowed on any existing message")
	assert.False(t, rendererOf(t, db, draft).Valid)

	assert.ErrorIs(t, r.SetRenderer(ctx, 99999, nil), ErrNotFound)
	assert.ErrorIs(t, r.SetRenderer(ctx, 99999, ptr("dmarc")), ErrNotFound)
}

func ptr(s string) *string { return &s }

func selectConst(v *string) func([]byte, []oas.Filter) (*string, error) {
	return func([]byte, []oas.Filter) (*string, error) { return v, nil }
}

func TestReapplyRenderersAllOrNothing(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	r := NewMessageRepository(db)
	a := insertRendererMsg(t, db, 1, rawMsg, "old")
	b := insertRendererMsg(t, db, 4, rawMsg, "")
	draft := insertRendererMsg(t, db, 3, nil, "")
	noRaw := insertRendererMsg(t, db, 1, nil, "")

	unchanged := func() {
		t.Helper()
		assert.Equal(t, "old", rendererOf(t, db, a).String)
		assert.False(t, rendererOf(t, db, b).Valid)
	}

	assert.ErrorIs(t, r.ReapplyRenderers(ctx, []int64{a, b, 99999}, selectConst(ptr("new"))), ErrNotFound)
	unchanged()
	assert.ErrorIs(t, r.ReapplyRenderers(ctx, []int64{a, b, draft}, selectConst(ptr("new"))), ErrRendererIneligible)
	unchanged()
	assert.ErrorIs(t, r.ReapplyRenderers(ctx, []int64{a, noRaw}, selectConst(ptr("new"))), ErrRendererIneligible)
	unchanged()

	// An error computing the last selection leaves the earlier ones unwritten.
	boom := errors.New("unparseable")
	calls := 0
	err := r.ReapplyRenderers(ctx, []int64{b, a}, func([]byte, []oas.Filter) (*string, error) {
		calls++
		if calls == 2 {
			return nil, boom
		}
		return ptr("new"), nil
	})
	assert.ErrorIs(t, err, boom)
	unchanged()

	assert.ErrorIs(t, r.ReapplyRenderers(ctx, nil, selectConst(nil)), ErrInvalidIDs)
	over := make([]int64, 1001)
	for i := range over {
		over[i] = a
	}
	assert.ErrorIs(t, r.ReapplyRenderers(ctx, over, selectConst(nil)), ErrInvalidIDs, "duplicates count toward the cap")
	unchanged()

	// 1000 duplicate IDs are accepted and evaluate the message once.
	calls = 0
	require.NoError(t, r.ReapplyRenderers(ctx, over[:1000], func([]byte, []oas.Filter) (*string, error) {
		calls++
		return ptr("new"), nil
	}))
	assert.Equal(t, 1, calls)
	assert.Equal(t, "new", rendererOf(t, db, a).String)

	require.NoError(t, r.ReapplyRenderers(ctx, []int64{a, b}, selectConst(nil)))
	assert.False(t, rendererOf(t, db, a).Valid, "nil clears")
	assert.False(t, rendererOf(t, db, b).Valid)
}

// The selector receives the stored raw message and every filter, in
// evaluation order, from one snapshot.
func TestReapplyRenderersInputs(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	r := NewMessageRepository(db)
	fr := NewFilterRepository(db)
	second, err := fr.CreateFilter(ctx, oas.Filter{MatchSubject: "x", Action: oas.FilterActionUseRenderer,
		RendererID: oas.NewOptNilString("dmarc"), Stop: false}, oas.NewOptInt(5))
	require.NoError(t, err)
	first, err := fr.CreateFilter(ctx, oas.Filter{MatchFrom: "y", Action: oas.FilterActionDrop, Stop: true}, oas.NewOptInt(1))
	require.NoError(t, err)
	id := insertRendererMsg(t, db, 1, rawMsg, "")

	var gotRaw []byte
	var gotFilters []oas.Filter
	require.NoError(t, r.ReapplyRenderers(ctx, []int64{id}, func(raw []byte, filters []oas.Filter) (*string, error) {
		gotRaw, gotFilters = raw, filters
		return nil, nil
	}))
	assert.Equal(t, rawMsg, gotRaw)
	require.Len(t, gotFilters, 2)
	assert.Equal(t, first.ID, gotFilters[0].ID)
	assert.Equal(t, second.ID, gotFilters[1].ID)
	assert.Equal(t, "dmarc", gotFilters[1].RendererID.Or(""))
}

func TestFilterRendererRoundTripAndShape(t *testing.T) {
	ctx := context.Background()
	fr := NewFilterRepository(openTestDB(t))
	created, err := fr.CreateFilter(ctx, oas.Filter{MatchFrom: "example.com", Action: oas.FilterActionUseRenderer,
		RendererID: oas.NewOptNilString("dmarc")}, oas.OptInt{})
	require.NoError(t, err)
	got, err := fr.GetFilter(ctx, int64(created.ID))
	require.NoError(t, err)
	assert.Equal(t, "dmarc", got.RendererID.Or(""))

	move := makeFilter(oas.FilterActionMarkRead, "example.com", "", "")
	listed, err := fr.CreateFilter(ctx, move, oas.OptInt{})
	require.NoError(t, err)
	got, err = fr.GetFilter(ctx, int64(listed.ID))
	require.NoError(t, err)
	assert.True(t, got.RendererID.IsNull(), "non-renderer filters report renderer_id null")

	_, err = fr.CreateFilter(ctx, oas.Filter{MatchFrom: "x", Action: oas.FilterActionUseRenderer}, oas.OptInt{})
	assert.ErrorIs(t, err, ErrInvalidFilter, "use_renderer needs an identifier")
	withID := makeFilter(oas.FilterActionTrash, "x", "", "")
	withID.RendererID = oas.NewOptNilString("dmarc")
	_, err = fr.CreateFilter(ctx, withID, oas.OptInt{})
	assert.ErrorIs(t, err, ErrInvalidFilter, "other actions must not carry an identifier")
	_, err = fr.UpdateFilter(ctx, int64(created.ID), withID)
	assert.ErrorIs(t, err, ErrInvalidFilter)
}
