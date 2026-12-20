// Package renderers loads the owner-installed browser renderer registry (the
// -renderers flag) and serves each registration's sandboxed frame document.
//
// The registry is read, validated and snapshotted once, at startup: every
// executable byte is read into memory then, and the frames served until the
// process exits are built from that snapshot alone. See
// spec/features/browser-renderers.md.
package renderers

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// SupportedProtocol is the only renderer protocol version this host runs.
const SupportedProtocol = 1

const (
	manifestName = "manifest.json"
	// maxManifestBytes bounds the manifest read; real manifests are tiny.
	maxManifestBytes = 64 << 10
	// maxRegistrationBytes bounds the scripts of one registration, which are
	// held in memory and served as one document.
	maxRegistrationBytes = 32 << 20
	maxNameBytes         = 256
)

//go:embed bootstrap.js
var bootstrapSource []byte

// IDPattern is the pattern a renderer identifier must match.
var IDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

var revisionPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// validRevision reports whether s can be a revision. The pattern admits "."
// and "..", but as a path segment of the frame URL they are dot-segments,
// which browsers and URL resolution remove ("/renderers/x/../frame.html" is
// "/renderers/frame.html"), so the frame would be unreachable. Every other
// string of dots, such as "...", is an ordinary segment and is accepted.
func validRevision(s string) bool {
	return revisionPattern.MatchString(s) && s != "." && s != ".."
}

// Permissions are a registration's input permissions.
type Permissions struct {
	// Raw grants the raw RFC 5322 message as part of the input.
	Raw bool `json:"raw"`
}

// Registration is the public description of one installed renderer.
type Registration struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Revision    string      `json:"revision"`
	Protocol    int         `json:"protocol"`
	Permissions Permissions `json:"permissions"`
	// Available reports whether the host supports the declared protocol.
	// An unavailable registration is listed but its frame is never served.
	Available bool `json:"available"`
}

// FramePath returns the path at which the registration's frame is served.
func (r Registration) FramePath() string {
	return "/renderers/" + r.ID + "/" + r.Revision + "/frame.html"
}

type frame struct {
	body []byte
	csp  string
}

// Registry is an immutable snapshot of the renderer registry. The zero value
// and a nil *Registry are both an empty registry.
type Registry struct {
	items  []Registration
	frames map[string]frame // by FramePath
}

// manifest mirrors manifest.json. Pointers distinguish absent (and null)
// members from zero values, so that required members are really required.
type manifest struct {
	ID          *string           `json:"id"`
	Name        *string           `json:"name"`
	Revision    *string           `json:"revision"`
	Protocol    *int              `json:"protocol"`
	Permissions *manifestPerms    `json:"permissions"`
	Scripts     []json.RawMessage `json:"scripts"`
}

type manifestPerms struct {
	Raw *bool `json:"raw"`
}

// List returns every registration, sorted by ID.
func (r *Registry) List() []Registration {
	if r == nil {
		return []Registration{}
	}
	return append([]Registration{}, r.items...)
}

// Lookup returns the registration with the given ID.
func (r *Registry) Lookup(id string) (Registration, bool) {
	if r != nil {
		for _, x := range r.items {
			if x.ID == id {
				return x, true
			}
		}
	}
	return Registration{}, false
}

// Load reads and validates the registry in dir. An empty dir yields an empty
// registry. Any invalid registration is an error: the server must not start
// with a registry it only partly understood.
func Load(dir string) (*Registry, error) {
	r := &Registry{items: []Registration{}, frames: map[string]frame{}}
	if dir == "" {
		return r, nil
	}
	st, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("renderer registry: %w", err)
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("renderer registry %s: not a directory", dir)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("renderer registry: %w", err)
	}
	bootstrap, err := embedScript("bootstrap.js", bootstrapSource)
	if err != nil {
		return nil, fmt.Errorf("renderer bootstrap: %w", err)
	}
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		switch mode := entry.Type(); {
		case mode&os.ModeSymlink != 0:
			return nil, fmt.Errorf("renderer registration %s: is a symlink; registrations must be real directories", path)
		case mode.IsDir():
		case mode.IsRegular():
			continue // ordinary files in the registry root are ignored
		default:
			return nil, fmt.Errorf("renderer registry %s: unsupported file type", path)
		}
		reg, fr, err := loadRegistration(path, bootstrap)
		if err != nil {
			return nil, fmt.Errorf("renderer registration %s: %w", path, err)
		}
		if _, dup := r.Lookup(reg.ID); dup {
			return nil, fmt.Errorf("renderer registration %s: duplicate id %q", path, reg.ID)
		}
		r.items = append(r.items, reg)
		if reg.Available {
			r.frames[reg.FramePath()] = fr
		}
	}
	slices.SortFunc(r.items, func(a, b Registration) int { return strings.Compare(a.ID, b.ID) })
	return r, nil
}

