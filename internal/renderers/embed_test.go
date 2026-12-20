package renderers

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// trickySource is JavaScript that a naive <script>…</script> insertion would
// break or change: "</script" and "<!--…<script" in strings, templates,
// tagged templates, regular expressions and comments, the "<" operator
// before a regular expression, Annex B HTML-like comments, and characters
// the HTML parser would rewrite.
const trickySource = "var results = [];\n" +
	"results.push('</script><script>results.push(\"injected\")</script>');\n" +
	"results.push(\"<!--<script>\");\n" +
	"results.push(`</SCRIPT >${1}<!--<sCrIpT>`);\n" +
	"results.push(String.raw`a</script>b\\n`);\n" +
	"results.push(String.raw`<!--<script>\\n`);\n" +
	"results.push(/[</script]/.test('<'), /[</script]/u.test('<'), /[</script]/.test('x'));\n" +
	"results.push(/\\<!--/.test('<!--'), /<!--x/u.test('<!--x'), /\\/<!--/.test('/<!--'));\n" +
	"var sources = [/[</script]/.source, /\\/<!--/.source];\n" +
	"var script = 3, x = 10;\n" +
	"results.push(x</script/g.test('script') ? 'lt' : 'ge');\n" +
	"results.push(function () { return '</script>'; }());\n" +
	"// a comment </script> <!-- <script>\n" +
	"/* <!-- <script> </script> */\n" +
	"results.push(1 <!-- this is a comment in a classic script\n" +
	");\n" +
	"--> this too, at the start of a line\n" +
	"results.push('\\u2028 \\0 \\r\\n \\x3C/script>');\n" +
	"results.push(`a\r\nb`, String.raw`c\r\nd`);\n" +
	"results.push(['\\x00'].join('').length);\n" +
	"results.push(String.raw`${'<!--'}<script>`, ((s, ...v) => s.raw.join('|') + v.join())`<!--${2}</script>`);\n"

func TestEscapeLessThan(t *testing.T) {
	assert.Equal(t, `"\x3C!--"`, escapeLessThan(`"<!--"`, "<!--"))
	assert.Equal(t, `/\x3C!--/`, escapeLessThan(`/\<!--/`, "<!--"), "an escaped < is replaced as a whole")
	assert.Equal(t, `/\\\x3C!--/`, escapeLessThan(`/\\<!--/`, "<!--"), "an escaped backslash stays")
	assert.Equal(t, `[\x3C/SCRIPT]`, escapeLessThan(`[</SCRIPT]`, "</script"))
	assert.Equal(t, `é\x3C/script é`, escapeLessThan(`é</script é`, "</script"), "non-ASCII does not shift offsets")
	assert.Equal(t, "İ", asciiLower("İ"))
}

func TestEmbedScriptIsSafe(t *testing.T) {
	out, err := embedScript("tricky.js", []byte(trickySource))
	require.NoError(t, err)
	lower := strings.ToLower(out)
	assert.NotContains(t, lower, "</script")
	assert.NotContains(t, lower, "<!--")
	assert.NotContains(t, out, "\r")
	assert.NotContains(t, out, "\x00")
	assert.NotContains(t, out, "eval")
}

// TestEmbeddingPreservesSemantics is the embedding regression test: the
// script is put through the real frame builder, extracted again by an HTML5
// parser exactly as a browser would, and then run next to the original in
// Node. Both must produce the same results, and the extracted text must be
// what the CSP hash covers.
func TestEmbeddingPreservesSemantics(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	dir := t.TempDir()
	writeRegistration(t, dir, "reg", map[string]string{
		"manifest.json": `{"id":"tricky","name":"T","revision":"1","protocol":1,"scripts":["tricky.js"]}`,
		"tricky.js":     trickySource,
	})
	r, err := Load(dir)
	require.NoError(t, err)
	res := get(t, r, "GET", "/renderers/tricky/1/frame.html")
	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	scripts := frameScripts(t, string(body))
	require.Len(t, scripts, 2, "nothing in the source may open or close a script element")
	for _, s := range scripts {
		assert.Contains(t, res.Header.Get("Content-Security-Policy"), cspHash(s))
	}

	work := t.TempDir()
	original := filepath.Join(work, "original.js")
	embedded := filepath.Join(work, "embedded.js")
	require.NoError(t, os.WriteFile(original, []byte(trickySource), 0o644))
	require.NoError(t, os.WriteFile(embedded, []byte(scripts[1]), 0o644))
	runner := filepath.Join(work, "run.js")
	require.NoError(t, os.WriteFile(runner, []byte(`
const fs = require('fs'), vm = require('vm');
for (const f of process.argv.slice(2)) {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  console.log(JSON.stringify(vm.runInContext('results', ctx)));
}
`), 0o644))
	out, err := exec.Command(node, runner, original, embedded).CombinedOutput()
	require.NoError(t, err, string(out))
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	require.Len(t, lines, 2, string(out))
	assert.Equal(t, lines[0], lines[1])
	assert.Contains(t, lines[0], `"</script><script>`)
}

// TestEmbeddingChangesRegExpSource pins the one observable difference besides
// Function.prototype.toString: a regular expression literal containing
// "</script" or "<!--" matches the same strings, but its source text has
// \x3C for the "<".
func TestEmbeddingChangesRegExpSource(t *testing.T) {
	out, err := embedScript("r.js", []byte("var r = /[</script]/;"))
	require.NoError(t, err)
	assert.Equal(t, "var r = /[\\x3C/script]/;\n", out)
}
