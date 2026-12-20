// The parent (host) half of the browser-renderer protocol, version 1
// (spec/features/browser-renderers.md, spec/browser-renderers.md). The frame
// half is internal/renderers/bootstrap.js.
//
// Everything here that does not need a real <iframe> is plain logic, so it can
// be unit-tested in node (web/ts/renderer.test.mjs): input acquisition and its
// byte accounting, the protocol state machine, the diagnostics budget, and the
// view-control / selector / filter-editor decisions. BrowserRenderer.tsx only
// supplies the frame and forwards callbacks into Preact state.
//
// Every message arriving from the frame is untrusted, even after the bootstrap
// handshake: renderer code shares the frame's realm with the bootstrap.

export interface Renderer {
  id: string;
  name: string;
  revision: string;
  protocol: number;
  available: boolean;
  permissions: { raw: boolean };
}

export const PROTOCOL = 1;
export const INPUT_LIMIT = 16 * 1024 * 1024;
export const ACQUISITION_DEADLINE_MS = 30_000;
export const EXECUTION_DEADLINE_MS = 10_000;
export const MESSAGE_LIMIT = 1024 * 1024;
export const LOG_MAX_ENTRIES = 200;
export const LOG_MAX_BYTES = 64 * 1024;
/** How much of a failure explanation is shown beside the view control. */
export const EXPLANATION_LIMIT = 1024;

const METADATA_KEYS = ['id', 'message_id', 'subject', 'from_addr', 'to_addr', 'cc_addr', 'date', 'warnings',
  'sender_authentication'] as const;

const encoder = new TextEncoder();
export const utf8Size = (value: string): number => encoder.encode(value).byteLength;

/** Cuts text to at most limit UTF-8 bytes on a code point boundary, marking the cut with an ellipsis. */
export function truncateUtf8(text: string, limit: number): string {
  if (utf8Size(text) <= limit) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const size = utf8Size(ch);
    if (bytes + size > limit - 3) break;
    bytes += size;
    out += ch;
  }
  return out + '…';
}

/** A renderer the host can execute: registered, available and speaking a supported protocol. */
export function isRunnable(renderer: Renderer | undefined): boolean {
  return !!renderer && renderer.available === true && renderer.protocol === PROTOCOL;
}

/** The frame route; versioned by revision so a restart with new code gets a new URL. */
export function frameUrl(renderer: Renderer): string {
  return `renderers/${encodeURIComponent(renderer.id)}/${encodeURIComponent(renderer.revision)}/frame.html`;
}

/** A failure the user can see. Every input failure is retryable: Retry acquires fresh input. */
export class RendererError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RendererError';
  }
}

export interface InputMessage {
  id: number;
  body_text: string | null;
  body_html: string | null;
  attachments: { id: number; filename: string; content_type: string; size: number }[];
  [key: string]: unknown;
}

/**
 * The input envelope without its bytes, and the budget its bodies and JSON
 * metadata/descriptors leave for attachment and raw bytes. Negative means the
 * input is already over the limit.
 */
export function inputEnvelope(message: InputMessage): {
  metadata: Record<string, unknown>;
  descriptors: { id: number; filename: string; content_type: string; size: number }[];
  remaining: number;
} {
  if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.id) || !Array.isArray(message.attachments)
      || (message.body_text !== null && typeof message.body_text !== 'string')
      || (message.body_html !== null && typeof message.body_html !== 'string')) {
    throw new RendererError('Malformed renderer input');
  }
  for (const attachment of message.attachments) {
    if (!attachment || !Number.isSafeInteger(attachment.id) || attachment.id < 1
        || typeof attachment.filename !== 'string' || typeof attachment.content_type !== 'string'
        || !Number.isSafeInteger(attachment.size) || attachment.size < 0) {
      throw new RendererError('Malformed attachment descriptor');
    }
  }
  const metadata: Record<string, unknown> = {};
  for (const key of METADATA_KEYS) metadata[key] = message[key] ?? null;
  const descriptors = message.attachments.map(({ id, filename, content_type, size }) => ({ id, filename, content_type, size }));
  const remaining = INPUT_LIMIT
    - utf8Size(JSON.stringify(metadata))
    - utf8Size(JSON.stringify(descriptors))
    - utf8Size(message.body_text ?? '')
    - utf8Size(message.body_html ?? '');
  return { metadata, descriptors, remaining };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

