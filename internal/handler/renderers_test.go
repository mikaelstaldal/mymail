package handler_test

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mikaelstaldal/mymail/internal/api"
	"github.com/mikaelstaldal/mymail/internal/handler"
	"github.com/mikaelstaldal/mymail/internal/lda"
	"github.com/mikaelstaldal/mymail/internal/renderers"
	"github.com/mikaelstaldal/mymail/internal/repository"
)

// writeRegistration writes one registration directory under root.
func writeRegistration(t *testing.T, root, id, revision string, protocol int, raw bool) {
	t.Helper()
	dir := filepath.Join(root, id)
	require.NoError(t, os.MkdirAll(dir, 0o755))
	manifest := fmt.Sprintf(`{"id":%q,"name":"Renderer %s","revision":%q,"protocol":%d,"permissions":{"raw":%t},"scripts":["render.js"]}`,
		id, id, revision, protocol, raw)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifest), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "render.js"), []byte("window.renderMessage = function () {};\n"), 0o644))
}

// rendererServer wires the full stack with a registry loaded from root
// ("" for none, as when the server runs without -renderers).
func rendererServer(t *testing.T, db *sql.DB, root string) http.Handler {
	t.Helper()
	h := handler.New(
		repository.NewFolderRepository(db),
		repository.NewMessageRepository(db),
		repository.NewAttachmentRepository(db),
		repository.NewDraftRepository(db),
		repository.NewContactRepository(db),
		repository.NewIdentityRepository(db),
		repository.NewFilterRepository(db),
		repository.NewSpamFilterRepository(db),
		"",
	)
	registry, err := renderers.Load(root)
	require.NoError(t, err)
	h.SetRenderers(registry)
	srv, err := api.NewServer(h, api.WithMiddleware(handler.MessageBodyFetchMetadata), api.WithErrorHandler(handler.WriteError))
	require.NoError(t, err)
	return srv
}

func dmarcRegistry(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	writeRegistration(t, root, "dmarc", "2026-12-20.1", 1, false)
	writeRegistration(t, root, "future", "1", 2, true)
	return root
}

