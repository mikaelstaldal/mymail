package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mikaelstaldal/mymail/internal/renderers"
	"github.com/mikaelstaldal/mymail/internal/repository"
	"github.com/mikaelstaldal/mymail/internal/token"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestRendererFrameThroughServerMiddleware serves the shipped DMARC example
// through the same authentication, CSRF and security-header stack as
// runServer, and pins what the frame route must look like from outside.
func TestRendererFrameThroughServerMiddleware(t *testing.T) {
	registry, err := renderers.Load(filepath.Join("examples", "renderers"))
	require.NoError(t, err)
	reg, ok := registry.Lookup("dmarc")
	require.True(t, ok)

	db, err := repository.OpenDB(filepath.Join(t.TempDir(), "mymail.sqlite"), 0)
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	_, err = db.Exec(`INSERT INTO folders(id,name,slug,position) VALUES(1,'Inbox','inbox',0)`)
	require.NoError(t, err)
	store := &token.Store{DB: db}
	_, secret, err := store.Create("reader", time.Now().Add(time.Hour), []int64{1})
	require.NoError(t, err)
	basic, err := loadAuthMiddleware(writeHtpasswd(t, "alice:"+aliceHash+"\n"), "mymail")
	require.NoError(t, err)

	const shell = "<!doctype html><title>MyMail shell</title>"
	const pageCSP = "default-src 'self'"
	mux := http.NewServeMux()
	mux.Handle("/renderers/", registry)
	mux.HandleFunc("/api/v1/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(shell)) })
	h := selectAuthentication(mux, basic, store, securityMiddleware(pageCSP, "http://example.test"))

	do := func(method, path string, setup func(*http.Request)) *http.Response {
		req := httptest.NewRequest(method, "http://example.test"+path, nil)
		if setup != nil {
			setup(req)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Result()
	}
	asAlice := func(r *http.Request) { r.SetBasicAuth("alice", "s3cret") }

	res := do("GET", reg.FramePath(), asAlice)
	require.Equal(t, http.StatusOK, res.StatusCode)
	assert.Equal(t, "SAMEORIGIN", res.Header.Get("X-Frame-Options"), "overrides the server-wide DENY")
	csp := res.Header.Get("Content-Security-Policy")
	assert.True(t, strings.HasPrefix(csp, "default-src 'none'; script-src 'sha256-"), csp)
	assert.Contains(t, csp, "sandbox allow-scripts")
	assert.Contains(t, csp, "frame-ancestors 'self'")
	assert.NotContains(t, csp, "unsafe-eval")
	assert.Equal(t, "no-store", res.Header.Get("Cache-Control"))
	assert.Equal(t, "nosniff", res.Header.Get("X-Content-Type-Options"))

	assert.Equal(t, http.StatusUnauthorized, do("GET", reg.FramePath(), nil).StatusCode, "full-access authentication required")
	bearer := func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+secret) }
	assert.Equal(t, http.StatusForbidden, do("GET", reg.FramePath(), bearer).StatusCode, "API tokens cannot reach frames")

	for _, path := range []string{"/renderers/dmarc/stale-revision/frame.html", "/renderers/nope/1/frame.html", "/renderers/"} {
		res := do("GET", path, asAlice)
		assert.Equal(t, http.StatusNotFound, res.StatusCode, path)
		body := make([]byte, 512)
		n, _ := res.Body.Read(body)
		assert.NotContains(t, string(body[:n]), "MyMail shell", "never the application shell")
	}

	// A request made from inside the sandboxed frame has an opaque origin and
	// so carries "Origin: null"; CSRF protection refuses it for any
	// state-changing request, credentials or not.
	nullOrigin := func(r *http.Request) {
		asAlice(r)
		r.Header.Set("Origin", "null")
	}
	assert.Equal(t, http.StatusForbidden, do("PUT", "/api/v1/messages/1/read", nullOrigin).StatusCode)
	assert.Equal(t, http.StatusForbidden, do("POST", "/api/v1/messages/reapply-renderers", nullOrigin).StatusCode)
	assert.Equal(t, http.StatusForbidden, do("PUT", "/api/v1/messages/1/renderer", nullOrigin).StatusCode)
	assert.Equal(t, http.StatusNoContent, do("PUT", "/api/v1/messages/1/read", asAlice).StatusCode, "control: same request without Origin: null")
}

// mainCLI runs the real main in a child process (see TestMigrationCLIHelper).
func mainCLI(t *testing.T, args ...string) (string, error) {
	t.Helper()
	exe, err := os.Executable()
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, append([]string{"-test.run=^TestMigrationCLIHelper$", "--"}, args...)...)
	cmd.Env = append(os.Environ(), "MYMAIL_MIGRATION_CLI_HELPER=1")
	cmd.Stdin = strings.NewReader("")
	output, err := cmd.CombinedOutput()
	require.NoError(t, ctx.Err(), "command must exit without starting a server")
	return string(output), err
}

func TestRenderersFlagOnlyInServerMode(t *testing.T) {
	registry := filepath.Join("examples", "renderers")
	dir := t.TempDir()
	for name, args := range map[string][]string{
		"lda":           {"-lda"},
		"init":          {"-init", "-identity-address", "a@example.com"},
		"migrate":       {"-migrate"},
		"import":        {"-import"},
		"demo":          {"-demo"},
		"demo-server":   {"-demo-server"},
		"demo-bundle":   {"-demo-bundle", filepath.Join(dir, "bundle")},
		"backfill-auth": {"-backfill-auth"},
		"version":       {"-version"},
	} {
		t.Run(name, func(t *testing.T) {
			out, err := mainCLI(t, append(args, "-renderers", registry, "-data", dir)...)
			require.Error(t, err, out)
			assert.Contains(t, out, "-renderers is only accepted in server mode")
			_, statErr := os.Stat(filepath.Join(dir, "mymail.sqlite"))
			assert.True(t, os.IsNotExist(statErr), "nothing may run")
		})
	}
}

func TestInvalidRendererRegistryStopsStartup(t *testing.T) {
	registry := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(registry, "broken"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(registry, "broken", "manifest.json"), []byte(`{"id":"x","unknown":1}`), 0o644))
	out, err := mainCLI(t, "-renderers", registry, "-data", t.TempDir(), "-port", "1")
	var exitErr *exec.ExitError
	require.ErrorAs(t, err, &exitErr, out)
	assert.Contains(t, out, "load renderers")
	assert.Contains(t, out, "unknown")
}