const OVERSIZE = 'Renderer input exceeds 16 MiB';

export interface AcquireOptions {
  fetch?: typeof fetch;
  deadlineMs?: number;
  /** Check that the frame route exists before downloading anything (default true). */
  preflight?: boolean;
}

/**
 * Acquires and validates the complete input before any frame exists.
 *
 * Attachment and raw bytes come from the authenticated routes, read as a stream
 * and bounded by the remaining budget on the bytes actually received — never by
 * Content-Length or the descriptor's size. Exactly INPUT_LIMIT is accepted.
 * The whole acquisition has a wall-clock deadline; on expiry, overflow or
 * cancellation through signal, the outstanding download is aborted.
 */
export async function acquireRendererInput(message: InputMessage, renderer: Renderer, signal: AbortSignal,
  options: AcquireOptions = {}): Promise<any> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const deadlineMs = options.deadlineMs ?? ACQUISITION_DEADLINE_MS;
  const { metadata, descriptors, remaining: initial } = inputEnvelope(message);
  if (initial < 0) throw new RendererError(OVERSIZE);
  let remaining = initial;

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal.reason);
  if (signal.aborted) throw signal.reason;
  signal.addEventListener('abort', onOuterAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(new RendererError('timeout')); }, deadlineMs);
  const inner = controller.signal;

  async function read(path: string): Promise<ArrayBuffer> {
    const response = await abortable(fetchImpl(path, { signal: inner, credentials: 'same-origin', cache: 'no-store' }), inner);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new RendererError(`Unable to acquire renderer input (HTTP ${response.status})`);
    }
    // A declared length over budget can be rejected without reading; a
    // declared length under budget is not trusted — the loop below counts.
    const declared = Number(response.headers.get('Content-Length'));
    if (response.headers.has('Content-Length') && Number.isFinite(declared) && declared > remaining) {
      void response.body?.cancel().catch(() => {});
      throw new RendererError(OVERSIZE);
    }
    if (!response.body) return new ArrayBuffer(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await abortable(reader.read(), inner);
        if (done) break;
        if (value.byteLength > remaining) throw new RendererError(OVERSIZE);
        remaining -= value.byteLength;
        length += value.byteLength;
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes.buffer;
  }

  try {
    if (options.preflight !== false) {
      const response = await abortable(fetchImpl(frameUrl(renderer),
        { method: 'HEAD', signal: inner, credentials: 'same-origin', cache: 'no-store' }), inner);
      if (response.status === 404) {
        throw new RendererError('Renderer code not found; it may have changed since this page was loaded');
      }
      if (!response.ok) throw new RendererError(`Renderer code unavailable (HTTP ${response.status})`);
    }
    const attachments = [];
    for (const descriptor of descriptors) {
      attachments.push({ ...descriptor, data: await read(`api/v1/attachments/${descriptor.id}`) });
    }
    const input: any = { metadata, body_text: message.body_text, body_html: message.body_html, attachments };
    if (renderer.permissions?.raw === true) input.raw = await read(`api/v1/messages/${message.id}/raw`);
    return input;
  } catch (error) {
    if (timedOut) {
      throw new RendererError(`Renderer input was not received within ${Math.round(deadlineMs / 1000)} seconds`);
    }
    if (signal.aborted) throw signal.reason;
    if (error instanceof RendererError) throw error;
    throw new RendererError('Unable to acquire renderer input');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Renderer logs and errors kept for the diagnostics disclosure: at most
 * LOG_MAX_ENTRIES entries or LOG_MAX_BYTES UTF-8 bytes of text, whichever is
 * reached first. Once an entry does not fit, every later one is dropped too.
 */
export class DiagnosticsBudget {
  entries = 0;
  bytes = 0;
  full = false;

  accept(text: string): boolean {
    if (this.full) return false;
    const size = utf8Size(text);
    if (this.entries >= LOG_MAX_ENTRIES || this.bytes + size > LOG_MAX_BYTES) {
      this.full = true;
      return false;
    }
    this.entries++;
    this.bytes += size;
    return true;
  }
}

export type InvocationState = 'acquiring' | 'waiting-ready' | 'rendering' | 'interactive' | 'terminal';
export type LogLevel = 'info' | 'warn' | 'error';

export type FrameEvent =
  | { kind: 'ignore' }
  | { kind: 'ready' }
  | { kind: 'complete' }
  | { kind: 'error'; text: string }
  | { kind: 'log'; level: LogLevel; text: string }
  | { kind: 'violation'; reason: string };

const FIELDS: Record<string, string[]> = {
  ready: ['type', 'invocation', 'protocol'],
  complete: ['type', 'invocation'],
  error: ['type', 'invocation', 'text'],
  log: ['type', 'invocation', 'level', 'text'],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Classifies one message received on port1 in the given lifecycle state.
 * Messages for another invocation are ignored; anything else that is not a
 * valid transition from this state is a violation, which fails the invocation.
 */
export function interpretFrameMessage(state: InvocationState, invocation: string, data: unknown,
  ports: readonly unknown[] = []): FrameEvent {
  if (state === 'terminal' || state === 'acquiring') return { kind: 'ignore' };
  if (isPlainObject(data) && typeof data.invocation === 'string' && data.invocation !== invocation) {
    return { kind: 'ignore' };
  }
  if (!isPlainObject(data)) return { kind: 'violation', reason: 'message is not an object' };
  if (data.invocation !== invocation) return { kind: 'violation', reason: 'missing invocation' };
  if (ports.length > 0) return { kind: 'violation', reason: 'unexpected transferred port' };
  const type = data.type;
  const fields = typeof type === 'string' && Object.prototype.hasOwnProperty.call(FIELDS, type) ? FIELDS[type] : undefined;
  if (!fields) return { kind: 'violation', reason: 'unknown message type' };
  const keys = Object.keys(data);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) {
    return { kind: 'violation', reason: `invalid fields in ${type} message` };
  }
  if ('text' in data && typeof data.text !== 'string') return { kind: 'violation', reason: `invalid ${type} text` };
  // All remaining values are strings and numbers, so this is the message's size.
  if (utf8Size(JSON.stringify(data)) > MESSAGE_LIMIT) return { kind: 'violation', reason: 'oversized message' };
  switch (type) {
    case 'ready':
      if (data.protocol !== PROTOCOL) return { kind: 'violation', reason: 'unsupported protocol version' };
      return state === 'waiting-ready' ? { kind: 'ready' } : { kind: 'violation', reason: 'duplicate ready' };
    case 'complete':
      return state === 'rendering' ? { kind: 'complete' } : { kind: 'violation', reason: 'unexpected complete' };
    case 'error':
      // An error before ready (a renderer script that threw at load, say) is a
      // failure as well; its text is more useful than "protocol violation".
      return { kind: 'error', text: data.text as string };
    default: // log
      if (data.level !== 'info' && data.level !== 'warn' && data.level !== 'error') {
        return { kind: 'violation', reason: 'invalid log level' };
      }
      if (state !== 'rendering' && state !== 'interactive') return { kind: 'violation', reason: 'log before ready' };
      return { kind: 'log', level: data.level, text: data.text as string };
  }
}

/** The page side of the frame: BrowserRenderer supplies a real sandboxed iframe, tests a fake. */
export interface FrameHost {
  /**
   * Creates the frame for src and attaches it. onLoad must be called for every
   * load event of the frame, including ones after a navigation.
   */
  mount(src: string, title: string, onLoad: () => void): {
    post(message: unknown, transfer: Transferable[]): void;
    remove(): void;
  };
}

export interface InvocationCallbacks {
  /** A log or error entry that fits the diagnostics budget. */
  onDiagnostic(level: LogLevel, text: string): void;
  onComplete(): void;
  /** The invocation failed and has been torn down; show the original view with text. */
  onFailure(text: string): void;
}

export interface InvocationOptions extends AcquireOptions {
  executionDeadlineMs?: number;
  invocationId?: string;
}

export interface Invocation {
  readonly state: InvocationState;
  readonly id: string;
  /** Tears down without reporting a failure (cancel, view change, message change). */
  cancel(): void;
}

/**
 * Runs one invocation: acquire input, create the frame, bootstrap a dedicated
 * MessageChannel, transfer the input once, and enforce the lifecycle
 * waiting-ready → rendering → interactive. Any failure or protocol violation
 * reaches terminal, which closes the port and removes the frame; nothing a
 * terminal invocation receives has any effect.
 */
export function startInvocation(message: InputMessage, renderer: Renderer, host: FrameHost,
  callbacks: InvocationCallbacks, options: InvocationOptions = {}): Invocation {
  const id = options.invocationId ?? crypto.randomUUID();
  const abort = new AbortController();
  const diagnostics = new DiagnosticsBudget();
  let state: InvocationState = 'acquiring';
  let channel: MessageChannel | undefined;
  let frame: ReturnType<FrameHost['mount']> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function teardown() {
    state = 'terminal';
    abort.abort(new DOMException('Renderer invocation ended', 'AbortError'));
    clearTimeout(timer);
    if (channel) {
      channel.port1.onmessage = null;
      channel.port1.onmessageerror = null;
      channel.port1.close();
      channel.port2.close();
    }
    frame?.remove();
    frame = undefined;
  }

  function diagnostic(level: LogLevel, text: string) {
    if (diagnostics.accept(text)) callbacks.onDiagnostic(level, text);
  }

  function fail(text: string) {
    if (state === 'terminal') return;
    teardown();
    callbacks.onFailure(truncateUtf8(text, EXPLANATION_LIMIT));
  }

  const invocation: Invocation = {
    get state() { return state; },
    id,
    cancel() { if (state !== 'terminal') teardown(); },
  };

  if (!isRunnable(renderer)) {
    queueMicrotask(() => fail('Renderer unavailable'));
    return invocation;
  }

  acquireRendererInput(message, renderer, abort.signal, options).then(acquired => {
    if (state !== 'acquiring') return;
    let input: any = acquired;
    state = 'waiting-ready';
    channel = new MessageChannel();
    const port = channel.port1;
    port.onmessage = (event: MessageEvent) => {
      const result = interpretFrameMessage(state, id, event.data, event.ports ?? []);
      switch (result.kind) {
        case 'ignore':
          return;
        case 'ready': {
          state = 'rendering';
          const transfer: Transferable[] = input.attachments.map((a: { data: ArrayBuffer }) => a.data);
          if (input.raw) transfer.push(input.raw);
          try {
            port.postMessage({ type: 'input', invocation: id, protocol: PROTOCOL, input }, transfer);
          } catch {
            fail('Could not transfer renderer input');
          }
          input = undefined; // sent exactly once; the buffers are detached now
          return;
        }
        case 'complete':
          state = 'interactive';
          clearTimeout(timer);
          callbacks.onComplete();
          return;
        case 'log':
          diagnostic(result.level, result.text);
          return;
        case 'error':
          diagnostic('error', result.text);
          fail(`Renderer failed: ${result.text}`);
          return;
        case 'violation':
          fail(`Renderer protocol violation: ${result.reason}`);
          return;
      }
    };
    port.onmessageerror = () => fail('Renderer protocol violation: undeserializable message');
    const ports = channel;
    let loads = 0;
    // The execution deadline covers document loading, handshake and initial
    // rendering, so it starts at frame creation: a missing load or ready times out.
    const deadline = options.executionDeadlineMs ?? EXECUTION_DEADLINE_MS;
    timer = setTimeout(() => fail(`Renderer did not finish within ${Math.round(deadline / 1000)} seconds`), deadline);
    frame = host.mount(frameUrl(renderer), renderer.name, () => {
      if (state === 'terminal') return;
      loads++;
      if (loads > 1) {
        // Any load after the first is a navigation. It may already have sent
        // a request; all the host can do is tear down without re-sending input.
        fail('Renderer navigated away from its document');
        return;
      }
      try {
        frame?.post({ type: 'init', invocation: id, protocol: PROTOCOL }, [ports.port2]);
      } catch {
        fail('Could not start renderer');
      }
    });
  }, error => {
    if (state !== 'acquiring') return;
    fail(error instanceof RendererError ? error.message : 'Unable to acquire renderer input');
  });

  return invocation;
}

// ── View control, selector and filter editor decisions ──

export type CustomStatusKind = 'none' | 'ineligible' | 'loading' | 'failed' | 'unregistered' | 'unavailable' | 'runnable';

export interface CustomStatus {
  kind: CustomStatusKind;
  /** The custom option's label: the renderer's name, or the identifier if it is not registered. */
  label: string;
  /** Shown beside the view control when the custom view cannot run. */
  explanation: string | null;
  /** Whether Retry is offered (it refreshes the registry, then starts a fresh invocation). */
  retry: boolean;
}

/**
 * What the custom mode can do for a message. registry is null while the
 * renderer list is loading; failure is the last invocation's (or the registry
 * request's) explanation, cleared by Retry and by opening the message again.
 */
export function customStatus(rendererId: string | null | undefined, eligible: boolean | undefined,
  registry: Renderer[] | null, failure: string | null): CustomStatus {
  if (!rendererId) return { kind: 'none', label: '', explanation: null, retry: false };
  const renderer = registry?.find(r => r.id === rendererId);
  const label = renderer?.name ?? rendererId;
  if (eligible === false) {
    return { kind: 'ineligible', label, retry: false,
      explanation: 'This message cannot use a custom renderer: it has no stored original or is a draft or scheduled message' };
  }
  if (failure !== null) return { kind: 'failed', label, explanation: failure, retry: true };
  if (registry === null) return { kind: 'loading', label, explanation: null, retry: false };
  if (!renderer) return { kind: 'unregistered', label, explanation: `Renderer “${rendererId}” is not installed`, retry: true };
  if (!isRunnable(renderer)) {
    return { kind: 'unavailable', label, retry: true,
      explanation: `Renderer “${renderer.name}” is unavailable (unsupported protocol version ${renderer.protocol})` };
  }
  return { kind: 'runnable', label, explanation: null, retry: false };
}

export type BodyMode = 'html' | 'text' | 'custom';

export interface ViewOption { mode: BodyMode; label: string; disabled: boolean }

/**
 * The segmented body-view control: HTML when there is an HTML body, Plain when
 * there is a text body or no body at all, and the custom view when the message
 * has a selection. It is shown when it offers at least two options.
 */
export function viewOptions(bodyHtml: string | null, bodyText: string | null, status: CustomStatus): ViewOption[] {
  const hasHtml = !!bodyHtml;
  const hasText = !!bodyText;
  const options: ViewOption[] = [];
  if (hasHtml) options.push({ mode: 'html', label: 'HTML', disabled: false });
  if (hasText || !hasHtml) options.push({ mode: 'text', label: 'Plain', disabled: false });
  if (status.kind !== 'none') {
    const usable = status.kind === 'runnable';
    const suffix = usable ? '' : status.kind === 'loading' ? ' (loading)' : ' (unavailable)';
    options.push({ mode: 'custom', label: status.label + suffix, disabled: !usable });
  }
  return options;
}

/** The original view: the stored HTML/Plain preference when both bodies exist, otherwise the one that does. */
export function originalView(bodyHtml: string | null, bodyText: string | null, preferred: string | null): 'html' | 'text' {
  const hasHtml = !!bodyHtml;
  const hasText = !!bodyText;
  if (hasHtml && hasText) return preferred === 'text' ? 'text' : 'html';
  return hasHtml ? 'html' : 'text';
}

/**
 * The view actually shown for a requested mode. 'custom' is also each
 * message's default request; it shows the custom view when the renderer can
 * run (or the registry is still loading) and the original view otherwise.
 */
export function effectiveView(requested: BodyMode, options: ViewOption[], status: CustomStatus,
  original: 'html' | 'text'): BodyMode {
  if (requested === 'custom') return status.kind === 'runnable' || status.kind === 'loading' ? 'custom' : original;
  return options.some(o => o.mode === requested) ? requested : original;
}

export interface SelectorOption { value: string; label: string; disabled: boolean }

/**
 * The message view's explicit selector. None is always enabled (clearing is
 * allowed on any message). A selected identifier that is not registered, or
 * any selection on an ineligible message, stays visible as an unavailable
 * option rather than reading as None.
 */
export function selectorOptions(rendererId: string | null | undefined, eligible: boolean | undefined,
  registry: Renderer[] | null): SelectorOption[] {
  const options: SelectorOption[] = [{ value: '', label: 'None', disabled: false }];
  const list = registry ?? [];
  if (rendererId && !list.some(r => r.id === rendererId)) {
    options.push({ value: rendererId, label: `${rendererId} (unavailable)`, disabled: true });
  }
  for (const r of list) {
    const usable = eligible !== false && isRunnable(r);
    options.push({ value: r.id, label: usable ? r.name : `${r.name} (unavailable)`, disabled: !usable });
  }
  return options;
}

/** Whether the selector is worth showing: something is registered, or the message has a selection. */
export function showSelector(rendererId: string | null | undefined, registry: Renderer[] | null): boolean {
  return !!rendererId || (registry !== null && registry.length > 0);
}

export interface RendererFilterForm {
  action: string;
  renderer_id: string | null;
  folder_id: number | null;
  stop: boolean;
}

/**
 * The filter editor's action change. Choosing "Use custom renderer" unchecks
 * Stop by default (a stopping renderer rule would keep a later move rule from
 * running) and picks the first registered renderer; leaving it restores the
 * default Stop. The API and database default stays stop = true.
 */
export function formForAction<F extends RendererFilterForm>(form: F, action: string, firstFolder: number | null,
  registry: Renderer[] | null): F {
  const toRenderer = action === 'use_renderer';
  const fromRenderer = form.action === 'use_renderer';
  return {
    ...form,
    action,
    folder_id: action === 'move' ? (form.folder_id ?? firstFolder) : null,
    renderer_id: toRenderer ? (form.renderer_id ?? registry?.[0]?.id ?? null) : null,
    stop: toRenderer && !fromRenderer ? false : !toRenderer && fromRenderer ? true : form.stop,
  };
}

/** Client-side check before saving; the server validates registration too. */
export function rendererFilterError(action: string, rendererId: string | null, registry: Renderer[] | null): string | null {
  if (action !== 'use_renderer') return null;
  if (!rendererId) return 'Select a renderer for the Use custom renderer action.';
  if (registry !== null && !registry.some(r => r.id === rendererId)) {
    return `Renderer “${rendererId}” is not registered. Choose a registered renderer or another action.`;
  }
  return null;
}

/** The filter list's description of a renderer action, with the warning for a missing registration. */
export function rendererFilterNote(rendererId: string | null | undefined, registry: Renderer[] | null):
  { text: string; missing: boolean } {
  if (!rendererId) return { text: ' (no renderer)', missing: true };
  if (registry === null) return { text: ` (${rendererId})`, missing: false };
  const renderer = registry.find(r => r.id === rendererId);
  if (!renderer) return { text: ` (renderer “${rendererId}” not registered)`, missing: true };
  return { text: isRunnable(renderer) ? ` (${renderer.name})` : ` (${renderer.name}, unavailable)`, missing: false };
}

/** Drafts and Scheduled messages can never be reapplied; the server still checks raw content and races. */
export function reapplyBlocked(messages: { folder_id: number }[]): boolean {
  return messages.some(m => m.folder_id === 3 || m.folder_id === 5);
}

// ── Reapplication notifications ──

const REAPPLIED = 'renderers-reapplied';

/** Tells an open message view (in this tab or another) that its renderer selection may have changed. */
export function notifyRenderersReapplied(ids: number[]): void {
  window.dispatchEvent(new CustomEvent(REAPPLIED, { detail: { ids } }));
  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel('mymail-' + REAPPLIED);
    channel.postMessage({ ids });
    channel.close();
  }
}

export function onRenderersReapplied(callback: (ids: number[]) => void): () => void {
  const fromIds = (value: unknown) => {
    const ids = (value as { ids?: unknown } | null)?.ids;
    if (Array.isArray(ids)) callback(ids.filter((n): n is number => Number.isSafeInteger(n)));
  };
  const onEvent = (event: Event) => fromIds((event as CustomEvent).detail);
  window.addEventListener(REAPPLIED, onEvent);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mymail-' + REAPPLIED) : null;
  if (channel) channel.onmessage = event => fromIds(event.data);
  return () => {
    window.removeEventListener(REAPPLIED, onEvent);
    channel?.close();
  };
}
