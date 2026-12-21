# First-party browser renderers

This directory holds the custom browser renderers maintained in this repository. It is laid out as a renderer
registry, so `-renderers renderers` installs all of them. The mechanism is specified in
[`spec/browser-renderers.md`](../spec/browser-renderers.md); that document, not this one, is the contract for
manifests, the frame and protocol version 1.

## Catalog

| Directory | `id` | Presents | Specification |
|---|---|---|---|
| [`dmarc/`](dmarc/) | `dmarc` | DMARC aggregate report (plain XML, GZIP or ZIP) as a table of policy and raw authentication results | [dmarc.md](../spec/renderers/dmarc.md) |

## Installing

A first-party renderer installs exactly like a third-party one: copy its whole directory into the registry passed
with `-renderers DIR` (or point `-renderers` at this directory) and restart the server. Then select it with a filter
action “Use custom renderer”, or per message. See
[Installation](../spec/browser-renderers.md#installation).

## Adding a first-party renderer

First-party renderers get no privilege third-party ones lack: the same manifest, the same protocol, the same frame,
the same limits. Do not add a host-side special case for one; if a renderer needs something the protocol does not
offer, that is a protocol change in `spec/browser-renderers.md`, available to every registration.

1. Create `renderers/<id>/` with a `manifest.json` whose `id` is the directory name, and the classic scripts it
   lists. Use no third-party code unless it is vendored into the directory and reviewed; nothing may be fetched.
2. Follow [Protocol 1 schemas](../spec/browser-renderers.md#protocol-1-schemas) and the
   [isolation obligations](../spec/browser-renderers.md#isolation-navigation-and-browser-policy): define
   `window.renderMessage` without starting work at load, treat input as hostile with explicit size, count and depth
   bounds, yield during long work, insert message-derived values as text, and never navigate or create external links.
3. Request `"raw": true` only if the renderer cannot work from bodies and attachments.
4. Bump `revision` whenever the code changes.
5. Specify its behaviour in `spec/renderers/<id>.md` (input selection, limits, validation, output) and link it from
   the catalog above and from `spec/browser-renderers.md`.
6. Put Node tests in `<id>/test/*.test.mjs`; `build.sh` and `TestFirstPartyRenderers` discover them automatically.
   The Go test requires every first-party registration to have tests. If it has end-to-end coverage, add its directory
   to the registry `test-e2e.sh` builds.

`go test ./...` loads this directory as a registry (`main_renderers_test.go`), so an invalid manifest or script here
fails the build.
