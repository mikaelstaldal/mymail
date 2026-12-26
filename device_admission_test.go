package main

// Device-login availability (../mysuite/spec/device-login.md, "Availability and
// proxy attribution (v1.18.0 rollout)") tested through serverHandler, the stack
// runServer serves, outermost first: service-description Link, Host guard, body
// limit, CSRF and security headers, client-address resolution, then the
// discovery routes and the Basic/bearer/public-device-route selection. Only the
// ogen API is replaced, by stub routes.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mikaelstaldal/go-server-common/devicegrant"
	"github.com/mikaelstaldal/mymail/internal/repository"
	"github.com/mikaelstaldal/mymail/internal/token"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type admissionStack struct {
	t     *testing.T
	path  string
	db    *sql.DB
	store *token.Store
	now   *time.Time
	h     http.Handler
}

// call describes one request. remote is the socket peer ("ip:port"); auth is
// "basic", a bearer secret, or empty.
type call struct {
	method, path, body, contentType string
	remote, xff, userAgent          string
	auth, origin, host              string
}

func newAdmissionStack(t *testing.T, path string, now *time.Time, proxies ...string) *admissionStack {
	t.Helper()
	db, err := repository.OpenDB(path, 5000)
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	_, err = db.Exec(`INSERT OR IGNORE INTO folders(id,name,slug,position) VALUES(1,'Inbox','inbox',0)`)
	require.NoError(t, err)
	store := &token.Store{DB: db}
	grant := store.DeviceGrant(token.DeviceVerificationURI("http://localhost:8080", "127.0.0.1", 8080))
	grant.Now = func() time.Time { return *now }
	mux := http.NewServeMux()
	token.MountDeviceGrant(mux, grant)
	mux.HandleFunc("/api/v1/tokens", store.Management)
	mux.HandleFunc("GET /api/v1/folders", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"total":1,"items":[{"id":1,"name":"Inbox"}]}`))
	})
	htpasswd := filepath.Join(t.TempDir(), "htpasswd")
	require.NoError(t, os.WriteFile(htpasswd, []byte("alice:"+aliceHash+"\n"), 0600))
	basic, err := loadAuthMiddleware(htpasswd, "mymail")
	require.NoError(t, err)
	h := testServerHandler(t, mux, basic, store, "http://localhost:8080", "default-src 'self'", false, proxies...)
	return &admissionStack{t: t, path: path, db: db, store: store, now: now, h: h}
}

// reopen closes the database and serves a new stack from the same file, as a
// restarted server would.
func (s *admissionStack) reopen(proxies ...string) *admissionStack {
	require.NoError(s.t, s.db.Close())
	return newAdmissionStack(s.t, s.path, s.now, proxies...)
}

func (s *admissionStack) do(c call) *httptest.ResponseRecorder {
	host := c.host
	if host == "" {
		host = "localhost:8080"
	}
	r := httptest.NewRequest(c.method, "http://"+host+c.path, strings.NewReader(c.body))
	if c.contentType != "" {
		r.Header.Set("Content-Type", c.contentType)
	}
	if c.remote != "" {
		r.RemoteAddr = c.remote
	}
	if c.xff != "" {
		r.Header.Set("X-Forwarded-For", c.xff)
	}
	if c.userAgent != "" {
		r.Header.Set("User-Agent", c.userAgent)
	}
	switch c.auth {
	case "":
	case "basic":
		r.SetBasicAuth("alice", "s3cret")
	default:
		r.Header.Set("Authorization", "Bearer "+c.auth)
	}
	if c.origin != "" {
		r.Header.Set("Origin", c.origin)
	}
	w := httptest.NewRecorder()
	s.h.ServeHTTP(w, r)
	return w
}

func (s *admissionStack) authorize(remote, xff string) *httptest.ResponseRecorder {
	return s.do(call{method: "POST", path: "/api/v1/oauth/device_authorization",
		body:        url.Values{"client_id": {"mymail-token"}, "name": {"Reader"}, "scope": {"folder:1"}}.Encode(),
		contentType: "application/x-www-form-urlencoded", remote: remote, xff: xff, userAgent: "test-agent/1"})
}

func (s *admissionStack) admitted(remote, xff string) devicegrant.Authorization {
	s.t.Helper()
	w := s.authorize(remote, xff)
	require.Equal(s.t, 200, w.Code, "%s %s: %s", remote, xff, w.Body.String())
	var a devicegrant.Authorization
	require.NoError(s.t, json.Unmarshal(w.Body.Bytes(), &a))
	return a
}

func (s *admissionStack) refused(remote, xff string) {
	s.t.Helper()
	w := s.authorize(remote, xff)
	require.Equal(s.t, 429, w.Code, "%s %s: %s", remote, xff, w.Body.String())
	assert.JSONEq(s.t, `{"error":"temporarily_unavailable"}`, w.Body.String())
}

func (s *admissionStack) decide(code string, approve bool) {
	s.t.Helper()
	body := `{"approve":false}`
	if approve {
		body = `{"approve":true,"scope":["folder:1"],"lifetime":"30d"}`
	}
	w := s.do(call{method: "POST", path: "/api/v1/oauth/device/" + code, body: body, contentType: "application/json", auth: "basic", origin: "http://localhost:8080"})
	require.Equal(s.t, 200, w.Code, w.Body.String())
}

func (s *admissionStack) poll(a devicegrant.Authorization) *httptest.ResponseRecorder {
	return s.do(call{method: "POST", path: "/api/v1/oauth/token",
		body:        url.Values{"client_id": {"mymail-token"}, "grant_type": {devicegrant.GrantType}, "device_code": {a.DeviceCode}}.Encode(),
		contentType: "application/x-www-form-urlencoded"})
}

// denyAll is a fixture shortcut: it frees pending capacity without the cost of
// a Basic-authenticated decision per grant. Retained rows are kept.
func (s *admissionStack) denyAll() {
	_, err := s.db.Exec(`UPDATE device_authorizations SET status='denied' WHERE status='pending'`)
	require.NoError(s.t, err)
}

func (s *admissionStack) pending() []devicegrant.Request {
	s.t.Helper()
	w := s.do(call{method: "GET", path: "/api/v1/oauth/device/pending", auth: "basic"})
	require.Equal(s.t, 200, w.Code, w.Body.String())
	var list []devicegrant.Request
	require.NoError(s.t, json.Unmarshal(w.Body.Bytes(), &list))
	return list
}

func (s *admissionStack) requesters() []string {
	var out []string
	for _, r := range s.pending() {
		addr, _, _ := strings.Cut(r.Requester, " | ")
		out = append(out, addr)
	}
	return out
}

func newStack(t *testing.T, proxies ...string) *admissionStack {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	return newAdmissionStack(t, filepath.Join(t.TempDir(), "mymail.sqlite"), &now, proxies...)
}

func TestDeviceAdmissionPerRequesterPendingCap(t *testing.T) {
	s := newStack(t)
	var own []devicegrant.Authorization
	for range token.DeviceGrantMaxPerRequester {
		own = append(own, s.admitted("198.51.100.1:1000", ""))
	}
	s.refused("198.51.100.1:2000", "")
	s.admitted("198.51.100.2:1000", "") // another requester's bucket is untouched
	s.decide(own[0].UserCode, true)
	fourth := s.admitted("198.51.100.1:1000", "")
	s.refused("198.51.100.1:1000", "")
	s.decide(fourth.UserCode, false)
	s.admitted("198.51.100.1:1000", "")
	// A denial keeps its row so the next eligible poll still reports it.
	assert.Contains(t, s.poll(fourth).Body.String(), "access_denied")
}

func TestDeviceAdmissionGlobalPendingCap(t *testing.T) {
	s := newStack(t)
	var first devicegrant.Authorization
	for i := range token.DeviceGrantMaxPending {
		a := s.admitted(fmt.Sprintf("198.51.100.%d:1000", i+1), "")
		if i == 0 {
			first = a
		}
	}
	s.refused("198.51.100.200:1000", "")
	s.decide(first.UserCode, false)
	s.admitted("198.51.100.200:1000", "")
}

// insertGrants adds unexpired fixture grants without going through admission.
func (s *admissionStack) insertGrants(n int, status string, expires time.Time) {
	for i := range n {
		_, err := s.db.Exec(`INSERT INTO device_authorizations(device_code_hash,user_code,client_id,name,requested_scope,requested_lifetime,requester,created_at,expires_at,interval,status) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			[]byte(fmt.Sprintf("%s-%d", status, i)), fmt.Sprintf("%s%04d", strings.ToUpper(status[:4]), i), "mymail-token", "Fixture", "folder:1", "30d",
			fmt.Sprintf("203.0.113.%d | fixture", i%250), s.now.Format(time.RFC3339), expires.Format(time.RFC3339), 5, status)
		require.NoError(s.t, err)
	}
}