func loadRegistration(dir, bootstrap string) (Registration, frame, error) {
	base, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return Registration{}, frame{}, err
	}
	if base, err = filepath.Abs(base); err != nil {
		return Registration{}, frame{}, err
	}
	raw, err := readContained(base, manifestName, maxManifestBytes)
	if err != nil {
		return Registration{}, frame{}, err
	}
	m, err := parseManifest(raw)
	if err != nil {
		return Registration{}, frame{}, fmt.Errorf("%s: %w", manifestName, err)
	}
	reg := Registration{
		ID:          *m.ID,
		Name:        *m.Name,
		Revision:    *m.Revision,
		Protocol:    *m.Protocol,
		Permissions: Permissions{Raw: m.Permissions != nil && *m.Permissions.Raw},
		Available:   *m.Protocol == SupportedProtocol,
	}

	// Scripts are read and checked even for an unavailable protocol, so a
	// broken registration is reported now rather than on some later upgrade.
	scripts := []string{bootstrap}
	total := 0
	for _, rawPath := range m.Scripts {
		var rel string
		if err := json.Unmarshal(rawPath, &rel); err != nil {
			return Registration{}, frame{}, fmt.Errorf("%s: scripts must be strings", manifestName)
		}
		source, err := readContained(base, rel, maxRegistrationBytes-total)
		if err != nil {
			return Registration{}, frame{}, err
		}
		total += len(source)
		if !utf8.Valid(source) {
			return Registration{}, frame{}, fmt.Errorf("script %s: not valid UTF-8", rel)
		}
		source = bytes.TrimPrefix(source, []byte("\uFEFF"))
		embedded, err := embedScript(rel, source)
		if err != nil {
			return Registration{}, frame{}, fmt.Errorf("script %s: %w", rel, err)
		}
		scripts = append(scripts, embedded)
	}
	if !reg.Available {
		return reg, frame{}, nil
	}
	return reg, buildFrame(reg, scripts), nil
}

// readContained reads the regular file rel inside base, resolving symlinks
// before checking containment, and refusing more than limit bytes.
func readContained(base, rel string, limit int) ([]byte, error) {
	if rel == "" || !filepath.IsLocal(rel) || strings.ContainsRune(rel, 0) {
		return nil, fmt.Errorf("%q: path must be relative and stay inside the registration", rel)
	}
	resolved, err := filepath.EvalSymlinks(filepath.Join(base, rel))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", rel, err)
	}
	if resolved, err = filepath.Abs(resolved); err != nil {
		return nil, err
	}
	inside, err := filepath.Rel(base, resolved)
	if err != nil || !filepath.IsLocal(inside) {
		return nil, fmt.Errorf("%s: resolves outside the registration", rel)
	}
	f, err := os.Open(resolved)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", rel, err)
	}
	defer f.Close() //nolint:errcheck
	st, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("%s: %w", rel, err)
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s: not a regular file", rel)
	}
	b, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", rel, err)
	}
	if len(b) > limit {
		return nil, fmt.Errorf("%s: too large", rel)
	}
	return b, nil
}

