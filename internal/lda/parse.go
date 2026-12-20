package lda

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jaytaylor/html2text"
	"github.com/mikaelstaldal/mymail/internal/attachmentname"
	"github.com/mikaelstaldal/mymail/internal/service"

	"github.com/mikaelstaldal/mymail/internal/model"
	"github.com/mikaelstaldal/mymail/internal/sanitize"
	"github.com/mikaelstaldal/mymail/internal/senderauth"
)

const (
	maxRefsBytes        = 16 * 1024
	maxRefsCount        = 1000
	maxRefsHeaderBytes  = 256 * 1024
	maxMIMEDepth        = 30
	maxMIMEParts        = 1000
	maxMIMEWorkBytes    = 256 << 20
	maxMIMEDecodedBytes = 64 << 20
)

// storableDate returns t in UTC, or nil when its UTC year is outside 1..9999.
// net/mail.ParseDate accepts any four-digit year with any offset up to ±2359,
// so "31 Dec 9999 … -2359" converts to year 10000 and "01 Jan 0000 … +0100" to
// year -1. Neither formats as RFC 3339 that time.Parse reads back, and the read
// path parses messages.date for every row of a listing, so one such message
// would fail every folder page, search and thread it appears in. Callers treat
// nil as an absent date and use their usual fallback.
func storableDate(t time.Time) *time.Time {
	u := t.UTC()
	if y := u.Year(); y < 1 || y > 9999 {
		return nil
	}
	return &u
}

// ParseMessage parses a raw RFC 5322 message into a ParsedMessage.
// Malformed messages and messages exceeding MIME resource limits return an error.
func ParseMessage(raw []byte) (*model.ParsedMessage, error) {
	if len(raw) > MaxMessageBytes {
		return nil, fmt.Errorf("message exceeds %d bytes", MaxMessageBytes)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}

	dec := service.NewWordDecoder()

	var date *time.Time
	if ds := msg.Header.Get("Date"); ds != "" {
		if t, err := mail.ParseDate(ds); err == nil {
			date = storableDate(t)
		}
	}

	var messageID *string
	if mid := strings.TrimSpace(msg.Header.Get("Message-Id")); mid != "" {
		balanced := strings.HasPrefix(mid, "<") == strings.HasSuffix(mid, ">")
		s := stripAngles(mid)
		if balanced && validMessageID(s) {
			messageID = &s
		}
	}

	var inReplyTo *string
	if irt := msg.Header.Get("In-Reply-To"); irt != "" {
		if fields := strings.Fields(irt); len(fields) > 0 {
			s := stripAngles(fields[0])
			inReplyTo = &s
		}
	}

	var refs []string
	if r := msg.Header.Get("References"); r != "" {
		if len(r) > maxRefsHeaderBytes {
			return nil, fmt.Errorf("references header exceeds %d bytes", maxRefsHeaderBytes)
		}
		for _, tok := range strings.Fields(r) {
			if ref := stripAngles(tok); ref != "" {
				refs = append(refs, ref)
			}
		}
	}
	refs = truncateRefs(refs)

	fh := parseFilterHeaders(msg.Header, dec)
	bccAddr := service.DecodeAddressHeader(msg.Header.Get("Bcc"))
	replyToAddr := service.DecodeAddressHeader(msg.Header.Get("Reply-To"))

	bodyBytes, err := io.ReadAll(msg.Body)
	if err != nil {
		return nil, err
	}

	state := &mimeState{
		cidMap:    make(map[string][]byte),
		cidCT:     make(map[string]string),
		workBytes: int64(len(bodyBytes)),
	}
	ct := msg.Header.Get("Content-Type")
	if ct == "" {
		ct = "text/plain"
	}
	if err := traversePart(ct, msg.Header.Get("Content-Transfer-Encoding"), msg.Header, bodyBytes, state, 0); err != nil {
		return nil, err
	}

	rawHTML := ""
	if state.bodyHTML != nil {
		rawHTML = *state.bodyHTML
	}

	bodyHTML, usedCIDs := sanitize.ResolveCID(rawHTML, state.cidMap, state.cidCT)

	var attachments []model.DBAttachment
	for _, p := range state.pending {
		if p.contentID != "" && usedCIDs[strings.ToLower(p.contentID)] {
			continue
		}
		attachments = append(attachments, model.DBAttachment{
			Filename:    p.filename,
			ContentType: p.contentType,
			Size:        len(p.data),
			Data:        p.data,
		})
	}
	if attachments == nil {
		attachments = []model.DBAttachment{}
	}

	bodyText := ""
	if state.bodyText != nil {
		bodyText = *state.bodyText
	} else if bodyHTML != "" {
		bodyText, _ = html2text.FromString(bodyHTML, html2text.Options{PrettyTables: false, OmitLinks: false})
	}

	return &model.ParsedMessage{
		FromAddr:          fh.FromAddr,
		FromAddresses:     fh.FromAddresses,
		ToAddr:            fh.ToAddr,
		CcAddr:            fh.CcAddr,
		BccAddr:           bccAddr,
		ReplyToAddr:       replyToAddr,
		Subject:           fh.Subject,
		Date:              date,
		MessageID:         messageID,
		InReplyTo:         inReplyTo,
		References:        refs,
		BodyText:          bodyText,
		BodyHTML:          bodyHTML,
		Attachments:       attachments,
		HasExternalImages: sanitize.HasExternalImages(bodyHTML),
		Headers:           map[string][]string(msg.Header),
	}, nil
}