func TestDeviceAdmissionRetainedCapAndClearingReclaimsIt(t *testing.T) {
	s := newStack(t)
	s.insertGrants(token.DeviceGrantMaxRetained-1, "denied", s.now.Add(5*time.Minute))
	last := s.admitted("198.51.100.1:1000", "")
	s.refused("198.51.100.2:1000", "") // the 101st unexpired grant
	w := s.do(call{method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: "basic", origin: "http://localhost:8080"})
	require.Equal(t, 200, w.Code, w.Body.String())
	assert.JSONEq(t, fmt.Sprintf(`{"cleared":%d}`, token.DeviceGrantMaxRetained), w.Body.String(), "retained denials count as cleared")
	s.admitted("198.51.100.2:1000", "")
	assert.Contains(t, s.poll(last).Body.String(), "invalid_grant", "a cleared request must start again")
}

func TestDeviceIssuanceLimitPerRequesterPersistsAcrossRestart(t *testing.T) {
	s := newStack(t)
	for i := range 6 {
		s.admitted("198.51.100.1:1000", "")
		if i%2 == 1 {
			s.denyAll()
		}
	}
	s.denyAll() // pending capacity is free; only the issuance quota is left
	s.refused("198.51.100.1:1000", "")
	s.refused("198.51.100.1:1000", "") // refusals consume no quota and still refuse
	s = s.reopen()
	s.refused("198.51.100.1:1000", "")
	s.admitted("198.51.100.2:1000", "")
	var issued int
	require.NoError(t, s.db.QueryRow(`SELECT issued FROM device_authorization_rates WHERE requester='ip:198.51.100.1'`).Scan(&issued))
	assert.Equal(t, 6, issued)
	*s.now = s.now.Add(time.Minute)
	s.admitted("198.51.100.1:1000", "")
}