func parseManifest(b []byte) (manifest, error) {
	var m manifest
	if !utf8.Valid(b) {
		return m, errors.New("not valid UTF-8")
	}
	if err := checkJSONKeys(json.NewDecoder(bytes.NewReader(b))); err != nil {
		return m, err
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(&m); err != nil {
		return m, err
	}
	if _, err := d.Token(); err != io.EOF {
		return m, errors.New("trailing data after the manifest object")
	}
	switch {
	case m.ID == nil || !IDPattern.MatchString(*m.ID):
		return m, fmt.Errorf("id must match %s", IDPattern)
	case m.Name == nil || !validName(*m.Name):
		return m, fmt.Errorf("name must be a nonempty string of at most %d bytes without control characters", maxNameBytes)
	case m.Revision == nil || !validRevision(*m.Revision):
		return m, fmt.Errorf("revision must match %s and must not be \".\" or \"..\"", revisionPattern)
	case m.Protocol == nil || *m.Protocol < 1:
		return m, errors.New("protocol must be a positive integer")
	case len(m.Scripts) == 0:
		return m, errors.New("scripts must be a nonempty list")
	case m.Permissions != nil && m.Permissions.Raw == nil:
		return m, errors.New("permissions.raw must be a boolean")
	}
	return m, nil
}

func validName(s string) bool {
	if strings.TrimSpace(s) == "" || len(s) > maxNameBytes {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// checkJSONKeys requires one JSON object whose objects, at any depth, have
// no duplicate member names (encoding/json silently keeps the last one), and
// whose members are not null.
func checkJSONKeys(d *json.Decoder) error {
	d.UseNumber()
	t, err := d.Token()
	if err != nil {
		return err
	}
	if t != json.Delim('{') {
		return errors.New("manifest must be a JSON object")
	}
	return checkJSONValue(d, t)
}

func checkJSONValue(d *json.Decoder, t json.Token) error {
	switch t {
	case json.Delim('{'):
		seen := map[string]bool{}
		for d.More() {
			k, err := d.Token()
			if err != nil {
				return err
			}
			key := k.(string)
			if seen[key] {
				return fmt.Errorf("duplicate key %q", key)
			}
			seen[key] = true
			v, err := d.Token()
			if err != nil {
				return err
			}
			if v == nil {
				return fmt.Errorf("%q must not be null", key)
			}
			if err := checkJSONValue(d, v); err != nil {
				return err
			}
		}
		_, err := d.Token()
		return err
	case json.Delim('['):
		for d.More() {
			v, err := d.Token()
			if err != nil {
				return err
			}
			if err := checkJSONValue(d, v); err != nil {
				return err
			}
		}
		_, err := d.Token()
		return err
	}
	return nil
}

// buildFrame assembles the frame document: the bootstrap and the renderer's
// scripts, each embedded by embedScript, in order, after an empty body, and a
// CSP that permits exactly those scripts by hash (and no eval).
func buildFrame(reg Registration, scripts []string) frame {
	var doc strings.Builder
	doc.WriteString("<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\">")
	doc.WriteString("<meta name=\"referrer\" content=\"no-referrer\">")
	doc.WriteString("<meta name=\"color-scheme\" content=\"light dark\">")
	doc.WriteString("<title>" + html.EscapeString(reg.Name) + "</title></head>\n<body>\n")
	var hashes []string
	for _, s := range scripts {
		sum := sha256.Sum256([]byte(s))
		h := "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
		if !slices.Contains(hashes, h) {
			hashes = append(hashes, h)
		}
		doc.WriteString("<script>")
		doc.WriteString(s)
		doc.WriteString("</script>\n")
	}
	doc.WriteString("</body></html>\n")
	csp := "default-src 'none'; script-src " + strings.Join(hashes, " ") +
		"; style-src 'unsafe-inline'; img-src data: blob:; worker-src 'none'" +
		"; base-uri 'none'; form-action 'none'; sandbox allow-scripts; frame-ancestors 'self'"
	return frame{body: []byte(doc.String()), csp: csp}
}

// ServeHTTP serves the frame documents under /renderers/. Anything else
// under that prefix, including an unknown id or a stale revision, is 404 —
// never the application shell.
func (r *Registry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	var fr frame
	ok := false
	if r != nil {
		fr, ok = r.frames[req.URL.Path]
	}
	if !ok {
		http.NotFound(w, req)
		return
	}
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(fr.body)))
	h.Set("Cache-Control", "no-store")
	// Overrides the server-wide DENY and page CSP, like /messages/{id}/body.
	h.Set("X-Frame-Options", "SAMEORIGIN")
	h.Set("Content-Security-Policy", fr.csp)
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if req.Method == http.MethodGet {
		_, _ = w.Write(fr.body)
	}
}
