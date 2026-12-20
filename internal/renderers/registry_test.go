package renderers

import (
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/net/html"
)

const validManifest = `{
  "id": "demo",
  "name": "Demo renderer",
  "revision": "r1",
  "protocol": 1,
  "permissions": { "raw": true },
  "scripts": ["a.js", "lib/b.js"]
}`

// writeRegistration creates dir/name with the given files.
func writeRegistration(t *testing.T, dir, name string, files map[string]string) string {
	t.Helper()
	base := filepath.Join(dir, name)
	for path, content := range files {
		full := filepath.Join(base, path)
		require.NoError(t, os.MkdirAll(filepath.Dir(full), 0o755))
		require.NoError(t, os.WriteFile(full, []byte(content), 0o644))
	}
	return base
}

func validFiles() map[string]string {
	return map[string]string{
		"manifest.json": validManifest,
		"a.js":          "var a = 1;",
		"lib/b.js":      "window.renderMessage = function (input, root) { root.textContent = 'x'; };",
	}
}

func get(t *testing.T, r *Registry, method, path string) *http.Response {
	t.Helper()
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec.Result()
}

// frameScripts parses a frame document as a browser would and returns the
// text of each script element.
func frameScripts(t *testing.T, body string) []string {
	t.Helper()
	doc, err := html.Parse(strings.NewReader(body))
	require.NoError(t, err)
	var scripts []string
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode && n.Data == "script" {
			var text strings.Builder
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				text.WriteString(c.Data)
			}
			scripts = append(scripts, text.String())
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	return scripts
}

func cspHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
}

func TestLoadEmpty(t *testing.T) {
	r, err := Load("")
	require.NoError(t, err)
	assert.Empty(t, r.List())
	assert.NotNil(t, r.List())

	r, err = Load(t.TempDir())
	require.NoError(t, err)
	assert.Empty(t, r.List())

	var nilRegistry *Registry
	assert.NotNil(t, nilRegistry.List())
	_, ok := nilRegistry.Lookup("x")
	assert.False(t, ok)
	assert.Equal(t, http.StatusNotFound, get(t, nilRegistry, "GET", "/renderers/x/y/frame.html").StatusCode)
}

func TestLoadValid(t *testing.T) {
	dir := t.TempDir()
	writeRegistration(t, dir, "zz-demo", validFiles())
	writeRegistration(t, dir, "future", map[string]string{
		"manifest.json": `{"id":"alpha","name":"Future","revision":"9","protocol":2,"scripts":["x.js"]}`,
		"x.js":          "var x;",
	})
	require.NoError(t, os.WriteFile(filepath.Join(dir, "README"), []byte("ignored"), 0o644))

	r, err := Load(dir)
	require.NoError(t, err)
	assert.Equal(t, []Registration{
		{ID: "alpha", Name: "Future", Revision: "9", Protocol: 2, Permissions: Permissions{Raw: false}, Available: false},
		{ID: "demo", Name: "Demo renderer", Revision: "r1", Protocol: 1, Permissions: Permissions{Raw: true}, Available: true},
	}, r.List())
	reg, ok := r.Lookup("demo")
	require.True(t, ok)
	assert.Equal(t, "/renderers/demo/r1/frame.html", reg.FramePath())
	_, ok = r.Lookup("missing")
	assert.False(t, ok)

	// An unavailable protocol is never served, so never executed.
	assert.Equal(t, http.StatusNotFound, get(t, r, "GET", "/renderers/alpha/9/frame.html").StatusCode)
}