func TestDeviceIssuanceLimitGlobalPersistsAcrossRestart(t *testing.T) {
	s := newStack(t)
	for i := range 30 {
		s.admitted(fmt.Sprintf("198.51.100.%d:1000", i+1), "")
		if i%9 == 8 {
			s.denyAll()
		}
	}
	s.denyAll()
	s.refused("198.51.100.250:1000", "")
	s = s.reopen()
	s.refused("198.51.100.250:1000", "")
	*s.now = s.now.Add(time.Minute)
	s.admitted("198.51.100.250:1000", "")
}

func TestDeviceAdmissionNormalizesRequesterBuckets(t *testing.T) {
	s := newStack(t)
	s.admitted("[::ffff:192.0.2.10]:1000", "")
	s.admitted("192.0.2.10:1000", "")
	s.admitted("[::ffff:192.0.2.10]:1001", "")
	s.refused("192.0.2.10:1000", "")
	s.denyAll()

	s.admitted("[2001:db8:1:2::1]:1000", "")
	s.admitted("[2001:db8:1:2::2]:1000", "")
	s.admitted("[2001:db8:1:2:ffff::3]:1000", "")
	s.refused("[2001:db8:1:2::4]:1000", "") // same /64
	s.admitted("[2001:db8:1:3::1]:1000", "")
	// The observed address is displayed, not the /64 bucket.
	assert.ElementsMatch(t, []string{"2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2:ffff::3", "2001:db8:1:3::1"}, s.requesters())
}

func TestDeviceAdmissionThroughTrustedProxy(t *testing.T) {
	s := newStack(t, "10.0.0.0/24")
	const proxy = "10.0.0.1:4000"
	for range 3 {
		s.admitted(proxy, "198.51.100.1")
	}
	s.refused(proxy, "198.51.100.1")
	// Three logins from one client behind the proxy must not lock out another.
	s.admitted(proxy, "198.51.100.2")
	s.denyAll()
	s.admitted(proxy, "198.51.100.3, 10.0.0.7")    // a trusted chain
	s.admitted(proxy, "192.0.2.99, 198.51.100.4")  // the unused prefix is ignored
	s.admitted("203.0.113.5:4000", "198.51.100.5") // spoofed by an untrusted peer
	s.admitted("127.0.0.1:4000", "198.51.100.6")   // loopback is not trusted either
	s.admitted(proxy, "")                          // no header keeps the socket peer
	assert.ElementsMatch(t, []string{"198.51.100.3", "198.51.100.4", "203.0.113.5", "127.0.0.1", "10.0.0.1"}, s.requesters())

	// A malformed consumed hop is refused on every route, not only device ones.
	w := s.authorize(proxy, "198.51.100.7, bogus")
	assert.Equal(t, 400, w.Code, w.Body.String())
	w = s.do(call{method: "GET", path: "/api/v1/folders", auth: "basic", remote: proxy, xff: "bogus"})
	assert.Equal(t, 400, w.Code, w.Body.String())
	w = s.do(call{method: "GET", path: "/api/v1/folders", auth: "basic", remote: "203.0.113.5:4000", xff: "bogus"})
	assert.Equal(t, 200, w.Code, "an untrusted peer's header is ignored, not parsed")
	w = s.do(call{method: "GET", path: "/api/v1/folders", auth: "basic", remote: proxy, xff: "198.51.100.8"})
	assert.Equal(t, 200, w.Code, w.Body.String())
	// CSRF and the security headers are outside client-address resolution.
	w = s.do(call{method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: "basic", origin: "http://evil.test", remote: proxy, xff: "bogus"})
	assert.Equal(t, 403, w.Code, "cross-origin is refused before the header is parsed: %s", w.Body.String())
	w = s.authorize(proxy, "bogus")
	require.Equal(t, 400, w.Code)
	assert.NotEmpty(t, w.Header().Get("Content-Security-Policy"), "the 400 carries the security headers")
}

