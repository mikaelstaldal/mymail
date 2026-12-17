package handler

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mikaelstaldal/mymail/internal/api"
	"github.com/mikaelstaldal/mymail/internal/attachmentname"
	"github.com/mikaelstaldal/mymail/internal/phishing"
	"github.com/mikaelstaldal/mymail/internal/repository"
	"github.com/mikaelstaldal/mymail/internal/senderauth"
)

func (h *Handler) FoldersFolderIDMessagesGet(ctx context.Context, params api.FoldersFolderIDMessagesGetParams) (api.FoldersFolderIDMessagesGetRes, error) {
	folderID := int64(params.FolderID)

	if err := h.folders.FolderExists(ctx, folderID); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return &api.Error{Error: "folder not found"}, nil
		}
		return nil, err
	}

	limit, offset := parsePagination(params.Limit, params.Offset)

	var unread, flagged *bool
	if v, ok := params.Unread.Get(); ok {
		unread = &v
	}
	if v, ok := params.Flagged.Get(); ok {
		flagged = &v
	}

	items, total, err := h.messages.ListMessages(ctx, folderID, limit, offset, unread, flagged)
	if err != nil {
		return nil, err
	}
	return &api.FoldersFolderIDMessagesGetOK{Total: total, Items: items}, nil
}

// searchSorts maps the wire enum onto the repository's. It must have an entry
// for every member of api.MessagesSearchGetSort — which is generated from
// openapi.yaml, so adding one there is what makes this incomplete.
// TestSearchSortsCoverTheEnum walks AllValues() and fails when it is.
var searchSorts = map[api.MessagesSearchGetSort]repository.SearchSort{
	api.MessagesSearchGetSortRelevance: repository.SortRelevance,
	api.MessagesSearchGetSortDateAsc:   repository.SortDateAsc,
	api.MessagesSearchGetSortDateDesc:  repository.SortDateDesc,
}

func (h *Handler) MessagesSearchGet(ctx context.Context, params api.MessagesSearchGetParams) (api.MessagesSearchGetRes, error) {
	q := strings.TrimSpace(params.Q)
	if q == "" {
		return &api.Error{Error: "q must contain at least one non-whitespace character"}, nil
	}
	if len([]rune(q)) > 500 {
		return &api.Error{Error: "q must not exceed 500 characters"}, nil
	}

	var folderID *int64
	if v, ok := params.FolderID.Get(); ok {
		id := int64(v)
		folderID = &id
	}

	var dateFrom, dateTo *time.Time
	if v, ok := params.DateFrom.Get(); ok {
		dateFrom = &v
	}
	if v, ok := params.DateTo.Get(); ok {
		dateTo = &v
	}

	// Address refinements: a blank value is "no filter" rather than "match
	// nothing", so the UI can send the fields unconditionally.
	fromAddr := optAddressFilter(params.FromAddr)
	toAddr := optAddressFilter(params.ToAddr)

	limit, offset := parsePagination(params.Limit, params.Offset)

	// The schema's enum and default mean ogen has already rejected anything else
	// and filled in "relevance" when the parameter is absent. The lookup is
	// unconditional rather than defaulted so that a member added to the enum but
	// not to searchSorts is a missing key rather than a silent relevance search;
	// TestSearchSortsCoverTheEnum turns that into a failing test.
	// Returned as an error, not an api.Error: this endpoint renders the latter
	// as 400, and a wire value with no entry here is our wiring gap, not a
	// malformed request. A 500 attributes it to the side that has to fix it.
	wireSort := params.Sort.Or(api.MessagesSearchGetSortRelevance)
	sort, ok := searchSorts[wireSort]
	if !ok {
		return nil, fmt.Errorf("no repository sort for %q; searchSorts is missing an entry", wireSort)
	}

	items, total, err := h.messages.SearchMessages(ctx, q, folderID, dateFrom, dateTo, fromAddr, toAddr, sort, limit, offset)
	if err != nil {
		// A search that exceeds the repository's internal timeout returns a
		// deadline error; surface it as a clean client error rather than a
		// generic 500. (Caller-cancelled requests use a different context error.)
		//
		// A date sort is the likelier one to get here and has a remedy of its
		// own, so it is offered: relevance streams out of the FTS index, while a
		// date ordering materialises and sorts the whole match set first (see
		// SearchSort.orderBy). Telling someone to narrow a query that already
		// works under Relevance would be the wrong advice.
		if errors.Is(err, context.DeadlineExceeded) {
			msg := "search timed out; please use a more specific query"
			if sort != repository.SortRelevance {
				msg += " or sort by relevance"
			}
			return &api.Error{Error: msg}, nil
		}
		return nil, err
	}
	return &api.MessagesSearchGetOK{Total: total, Items: items}, nil
}