func TestLoadRejects(t *testing.T) {
	manifest := func(edit func(string) string) map[string]string {
		f := validFiles()
		f["manifest.json"] = edit(validManifest)
		return f
	}
	replace := func(old, new string) func(string) string {
		return func(s string) string {
			require.Contains(t, s, old)
			return strings.Replace(s, old, new, 1)
		}
	}
	cases := map[string]map[string]string{
		"unknown field":         manifest(replace(`"id"`, `"extra": 1, "id"`)),
		"unknown permission":    manifest(replace(`"raw": true`, `"raw": true, "network": true`)),
		"duplicate key":         manifest(replace(`"id": "demo"`, `"id": "demo", "id": "other"`)),
		"duplicate nested key":  manifest(replace(`"raw": true`, `"raw": true, "raw": false`)),
		"null permissions":      manifest(replace(`{ "raw": true }`, `null`)),
		"null raw":              manifest(replace(`"raw": true`, `"raw": null`)),
		"string raw":            manifest(replace(`"raw": true`, `"raw": "true"`)),
		"missing id":            manifest(replace(`"id": "demo",`, ``)),
		"bad id":                manifest(replace(`"demo"`, `"Demo"`)),
		"id too long":           manifest(replace(`"demo"`, `"`+strings.Repeat("a", 65)+`"`)),
		"empty name":            manifest(replace(`"Demo renderer"`, `"  "`)),
		"control in name":       manifest(replace(`"Demo renderer"`, `"Demo\u0007"`)),
		"bad revision":          manifest(replace(`"r1"`, `"r 1"`)),
		"missing revision":      manifest(replace(`"revision": "r1",`, ``)),
		"dot revision":          manifest(replace(`"r1"`, `"."`)),
		"dot-dot revision":      manifest(replace(`"r1"`, `".."`)),
		"zero protocol":         manifest(replace(`"protocol": 1`, `"protocol": 0`)),
		"fractional protocol":   manifest(replace(`"protocol": 1`, `"protocol": 1.5`)),
		"string protocol":       manifest(replace(`"protocol": 1`, `"protocol": "1"`)),
		"empty scripts":         manifest(replace(`["a.js", "lib/b.js"]`, `[]`)),
		"non-string script":     manifest(replace(`"a.js"`, `7`)),
		"missing script":        manifest(replace(`"a.js"`, `"missing.js"`)),
		"escaping script":       manifest(replace(`"a.js"`, `"../a.js"`)),
		"absolute script":       manifest(replace(`"a.js"`, `"/etc/passwd"`)),
		"script is a directory": manifest(replace(`"a.js"`, `"lib"`)),
		"trailing data":         manifest(func(s string) string { return s + "{}" }),
		"not an object":         manifest(func(string) string { return `["a.js"]` }),
		"invalid JSON":          manifest(func(string) string { return `{"id":` }),
		"no manifest":           {"a.js": "var a;"},
		"invalid JavaScript":    {"manifest.json": validManifest, "a.js": "var = ;", "lib/b.js": ""},
		"non-UTF-8 script":      {"manifest.json": validManifest, "a.js": "var a = '\xff';", "lib/b.js": ""},
		"non-UTF-8 manifest":    manifest(replace(`"Demo renderer"`, "\"Demo \xff\"")),
	}
	for name, files := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRegistration(t, dir, "reg", files)
			_, err := Load(dir)
			assert.Error(t, err)
		})
	}
}

// Renderer scripts run as classic scripts, where module-only syntax is a
// SyntaxError, so startup rejects it rather than serving a frame that can only
// fail. The decision is the parser's, so the same words in literals and
// comments, and a dynamic import(), which classic scripts allow, are accepted.
func TestLoadRejectsModuleSyntax(t *testing.T) {
	for name, src := range map[string]string{
		"import declaration":      "import x from 'y';",
		"bare import":             "import 'y';",
		"namespace import":        "import * as y from 'y';",
		"export declaration":      "export const a = 1;",
		"empty export":            "export {};",
		"export default":          "export default function () {}",
		"import.meta":             "var u = import.meta.url;",
		"import.meta in function": "function f() { return import.meta; }",
		"top-level await":         "await Promise.resolve();",
		"after classic code":      "var a = 1;\nwindow.b = 2;\nexport { a };",
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRegistration(t, dir, "reg", map[string]string{"manifest.json": validManifest, "a.js": src, "lib/b.js": ""})
			_, err := Load(dir)
			assert.ErrorContains(t, err, "module syntax")
		})
	}
}

func TestLoadAcceptsClassicLookalikes(t *testing.T) {
	for name, src := range map[string]string{
		"dynamic import":           "function load() { return import('./x.js'); }",
		"awaited dynamic import":   "async function load() { return await import('./x.js'); }",
		"top-level dynamic import": "import('./x.js').catch(function () {});",
		"words in strings":         "var s = \"import x from 'y'; export default 1; import.meta\";",
		"words in a template":      "var t = `export ${1} import.meta`;",
		"words in a regexp":        "var r = /export {} import.meta/;",
		"words in comments":        "// import x from 'y';\n/* export {}; import.meta; await x; */ var a;",
		"identifiers":              "var importer = 1, exported = 2, meta = { import: 1, export: 2 }; meta.import;",
		"await in async function":  "async function f() { await 1; }",
		"CommonJS-looking":         "if (typeof module !== 'undefined') { module.exports = {}; }",
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRegistration(t, dir, "reg", map[string]string{"manifest.json": validManifest, "a.js": src, "lib/b.js": ""})
			_, err := Load(dir)
			assert.NoError(t, err)
		})
	}
}

func TestLoadRejectsDuplicateID(t *testing.T) {
	dir := t.TempDir()
	writeRegistration(t, dir, "one", validFiles())
	writeRegistration(t, dir, "two", validFiles())
	_, err := Load(dir)
	assert.ErrorContains(t, err, "duplicate id")
}