func TestDeviceAdmissionWithoutTrustedProxyIgnoresForwardedFor(t *testing.T) {
	s := newStack(t)
	s.admitted("10.0.0.1:4000", "198.51.100.1")
	s.admitted("10.0.0.1:4000", "198.51.100.2")
	s.admitted("10.0.0.1:4000", "198.51.100.3")
	s.refused("10.0.0.1:4000", "198.51.100.4")
	w := s.do(call{method: "GET", path: "/api/v1/folders", auth: "basic", remote: "10.0.0.1:4000", xff: "bogus"})
	assert.Equal(t, 200, w.Code)
}

func TestTrustedProxyPolicyRejectsInvalidConfiguration(t *testing.T) {
	for _, cidr := range []string{"0.0.0.0/0", "::/0", "bogus", "10.0.0.1", "10.0.0.0/33", "::ffff:10.0.0.0/104", ""} {
		_, err := trustedProxyPolicy([]string{"10.0.0.0/8", cidr})
		assert.Error(t, err, cidr)
	}
	_, err := trustedProxyPolicy(nil)
	require.NoError(t, err)
	_, err = trustedProxyPolicy([]string{"10.0.0.0/8", "fd00::/8", "192.0.2.1/32"})
	require.NoError(t, err)
}

func TestTrustedProxyFlagStopsStartup(t *testing.T) {
	for cidr, message := range map[string]string{"0.0.0.0/0": "would trust every client", "::/0": "would trust every client", "bogus": "invalid trusted proxy CIDR"} {
		t.Run(cidr, func(t *testing.T) {
			out, err := mainCLI(t, "-trusted-proxy", "10.0.0.0/8", "-trusted-proxy", cidr, "-data", t.TempDir(), "-port", "1")
			var exitErr *exec.ExitError
			require.ErrorAs(t, err, &exitErr, out)
			assert.Contains(t, out, message)
		})
	}
	for _, mode := range [][]string{{"-migrate"}, {"-demo-server"}, {"-lda"}} {
		out, err := mainCLI(t, append(mode, "-trusted-proxy", "10.0.0.0/8")...)
		require.Error(t, err, out)
		assert.Contains(t, out, "-trusted-proxy is only accepted in server mode", mode)
	}
}