func (h *Handler) MessagesIDGet(ctx context.Context, params api.MessagesIDGetParams) (api.MessagesIDGetRes, error) {
	ctx, release, err := h.messages.DetailReadSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	id := int64(params.ID)

	msg, err := h.messages.GetMessageDetail(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.Error{Error: "message not found"}, nil
	}
	if err != nil {
		return nil, err
	}

	attachments, err := h.attachments.ListAttachments(ctx, id)
	if err != nil {
		return nil, err
	}

	if phishing.Exempt(msg, phishing.Context{}) {
		return msg.ToOASMessage(attachments), nil
	}
	// Only DMARC-pass mail needs an early own-identity check. Other messages
	// can collect all candidate hosts before the single indexed history lookup.
	if senderauth.Decode(msg.SenderAuthentication).Dmarc == "pass" {
		preliminary, err := h.messages.WarningContext(ctx, msg.FromAddr)
		if err != nil {
			return nil, err
		}
		if phishing.Exempt(msg, preliminary) {
			return msg.ToOASMessage(attachments), nil
		}
	}
	links := phishing.Links(msg.BodyHTML)
	hosts := make([]string, 0, len(links))
	for _, link := range links {
		if host := phishing.LinkHost(link.Href); host != "" {
			hosts = append(hosts, host)
		}
	}
	warningContext, err := h.messages.WarningContext(ctx, msg.FromAddr, hosts...)
	if err != nil {
		return nil, err
	}
	detail := msg.ToOASMessage(attachments)
	detail.Warnings = phishing.ComputeWithLinks(msg, attachments, warningContext, links)
	return detail, nil
}

func (h *Handler) MessagesIDRawGet(ctx context.Context, params api.MessagesIDRawGetParams) (api.MessagesIDRawGetRes, error) {
	id := int64(params.ID)

	raw, err := h.messages.GetRawMessage(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.Error{Error: "message not found"}, nil
	}
	if err != nil {
		return nil, err
	}

	if raw == nil {
		return &api.MessagesIDRawGetOKApplicationJSONHeaders{
			Response: api.MessagesIDRawGetOKApplicationJSON{},
		}, nil
	}

	disp := fmt.Sprintf("attachment; filename=%d.eml", id)
	return &api.MessagesIDRawGetOKMessageRfc822Headers{
		ContentDisposition: api.NewOptString(disp),
		ContentLength:      api.NewOptInt64(int64(len(raw))),
		Response:           api.MessagesIDRawGetOKMessageRfc822{Data: bytes.NewReader(raw)},
	}, nil
}

func (h *Handler) MessagesIDThreadGet(ctx context.Context, params api.MessagesIDThreadGetParams) (api.MessagesIDThreadGetRes, error) {
	id := int64(params.ID)

	items, truncated, err := h.messages.GetMessageThread(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.Error{Error: "message not found"}, nil
	}
	if err != nil {
		return nil, err
	}

	return &api.MessagesIDThreadGetOK{Total: len(items), Truncated: truncated, Items: items}, nil
}