func TestLoadSymlinks(t *testing.T) {
	t.Run("registration symlink at the root", func(t *testing.T) {
		dir := t.TempDir()
		real := writeRegistration(t, t.TempDir(), "real", validFiles())
		require.NoError(t, os.Symlink(real, filepath.Join(dir, "linked")))
		_, err := Load(dir)
		assert.ErrorContains(t, err, "symlink")
	})
	t.Run("file symlink at the root", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(t.TempDir(), "f")
		require.NoError(t, os.WriteFile(target, nil, 0o644))
		require.NoError(t, os.Symlink(target, filepath.Join(dir, "f")))
		_, err := Load(dir)
		assert.ErrorContains(t, err, "symlink")
	})
	t.Run("script symlink escaping the registration", func(t *testing.T) {
		dir := t.TempDir()
		base := writeRegistration(t, dir, "reg", validFiles())
		outside := filepath.Join(t.TempDir(), "evil.js")
		require.NoError(t, os.WriteFile(outside, []byte("var evil;"), 0o644))
		require.NoError(t, os.Remove(filepath.Join(base, "a.js")))
		require.NoError(t, os.Symlink(outside, filepath.Join(base, "a.js")))
		_, err := Load(dir)
		assert.ErrorContains(t, err, "outside")
	})
	t.Run("directory symlink escaping the registration", func(t *testing.T) {
		dir := t.TempDir()
		base := writeRegistration(t, dir, "reg", validFiles())
		outside := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(outside, "b.js"), []byte("var evil;"), 0o644))
		require.NoError(t, os.RemoveAll(filepath.Join(base, "lib")))
		require.NoError(t, os.Symlink(outside, filepath.Join(base, "lib")))
		_, err := Load(dir)
		assert.ErrorContains(t, err, "outside")
	})
	t.Run("script symlink staying inside is accepted", func(t *testing.T) {
		dir := t.TempDir()
		base := writeRegistration(t, dir, "reg", validFiles())
		require.NoError(t, os.Remove(filepath.Join(base, "a.js")))
		require.NoError(t, os.Symlink(filepath.Join(base, "lib", "b.js"), filepath.Join(base, "a.js")))
		_, err := Load(dir)
		assert.NoError(t, err)
	})
	t.Run("special file at the root", func(t *testing.T) {
		dir := t.TempDir()
		writeRegistration(t, dir, "reg", validFiles())
		require.NoError(t, mkfifo(filepath.Join(dir, "fifo")))
		_, err := Load(dir)
		assert.Error(t, err)
	})
}

func mkfifo(path string) error {
	return exec.Command("mkfifo", path).Run()
}

func TestServeFrame(t *testing.T) {
	dir := t.TempDir()
	base := writeRegistration(t, dir, "reg", validFiles())
	r, err := Load(dir)
	require.NoError(t, err)

	// The snapshot is taken at startup: later edits are not served.
	require.NoError(t, os.WriteFile(filepath.Join(base, "a.js"), []byte("var changed = 2;"), 0o644))

	res := get(t, r, "GET", "/renderers/demo/r1/frame.html")
	require.Equal(t, http.StatusOK, res.StatusCode)
	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	assert.Equal(t, "text/html; charset=utf-8", res.Header.Get("Content-Type"))
	assert.Equal(t, "no-store", res.Header.Get("Cache-Control"))
	assert.Equal(t, "SAMEORIGIN", res.Header.Get("X-Frame-Options"))
	assert.Equal(t, "no-referrer", res.Header.Get("Referrer-Policy"))
	assert.NotContains(t, string(body), "changed")
	assert.Contains(t, string(body), "var a = 1;")

	scripts := frameScripts(t, string(body))
	require.Len(t, scripts, 3, "bootstrap plus two renderer scripts, each its own element")
	assert.Contains(t, scripts[0], "renderMessage", "the bootstrap comes first")
	assert.Contains(t, scripts[1], "var a = 1")
	assert.Contains(t, scripts[2], "window.renderMessage")

	csp := res.Header.Get("Content-Security-Policy")
	hashes := make([]string, len(scripts))
	for i, s := range scripts {
		hashes[i] = cspHash(s)
	}
	assert.Equal(t, "default-src 'none'; script-src "+strings.Join(hashes, " ")+
		"; style-src 'unsafe-inline'; img-src data: blob:; worker-src 'none'; base-uri 'none'; form-action 'none'"+
		"; sandbox allow-scripts; frame-ancestors 'self'", csp)
	assert.NotContains(t, csp, "unsafe-eval")
	assert.NotContains(t, string(body), "eval(")
	assert.NotContains(t, string(body), " src=", "no subresource requests")

	head := get(t, r, "HEAD", "/renderers/demo/r1/frame.html")
	assert.Equal(t, http.StatusOK, head.StatusCode)
	assert.Equal(t, csp, head.Header.Get("Content-Security-Policy"))

	post := get(t, r, "POST", "/renderers/demo/r1/frame.html")
	assert.Equal(t, http.StatusMethodNotAllowed, post.StatusCode)

	for _, path := range []string{
		"/renderers/",
		"/renderers/demo",
		"/renderers/demo/r0/frame.html", // stale revision
		"/renderers/other/r1/frame.html",
		"/renderers/demo/r1/",
		"/renderers/demo/r1/a.js",
		"/renderers/demo/r1/frame.html/x",
	} {
		res := get(t, r, "GET", path)
		assert.Equal(t, http.StatusNotFound, res.StatusCode, path)
		b, _ := io.ReadAll(res.Body)
		assert.NotContains(t, string(b), "<html", path)
	}
}

