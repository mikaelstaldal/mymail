package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/mikaelstaldal/go-server-common/auth"
	"github.com/mikaelstaldal/go-server-common/clientip"
	"github.com/mikaelstaldal/go-server-common/csrf"
	"github.com/mikaelstaldal/go-server-common/hostguard"
	"github.com/mikaelstaldal/go-server-common/httputil"
	commonweb "github.com/mikaelstaldal/go-server-common/web"
	"github.com/mikaelstaldal/mymail/internal/api"
	"github.com/mikaelstaldal/mymail/internal/demo"
	"github.com/mikaelstaldal/mymail/internal/handler"
	"github.com/mikaelstaldal/mymail/internal/lda"
	"github.com/mikaelstaldal/mymail/internal/renderers"
	"github.com/mikaelstaldal/mymail/internal/repository"
	"github.com/mikaelstaldal/mymail/internal/service"
	"github.com/mikaelstaldal/mymail/internal/token"
	"github.com/mikaelstaldal/mymail/web"
)

func main() {
	version := flag.Bool("version", false, "print version information and exit")
	var backfillFolders []string
	flag.Func("backfill-auth-folder", "Limit -backfill-auth to this exact folder name or slug (name:/slug: disambiguate; repeatable; default all folders)", func(value string) error {
		if value == "" {
			return fmt.Errorf("backfill-auth-folder must not be empty")
		}
		backfillFolders = append(backfillFolders, value)
		return nil
	})
	backfillAuth := flag.Bool("backfill-auth", false, "Recompute sender authentication from stored raw messages using current checker host and exit")
	initMode := flag.Bool("init", false, "Initialize database and exit")
	migrateMode := flag.Bool("migrate", false, "Apply pending database migrations, vacuum if migrated, and exit")
	ldaMode := flag.Bool("lda", false, "LDA mode: read RFC 5322 from stdin and store in DB")
	importMode := flag.Bool("import", false, "Import messages from mbox/Maildir and exit")
	demoMode := flag.Bool("demo", false, "Populate database with demo data and exit")
	demoServer := flag.Bool("demo-server", false, "Serve the web UI in demo mode: no database, no REST API — the browser stores everything locally (takes no -data)")
	demoBundle := flag.String("demo-bundle", "", "Write a self-contained static demo bundle to this new directory and exit (takes no -data)")
	port := flag.Int("port", 8080, "HTTP listen port")
	addr := flag.String("addr", "127.0.0.1", "Bind address")
	publicURL := flag.String("public-url", "", "Public-facing base URL for CSRF and Host validation, e.g. https://example.com (required for wildcard bind addresses)")
	dataDir := flag.String("data", "data/", "Data directory")
	basicAuthFile := flag.String("basic-auth-file", "", "Path to htpasswd file")
	basicAuthRealm := flag.String("basic-auth-realm", "mymail", "Auth realm")
	sendmailBin := flag.String("sendmail", "sendmail", "Path or name of sendmail binary")
	ldaSocket := flag.String("lda-socket", "", "UNIX socket path for LDA delivery (enables socket-based LDA alongside HTTP server)")
	identityAddress := flag.String("identity-address", "", "Initial identity email address (used with -init)")
	identityName := flag.String("identity-name", "", "Initial identity display name (used with -init)")
	var trustedProxies []string
	flag.Func("trusted-proxy", "CIDR of a reverse proxy whose X-Forwarded-For identifies the client (repeatable; default none)", func(value string) error {
		trustedProxies = append(trustedProxies, value)
		return nil
	})
	rendererDir := flag.String("renderers", "", "Directory of owner-installed browser renderers, one subdirectory with a manifest.json each (server mode only)")
	flag.Parse()
	// Renderers exist only for the full server: delivery stores identifiers
	// without reading the registry, and the browser demo has no renderers.
	if flagWasSet("renderers") && (*version || *backfillAuth || *initMode || *migrateMode || *ldaMode || *importMode || *demoMode || *demoServer || *demoBundle != "") {
		log.Fatal("error: -renderers is only accepted in server mode")
	}
	// The demo has no authentication, no device login and no client attribution.
	if len(trustedProxies) > 0 && (*version || *backfillAuth || *initMode || *migrateMode || *ldaMode || *importMode || *demoMode || *demoServer || *demoBundle != "") {
		log.Fatal("error: -trusted-proxy is only accepted in server mode")
	}
	if len(backfillFolders) > 0 && !*backfillAuth {
		log.Fatal("-backfill-auth-folder requires -backfill-auth")
	}

	// The two browser-demo modes never open a database and never send mail, so
	// the flags that only make sense with one are refused rather than silently
	// ignored — a demo started with -data would otherwise look like it was
	// serving that mailbox.
	if *demoBundle != "" || *demoServer {
		if flagWasSet("data") {
			log.Fatalf("-data cannot be combined with -demo-server or -demo-bundle: demo mode has no database")
		}
		if *ldaSocket != "" {
			log.Fatalf("-lda-socket cannot be combined with -demo-server or -demo-bundle: demo mode has no database")
		}
	}

	switch {
	case *version:
		printVersion()
	case *backfillAuth:
		runAuthBackfill(*dataDir, backfillFolders...)
	case *initMode:
		runInit(*dataDir, *identityAddress, *identityName)
	case *migrateMode:
		if err := runMigrations(*dataDir); err != nil {
			log.Fatalf("error: %v", err)
		}
	case *ldaMode:
		runLDA(*dataDir)
	case *importMode:
		runImport(*dataDir, flag.Args())
	case *demoMode:
		runDemo(*dataDir)
	case *demoBundle != "":
		if err := writeDemoBundle(context.Background(), *demoBundle); err != nil {
			log.Fatalf("error: %v", err)
		}
	case *demoServer:
		runServer(*dataDir, *addr, *port, *publicURL, *basicAuthFile, *basicAuthRealm, *sendmailBin, "", "", nil, true)
	default:
		runServer(*dataDir, *addr, *port, *publicURL, *basicAuthFile, *basicAuthRealm, *sendmailBin, *ldaSocket, *rendererDir, trustedProxies, false)
	}
}