func (h *Handler) MessagesIDPatch(ctx context.Context, req *api.MessagesIDPatchReq, params api.MessagesIDPatchParams) (api.MessagesIDPatchRes, error) {
	id := int64(params.ID)

	fields := make(map[string]any)

	if newFolderID, ok := req.FolderID.Get(); ok {
		if newFolderID == 3 || newFolderID == 5 || newFolderID == 6 {
			return &api.MessagesIDPatchBadRequest{Error: "cannot move to this folder"}, nil
		}
		msg, err := h.messages.GetMessageDetail(ctx, id)
		if errors.Is(err, repository.ErrNotFound) {
			return &api.MessagesIDPatchNotFound{Error: "message not found"}, nil
		}
		if err != nil {
			return nil, err
		}
		if msg.FolderID == 3 || msg.FolderID == 5 || msg.FolderID == 6 {
			return &api.MessagesIDPatchBadRequest{Error: "cannot move from this folder"}, nil
		}
		fields["folder_id"] = int64(newFolderID)
	}

	if v, ok := req.Read.Get(); ok {
		fields["read"] = v
	}
	if v, ok := req.Flagged.Get(); ok {
		fields["flagged"] = v
	}

	msg, err := h.messages.UpdateMessage(ctx, id, fields)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDPatchNotFound{Error: "message not found"}, nil
	}
	if err != nil {
		return nil, err
	}

	return msg.ToOASMessageSummary(), nil
}

func (h *Handler) MessagesIDReadPut(ctx context.Context, params api.MessagesIDReadPutParams) (api.MessagesIDReadPutRes, error) {
	found, err := h.messages.MarkRead(ctx, int64(params.ID), nil)
	if err != nil {
		return nil, err
	}
	if !found {
		return &api.Error{Error: "message not found"}, nil
	}
	return &api.MessagesIDReadPutNoContent{}, nil
}

func (h *Handler) MessagesPatch(ctx context.Context, req *api.MessagesPatchReq) (api.MessagesPatchRes, error) {
	if len(req.Ids) == 0 {
		return &api.MessagesPatchBadRequest{Error: "ids must contain at least one id"}, nil
	}
	if len(req.Ids) > 1000 {
		return &api.MessagesPatchBadRequest{Error: "ids must not exceed 1000"}, nil
	}

	var read, flagged *bool
	if v, ok := req.Read.Get(); ok {
		read = &v
	}
	if v, ok := req.Flagged.Get(); ok {
		flagged = &v
	}

	n, err := h.messages.BulkUpdateMessages(ctx, toInt64IDs(req.Ids), read, flagged)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesPatchNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrTooManyIDs) {
		return &api.MessagesPatchBadRequest{Error: "ids must not exceed 1000"}, nil
	}
	if err != nil {
		return nil, err
	}
	return &api.MessagesPatchOK{Updated: n}, nil
}

func (h *Handler) MessagesIDDelete(ctx context.Context, params api.MessagesIDDeleteParams) (api.MessagesIDDeleteRes, error) {
	id := int64(params.ID)

	err := h.messages.DeleteMessage(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDDeleteNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesIDDeleteBadRequest{Error: "cannot delete a message from this folder"}, nil
	}
	if err != nil {
		return nil, err
	}
	return &api.MessagesIDDeleteNoContent{}, nil
}

func (h *Handler) MessagesDelete(ctx context.Context, req *api.MessagesDeleteReq) (api.MessagesDeleteRes, error) {
	if len(req.Ids) == 0 {
		return &api.MessagesDeleteBadRequest{Error: "ids must contain at least one id"}, nil
	}
	if len(req.Ids) > 1000 {
		return &api.MessagesDeleteBadRequest{Error: "ids must not exceed 1000"}, nil
	}

	moved, perm, err := h.messages.BulkDeleteMessages(ctx, toInt64IDs(req.Ids))
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesDeleteNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesDeleteBadRequest{Error: "cannot delete a message from this folder"}, nil
	}
	if errors.Is(err, repository.ErrTooManyIDs) {
		return &api.MessagesDeleteBadRequest{Error: "ids must not exceed 1000"}, nil
	}
	if err != nil {
		return nil, err
	}
	return &api.MessagesDeleteOK{MovedToTrash: moved, PermanentlyDeleted: perm}, nil
}