func insertRawMessage(t *testing.T, db *sql.DB, folderID int, raw string, renderer string) int64 {
	t.Helper()
	var rawVal, sel any
	if raw != "" {
		rawVal = []byte(raw)
	}
	if renderer != "" {
		sel = renderer
	}
	res, err := db.Exec(`INSERT INTO messages(folder_id, from_addr, to_addr, subject, date, raw, read, created_at, updated_at, renderer_id)
		VALUES (?, 'stored@other.example', 'me@example.com', 'stored subject', '2026-01-01T00:00:00Z', ?, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
		folderID, rawVal, sel)
	require.NoError(t, err)
	id, err := res.LastInsertId()
	require.NoError(t, err)
	return id
}

func selectionOf(t *testing.T, db *sql.DB, id int64) sql.NullString {
	t.Helper()
	var s sql.NullString
	require.NoError(t, db.QueryRow(`SELECT renderer_id FROM messages WHERE id = ?`, id).Scan(&s))
	return s
}

func errorBody(t *testing.T, r *http.Response) string {
	t.Helper()
	var e struct {
		Error string `json:"error"`
	}
	decodeJSON(t, r, &e)
	return e.Error
}

const reportRaw = "From: reports@example.com\r\nTo: me@example.com\r\nSubject: Report Domain\r\nMessage-ID: <r1@example.com>\r\n\r\nbody\r\n"

func TestRenderersList(t *testing.T) {
	db := openTestDB(t)

	resp := do(rendererServer(t, db, ""), "GET", "/renderers", "")
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var empty []api.Renderer
	decodeJSON(t, resp, &empty)
	assert.NotNil(t, empty, "an empty registry is [] rather than null")
	assert.Empty(t, empty)

	resp = do(rendererServer(t, db, dmarcRegistry(t)), "GET", "/renderers", "")
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var raw []map[string]any
	decodeJSON(t, resp, &raw)
	require.Len(t, raw, 2)
	byID := map[string]map[string]any{}
	for _, r := range raw {
		byID[r["id"].(string)] = r
	}
	assert.Equal(t, map[string]any{"id": "dmarc", "name": "Renderer dmarc", "revision": "2026-12-20.1", "protocol": float64(1),
		"permissions": map[string]any{"raw": false}, "available": true}, byID["dmarc"])
	assert.Equal(t, false, byID["future"]["available"], "unsupported protocol registers as unavailable")
	assert.Equal(t, map[string]any{"raw": true}, byID["future"]["permissions"])
}

func TestRendererFilterValidation(t *testing.T) {
	db := openTestDB(t)
	srv := rendererServer(t, db, dmarcRegistry(t))

	for _, tc := range []struct {
		name, body string
		want       int
	}{
		{"registered", `{"match_from":"example.com","action":"use_renderer","renderer_id":"dmarc","stop":false}`, 201},
		{"registered but unavailable", `{"match_from":"example.com","action":"use_renderer","renderer_id":"future"}`, 201},
		{"unregistered", `{"match_from":"example.com","action":"use_renderer","renderer_id":"missing"}`, 400},
		{"bad pattern", `{"match_from":"example.com","action":"use_renderer","renderer_id":"DMARC"}`, 400},
		{"missing id", `{"match_from":"example.com","action":"use_renderer"}`, 400},
		{"null id", `{"match_from":"example.com","action":"use_renderer","renderer_id":null}`, 400},
		{"id on another action", `{"match_from":"example.com","action":"trash","renderer_id":"dmarc"}`, 400},
		{"null id on another action", `{"match_from":"example.com","action":"trash","renderer_id":null}`, 201},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp := do(srv, "POST", "/filters", tc.body)
			assert.Equal(t, tc.want, resp.StatusCode)
			if tc.want == 400 {
				assert.NotEmpty(t, errorBody(t, resp), "errors use the {error} shape")
			}
		})
	}

	resp := do(srv, "POST", "/filters", `{"match_from":"example.com","action":"use_renderer","renderer_id":"dmarc","stop":false}`)
	require.Equal(t, 201, resp.StatusCode)
	var created api.Filter
	decodeJSON(t, resp, &created)
	assert.Equal(t, "dmarc", created.RendererID.Or(""))
	assert.False(t, created.Stop)

	// Updating to an unregistered renderer, or keeping an identifier while
	// switching action, is rejected and leaves the filter unchanged.
	path := fmt.Sprintf("/filters/%d", created.ID)
	assert.Equal(t, 400, do(srv, "PUT", path, `{"match_from":"example.com","action":"use_renderer","renderer_id":"gone"}`).StatusCode)
	assert.Equal(t, 400, do(srv, "PUT", path, `{"match_from":"example.com","action":"mark_read","renderer_id":"dmarc"}`).StatusCode)
	resp = do(srv, "PUT", path, `{"match_from":"example.com","action":"mark_read"}`)
	require.Equal(t, 200, resp.StatusCode)
	var updated api.Filter
	decodeJSON(t, resp, &updated)
	assert.True(t, updated.RendererID.IsNull())
}

// A filter whose registration later disappears is still listed with its
// identifier; saving it again requires a registered renderer.
func TestRendererFilterOutlivesRegistration(t *testing.T) {
	db := openTestDB(t)
	root := dmarcRegistry(t)
	resp := do(rendererServer(t, db, root), "POST", "/filters", `{"match_subject":"report","action":"use_renderer","renderer_id":"dmarc"}`)
	require.Equal(t, 201, resp.StatusCode)
	var created api.Filter
	decodeJSON(t, resp, &created)

	require.NoError(t, os.RemoveAll(filepath.Join(root, "dmarc")))
	srv := rendererServer(t, db, root)
	resp = do(srv, "GET", "/filters", "")
	require.Equal(t, 200, resp.StatusCode)
	var list api.FiltersGetOK
	decodeJSON(t, resp, &list)
	require.Len(t, list.Items, 1)
	assert.Equal(t, "dmarc", list.Items[0].RendererID.Or(""))
	assert.Equal(t, 400, do(srv, "PUT", fmt.Sprintf("/filters/%d", created.ID),
		`{"match_subject":"report","action":"use_renderer","renderer_id":"dmarc"}`).StatusCode)
}

func TestMessageRendererSelection(t *testing.T) {
	db := openTestDB(t)
	srv := rendererServer(t, db, dmarcRegistry(t))
	inbox := insertRawMessage(t, db, 1, reportRaw, "")
	trash := insertRawMessage(t, db, 4, reportRaw, "")
	draft := insertRawMessage(t, db, 3, "", "")
	scheduled := insertRawMessage(t, db, 5, reportRaw, "")
	noRaw := insertRawMessage(t, db, 1, "", "dmarc")
	put := func(id int64, body string) *http.Response {
		return do(srv, "PUT", fmt.Sprintf("/messages/%d/renderer", id), body)
	}

	resp := put(inbox, `{"renderer_id":"dmarc"}`)
	assert.Equal(t, http.StatusNoContent, resp.StatusCode)
	assert.Equal(t, "dmarc", selectionOf(t, db, inbox).String)

	var detail map[string]any
	resp = do(srv, "GET", fmt.Sprintf("/messages/%d", inbox), "")
	require.Equal(t, 200, resp.StatusCode)
	decodeJSON(t, resp, &detail)
	assert.Equal(t, "dmarc", detail["renderer_id"])
	assert.Equal(t, true, detail["renderer_eligible"])

	assert.Equal(t, http.StatusNoContent, put(trash, `{"renderer_id":"future"}`).StatusCode, "unavailable but registered")
	assert.Equal(t, http.StatusNoContent, put(inbox, `{"renderer_id":null}`).StatusCode)
	assert.False(t, selectionOf(t, db, inbox).Valid)

	assert.Equal(t, 400, put(inbox, `{"renderer_id":"missing"}`).StatusCode)
	assert.Equal(t, 400, put(inbox, `{"renderer_id":"../x"}`).StatusCode)
	assert.Equal(t, 400, put(inbox, `{}`).StatusCode, "renderer_id is required")
	assert.Equal(t, 400, put(inbox, `{"renderer_id":1}`).StatusCode)
	assert.False(t, selectionOf(t, db, inbox).Valid)

	for _, id := range []int64{draft, scheduled, noRaw} {
		resp := put(id, `{"renderer_id":"dmarc"}`)
		assert.Equal(t, 400, resp.StatusCode)
		assert.Contains(t, errorBody(t, resp), "not eligible")
	}
	assert.Equal(t, "dmarc", selectionOf(t, db, noRaw).String)
	resp = do(srv, "GET", fmt.Sprintf("/messages/%d", noRaw), "")
	decodeJSON(t, resp, &detail)
	assert.Equal(t, false, detail["renderer_eligible"])
	assert.Equal(t, "dmarc", detail["renderer_id"], "an ineligible message still reports its selection")
	assert.Equal(t, http.StatusNoContent, put(noRaw, `{"renderer_id":null}`).StatusCode, "clearing ignores eligibility")
	assert.False(t, selectionOf(t, db, noRaw).Valid)

	assert.Equal(t, 404, put(99999, `{"renderer_id":null}`).StatusCode)
	assert.Equal(t, 404, put(99999, `{"renderer_id":"dmarc"}`).StatusCode)
}

// Selections are identifiers only: a restart with a new revision of the same
// registration keeps every selection, and the list reports the new revision,
// so existing messages run the currently installed code.
func TestRendererSelectionSurvivesRevisionChangeAndRemoval(t *testing.T) {
	db := openTestDB(t)
	root := t.TempDir()
	writeRegistration(t, root, "dmarc", "rev1", 1, false)
	id := insertRawMessage(t, db, 1, reportRaw, "")
	require.Equal(t, http.StatusNoContent, do(rendererServer(t, db, root), "PUT",
		fmt.Sprintf("/messages/%d/renderer", id), `{"renderer_id":"dmarc"}`).StatusCode)

	writeRegistration(t, root, "dmarc", "rev2", 1, false)
	srv := rendererServer(t, db, root)
	var list []api.Renderer
	decodeJSON(t, do(srv, "GET", "/renderers", ""), &list)
	require.Len(t, list, 1)
	assert.Equal(t, "rev2", list[0].Revision)
	assert.Equal(t, "dmarc", selectionOf(t, db, id).String)

	require.NoError(t, os.RemoveAll(filepath.Join(root, "dmarc")))
	srv = rendererServer(t, db, root)
	var detail map[string]any
	decodeJSON(t, do(srv, "GET", fmt.Sprintf("/messages/%d", id), ""), &detail)
	assert.Equal(t, "dmarc", detail["renderer_id"], "removing code preserves the selection")
}

func TestReapplyRenderers(t *testing.T) {
	db := openTestDB(t)
	srv := rendererServer(t, db, dmarcRegistry(t))
	reapply := func(ids ...int64) *http.Response {
		b, _ := json.Marshal(map[string]any{"ids": ids})
		return do(srv, "POST", "/messages/reapply-renderers", string(b))
	}
	_, err := db.Exec(`INSERT INTO folders(id,name,slug,position) VALUES(100,'Reports','reports',10)`)
	require.NoError(t, err)

	// Every non-renderer action matches and stops nothing; none may run.
	for _, body := range []string{
		`{"match_from":"example.com","action":"move","folder_id":100,"stop":false}`,
		`{"match_from":"example.com","action":"mark_read","stop":false}`,
		`{"match_from":"example.com","action":"trash","stop":false}`,
		`{"match_subject":"report domain","action":"use_renderer","renderer_id":"dmarc","stop":false}`,
	} {
		require.Equal(t, 201, do(srv, "POST", "/filters", body).StatusCode, body)
	}

	match := insertRawMessage(t, db, 1, reportRaw, "")
	other := insertRawMessage(t, db, 7, "From: x@unrelated.example\r\nSubject: hi\r\n\r\nb\r\n", "dmarc")
	resp := reapply(match, other, match)
	require.Equal(t, http.StatusNoContent, resp.StatusCode)
	assert.Equal(t, "dmarc", selectionOf(t, db, match).String)
	assert.False(t, selectionOf(t, db, other).Valid, "no match clears the selection")

	var folder, read, count int
	require.NoError(t, db.QueryRow(`SELECT folder_id, read FROM messages WHERE id = ?`, match).Scan(&folder, &read))
	assert.Equal(t, 1, folder, "move and trash are not executed")
	assert.Equal(t, 0, read, "mark_read is not executed")

	// Matching uses the stored raw headers, not the stored columns
	// (stored@other.example / "stored subject" match no filter).
	_, err = db.Exec(`UPDATE messages SET from_addr = 'reports@example.com', subject = 'Report Domain' WHERE id = ?`, other)
	require.NoError(t, err)
	require.Equal(t, http.StatusNoContent, reapply(other).StatusCode)
	assert.False(t, selectionOf(t, db, other).Valid)

	// A matching drop clears the selection but keeps the message.
	require.Equal(t, 201, do(srv, "POST", "/filters", `{"match_from":"reports@example.com","action":"drop","stop":false}`).StatusCode)
	require.Equal(t, http.StatusNoContent, reapply(match).StatusCode)
	assert.False(t, selectionOf(t, db, match).Valid)
	require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM messages WHERE id = ?`, match).Scan(&count))
	assert.Equal(t, 1, count, "drop does not delete stored mail")
}