// flagWasSet reports whether the named flag was given on the command line, as
// opposed to left at its default.
func flagWasSet(name string) bool {
	set := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			set = true
		}
	})
	return set
}

func printVersion() {
	fmt.Println("MyMail")
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return
	}
	settings := make(map[string]string, len(info.Settings))
	for _, s := range info.Settings {
		settings[s.Key] = s.Value
	}
	if vcs, ok := settings["vcs"]; ok {
		fmt.Printf("%s ", vcs)
	}
	modified := settings["vcs.modified"] == "true"
	if rev, ok := settings["vcs.revision"]; ok {
		if modified {
			fmt.Printf("revision: %s (dirty)\n", rev)
		} else {
			fmt.Printf("revision: %s\n", rev)
		}
	}
	if t, ok := settings["vcs.time"]; ok {
		if parsedTime, err := time.Parse(time.RFC3339, t); err == nil {
			fmt.Printf("updated at: %s\n", parsedTime.Local().Format("2006-01-02 15:04:05"))
		} else {
			fmt.Printf("updated at: %s\n", t)
		}
	}
}

func runLDA(dataDir string) {
	dbPath := filepath.Join(dataDir, "mymail.sqlite")
	if err := repository.CheckDBExists(dbPath); err != nil {
		log.Printf("error: %v", err)
		os.Exit(1)
	}

	db, err := repository.OpenDB(dbPath, 30000)
	if err != nil {
		log.Printf("error: open database: %v", err)
		os.Exit(75)
	}
	// Bound the read: a single message must not be able to exhaust memory.
	// Read one byte past the limit so we can distinguish "at limit" from "over".
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, lda.MaxMessageBytes+1))
	if err != nil {
		log.Printf("lda: read stdin: %v", err)
		os.Exit(75)
	}
	if int64(len(raw)) > lda.MaxMessageBytes {
		log.Printf("lda: message exceeds %d bytes, rejecting", lda.MaxMessageBytes)
		os.Exit(1)
	}

	lda.Run(db, raw) // calls os.Exit internally
}