func (h *Handler) MessagesMovePost(ctx context.Context, req *api.MessagesMovePostReq) (api.MessagesMovePostRes, error) {
	if len(req.Ids) == 0 {
		return &api.MessagesMovePostBadRequest{Error: "ids must contain at least one id"}, nil
	}
	if len(req.Ids) > 1000 {
		return &api.MessagesMovePostBadRequest{Error: "ids must not exceed 1000"}, nil
	}

	targetFolderID := int64(req.FolderID)
	if targetFolderID == 3 || targetFolderID == 5 || targetFolderID == 6 {
		return &api.MessagesMovePostBadRequest{Error: "cannot move to this folder"}, nil
	}

	if err := h.folders.FolderExists(ctx, targetFolderID); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return &api.MessagesMovePostBadRequest{Error: "target folder not found"}, nil
		}
		return nil, err
	}

	n, err := h.messages.MoveMessages(ctx, toInt64IDs(req.Ids), targetFolderID)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesMovePostNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesMovePostBadRequest{Error: "cannot move a message from this folder"}, nil
	}
	if errors.Is(err, repository.ErrTooManyIDs) {
		return &api.MessagesMovePostBadRequest{Error: "ids must not exceed 1000"}, nil
	}
	if err != nil {
		return nil, err
	}
	return &api.MessagesMovePostOK{Updated: n}, nil
}

func (h *Handler) MessagesIDSnoozePost(ctx context.Context, req *api.MessagesIDSnoozePostReq, params api.MessagesIDSnoozePostParams) (api.MessagesIDSnoozePostRes, error) {
	id := int64(params.ID)

	msg, err := h.messages.SnoozeMessage(ctx, id, req.Until)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDSnoozePostNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrSnoozeTimeTooSoon) {
		return &api.MessagesIDSnoozePostBadRequest{Error: err.Error()}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesIDSnoozePostBadRequest{Error: "cannot snooze a message in this folder"}, nil
	}
	if err != nil {
		return nil, err
	}

	var snoozeFolderID api.NilInt
	if msg.SnoozeFolder.Valid {
		snoozeFolderID = api.NewNilInt(int(msg.SnoozeFolder.Int64))
	} else {
		snoozeFolderID.SetToNull()
	}

	return &api.MessagesIDSnoozePostOK{
		ID:             msg.ID,
		FolderID:       msg.FolderID,
		SnoozedUntil:   msg.SnoozedUntil.Time,
		SnoozeFolderID: snoozeFolderID,
	}, nil
}

func (h *Handler) MessagesIDSnoozeDelete(ctx context.Context, params api.MessagesIDSnoozeDeleteParams) (api.MessagesIDSnoozeDeleteRes, error) {
	id := int64(params.ID)

	msg, err := h.messages.CancelSnooze(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDSnoozeDeleteNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesIDSnoozeDeleteBadRequest{Error: "message is not snoozed"}, nil
	}
	if err != nil {
		return nil, err
	}

	return &api.MessagesIDSnoozeDeleteOK{ID: msg.ID, FolderID: msg.FolderID}, nil
}

func (h *Handler) MessagesIDMarkJunkPost(ctx context.Context, params api.MessagesIDMarkJunkPostParams) (api.MessagesIDMarkJunkPostRes, error) {
	id := int64(params.ID)

	folder, address, err := h.messages.MarkJunkWithSender(ctx, id, true)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDMarkJunkPostNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesIDMarkJunkPostBadRequest{Error: "cannot mark junk from this folder"}, nil
	}
	if err != nil {
		return nil, err
	}

	res := &api.MessagesIDMarkJunkPostOK{ID: int(id), FolderID: folder}
	if address != "" {
		res.BlockedSender.SetTo(address)
	}
	return res, nil
}

