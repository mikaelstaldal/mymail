# MyMail — Operations Guide

This guide covers production installation of MyMail on a Linux server, including Postfix integration for incoming mail, TLS termination via a reverse proxy (nginx), and systemd service management.

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Install the Binary](#install-the-binary)
3. [Initialize the Database](#initialize-the-database)
4. [Create a System User](#create-a-system-user)
5. [Set Up Authentication](#set-up-authentication)
6. [Configure systemd](#configure-systemd)
7. [Configure Postfix](#configure-postfix)
8. [Configure nginx as a Reverse Proxy](#configure-nginx-as-a-reverse-proxy)
9. [First Login](#first-login)
10. [Importing Existing Mail](#importing-existing-mail)
11. [Upgrading](#upgrading)

---

## Prerequisites

- A Linux server with a working Postfix installation (or another MTA that supports `mailbox_command`).
- nginx (or another reverse proxy capable of TLS termination).
- A valid TLS certificate for your domain (e.g. from Let's Encrypt).
- Go 1.26+, `ogen`, `tsc`, and `openapi-typescript` if building from source; otherwise download a pre-built binary.

---

## Install the Binary

### Build from source

```bash
git clone https://github.com/mikaelstaldal/mymail.git
cd mymail
./build.sh -o /usr/local/bin
```

`mymail-lda` is the minimal Local Delivery Agent client (~3 MB). It forwards incoming messages to the running MyMail server via a UNIX socket, keeping per-delivery memory usage low on memory-constrained servers.

---

## Create a System User

Run MyMail as a dedicated non-root user. This user must be the same Unix user that Postfix delivers mail to (see [Configure Postfix](#configure-postfix)).

```bash
useradd --system --home-dir /var/lib/mymail --shell /usr/sbin/nologin mymail
```

---

## Initialize the Database

```bash
mkdir -p /var/lib/mymail
chown mymail:mymail /var/lib/mymail

sudo -u mymail /usr/local/bin/mymail \
  -init \
  -data /var/lib/mymail \
  -identity-address you@example.com \
  -identity-name "Your Name"
```

This creates `/var/lib/mymail/mymail.sqlite` (mode `0600`) and seeds the built-in folders and your initial identity. Run this only once; subsequent server starts apply schema migrations automatically.

---

## Set Up Authentication

MyMail uses HTTP Basic Auth backed by an htpasswd file (bcrypt). Create the file as the `mymail` user:

```bash
htpasswd -B -C 10 -c /var/lib/mymail/htpasswd myuser
```

Set an explicit bcrypt cost (`-C 10` in this example) and test authentication latency on your server.
Higher costs slow password guessing but also increase CPU use on every Basic-authenticated request; configure
external request limits as described below. See the
[htpasswd options](https://httpd.apache.org/docs/2.4/programs/htpasswd.html).
Omit `-c` when updating an existing file, since it overwrites the file.

Protect the file:

```bash
chown mymail:mymail /var/lib/mymail/htpasswd
chmod 0600 /var/lib/mymail/htpasswd
```

> **Important:** HTTP Basic Auth must only be used over HTTPS. Never expose MyMail on a non-loopback interface without TLS. The reverse proxy (see below) provides TLS termination.

---

## Configure systemd

Create `/etc/systemd/system/mymail.service`:

```ini
[Unit]
Description=MyMail email client
After=network.target

[Service]
Type=exec
User=mymail
Group=mymail

LoadCredential=basic-auth:/var/lib/mymail/htpasswd

ExecStart=/usr/local/bin/mymail \
    -data /var/lib/mymail \
    -addr 127.0.0.1 \
    -port 8080 \
    -public-url https://mail.example.com \
    -trusted-proxy 127.0.0.1/32 \
    -basic-auth-file ${CREDENTIALS_DIRECTORY}/basic-auth \
    -sendmail /usr/sbin/sendmail \
    -lda-socket /run/mymail/lda.sock

Restart=on-failure
RestartSec=1

# Hardening
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true
ReadWritePaths=/var/lib/mymail
RuntimeDirectory=mymail

[Install]
WantedBy=multi-user.target
```

Replace `mail.example.com` with your domain. `-trusted-proxy` names the network of the nginx proxy configured
below; see [Client addresses behind the proxy](#client-addresses-behind-the-proxy). Adjust `-sendmail`
if your sendmail binary lives elsewhere (`which sendmail` to check).

Enable and start:

```bash
systemctl daemon-reload
systemctl enable mymail
systemctl start mymail
systemctl status mymail
```

View logs:

```bash
journalctl -u mymail -f
```

---

## Configure Postfix

MyMail receives mail via `mymail-lda`, a minimal delivery agent that forwards each message to the running server over a UNIX socket. This keeps per-invocation memory at ~3 MB regardless of how many concurrent deliveries Postfix spawns.

### Deliver to the mymail user

Add or update the following in `/etc/postfix/main.cf`:

```
# Deliver locally to the mymail user via the thin LDA client
mailbox_command = /usr/local/bin/mymail-lda -lda-socket /run/mymail/lda.sock
```

Because Postfix runs `mailbox_command` as the recipient user (`mymail`), the socket — created by the server under `/run/mymail/` — is accessible without any extra permission changes.

If you want to receive mail for multiple local addresses and route them all to MyMail, ensure those addresses are aliased to the `mymail` system user in `/etc/aliases`:

```
you: mymail
postmaster: mymail
```

Then rebuild the alias database:

```bash
newaliases
postfix reload
```

### Virtual mailbox delivery (alternative)

If you use virtual mailboxes (`virtual_mailbox_maps`), you can invoke the LDA via a transport. Add to `master.cf`:

```
mymail unix  -       n       n       -       -       pipe
  flags=DRhu user=mymail argv=/usr/local/bin/mymail-lda -lda-socket /run/mymail/lda.sock
```

And reference that transport in `main.cf`:

```
virtual_transport = mymail
```

### Fallback: direct database mode

If you do not run a persistent `mymail` server (uncommon), the original direct-database LDA mode is still available:

```
mailbox_command = /usr/local/bin/mymail -lda -data /var/lib/mymail
```

This requires no socket but uses ~14 MB RSS per invocation and opens SQLite directly.

### LDA exit codes

| Exit code | Meaning                                  | Postfix action             |
|-----------|------------------------------------------|----------------------------|
| `0`       | Success (or duplicate, silently ignored) | Message accepted           |
| `1`       | Permanent failure                        | Message bounced            |
| `75`      | Temporary failure (e.g. DB locked)       | Message requeued for retry |

### Spam header integration

MyMail reads `X-Spam-Flag`, `X-Spam-Status`, and a configurable numeric score header (`X-Spam-Score` by default)
from the MTA pipeline and routes detected spam to Junk. It evaluates only the **first instance of each header**;
it cannot tell a sender's header from your checker's verdict.

Configure the trusted checker or MTA to remove incoming `X-Spam-*` headers and any custom score header before
adding its own results. Alternatively, it must place its authoritative verdict before every sender-supplied
instance of each header MyMail reads. Removing incoming copies is preferred: simply appending a verdict lets a
sender's `X-Spam-Flag: NO`, `X-Spam-Status: No, score=0.0`, and `X-Spam-Score: 0` hide a later spam verdict.
This applies to SpamAssassin, Rspamd, and custom checkers, independently of `trusted_checker_host` (which governs
sender authentication, not Junk routing). Ensure all inbound delivery paths pass through this boundary.

For Rspamd, the proxy's default `X-Spam: Yes` output for the "add header" action is **not read by MyMail**.
Enable a compatible [milter_headers routine](https://docs.rspamd.com/modules/milter_headers/), such as
`x-spam-status` in the `use` list in `local.d/milter_headers.conf`, with removal of existing copies
(`remove = 0` removes all copies). Alternatively, emit a numeric score header and set MyMail's score-header
setting to that name. Preserve any other routines your installation needs. Enabling `extended_spam_headers`
alone does not enable `x-spam-status`. Arrange removal of the other incoming verdict headers as above too;
replacing only `X-Spam-Status` still lets a forged `YES` flag or high score send the sender's own mail to Junk.
A genuine `X-Spam-Status: Yes` cannot be cancelled by a forged `NO` flag or low score: the triggers are ORed.
Rspamd defaults to `skip_local = true` and `skip_authenticated = true`; these skip header routines for local
IPs and authenticated senders. If these paths deliver inbound mail to MyMail, set these options to `false`
or otherwise enforce the same header boundary there. Ensure reinjection preserves the original client IP.
See Rspamd's
[description of its default proxy header](https://docs.rspamd.com/getting-started/understanding-rspamd/).

Verify the complete delivery pipeline from an external, unauthenticated sender with a test message carrying
the three forged non-spam headers above
(and a forged custom score header if configured), which your checker classifies as spam. Inspect the raw source
of the delivered message: the injected headers must be absent, or the checker's authoritative values must precede
them for every header MyMail reads. Confirm delivery to Junk with spam filtering enabled; also check a clean
message still reaches Inbox. Account for user filters that can override the destination folder. Repeat this
check after changing the checker, MTA integration, or score-header setting. Test local and authenticated
delivery paths too if they can deliver inbound mail to MyMail.

Spam filter settings (enabled/disabled, score header name, threshold) are managed in the web UI under Settings → Spam Filter.

---

## Configure nginx as a Reverse Proxy

MyMail does not terminate TLS itself. Place it behind nginx.

### Rate limiting and authentication abuse

Configure request-rate limiting in the reverse proxy or an upstream firewall before requests reach MyMail.
MyMail has no built-in request throttling, authentication lockout, or cap on concurrent bcrypt comparisons.
With `-basic-auth-file`, each request carrying parseable Basic credentials can trigger an expensive bcrypt
comparison, including unknown usernames and wrong passwords. A flood can exhaust CPU, and repeated password
attempts are not limited by the application. Use strong passwords as well as external rate limits.

Apply per-client limits to all paths and methods, including GET requests, static assets, and failed authentication
attempts, rather than only writes or a login endpoint. Add an aggregate request limit sized for the server's CPU
capacity so requests from many IP addresses cannot bypass the per-client protection. Tune sustained rates and
bursts under load with bcrypt enabled, allowing normal page loads, mailbox refreshes, and API clients.
The nginx values below are starting points, not a capacity guarantee. The aggregate budget is shared by all
clients: when exhausted, it rejects requests even from clients below their individual limit. Size it for expected
concurrent users while preserving CPU headroom. The example allows bounded bursts immediately to avoid delaying
normal page loads; those bursts can still cause CPU spikes, so tune burst sizes as well as sustained rates.

Use the client address observed by the edge proxy for limiting and logging. If another trusted proxy sits in front,
configure client-IP handling to trust only that proxy; never accept arbitrary client-supplied forwarding headers.
For fail2ban-style blocking of repeated 401 responses, use the edge proxy's access log. MyMail's authentication
log records the proxy's address as `RemoteAddr` unless `-trusted-proxy` is configured as described below.
Failure-based blocking supplements request limits; it does not prevent the bcrypt work needed to produce the
initial 401 responses.

Device login (`mymail-token login`) has limits of its own, keyed by the client address: at most ten pending
logins, three per client (an IPv4 address or an IPv6 /64) and one hundred unexpired logins including decisions,
and at most 30 successful starts per minute in total and 6 per client. They are stored in the database, so they
survive a restart. They mitigate one client locking out another; they do not stop a distributed flood, and they do
not limit failed requests or polling, so they are no substitute for the request limits above. If logins are being
refused, Settings → API Tokens → **Clear pending requests** removes waiting logins and retained denials (approved
logins and issued tokens are kept); the per-minute counters still have to run out. A token can always be created
directly with `mymail-token create`, which is not subject to these limits.

Keep the backend listener private so clients cannot bypass these controls (see [Firewall](#firewall)). A firewall
that only limits new TCP connections is insufficient on its own, since one persistent connection can carry many
HTTP requests. Use HTTP request limiting at the proxy or an HTTP-aware upstream firewall.

After deployment, verify in a controlled test that excessive requests with invalid Basic credentials are rejected
at the edge, that rejected requests do not reach MyMail, and that legitimate clients remain usable. Monitor proxy
rejections, 401 responses, and backend CPU usage when tuning the limits.

### nginx configuration

Create `/etc/nginx/sites-available/mymail`, included from the `http` context of `/etc/nginx/nginx.conf`.
The zone definitions must be outside the `server` blocks, as required by
[nginx's request limiting module](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html).

```nginx
# Shared request-rate state; these directives belong in the http context.
limit_req_zone $binary_remote_addr zone=mymail_per_ip:10m rate=5r/s;
limit_req_zone $server_name zone=mymail_total:1m rate=10r/s;

server {
    listen 80;
    server_name mail.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name mail.example.com;

    ssl_certificate     /etc/letsencrypt/live/mail.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mail.example.com/privkey.pem;

    # Modern TLS settings
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;

    # Apply before forwarding any request to MyMail; tune rates and bursts for your CPU.
    limit_req zone=mymail_per_ip burst=20 nodelay;
    limit_req zone=mymail_total burst=40 nodelay;
    limit_req_status 429;

    # Max upload size (attachments)
    client_max_body_size 35m;

    location / {
        proxy_pass         http://127.0.0.1:8080;
        # Preserve the port when the public URL uses a non-default port.
        proxy_set_header   Host              $http_host;
        proxy_set_header   X-Real-IP         $remote_addr;
        # Overwrite, never append: MyMail trusts this header only from -trusted-proxy peers.
        proxy_set_header   X-Forwarded-For   $remote_addr;
        proxy_set_header   X-Forwarded-Proto $scheme;

        # Required for CSRF validation: mymail checks Origin/Referer
        proxy_pass_request_headers on;
    }
}
```

### Client addresses behind the proxy

Behind a proxy every request reaches MyMail from the proxy's own address, so by default all clients share one
address in device-login limits, in the requester shown on device approval, and in the authentication log. Pass
`-trusted-proxy CIDR` (repeatable) for the network of each proxy you control — `127.0.0.1/32` for nginx on the same
host — and MyMail takes the client from `X-Forwarded-For`, walking it right to left through trusted proxies and
stopping at the first untrusted address. The default is to trust no proxy. Never trust a network that untrusted
clients can connect from: MyMail refuses `0.0.0.0/0` and `::/0` at startup, along with invalid CIDRs, and does not
infer trust from `-public-url`, loopback addresses or the headers themselves. `Forwarded`, `X-Real-IP` and
forwarded Host headers are not used for this.

Trusting a loopback network such as `127.0.0.1/32` or `::1/128` trusts **every process on the host**, not only nginx:
any local program that can connect to MyMail's port can then send an `X-Forwarded-For` naming whatever address it
likes, and be attributed to — and rate-limited as — that client. Use a loopback CIDR only when you control every
process on the machine that can reach the listener (for example, a host running nothing but MyMail and its proxy);
on a shared host, put the proxy on an address or network that only it can use, or leave `-trusted-proxy` unset.

For a single nginx in front, set `proxy_set_header X-Forwarded-For $remote_addr;` as above. Any other proxy must
likewise overwrite the incoming header, or append the peer address it actually observed. From a trusted peer, a
malformed `X-Forwarded-For` entry, more than 32 trusted hops, or a header over 8192 bytes is answered with 400 on
every route. Even so, the address is only what the server observed and the User-Agent is whatever the client
sent; neither proves who started a device login.

MyMail returns HTTP 421 when a request's Host differs from the configured public URL or a local listener authority.
If an existing reverse proxy rewrites Host to an upstream name, configure it to preserve the public Host. A wildcard
bind address now requires `-public-url`; local health checks may continue to use `localhost` and the listen port.

Enable and test:

```bash
ln -s /etc/nginx/sites-available/mymail /etc/nginx/sites-enabled/mymail
nginx -t
systemctl reload nginx
```

### TLS certificate (Let's Encrypt)

```bash
certbot --nginx -d mail.example.com
```

Certbot will modify the nginx config to handle certificate renewal automatically.

---

## First Login

Open `https://mail.example.com` in your browser. Log in with the username and password you set in the htpasswd file.

On first login:
- Your initial identity (set during `-init`) is already configured. Add additional identities under Settings → Identities.
- Configure spam filter settings under Settings → Spam Filter.
- Set up delivery filters under Settings → Filters.

---

## Importing Existing Mail

Stop the server before running import (concurrent import and server access to the same database is not supported):

```bash
systemctl stop mymail

sudo -u mymail /usr/local/bin/mymail \
  -import -data /var/lib/mymail \
  inbox:mbox:/path/to/Inbox \
  sent:mbox:/path/to/Sent \
  drafts:mbox:/path/to/Drafts \
  trash:mbox:/path/to/Trash

systemctl start mymail
```

Each argument is `<folder>:<format>:<path>`. Supported formats: `mbox`, `maildir`, `mbx`. Messages already in the database (matched by `Message-ID`) are skipped automatically.

---

## Upgrading

1. Build or download the new binaries.
2. Stop the service:
   ```bash
   systemctl stop mymail
   ```
3. Replace both binaries:
   ```bash
   install -o root -g root -m 0755 mymail-new /usr/local/bin/mymail
   install -o root -g root -m 0755 mymail-lda-new /usr/local/bin/mymail-lda
   ```
4. Optionally apply migrations as a separate batch job, using the service account and your data directory:
   ```bash
   sudo -u mymail /usr/local/bin/mymail -migrate -data /var/lib/mymail
   ```
   This opens the existing database, applies pending migrations, runs `VACUUM` if any were applied,
   closes it, and exits without starting a server. Already current databases are not vacuumed.
   It exits `0` when successful (including when already up to date), or `1` with an error message on failure.
   If vacuum fails, migrations remain applied and the command reports the compaction failure.
   Complete this step successfully before restarting the service.
5. Start the service — any remaining schema migrations are applied automatically on startup, without vacuuming:
   ```bash
   systemctl start mymail
   ```
6. Check the logs for any migration or startup errors:
   ```bash
   journalctl -u mymail -n 50
   ```

---

## Firewall

MyMail binds to `127.0.0.1` by default and is never directly exposed to the internet. Ensure your firewall allows:

| Port | Protocol | Purpose                          |
|------|----------|----------------------------------|
| 80   | TCP      | HTTP → redirect to HTTPS (nginx) |
| 443  | TCP      | HTTPS (nginx → MyMail)           |
| 25   | TCP      | SMTP (Postfix incoming mail)     |

The mymail process itself (port 8080) must not be reachable from outside the server.


### Sender authentication with SpamAssassin

This feature is opt-in. Keep Settings → Spam Filter → **Trusted Checker Host**
empty until every route into MyMail has a secured scanning path. A matching
hostname is not proof a scan happened: forged headers survive unchecked delivery.
The existing Junk filter remains independent of this setting.

1. Load `Mail::SpamAssassin::Plugin::SPF`,
   `Mail::SpamAssassin::Plugin::DKIM`, and
   `Mail::SpamAssassin::Plugin::DMARC` in your SpamAssassin 4.x configuration.
   DMARC needs both other plugins and its Perl dependencies, including
   `Mail::DMARC::PurePerl`. Enable DNS/network checks and the corresponding
   nonzero-score rules so their hits appear in the `tests=` list. Run
   `spamassassin --lint` and check scanner debug output for unavailable modules.
   The [4.x DMARC plugin documentation](https://spamassassin.apache.org/full/4.0.x/doc/Mail_SpamAssassin_Plugin_DMARC.html)
   lists `DMARC_PASS`, `DMARC_REJECT`, `DMARC_QUAR`, `DMARC_NONE` and
   `DMARC_MISSING`. `DMARC_NONE` is failed authentication under policy `none`,
   not absence of a policy.
2. Inspect the raw source of a freshly scanned message. Find
   `X-Spam-Checker-Version: SpamAssassin 4.x (...) on your-checker-host` and
   enter exactly the hostname after `on` in MyMail. Confirm one checker header
   and one status header remain, and that injected preexisting `X-Spam-*`
   headers were removed by your actual scanning configuration. Keep the trusted
   host empty if these checks fail. Multiple scanner blocks produce unknown.
3. Verify envelope-sender SPF, rather than assuming HELO SPF is enough. On a
   controlled message with a known envelope sender, compare the MTA envelope,
   the bytes passed into spamc and SpamAssassin debug output for SPF. Seeing only
   `SPF_HELO_NONE` and no `SPF_PASS` on Gmail mail is a diagnostic clue, not proof
   of a missing envelope sender. Check how your Postfix pipe passes `${sender}`
   and whether a trusted MTA-written header is available **before** scanning.
   Configure `envelope_sender_header` only for a header that your MTA replaces or
   removes at ingress; never trust a sender-supplied envelope header. A final
   `Return-Path` added after the scan cannot help the scan. Verify SPF and DMARC
   with controlled pass/fail messages and scanner logs; do not infer SPF failure
   from an absent rule alone. Consult the
   [SpamAssassin configuration reference](https://spamassassin.apache.org/full/4.0.x/doc/Mail_SpamAssassin_Conf.html)
   for envelope-sender and trusted-network settings.
4. Close unchecked pass-through. The
   [spamc 4.x manual](https://spamassassin.apache.org/full/4.0.x/doc/spamc.html)
   specifies `-s` in bytes: messages above it are returned **unprocessed**; the
   default is 500 KB and the maximum is 256 MB. Set it at least as high as the
   largest message accepted by the MTA and MyMail (MyMail LDA caps at 64 MiB;
   for that limit use `-s 67108864`). Check other scanner/MTA size limits too.
   `-x` disables safe fallback on errors; use `-X` with it to turn unavailable
   errors into temporary failures. For example the scanning step can use
   `spamc -x -X -s 67108864`. **Do not pipe unchecked stdout straight into the
   LDA:** capture scanner output privately, check its exit status, and deliver
   that output only on success. Map scanning failures to MTA deferral (normally
   exit 75 / EX_TEMPFAIL); preserve retries and avoid `-E`/`-c` exit semantics.
   `-x` is not a substitute for fixing size bypass. Test with spamd stopped,
   a message over the former 500 KB limit, and a forged matching checker/status
   pair: no unchecked message should be delivered. Also test rejection/defer at
   your actual maximum size.

#### Postfix pipe: supply the envelope sender before scanning

For an after-queue Postfix pipe feeding `spamc`, add `flags=R` to the
`spamassassin` service in `/etc/postfix/master.cf`. It prepends a `Return-Path:`
header containing the SMTP envelope sender **before** `spamc` reads the message:

```text
spamassassin unix -     n       n       -       -       pipe
  flags=R user=debian-spamd
  argv=/usr/bin/spamc -s 30000000 -x -X -e /usr/sbin/sendmail -oi -f ${sender} ${recipient}
```

This example uses a 30,000,000-byte scan limit; check `postconf message_size_limit`
and raise `-s` if necessary to cover all accepted mail. The service account and
paths must match your installation. The `-f ${sender}` after `sendmail` preserves
that sender during reinjection; it does not provide it to the earlier scan.
See the [Postfix pipe flags](https://www.postfix.org/pipe.8.html).

In `/etc/spamassassin/local.cf`, explicitly select the header:

```text
envelope_sender_header Return-Path
```

Run `spamassassin --lint`, reload/restart spamd, and reload Postfix. Verify that
sender-supplied Return-Path headers are removed before scanning: this header must
come from the trusted MTA. Inspect scanner debug logs to confirm the envelope
sender and original sending IP were recognized; trusted/internal relay settings
still matter for SPF. See the
[envelope sender configuration reference](https://spamassassin.apache.org/full/4.0.x/doc/Mail_SpamAssassin_Conf.html).

The operator confirmed that this change produced the following hits on a newly
received Gmail message with SpamAssassin 4.0.1:

```text
X-Spam-Status: No, score=-0.2 required=5.0 tests=DKIM_SIGNED,DKIM_VALID,
 DKIM_VALID_AU,DKIM_VALID_EF,DMARC_PASS,FREEMAIL_FROM,
 RCVD_IN_DNSWL_NONE,SPF_HELO_NONE,SPF_PASS autolearn=ham
 autolearn_force=no version=4.0.1
```

`SPF_PASS` is now present alongside `DKIM_VALID_AU` and `DMARC_PASS`.
`SPF_HELO_NONE` can coexist with envelope-sender `SPF_PASS`; it is a separate
HELO-domain result. This confirms the positive result for that message, not every
failure or bypass path; also perform the scanner-outage and size-limit tests above.

Header position relative to `Received:` is not an authenticity check: scanner
insertion and MTA reinjection vary, and matching forged blocks can occupy the same
position. MyMail rejects duplicate checker/status headers, but cannot recognize a
single forged matching block. Secure direct LDA access too. Imports always start with unknown evidence, even
with a configured host; verify import provenance before opting into backfill.
Only after this verification should you enable the trusted host. Existing raw
mail may predate these protections; leave it unknown unless you can establish
its provenance.

To recompute stored evidence, stop the server and deliveries, then run:

```bash
mymail -data /path/to/data -backfill-auth
```

To process selected folders and skip a large archive, repeat
`-backfill-auth-folder` with each exact folder name or slug:

```bash
mymail -data /path/to/data -backfill-auth \
  -backfill-auth-folder inbox -backfill-auth-folder sent

# Quote display names containing spaces:
mymail -data /path/to/data -backfill-auth -backfill-auth-folder 'Current projects'
```

Without selectors, all folders are processed. Selectors are case-sensitive;
unknown names/slugs or a name matching another folder's slug fail before any
message is changed. Use `name:inbox` or `slug:inbox` to resolve a name/slug
collision explicitly. A name beginning with either prefix can be selected by
prepending `name:` again (e.g. `name:slug:example`). Repeated aliases for the same folder process it only once.
Unselected messages keep their stored verdicts and timestamps, and their raw
message blobs are not read. The entire selected run is still one transaction.
`-backfill-auth-folder` requires `-backfill-auth`.

Changing or clearing the checker host immediately makes all prior results read as
unknown by advancing a configuration generation. Saving settings does not scan or
rewrite messages, raw blobs, or message timestamps, regardless of archive size.
Returning to an earlier hostname does not restore old evidence; run explicit
backfill on the folders you want to re-evaluate. The schema migration also leaves old results unknown. Backfill is explicit and
repeatable; it uses the current host, including an empty host to reset all results
to unknown. It processes one raw message at a time in a single transaction. It
acquires the write lock before reading and can hold it for a large mailbox; run it during maintenance.