func TestReapplyRenderersValidation(t *testing.T) {
	db := openTestDB(t)
	srv := rendererServer(t, db, dmarcRegistry(t))
	require.Equal(t, 201, do(srv, "POST", "/filters", `{"match_subject":"report","action":"use_renderer","renderer_id":"dmarc","stop":false}`).StatusCode)
	good := insertRawMessage(t, db, 1, reportRaw, "keep")
	draft := insertRawMessage(t, db, 3, "", "")
	scheduled := insertRawMessage(t, db, 5, reportRaw, "")
	unparseable := insertRawMessage(t, db, 1, "this is not a header line\r\n\r\nbody", "")
	post := func(body string) *http.Response { return do(srv, "POST", "/messages/reapply-renderers", body) }

	for _, tc := range []struct {
		name, body string
		want       int
	}{
		{"empty", `{"ids":[]}`, 400},
		{"missing ids", `{}`, 400},
		{"not integers", `{"ids":["1"]}`, 400},
		{"missing message", fmt.Sprintf(`{"ids":[%d,99999]}`, good), 404},
		{"draft", fmt.Sprintf(`{"ids":[%d,%d]}`, good, draft), 400},
		{"scheduled", fmt.Sprintf(`{"ids":[%d,%d]}`, good, scheduled), 400},
		{"unparseable raw", fmt.Sprintf(`{"ids":[%d,%d]}`, good, unparseable), 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp := post(tc.body)
			assert.Equal(t, tc.want, resp.StatusCode)
			assert.NotEmpty(t, errorBody(t, resp))
			assert.Equal(t, "keep", selectionOf(t, db, good).String, "a rejected request changes nothing")
		})
	}

	// Only the header is parsed: a message whose MIME structure delivery
	// would reject (nesting beyond the limit) is still reapplied.
	var deep strings.Builder
	deep.WriteString("From: reports@example.com\r\nSubject: Report Domain\r\nContent-Type: multipart/mixed; boundary=b0\r\n\r\n")
	for i := 0; i < 40; i++ {
		fmt.Fprintf(&deep, "--b%d\r\nContent-Type: multipart/mixed; boundary=b%d\r\n\r\n", i, i+1)
	}
	_, err := lda.ParseMessage([]byte(deep.String()))
	require.Error(t, err, "the fixture must be beyond what full parsing accepts")
	deepID := insertRawMessage(t, db, 1, deep.String(), "")
	assert.Equal(t, http.StatusNoContent, post(fmt.Sprintf(`{"ids":[%d]}`, deepID)).StatusCode)
	assert.Equal(t, "dmarc", selectionOf(t, db, deepID).String)

	ids := strings.TrimSuffix(strings.Repeat(fmt.Sprintf("%d,", good), 1001), ",")
	assert.Equal(t, 400, post(`{"ids":[`+ids+`]}`).StatusCode, "the cap counts duplicates")
	ids = strings.TrimSuffix(strings.Repeat(fmt.Sprintf("%d,", good), 1000), ",")
	assert.Equal(t, http.StatusNoContent, post(`{"ids":[`+ids+`]}`).StatusCode)
	assert.Equal(t, "dmarc", selectionOf(t, db, good).String)
}