func (h *Handler) MessagesIDMarkNotJunkPost(ctx context.Context, params api.MessagesIDMarkNotJunkPostParams) (api.MessagesIDMarkNotJunkPostRes, error) {
	id := int64(params.ID)

	folder, address, err := h.messages.MarkJunkWithSender(ctx, id, false)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.MessagesIDMarkNotJunkPostNotFound{Error: "message not found"}, nil
	}
	if errors.Is(err, repository.ErrForbiddenFolder) {
		return &api.MessagesIDMarkNotJunkPostBadRequest{Error: "message is not in junk folder"}, nil
	}
	if err != nil {
		return nil, err
	}

	res := &api.MessagesIDMarkNotJunkPostOK{ID: int(id), FolderID: folder}
	if address != "" {
		res.BlockedSender.SetTo(address)
	}
	return res, nil
}

func (h *Handler) AttachmentsIDGet(ctx context.Context, params api.AttachmentsIDGetParams) (api.AttachmentsIDGetRes, error) {
	id := int64(params.ID)

	att, err := h.attachments.GetAttachment(ctx, id)
	if errors.Is(err, repository.ErrNotFound) {
		return &api.Error{Error: "attachment not found"}, nil
	}
	if err != nil {
		return nil, err
	}

	disp := contentDispositionFilename(att.Filename)
	return &api.AttachmentsIDGetOKHeaders{
		ContentDisposition: api.NewOptString(disp),
		ContentLength:      int64(len(att.Data)),
		Response:           api.AttachmentsIDGetOK{Data: bytes.NewReader(att.Data)},
	}, nil
}

// optAddressFilter normalizes an optional address-refinement query parameter.
// An absent, empty or whitespace-only value means "no filter" — returning nil
// rather than an empty substring, which would match every message anyway but
// would needlessly widen the WHERE clause.
//
// There is no length check here: the maxLength in openapi.yaml makes ogen
// reject an over-long value while decoding the parameters, before this handler
// runs, so a check here could never fire.
func optAddressFilter(param api.OptString) *string {
	v, ok := param.Get()
	if !ok {
		return nil
	}
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// parsePagination extracts limit (default 50, max 200) and offset from optional query params.
func parsePagination(limitParam, offsetParam api.OptInt) (limit, offset int) {
	limit = 50
	if v, ok := limitParam.Get(); ok && v > 0 {
		if v > 200 {
			v = 200
		}
		limit = v
	}
	if v, ok := offsetParam.Get(); ok && v > 0 {
		offset = v
	}
	return
}

// toInt64IDs converts a []int slice (from generated request types) to []int64.
func toInt64IDs(ids []int) []int64 {
	out := make([]int64, len(ids))
	for i, id := range ids {
		out[i] = int64(id)
	}
	return out
}

// contentDispositionFilename uses the same normalization as phishing.AttachmentRisk.
// Always use RFC 8187 so browsers cannot reinterpret quoted-pairs or encoded words.
func contentDispositionFilename(name string) string {
	return "attachment; filename*=UTF-8''" + rfc8187Encode(attachmentname.Normalize(name))
}

// rfc8187Encode percent-encodes a string per RFC 8187 (attr-char set preserved).
func rfc8187Encode(s string) string {
	var b strings.Builder
	var buf [utf8.UTFMax]byte
	for _, r := range s {
		if isRFC8187AttrChar(r) {
			b.WriteRune(r)
		} else {
			n := utf8.EncodeRune(buf[:], r)
			for _, c := range buf[:n] {
				fmt.Fprintf(&b, "%%%02X", c)
			}
		}
	}
	return b.String()
}

func isRFC8187AttrChar(r rune) bool {
	return (r >= 'A' && r <= 'Z') ||
		(r >= 'a' && r <= 'z') ||
		(r >= '0' && r <= '9') ||
		r == '!' || r == '#' || r == '$' || r == '&' ||
		r == '+' || r == '-' || r == '.' || r == '^' ||
		r == '_' || r == '`' || r == '|' || r == '~'
}
