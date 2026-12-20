package renderers

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// embedScript rewrites JavaScript source so that it can be placed between
// <script> and </script> in an HTML document without changing what it does.
//
// The HTML tokenizer ends a script element at the first "</script" (in any
// case), and "<!--" followed later by "<script" puts it into the "double
// escaped" state, in which the next "</script>" no longer closes the element.
// Neither can be fixed by escaping the HTML: script data has no character
// references. They can only be removed by rewriting the JavaScript, and only
// a real parser knows whether a given "<" sits in a string, a template, a
// regular expression, a comment or an operator. So the source is parsed and
// reprinted by esbuild (no bundling, no minification, no syntax lowering
// except as described below), which
//
//   - drops comments (including Annex B HTML-like comments),
//   - prints an operator "<" followed by a regular expression with a space,
//   - escapes "</script" inside string and template literals, and lowers a
//     tagged template containing it so that its raw strings are preserved.
//
// What esbuild leaves alone is "<!--" inside literals, and "</script" inside
// a regular expression character class. For "<!--", the script is reprinted
// with template literals lowered (so that every remaining literal containing
// it is a string or a regular expression, where an escape does not change the
// value). Then, in both cases, the "<" is replaced by the escape \x3C, which
// has the same meaning in a string literal and in a regular expression,
// inside or outside a character class, with or without the u and v flags.
//
// The result is checked, and anything still unsafe is an error rather than
// being inserted as is: naive insertion is never done.
//
// Function.prototype.toString of renderer functions therefore returns the
// reprinted source, without comments. Nothing else is observable.
func embedScript(name string, source []byte) (string, error) {
	out, err := transformJS(name, source, false)
	if err != nil {
		return "", err
	}
	if err := checkClassicScript(name, source); err != nil {
		return "", err
	}
	if containsFold(out, "<!--") {
		if out, err = transformJS(name, source, true); err != nil {
			return "", err
		}
	}
	out = escapeLessThan(out, "<!--")
	out = escapeLessThan(out, "</script")
	if err := checkEmbeddable(out); err != nil {
		return "", fmt.Errorf("%s: %w", name, err)
	}
	return out, nil
}

func transformJS(name string, source []byte, lowerTemplates bool) (string, error) {
	opts := api.TransformOptions{
		Loader:        api.LoaderJS,
		Target:        api.ESNext,
		Charset:       api.CharsetUTF8,
		LegalComments: api.LegalCommentsNone,
		Sourcefile:    name,
		LogLevel:      api.LogLevelSilent,
	}
	if lowerTemplates {
		opts.Supported = map[string]bool{"template-literal": false}
	}
	result := api.Transform(string(source), opts)
	if len(result.Errors) > 0 {
		msgs := api.FormatMessages(result.Errors, api.FormatMessagesOptions{Kind: api.ErrorMessage})
		return "", fmt.Errorf("%s: invalid JavaScript: %s", name, strings.TrimSpace(strings.Join(msgs, "")))
	}
	return string(result.Code), nil
}

// checkClassicScript rejects source that is only valid as an ECMAScript
// module. The frame runs every script as a classic script, where an import or
// export declaration, import.meta and top-level await are syntax errors, so
// such a registration could only ever fail at run time. esbuild accepts all of
// them (it parses either goal), but its parser records whether a file uses
// them and reports that as the input's "format" in the metafile, which is its
// documented output for this. Being the parser's own determination, it is not
// fooled by the same words in strings, templates, regular expressions or
// comments, and a dynamic import() — valid in a classic script — does not
// count. (A require or module.exports makes a file "cjs", which is not
// rejected: it is valid classic script syntax.)
func checkClassicScript(name string, source []byte) error {
	result := api.Build(api.BuildOptions{
		Stdin: &api.StdinOptions{
			Contents:   string(source),
			Sourcefile: name,
			Loader:     api.LoaderJS,
		},
		Target:   api.ESNext,
		Write:    false,
		Metafile: true,
		LogLevel: api.LogLevelSilent,
	})
	if len(result.Errors) > 0 {
		msgs := api.FormatMessages(result.Errors, api.FormatMessagesOptions{Kind: api.ErrorMessage})
		return fmt.Errorf("%s: invalid JavaScript: %s", name, strings.TrimSpace(strings.Join(msgs, "")))
	}
	var meta struct {
		Inputs map[string]struct {
			Format string `json:"format"`
		} `json:"inputs"`
	}
	if err := json.Unmarshal([]byte(result.Metafile), &meta); err != nil {
		return fmt.Errorf("%s: reading esbuild metafile: %w", name, err)
	}
	if len(meta.Inputs) != 1 {
		return fmt.Errorf("%s: esbuild metafile has %d inputs, want 1", name, len(meta.Inputs))
	}
	for _, in := range meta.Inputs {
		if in.Format == "esm" {
			return fmt.Errorf("%s: uses ECMAScript module syntax (an import or export declaration, import.meta "+
				"or top-level await); renderer scripts run as classic scripts", name)
		}
	}
	return nil
}

// escapeLessThan replaces the "<" of every case-insensitive occurrence of
// needle (which starts with "<") with \x3C. An escaped "\<" (only possible in
// a regular expression without the u or v flag, where it means "<") becomes
// \x3C as a whole, so that the backslash does not escape the new one.
func escapeLessThan(s, needle string) string {
	var b strings.Builder
	lower := asciiLower(s)
	for {
		i := strings.Index(lower, needle)
		if i < 0 {
			b.WriteString(s)
			return b.String()
		}
		backslashes := 0
		for j := i - 1; j >= 0 && s[j] == '\\'; j-- {
			backslashes++
		}
		head := s[:i]
		if backslashes%2 == 1 {
			head = head[:len(head)-1]
		}
		b.WriteString(head)
		b.WriteString(`\x3C`)
		s, lower = s[i+1:], lower[i+1:]
	}
}

// checkEmbeddable verifies that s survives the HTML parser byte for byte
// inside a script element, so that the CSP hash computed over it matches what
// the browser hashes.
func checkEmbeddable(s string) error {
	switch {
	case containsFold(s, "</script"):
		return fmt.Errorf("script still contains </script after rewriting")
	case strings.Contains(s, "<!--"):
		return fmt.Errorf("script still contains <!-- after rewriting")
	case strings.ContainsRune(s, 0):
		return fmt.Errorf("script contains a NUL character")
	case strings.ContainsRune(s, '\r'):
		// The HTML parser normalizes CR and CRLF to LF.
		return fmt.Errorf("script contains a carriage return after rewriting")
	}
	return nil
}

// containsFold reports whether s contains needle (lower-case ASCII),
// ignoring ASCII case, as the HTML tokenizer does.
func containsFold(s, needle string) bool {
	return strings.Contains(asciiLower(s), needle)
}

// asciiLower lower-cases ASCII letters only, so that byte offsets into the
// result are byte offsets into s.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}