func runImport(dataDir string, mappingArgs []string) {
	dbPath := filepath.Join(dataDir, "mymail.sqlite")
	if err := repository.CheckDBExists(dbPath); err != nil {
		log.Printf("error: %v", err)
		os.Exit(1)
	}

	lockFile, err := lda.AcquireImportLock(dataDir)
	if err != nil {
		log.Printf("error: %v", err)
		os.Exit(1)
	}

	db, err := repository.OpenDB(dbPath, 5000)
	if err != nil {
		log.Printf("error: open database: %v", err)
		lockFile.Close()
		os.Exit(1)
	}

	code := lda.RunImport(db, mappingArgs)
	db.Close()
	lockFile.Close()
	os.Exit(code)
}

// deriveMycalURL returns the MyCal base URL derived from publicURL by replacing
// its path with "/mycal". Returns empty string if publicURL has no path segment.
func deriveMycalURL(publicURL string) string {
	if publicURL == "" {
		return ""
	}
	u, err := url.Parse(publicURL)
	if err != nil || strings.Trim(u.Path, "/") == "" {
		return ""
	}
	u.Path = "/mycal"
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

// serverConfig is the deployment configuration handed to the web UI through an
// injected inline <script> (see web/ts/util/config.ts). Both fields are omitted
// when unset, so a plain deployment injects nothing at all.
type serverConfig struct {
	// MycalURL is the base URL of the sibling MyCal instance, or "" when the
	// integration is not configured.
	MycalURL string `json:"mycalUrl,omitempty"`
	// Demo marks the backend-less demo build, where a service worker emulates
	// the REST API against browser-local storage.
	Demo bool `json:"demo,omitempty"`
}

// script returns an inline JS snippet that sets window.__serverConfig, or ""
// when there is nothing to configure. The snippet is spliced into index.html
// verbatim, so the values must not be able to terminate the surrounding
// <script> element. json.Marshal emits <, > and & as Unicode escapes (HTML
// escaping is on by default), which makes that impossible — do not replace it
// with an encoder that has SetEscapeHTML(false).
func (c serverConfig) script() string {
	if c == (serverConfig{}) {
		return ""
	}
	b, _ := json.Marshal(c)
	return "window.__serverConfig=" + string(b) + ";"
}

// inlineScriptCSPHash returns the CSP sha256 hash token for an inline script.
func inlineScriptCSPHash(script string) string {
	h := sha256.Sum256([]byte(script))
	return "'sha256-" + base64.StdEncoding.EncodeToString(h[:]) + "'"
}

// buildIndexHTML reads index.html from the embedded FS and, when configScript is
// non-empty, injects it as an inline <script> before </head>.
func buildIndexHTML(staticFS fs.FS, configScript string) ([]byte, error) {
	content, err := fs.ReadFile(staticFS, "static/index.html")
	if err != nil {
		return nil, err
	}
	if configScript == "" {
		return content, nil
	}
	modified := strings.Replace(string(content), "</head>",
		"<script>"+configScript+"</script>\n</head>", 1)
	return []byte(modified), nil
}

// loadAuthMiddleware builds the HTTP Basic Auth middleware from an htpasswd
// file, reading it strictly: a line that is not a "username:bcrypt-hash" pair,
// a duplicate username, or an empty file is an error rather than something to
// skip past, because a skipped line is an operator's login that silently does
// not exist. The username is not validated — MyMail is single-user and never
// uses it as a key, a path, or an address, so it has no vocabulary to check
// against.
//
// It is separate from runServer only so a test can see the error instead of
// log.Fatalf.
func loadAuthMiddleware(path, realm string) (func(http.Handler) http.Handler, error) {
	htpasswd, err := auth.LoadHtpasswdStrict(path, nil)
	if err != nil {
		return nil, err
	}
	return htpasswd.Middleware(realm), nil
}

// runServer starts the HTTP server. In demo mode there is no database, no
// sendmail, and no REST API: a service worker in the browser answers /api/v1
// from local storage (see web/ts/demo/), and this process only serves the
// static assets and the demo seed.
func runServer(dataDir, addr string, port int, publicURL, basicAuthFile, basicAuthRealm, sendmailBin, ldaSocket, rendererDir string, trustedProxies []string, demoMode bool) {
	if port < 1 || port > 65535 {
		log.Fatalf("invalid port: %d", port)
	}
	clientPolicy, err := trustedProxyPolicy(trustedProxies)
	if err != nil {
		log.Fatalf("error: %v", err)
	}
	if len(trustedProxies) > 0 {
		log.Printf("trusting X-Forwarded-For from %s", strings.Join(trustedProxies, ", "))
	}

	var authMiddleware func(http.Handler) http.Handler
	if basicAuthFile != "" {
		middleware, err := loadAuthMiddleware(basicAuthFile, basicAuthRealm)
		if err != nil {
			log.Fatalf("load htpasswd: %v", err)
		}
		authMiddleware = middleware
		log.Printf("basic authentication enabled")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Read and validate the renderer registry once, before anything else is
	// opened: a registry that fails stops startup, like the htpasswd file.
	// The demo never has one; its empty registry still claims the prefix so
	// that a frame URL is a 404 rather than the application shell.
	registry, err := renderers.Load(rendererDir)
	if err != nil {
		log.Fatalf("error: load renderers: %v", err)
	}
	if n := len(registry.List()); n > 0 {
		log.Printf("loaded %d browser renderer(s) from %s", n, rendererDir)
	}
	mux := http.NewServeMux()
	mux.Handle("/renderers/", registry)
	var tokenStore *token.Store

	if demoMode {
		// The demo's initial content, produced by the same seeding pipeline the
		// -demo flag runs. The service worker fetches it once, on first load.
		seed, err := demo.BuildSeedJSON(ctx)
		if err != nil {
			log.Fatalf("error: build demo seed: %v", err)
		}
		mux.Handle("GET /"+demo.SeedFileName, seedHandler(seed))
		// Nothing here answers the REST API — the service worker does. Claiming
		// the prefix anyway means a request that escapes the worker fails as an
		// API error rather than falling through to the SPA shell, where the
		// client would try to parse a page of HTML as JSON.
		mux.HandleFunc("/api/v1/", demoAPIUnavailable)
		log.Printf("demo mode: no database; the browser stores all data locally")
	} else {
		dbPath := filepath.Join(dataDir, "mymail.sqlite")
		if err := repository.CheckDBExists(dbPath); err != nil {
			log.Fatalf("error: %v", err)
		}

		db, err := repository.OpenDB(dbPath, 5000,
			"mmap_size=134217728",
			"synchronous=NORMAL",
		)
		if err != nil {
			log.Fatalf("error: open database: %v", err)
		}
		defer db.Close()
		tokenStore = &token.Store{DB: db}
		token.MountDeviceGrant(mux, tokenStore.DeviceGrant(token.DeviceVerificationURI(publicURL, addr, port)))
		mux.HandleFunc("/api/v1/tokens", tokenStore.Management)
		mux.HandleFunc("/api/v1/tokens/", tokenStore.Management)

		// Allow concurrent reads under WAL mode; writes still serialize at the SQLite level.
		numConns := runtime.GOMAXPROCS(0)
		db.SetMaxOpenConns(numConns)
		db.SetMaxIdleConns(numConns)

		// One-shot: update query planner statistics for all connections.
		if _, err := db.Exec("PRAGMA optimize"); err != nil {
			log.Fatalf("error: PRAGMA optimize: %v", err)
		}

		sendmailPath, err := exec.LookPath(sendmailBin)
		if err != nil {
			log.Fatalf("error: resolve sendmail %q: %v", sendmailBin, err)
		}

		lockFile, err := lda.AcquireImportLock(dataDir)
		if err != nil {
			log.Printf("error: acquire server lock (import running?): %v", err)
			os.Exit(1)
		}
		defer lockFile.Close()

		// Repositories.
		folderRepo := repository.NewFolderRepository(db)
		messageRepo := repository.NewMessageRepository(db)
		attachmentRepo := repository.NewAttachmentRepository(db)
		draftRepo := repository.NewDraftRepository(db)
		contactRepo := repository.NewContactRepository(db)
		identityRepo := repository.NewIdentityRepository(db)
		filterRepo := repository.NewFilterRepository(db)
		spamFilterRepo := repository.NewSpamFilterRepository(db)

		h := handler.New(
			folderRepo, messageRepo, attachmentRepo, draftRepo,
			contactRepo, identityRepo, filterRepo, spamFilterRepo,
			sendmailPath,
		)

		h.SetRenderers(registry)

		ogenServer, err := api.NewServer(h,
			api.WithPathPrefix("/api/v1"),
			api.WithMiddleware(handler.MessageBodyFetchMetadata),
			api.WithErrorHandler(handler.WriteError),
		)
		if err != nil {
			log.Fatalf("error: create API server: %v", err)
		}
		mux.Handle("/api/v1/", ogenServer)

		if ldaSocket != "" {
			ln, err := lda.BindSocket(ldaSocket)
			if err != nil {
				log.Fatalf("error: lda socket: %v", err)
			}
			go lda.ServeSocket(ctx, ln, db)
			log.Printf("mymail lda socket listening on %s", ldaSocket)
		}

		scheduler := service.NewScheduler(db, sendmailPath, contactRepo)
		scheduler.Start(ctx)
	}

	importMapHash, err := commonweb.ImportMapCSPHash(web.Static)
	if err != nil {
		log.Fatalf("error: compute importmap CSP hash: %v", err)
	}

	// MyCal integration: demo mode has no server to relay an import through, so
	// it is never offered there.
	cfg := serverConfig{Demo: demoMode}
	if !demoMode {
		cfg.MycalURL = deriveMycalURL(publicURL)
		if cfg.MycalURL != "" {
			log.Printf("mymail: MyCal URL auto-configured as %s", cfg.MycalURL)
		}
	}
	configScript := cfg.script()
	indexHTML, err := buildIndexHTML(web.Static, configScript)
	if err != nil {
		log.Fatalf("error: build index.html: %v", err)
	}

	mux.HandleFunc("/", indexFallbackHandler(indexHTML))

	hostPolicy, err := hostguard.New(publicURL, addr, port)
	if err != nil {
		log.Fatalf("error: %v", err)
	}
	csp := "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' " + importMapHash
	if configScript != "" {
		csp += " " + inlineScriptCSPHash(configScript)
	}
	httpHandler := serverHandler(mux, authMiddleware, tokenStore, securityMiddleware(csp, hostPolicy.Origins()...), clientPolicy, hostPolicy, demoMode)

	serverAddr := fmt.Sprintf("%s:%d", addr, port)
	srv := &http.Server{
		Addr:              serverAddr,
		Handler:           httpHandler,
		ReadHeaderTimeout: 2 * time.Second,
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       time.Minute,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		signal.Stop(sigCh)
		log.Println("shutting down...")
		cancel()
		shutdownCtx, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		srv.Shutdown(shutdownCtx) //nolint:errcheck
	}()

	log.Printf("Starting server on %s", serverAddr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Printf("Failed to start server: %v", err)
	}
}

// serverHandler assembles the whole middleware stack around mux; tests use it
// so they exercise the order runServer serves. Client-address resolution wraps
// the entire app — Basic/bearer authentication, the public device routes and
// the public discovery routes (/openapi.yaml, /.well-known/api-catalog) — so
// auth-failure logs and device admission both see the observed client, and a
// malformed forwarded header from a trusted peer is refused on every route.
// It sits inside the CSRF/security-header, body-size and Host guards, the
// scope ../mysuite/spec/device-login.md requires in all three apps. security
// is securityMiddleware; it is applied once here rather than per auth path.
func serverHandler(mux http.Handler, basic func(http.Handler) http.Handler, store *token.Store, security func(http.Handler) http.Handler, clients *clientip.Policy, hosts *hostguard.Policy, demoMode bool) http.Handler {
	h := selectAuthentication(mux, basic, store)
	h = apiDiscovery(h, demoMode)
	h = clients.Middleware(h)
	h = security(h)
	h = http.MaxBytesHandler(h, maxRequestBody)
	h = hosts.Middleware(h)
	return apiDescriptionLink(h, demoMode)
}

// trustedProxyPolicy validates -trusted-proxy values. Beyond the library's own
// CIDR checks it refuses a zero-length prefix (0.0.0.0/0, ::/0): trusting
// every peer would let any client choose the address it is attributed to.
// Empty configuration trusts nobody, and nothing else — not -public-url, not a
// loopback peer, not a forwarded header — ever implies trust.
func trustedProxyPolicy(cidrs []string) (*clientip.Policy, error) {
	for _, cidr := range cidrs {
		if prefix, err := netip.ParsePrefix(cidr); err == nil && prefix.Bits() == 0 {
			return nil, fmt.Errorf("-trusted-proxy %q would trust every client; list only the networks of your own proxies", cidr)
		}
	}
	policy, err := clientip.New(cidrs...)
	if err != nil {
		return nil, fmt.Errorf("-trusted-proxy: %w", err)
	}
	return policy, nil
}

// securityMiddleware applies CSRF origin checks and the server-wide security
// headers. Handlers that need different framing or CSP (the message body,
// renderer frames) override the headers it sets.
func securityMiddleware(csp string, origins ...string) func(http.Handler) http.Handler {
	return func(h http.Handler) http.Handler {
		h = csrf.MiddlewareOrigins(origins...)(h)
		return httputil.SecurityHeaders(httputil.SecurityHeadersOptions{
			CSP:            csp,
			ReferrerPolicy: "same-origin",
			HSTS:           "max-age=31536000",
		})(h)
	}
}

// selectAuthentication keeps the full-access Basic path and the restricted
// bearer path separate before either can reach the API or static UI.
func selectAuthentication(next http.Handler, basic func(http.Handler) http.Handler, store *token.Store) http.Handler {
	fullAccess := next
	if basic != nil {
		fullAccess = basic(fullAccess)
	}
	if store == nil {
		return fullAccess
	}
	fullAccess = token.PublicDeviceAccess(fullAccess, next)
	bearerAccess := store.Bearer(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme, _, _ := strings.Cut(r.Header.Get("Authorization"), " ")
		if strings.EqualFold(scheme, "Bearer") {
			bearerAccess.ServeHTTP(w, r)
		} else {
			fullAccess.ServeHTTP(w, r)
		}
	})
}

// maxRequestBody is the hard ceiling on the size of an incoming HTTP request
// body, as documented in openapi.yaml. It guards against memory exhaustion from
// oversized JSON payloads and disk exhaustion from oversized multipart uploads
// (parts above MaxMultipartMemory otherwise spill to temp files).
const maxRequestBody = 32 << 20 // 32 MiB

// indexFallbackHandler serves files from the embedded static FS by their path;
// anything not found falls back to indexHTML for hash-based client-side routing.
// indexHTML is the (possibly config-injected) content of index.html.
func indexFallbackHandler(indexHTML []byte) http.HandlerFunc {
	staticSub, err := fs.Sub(web.Static, "static")
	if err != nil {
		panic(fmt.Sprintf("web: sub static: %v", err))
	}
	staticHandler, err := httputil.StaticHandler(staticSub)
	if err != nil {
		panic(fmt.Sprintf("web: static handler: %v", err))
	}
	return func(w http.ResponseWriter, r *http.Request) {
		// Probe the sub-FS: strip the leading slash to get the bare file path.
		// Skip index.html so it is always served from the (possibly modified) indexHTML.
		fsPath := strings.TrimPrefix(r.URL.Path, "/")
		if fsPath != "" && fsPath != "index.html" {
			f, err := staticSub.Open(fsPath)
			if err == nil {
				stat, serr := f.Stat()
				_ = f.Close()
				if serr == nil && !stat.IsDir() {
					// StaticHandler adds Cache-Control, ETag, gzip and 304 handling.
					staticHandler.ServeHTTP(w, r)
					return
				}
			}
		}
		// Serve index.html for root and all unmatched paths (hash routing).
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(indexHTML)
	}
}

func runAuthBackfill(dataDir string, folders ...string) {
	dbPath := filepath.Join(dataDir, "mymail.sqlite")
	if err := repository.CheckDBExists(dbPath); err != nil {
		log.Fatal(err)
	}
	db, err := repository.OpenDB(dbPath, 30000)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close() //nolint:errcheck
	if err := repository.BackfillSenderAuthentication(context.Background(), db, folders...); err != nil {
		log.Fatal(err)
	}
}