func TestFrameEscapesName(t *testing.T) {
	dir := t.TempDir()
	f := validFiles()
	f["manifest.json"] = strings.Replace(validManifest, `"Demo renderer"`, `"</title><script>x()</script>"`, 1)
	writeRegistration(t, dir, "reg", f)
	r, err := Load(dir)
	require.NoError(t, err)
	body, _ := io.ReadAll(get(t, r, "GET", "/renderers/demo/r1/frame.html").Body)
	assert.Len(t, frameScripts(t, string(body)), 3)
}

// "." and ".." match the revision pattern but are rejected (see TestLoadRejects):
// as a URL path segment they are dot-segments that URL resolution removes, so
// the frame URL would never reach the route. Every other dot string is an
// ordinary segment, survives resolution and is served.
func TestDotRevisions(t *testing.T) {
	base, err := url.Parse("http://mymail.example/")
	require.NoError(t, err)
	for _, rev := range []string{".", ".."} {
		ref, err := url.Parse((Registration{ID: "demo", Revision: rev}).FramePath())
		require.NoError(t, err)
		assert.NotEqual(t, ref.Path, base.ResolveReference(ref).Path, "why %q is rejected", rev)
		assert.False(t, validRevision(rev))
	}
	for _, rev := range []string{"...", "....", ".r", "r.", "..r", "1.2.3"} {
		t.Run(rev, func(t *testing.T) {
			dir := t.TempDir()
			f := validFiles()
			f["manifest.json"] = strings.Replace(validManifest, `"r1"`, `"`+rev+`"`, 1)
			writeRegistration(t, dir, "reg", f)
			r, err := Load(dir)
			require.NoError(t, err)
			reg, ok := r.Lookup("demo")
			require.True(t, ok)
			ref, err := url.Parse(reg.FramePath())
			require.NoError(t, err)
			resolved := base.ResolveReference(ref).Path
			assert.Equal(t, reg.FramePath(), resolved)
			assert.Equal(t, http.StatusOK, get(t, r, "GET", resolved).StatusCode)
		})
	}
}

func TestRevisionChangeServesNewCode(t *testing.T) {
	dir := t.TempDir()
	base := writeRegistration(t, dir, "reg", validFiles())
	r1, err := Load(dir)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(base, "a.js"), []byte("var a = 2;"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(base, "manifest.json"), []byte(strings.Replace(validManifest, `"r1"`, `"r2"`, 1)), 0o644))
	r2, err := Load(dir) // a restart
	require.NoError(t, err)

	body1, _ := io.ReadAll(get(t, r1, "GET", "/renderers/demo/r1/frame.html").Body)
	assert.Contains(t, string(body1), "var a = 1")
	assert.Equal(t, http.StatusNotFound, get(t, r2, "GET", "/renderers/demo/r1/frame.html").StatusCode)
	body2, _ := io.ReadAll(get(t, r2, "GET", "/renderers/demo/r2/frame.html").Body)
	assert.Contains(t, string(body2), "var a = 2")
}

func TestLoadShippedExample(t *testing.T) {
	r, err := Load(filepath.Join("..", "..", "examples", "renderers"))
	require.NoError(t, err)
	reg, ok := r.Lookup("dmarc")
	require.True(t, ok)
	assert.Equal(t, Registration{ID: "dmarc", Name: "DMARC report", Revision: reg.Revision, Protocol: 1, Available: true}, reg)
	res := get(t, r, "GET", reg.FramePath())
	assert.Equal(t, http.StatusOK, res.StatusCode)
}