func TestDevicePendingRecovery(t *testing.T) {
	s := newStack(t)
	_, bearer, err := s.store.Create("Reader", s.now.Add(time.Hour), []int64{1})
	require.NoError(t, err)
	approved := s.admitted("198.51.100.1:1000", "")
	s.decide(approved.UserCode, true)
	denied := s.admitted("198.51.100.2:1000", "")
	s.decide(denied.UserCode, false)
	waiting := s.do(call{method: "POST", path: "/api/v1/oauth/device_authorization",
		body:        url.Values{"client_id": {"mymail-token"}, "name": {"<b>Waiting</b>"}, "lifetime": {"1h"}}.Encode(),
		contentType: "application/x-www-form-urlencoded", remote: "198.51.100.3:1000", userAgent: "evil | <script>x</script> | more"})
	require.Equal(t, 200, waiting.Code, waiting.Body.String())
	var pending devicegrant.Authorization
	require.NoError(t, json.Unmarshal(waiting.Body.Bytes(), &pending))
	s.insertGrants(1, "pending", s.now.Add(-time.Second)) // expired, but not yet purged

	list := s.do(call{method: "GET", path: "/api/v1/oauth/device/pending", auth: "basic"})
	require.Equal(t, 200, list.Code)
	assert.Equal(t, "no-store", list.Header().Get("Cache-Control"))
	var items []devicegrant.Request
	require.NoError(t, json.Unmarshal(list.Body.Bytes(), &items))
	require.Len(t, items, 1, "only live pending requests are listed")
	assert.Equal(t, "<b>Waiting</b>", items[0].Name)
	assert.Equal(t, "198.51.100.3 | evil | <script>x</script> | more", items[0].Requester)
	assert.Equal(t, "1h", items[0].Lifetime)
	assert.Equal(t, []string{}, items[0].Scope)

	for name, c := range map[string]call{
		"anonymous list":       {method: "GET", path: "/api/v1/oauth/device/pending"},
		"anonymous clear":      {method: "POST", path: "/api/v1/oauth/device/clear-pending", origin: "http://localhost:8080"},
		"bearer list":          {method: "GET", path: "/api/v1/oauth/device/pending", auth: bearer},
		"bearer HEAD list":     {method: "HEAD", path: "/api/v1/oauth/device/pending", auth: bearer},
		"bearer clear":         {method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: bearer},
		"cross-origin clear":   {method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: "basic", origin: "http://evil.test"},
		"foreign-host list":    {method: "GET", path: "/api/v1/oauth/device/pending", auth: "basic", host: "evil.test:8080"},
		"foreign-host clear":   {method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: "basic", host: "evil.test:8080"},
		"list via clear route": {method: "GET", path: "/api/v1/oauth/device/clear-pending", auth: "basic"},
	} {
		w := s.do(c)
		want := map[string]int{"anonymous list": 401, "anonymous clear": 401, "foreign-host list": 421, "foreign-host clear": 421, "list via clear route": 404}[name]
		if want == 0 {
			want = 403
		}
		assert.Equal(t, want, w.Code, "%s: %s", name, w.Body.String())
	}
	assert.Len(t, s.pending(), 1, "refused attempts must not clear anything")

	w := s.do(call{method: "POST", path: "/api/v1/oauth/device/clear-pending", auth: "basic", origin: "http://localhost:8080"})
	require.Equal(t, 200, w.Code, w.Body.String())
	assert.JSONEq(t, `{"cleared":2}`, w.Body.String(), "the pending and the denied request; not the expired or approved one")
	assert.Empty(t, s.pending())
	assert.Contains(t, s.poll(pending).Body.String(), "invalid_grant")
	assert.Contains(t, s.poll(denied).Body.String(), "invalid_grant", "clearing differs from an ordinary denial")
	w = s.poll(approved)
	require.Equal(t, 200, w.Code, "an approved request still exchanges after clearing: %s", w.Body.String())
	var issued devicegrant.Token
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &issued))
	granted, err := s.store.Validate(issued.AccessToken)
	require.NoError(t, err)
	assert.Equal(t, map[int64]bool{1: true}, granted)
	granted, err = s.store.Validate(bearer)
	require.NoError(t, err)
	assert.Equal(t, map[int64]bool{1: true}, granted, "clearing keeps issued tokens")
	// Clearing frees capacity but refunds no issuance quota.
	var global int
	require.NoError(t, s.db.QueryRow(`SELECT issued FROM device_authorization_rates WHERE requester='global'`).Scan(&global))
	assert.Equal(t, 3, global)
}

// An upgrade from the previous schema installs the counters before serving and
// keeps existing grants and tokens.
func TestDeviceAdmissionMigrationUpgradeKeepsGrantsAndTokens(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mymail.sqlite")
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	s := newAdmissionStack(t, path, &now)
	_, secret, err := s.store.Create("Existing", now.Add(time.Hour), []int64{1})
	require.NoError(t, err)
	approved := s.admitted("198.51.100.1:1000", "")
	s.decide(approved.UserCode, true)
	waiting := s.admitted("198.51.100.1:1000", "")
	_, err = s.db.Exec(`DROP TABLE device_authorization_rates; PRAGMA user_version=16`)
	require.NoError(t, err)
	s = s.reopen()
	var version int
	require.NoError(t, s.db.QueryRow(`PRAGMA user_version`).Scan(&version))
	assert.Equal(t, 17, version)
	var rows int
	require.NoError(t, s.db.QueryRow(`SELECT count(*) FROM device_authorization_rates`).Scan(&rows))
	assert.Zero(t, rows, "the counters start empty after the upgrade")
	granted, err := s.store.Validate(secret)
	require.NoError(t, err)
	assert.Equal(t, map[int64]bool{1: true}, granted)
	assert.Len(t, s.pending(), 1)
	assert.Contains(t, s.poll(waiting).Body.String(), "authorization_pending")
	assert.Equal(t, 200, s.poll(approved).Code)
	s.admitted("198.51.100.1:1000", "")
	require.NoError(t, s.db.QueryRow(`SELECT count(*) FROM device_authorization_rates`).Scan(&rows))
	assert.Equal(t, 2, rows, "global and per-requester counters")
}
