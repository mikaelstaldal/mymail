package lda

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mikaelstaldal/mymail/internal/api"
	"github.com/mikaelstaldal/mymail/internal/model"
	"github.com/mikaelstaldal/mymail/internal/repository"
)

func ptrRenderer(s string) *string { return &s }

func rendererFilter(id string, stop bool) api.Filter {
	return api.Filter{MatchSubject: "report", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString(id), Stop: stop}
}

func TestRendererRulesPreserveBoundaries(t *testing.T) {
	pm, err := ParseMessage([]byte("From: a@example.com\r\nSubject: report\r\n\r\nbody"))
	require.NoError(t, err)
	for _, tc := range []struct {
		name    string
		filters []api.Filter
		want    *string
	}{
		{"no filters", nil, nil},
		{"last wins", []api.Filter{rendererFilter("first", false), rendererFilter("last", false)}, ptrRenderer("last")},
		{"renderer stop", []api.Filter{rendererFilter("first", true), rendererFilter("last", false)}, ptrRenderer("first")},
		{"other action stop", []api.Filter{rendererFilter("first", false),
			{MatchSubject: "report", Action: api.FilterActionMove, FolderID: api.NewOptNilInt(100), Stop: true},
			rendererFilter("last", false)}, ptrRenderer("first")},
		{"other action without stop continues", []api.Filter{
			{MatchSubject: "report", Action: api.FilterActionMarkRead},
			rendererFilter("last", false)}, ptrRenderer("last")},
		{"drop clears and ends evaluation without stop", []api.Filter{rendererFilter("first", false),
			{MatchSubject: "report", Action: api.FilterActionDrop}, rendererFilter("last", false)}, nil},
		{"non-matching drop is ignored", []api.Filter{
			{MatchSubject: "other", Action: api.FilterActionDrop, Stop: true}, rendererFilter("first", false)}, ptrRenderer("first")},
		{"non-matching stop is not a boundary", []api.Filter{
			{MatchSubject: "other", Action: api.FilterActionTrash, Stop: true}, rendererFilter("first", true)}, ptrRenderer("first")},
		{"non-matching renderer", []api.Filter{{MatchSubject: "other", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("first")}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) { assert.Equal(t, tc.want, RendererSelection(pm, tc.filters)) })
	}
}

func storedRenderer(t *testing.T, db *sql.DB, messageID string) sql.NullString {
	t.Helper()
	var selected sql.NullString
	require.NoError(t, db.QueryRow(`SELECT renderer_id FROM messages WHERE message_id = ?`, messageID).Scan(&selected))
	return selected
}