// ParseFilterHeaders parses only the header of a raw RFC 5322 message, and
// returns a ParsedMessage holding exactly the fields filter matching reads
// (FromAddr, FromAddresses, ToAddr, CcAddr and Subject), computed by the same
// code as ParseMessage. Every other field is zero. It fails where
// ParseMessage fails before reaching the body: an oversized message or a
// header that does not parse. It does not decode MIME parts or sanitize HTML,
// so it is cheap enough to run on many stored messages inside a transaction.
func ParseFilterHeaders(raw []byte) (*model.ParsedMessage, error) {
	if len(raw) > MaxMessageBytes {
		return nil, fmt.Errorf("message exceeds %d bytes", MaxMessageBytes)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	fh := parseFilterHeaders(msg.Header, service.NewWordDecoder())
	return &fh, nil
}

// parseFilterHeaders computes the header fields that filter matching reads.
// It is the single implementation shared by ParseMessage (delivery) and
// ParseFilterHeaders (renderer reapplication), so that the two match alike.
func parseFilterHeaders(h mail.Header, dec *mime.WordDecoder) model.ParsedMessage {
	var fromAddresses []string
	if address := senderauth.SingleFrom(h, dec); address != "" {
		fromAddresses = append(fromAddresses, address)
	}
	subject, _ := dec.DecodeHeader(h.Get("Subject"))
	return model.ParsedMessage{
		FromAddr:      decodeFromFields(senderauth.Fields(h, "From")),
		FromAddresses: fromAddresses,
		ToAddr:        service.DecodeAddressHeader(h.Get("To")),
		CcAddr:        service.DecodeAddressHeader(h.Get("Cc")),
		Subject:       subject,
	}
}

// --- MIME traversal ---

type mimeState struct {
	bodyText     *string
	bodyHTML     *string
	cidMap       map[string][]byte
	cidCT        map[string]string
	pending      []pendingPart
	parts        int
	workBytes    int64
	decodedBytes int64
}

type pendingPart struct {
	contentID   string
	filename    string
	contentType string
	data        []byte
}

type headerGetter interface {
	Get(key string) string
}

// traversePart processes one MIME part (leaf or multipart) depth-first.
func traversePart(rawCT, rawCTE string, headers headerGetter, rawBody []byte, state *mimeState, depth int) error {
	if depth > maxMIMEDepth {
		return fmt.Errorf("MIME nesting exceeds %d levels", maxMIMEDepth)
	}
	mediaType, params, err := mime.ParseMediaType(rawCT)
	if err != nil {
		mediaType = "application/octet-stream"
		params = map[string]string{}
	}
	mediaType = strings.ToLower(mediaType)

	if mediaType == "message/rfc822" {
		return nil
	}

	if strings.HasPrefix(mediaType, "multipart/") {
		boundary := params["boundary"]
		if boundary == "" {
			return nil
		}
		mr := multipart.NewReader(bytes.NewReader(rawBody), boundary)
		if mediaType == "multipart/alternative" {
			return traverseAlternative(mr, state, depth)
		} else {
			return traverseMultipartParts(mr, state, depth)
		}
	}

	body, err := decodeCTE(rawBody, rawCTE, maxMIMEDecodedBytes-state.decodedBytes)
	if err != nil {
		return err
	}
	state.decodedBytes += int64(len(body))

	disposition := ""
	dispFilename := ""
	if rawDisp := headers.Get("Content-Disposition"); rawDisp != "" {
		if disp, dispParams, e := mime.ParseMediaType(rawDisp); e == nil {
			disposition = strings.ToLower(disp)
			dispFilename = dispParams["filename"]
		}
	}

	filename := params["name"]
	if dispFilename != "" {
		filename = dispFilename
	}
	filename = attachmentname.Normalize(filename)

	contentID := ""
	if rawCID := headers.Get("Content-Id"); rawCID != "" {
		contentID = stripAngles(strings.TrimSpace(rawCID))
	}

	switch mediaType {
	case "text/plain":
		if disposition != "attachment" && state.bodyText == nil {
			s := service.DecodeCharset(body, rawCT)
			state.bodyText = &s
		} else {
			state.pending = append(state.pending, pendingPart{
				contentID: contentID, filename: filename,
				contentType: mediaType, data: body,
			})
		}
	case "text/html":
		if disposition != "attachment" && state.bodyHTML == nil {
			s := service.DecodeCharset(body, rawCT)
			state.bodyHTML = &s
		} else {
			state.pending = append(state.pending, pendingPart{
				contentID: contentID, filename: filename,
				contentType: mediaType, data: body,
			})
		}
	default:
		if contentID != "" {
			state.cidMap[contentID] = body
			state.cidCT[contentID] = mediaType
		}
		state.pending = append(state.pending, pendingPart{
			contentID: contentID, filename: filename,
			contentType: mediaType, data: body,
		})
	}
	return nil
}

func traverseMultipartParts(mr *multipart.Reader, state *mimeState, depth int) error {
	for {
		p, err := mr.NextPart()
		if err != nil {
			return nil // Keep partial content from malformed multipart messages.
		}
		if err := state.countPart(); err != nil {
			return err
		}
		body, err := state.readPart(p)
		if err != nil {
			return err
		}
		ct := p.Header.Get("Content-Type")
		if ct == "" {
			ct = "text/plain"
		}
		if err := traversePart(ct, p.Header.Get("Content-Transfer-Encoding"), p.Header, body, state, depth+1); err != nil {
			return err
		}
	}
}

func (state *mimeState) countPart() error {
	state.parts++
	if state.parts > maxMIMEParts {
		return fmt.Errorf("MIME part count exceeds %d", maxMIMEParts)
	}
	return nil
}

func (state *mimeState) readPart(p *multipart.Part) ([]byte, error) {
	remaining := int64(maxMIMEWorkBytes) - state.workBytes
	if remaining < 0 {
		return nil, fmt.Errorf("MIME work exceeds %d bytes", maxMIMEWorkBytes)
	}
	body, _ := io.ReadAll(io.LimitReader(p, remaining+1))
	state.workBytes += int64(len(body))
	if state.workBytes > maxMIMEWorkBytes {
		return nil, fmt.Errorf("MIME work exceeds %d bytes", maxMIMEWorkBytes)
	}
	// A malformed part may end with unexpected EOF. Keep the bytes already read,
	// as the parser did before resource limits were added.
	return body, nil
}

type rawPart struct {
	ct      string
	cte     string
	headers textproto.MIMEHeader
	body    []byte
}

// traverseAlternative picks the most-preferred sub-part per RFC 2046
// (last part is most preferred). HTML/multipart beats plain text.
func traverseAlternative(mr *multipart.Reader, state *mimeState, depth int) error {
	var parts []rawPart
	for {
		p, err := mr.NextPart()
		if err != nil {
			break // Keep earlier alternatives from malformed messages.
		}
		if err := state.countPart(); err != nil {
			return err
		}
		body, err := state.readPart(p)
		if err != nil {
			return err
		}
		ct := p.Header.Get("Content-Type")
		if ct == "" {
			ct = "text/plain"
		}
		parts = append(parts, rawPart{
			ct: ct, cte: p.Header.Get("Content-Transfer-Encoding"),
			headers: p.Header, body: body,
		})
	}

	htmlIdx, plainIdx := -1, -1
	for i, p := range parts {
		mt, _, _ := mime.ParseMediaType(p.ct)
		mt = strings.ToLower(mt)
		if mt == "text/html" || strings.HasPrefix(mt, "multipart/") {
			htmlIdx = i
		} else if mt == "text/plain" {
			plainIdx = i
		}
	}

	if htmlIdx >= 0 {
		p := parts[htmlIdx]
		if err := traversePart(p.ct, p.cte, p.headers, p.body, state, depth+1); err != nil {
			return err
		}
	}
	if plainIdx >= 0 && state.bodyText == nil {
		p := parts[plainIdx]
		if err := traversePart(p.ct, p.cte, p.headers, p.body, state, depth+1); err != nil {
			return err
		}
	}
	return nil
}

// --- Decoding helpers ---

func decodeCTE(data []byte, cte string, remaining int64) ([]byte, error) {
	if remaining < 0 {
		return nil, fmt.Errorf("decoded MIME data exceeds %d bytes", maxMIMEDecodedBytes)
	}
	switch strings.ToLower(strings.TrimSpace(cte)) {
	case "quoted-printable":
		decoded, _ := io.ReadAll(io.LimitReader(quotedprintable.NewReader(bytes.NewReader(data)), remaining+1))
		if int64(len(decoded)) > remaining {
			return nil, fmt.Errorf("decoded MIME data exceeds %d bytes", maxMIMEDecodedBytes)
		}
		return decoded, nil
	case "base64":
		filtered := data[:0:0]
		for _, b := range data {
			if b != ' ' && b != '\t' && b != '\r' && b != '\n' {
				filtered = append(filtered, b)
			}
		}
		if int64(base64.StdEncoding.DecodedLen(len(filtered))) > remaining+2 {
			return nil, fmt.Errorf("decoded MIME data exceeds %d bytes", maxMIMEDecodedBytes)
		}
		out := make([]byte, base64.StdEncoding.DecodedLen(len(filtered)))
		n, err := base64.StdEncoding.Decode(out, filtered)
		if err != nil {
			n, _ = base64.RawStdEncoding.Decode(out, filtered)
		}
		if int64(n) > remaining {
			return nil, fmt.Errorf("decoded MIME data exceeds %d bytes", maxMIMEDecodedBytes)
		}
		return out[:n], nil
	default:
		if int64(len(data)) > remaining {
			return nil, fmt.Errorf("decoded MIME data exceeds %d bytes", maxMIMEDecodedBytes)
		}
		return data, nil
	}
}

// --- Small utilities ---

// decodeFromFields stores every From field, so that a message with more than
// one — a second `From:` line, or one in obsolete `From :` syntax that
// Header.Get does not see but a DMARC checker does — never reads back as one
// mailbox. It is shown as received and gets the malformed_sender warning.
func decodeFromFields(fields []string) string {
	if len(fields) <= 1 {
		if len(fields) == 0 {
			return ""
		}
		return service.DecodeAddressHeader(fields[0])
	}
	var parts []string
	for _, f := range fields {
		if d := service.DecodeAddressHeader(f); d != "" {
			parts = append(parts, d)
		}
	}
	// Each part is a valid list or text that never parses, so the join is a
	// list of several mailboxes unless parts straddle a quote or a comment, or
	// all but one are empty groups.
	joined := strings.Join(parts, ", ")
	if addrs, err := mail.ParseAddressList(joined); err != nil || len(addrs) > 1 {
		return joined
	}
	// Separated by newlines, which no address list may contain outside a
	// comment, so that it does not parse as one mailbox.
	joined = strings.Join(parts, "\n")
	if _, err := mail.ParseAddressList(joined); err != nil {
		return joined
	}
	return ""
}

func stripAngles(s string) string {
	if len(s) >= 2 && s[0] == '<' && s[len(s)-1] == '>' {
		return s[1 : len(s)-1]
	}
	return s
}

func truncateRefs(refs []string) []string {
	total := 0
	for i := len(refs) - 1; i >= 0; i-- {
		length := len(refs[i])
		if i < len(refs)-1 {
			length++ // newline separator
		}
		if total+length > maxRefsBytes || len(refs)-i > maxRefsCount {
			return refs[i+1:]
		}
		total += length
	}
	return refs
}

// Reject empty and structurally invalid IDs rather than sharing a
// database identity between unrelated malformed messages.
func validMessageID(id string) bool {
	if !utf8.ValidString(id) || strings.Count(id, "@") != 1 || strings.HasPrefix(id, "@") || strings.HasSuffix(id, "@") {
		return false
	}
	for _, c := range id {
		if unicode.IsControl(c) || unicode.IsSpace(c) || strings.ContainsRune("<>(),;:\"", c) {
			return false
		}
	}
	return true
}