// The selection is written by the delivery INSERT; a duplicate creates none.
// A filter naming a renderer that is not (or no longer) registered still
// stores its identifier: delivery never reads the registry.
func TestRendererDeliveryPersistenceAndDuplicate(t *testing.T) {
	db := openLDATestDB(t)
	createFilter(t, db, api.Filter{MatchFrom: "example.com", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("missing-registration"), Stop: false})
	createFilter(t, db, api.Filter{MatchFrom: "example.com", Action: api.FilterActionTrash, Stop: true})
	raw := []byte("From: sender@example.com\r\nMessage-ID: <renderer@example.com>\r\nSubject: report\r\n\r\nbody")
	require.Equal(t, 0, runCore(db, raw))

	// A duplicate must not create a second row, nor touch the first's selection.
	_, err := db.Exec(`UPDATE messages SET renderer_id = NULL`)
	require.NoError(t, err)
	require.Equal(t, 0, runCore(db, raw))

	var id, folder, count int
	require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM messages`).Scan(&count))
	assert.Equal(t, 1, count)
	require.NoError(t, db.QueryRow(`SELECT id, folder_id FROM messages`).Scan(&id, &folder))
	assert.Equal(t, 4, folder, "the trash rule after the non-stopping renderer rule still ran")
	assert.False(t, storedRenderer(t, db, "renderer@example.com").Valid)

	_, err = db.Exec(`DELETE FROM messages`)
	require.NoError(t, err)
	require.Equal(t, 0, runCore(db, raw))
	assert.Equal(t, "missing-registration", storedRenderer(t, db, "renderer@example.com").String)
	var newID int64
	require.NoError(t, db.QueryRow(`SELECT id FROM messages`).Scan(&newID))
	msg, err := repository.NewMessageRepository(db).GetMessageDetail(context.Background(), newID)
	require.NoError(t, err)
	assert.True(t, msg.RendererEligible, "delivered mail in Trash is eligible")
	assert.Equal(t, "missing-registration", msg.RendererID.String)
}

func TestRendererDeliveryDoesNotChangeFolderReadOrContents(t *testing.T) {
	db := openLDATestDB(t)
	createFilter(t, db, rendererFilter("dmarc", true))
	raw := []byte("From: a@example.com\r\nMessage-ID: <plain@example.com>\r\nSubject: report\r\n\r\nbody text\r\n")
	require.Equal(t, 0, runCore(db, raw))
	var folder, read int
	var body string
	var stored []byte
	require.NoError(t, db.QueryRow(`SELECT folder_id, read, body_text, raw FROM messages`).Scan(&folder, &read, &body, &stored))
	assert.Equal(t, 1, folder)
	assert.Equal(t, 0, read)
	assert.Equal(t, "body text\r\n", body)
	assert.Equal(t, raw, stored)
	assert.Equal(t, "dmarc", storedRenderer(t, db, "plain@example.com").String)
}

// Reapplication must select exactly what delivery selected for the same
// filters, including for messages whose From header is repeated or malformed:
// both parse the stored raw message's header with the same code and evaluate
// the same rules.
func TestRendererReapplicationMatchesDelivery(t *testing.T) {
	headers := []struct{ name, from string }{
		{"single", "From: sender@example.com\r\n"},
		{"display name address", "From: \"x@example.com\" <evil@attacker.example>\r\n"},
		{"repeated From", "From: other@attacker.example\r\nFrom: sender@example.com\r\n"},
		{"two mailboxes", "From: other@attacker.example, sender@example.com\r\n"},
		{"malformed", "From: \"Example\" <a@b..c>\r\n"},
	}
	filterSets := map[string][]api.Filter{
		"by sender domain": {{MatchFrom: "example.com", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("dmarc"), Stop: false}},
		"by recipient":     {{MatchTo: "reports@", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("dmarc")}},
		"drop after renderer": {
			{MatchSubject: "report", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("dmarc")},
			{MatchFrom: "attacker.example", Action: api.FilterActionDrop},
		},
		"stopping rule before renderer": {
			{MatchFrom: "sender@example.com", Action: api.FilterActionMarkRead, Stop: true},
			{MatchSubject: "report", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("dmarc")},
		},
	}
	n := 0
	for setName, filters := range filterSets {
		for _, h := range headers {
			t.Run(setName+"/"+h.name, func(t *testing.T) {
				db := openLDATestDB(t)
				for _, f := range filters {
					createFilter(t, db, f)
				}
				n++
				msgID := fmt.Sprintf("parity%d@example.com", n)
				raw := []byte(h.from + "To: Reports <reports@example.org>\r\nSubject: report\r\nMessage-ID: <" + msgID + ">\r\n\r\nbody\r\n")
				require.Equal(t, 0, runCore(db, raw))

				pm, err := ParseFilterHeaders(raw) // what reapplication parses
				require.NoError(t, err)
				stored, err := repository.NewFilterRepository(db).ListFilters(context.Background())
				require.NoError(t, err)
				want := RendererSelection(pm, stored)

				var count int
				require.NoError(t, db.QueryRow(`SELECT COUNT(*) FROM messages WHERE message_id = ?`, msgID).Scan(&count))
				if count == 0 {
					assert.Nil(t, want, "a message dropped at delivery has no selection on reapplication either")
					return
				}
				got := storedRenderer(t, db, msgID)
				if want == nil {
					assert.False(t, got.Valid)
				} else {
					assert.Equal(t, *want, got.String)
				}
			})
		}
	}
}

// Imports never apply filters, so they never select a renderer.
func TestImportDoesNotSelectRenderer(t *testing.T) {
	db := openImportTestDB(t)
	createFilter(t, db, api.Filter{MatchFrom: "example.com", Action: api.FilterActionUseRenderer, RendererID: api.NewOptNilString("dmarc")})
	path := filepath.Join(t.TempDir(), "in.mbox")
	require.NoError(t, os.WriteFile(path, []byte(
		"From sender@example.com Mon Jan 15 12:30:00 2024\r\n"+
			"From: sender@example.com\r\nSubject: report\r\nMessage-ID: <imported@example.com>\r\n\r\nbody\r\n"), 0o600))
	imported, _, err := importMbox(path, 1, db)
	require.NoError(t, err)
	require.Equal(t, 1, imported)
	assert.False(t, storedRenderer(t, db, "imported@example.com").Valid)
}

// deepMIME is a message whose header is ordinary but whose MIME structure
// exceeds maxMIMEDepth, so ParseMessage rejects it.
func deepMIME(header string) []byte {
	var b strings.Builder
	b.WriteString(header)
	b.WriteString("MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b0\r\n\r\n")
	for i := 0; i <= maxMIMEDepth+1; i++ {
		fmt.Fprintf(&b, "--b%d\r\nContent-Type: multipart/mixed; boundary=b%d\r\n\r\n", i, i+1)
	}
	b.WriteString("--b" + fmt.Sprint(maxMIMEDepth+2) + "\r\nContent-Type: text/plain\r\n\r\nx\r\n")
	for i := maxMIMEDepth + 2; i >= 0; i-- {
		fmt.Fprintf(&b, "--b%d--\r\n", i)
	}
	return []byte(b.String())
}

// ParseFilterHeaders, which renderer reapplication uses, must yield exactly
// the filter-matching fields ParseMessage (delivery) yields, and fail where
// ParseMessage fails on the header.
func TestParseFilterHeadersMatchesParseMessage(t *testing.T) {
	headers := []string{
		"From: sender@example.com\r\nTo: reports@example.org\r\nSubject: report\r\n",
		"From: \"x@example.com\" <evil@attacker.example>\r\nSubject: s\r\n",
		"From: other@attacker.example\r\nFrom: sender@example.com\r\n",
		"From: other@attacker.example, sender@example.com\r\n",
		"From: \"Example\" <a@b..c>\r\n",
		"From: =?UTF-8?B?w4VzYQ==?= <asa@example.se>\r\nSubject: =?ISO-8859-1?Q?R=E4kning?=\r\n",
		"From: a@example.com\r\nSubject: =?x-unknown?Q?abc?=\r\n",
		"From: a@example.com\r\nTo: one@example.com\r\nTo: two@example.com\r\nCc: =?UTF-8?Q?C=C3=A9?= <c@example.com>, d@example.com\r\n",
		"From: a@example.com\r\nSubject: folded\r\n  subject line\r\nCc: undisclosed-recipients:;\r\n",
		"To: nobody@example.com\r\n",
		"from: lower@example.com\r\nSUBJECT: upper\r\n",
		"From: \u202eevil@example.com\r\n",
	}
	filterFields := func(pm *model.ParsedMessage) model.ParsedMessage {
		return model.ParsedMessage{FromAddr: pm.FromAddr, FromAddresses: pm.FromAddresses,
			ToAddr: pm.ToAddr, CcAddr: pm.CcAddr, Subject: pm.Subject}
	}
	for i, h := range headers {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			raw := []byte(h + "Message-ID: <p@example.com>\r\n\r\nbody\r\n")
			full, err := ParseMessage(raw)
			require.NoError(t, err)
			got, err := ParseFilterHeaders(raw)
			require.NoError(t, err)
			assert.Equal(t, filterFields(full), *got)

			// The body is never parsed: a MIME structure that delivery
			// rejects still yields the same header fields.
			deep := deepMIME(h)
			_, err = ParseMessage(deep)
			require.Error(t, err, "the fixture must exceed the MIME limits")
			gotDeep, err := ParseFilterHeaders(deep)
			require.NoError(t, err)
			assert.Equal(t, filterFields(full), *gotDeep)
		})
	}

	for name, raw := range map[string][]byte{
		"not a header":   []byte("this is not a header line\r\n\r\nbody"),
		"empty":          {},
		"bad header key": []byte("From a@example.com\r\n\r\nbody"),
		"oversized":      append([]byte("From: a@example.com\r\n\r\n"), make([]byte, MaxMessageBytes)...),
	} {
		t.Run(name, func(t *testing.T) {
			_, fullErr := ParseMessage(raw)
			_, headerErr := ParseFilterHeaders(raw)
			assert.Error(t, fullErr)
			assert.Error(t, headerErr)
		})
	}
}
