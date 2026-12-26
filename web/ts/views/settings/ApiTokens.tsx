import { DeviceApproval, REQUESTER_NOTE } from '../../components/DeviceApproval.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, NotFoundError, type ApiToken } from '../../api/client.js';
import type { components } from '../../api/types.js';
import { confirmDialog } from '../../util/confirm.js';
import { minutesAgo, splitRequester } from '../../util/requester.js';

type Folder = components['schemas']['Folder'];
type DeviceRequest = components['schemas']['DeviceRequest'];

export function ApiTokens() {
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tokensLoading, setTokensLoading] = useState(true);
  const [foldersLoading, setFoldersLoading] = useState(true);
  const [pending, setPending] = useState<DeviceRequest[]>([]);
  const [pendingLoading, setPendingLoading] = useState(true);
  const [pendingError, setPendingError] = useState('');
  // The outcome of the last "Clear pending requests", kept apart from
  // pendingError so the reload that follows a clear cannot erase its failure.
  const [clearStatus, setClearStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const pendingSeq = useRef(0);

  // Kept apart from the token list so that one failing does not hide the other.
  // Only the latest load may update the list: an older response landing after
  // a clear would otherwise show the pre-clear requests again. A failed load
  // drops the list, so requests that may since have been cleared or decided
  // are not left on screen beside the error.
  async function reloadPending() {
    const seq = ++pendingSeq.current;
    setPendingError('');
    setPendingLoading(true);
    try {
      const items = await api.device.pending();
      if (seq === pendingSeq.current) setPending(items);
    } catch (e) {
      if (seq === pendingSeq.current) {
        setPending([]);
        setPendingError(e instanceof Error ? e.message : 'Could not load pending device requests');
      }
    } finally { if (seq === pendingSeq.current) setPendingLoading(false); }
  }

  // Every reload but the one following a clear is caused by something else (a
  // decision, a revocation), after which "Cleared N requests" no longer
  // describes the list shown.
  async function reload() {
    setClearStatus(null);
    void reloadPending();
    setError('');
    setTokensLoading(true);
    setFoldersLoading(true);
    try {
      const [t, f] = await Promise.all([api.tokens.list(), api.folders.list()]);
      setTokens(t.items);
      setFolders(f.items);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load API tokens'); }
    finally { setFoldersLoading(false); setTokensLoading(false); }
  }
  useEffect(() => { void reload(); }, []);

  async function revoke(slug: string) {
    if (busy) return;
    setBusy(true);
    try {
      const item = tokens.find(t => t.slug === slug);
      if (!await confirmDialog({
        title: 'Revoke API token',
        body: `Revoke "${item?.name ?? 'this token'}"? Any client using it will immediately lose access.`,
        confirmLabel: 'Revoke', cancelLabel: 'Keep', destructive: true,
      })) return;
      setError('');
      await api.tokens.revoke(slug);
      setTokens(current => current.filter(token => token.slug !== slug));
      await reload();
    } catch (e) {
      if (e instanceof NotFoundError) {
        setTokens(current => current.filter(token => token.slug !== slug));
        await reload();
      } else setError(e instanceof Error ? e.message : 'Could not revoke token');
    } finally { setBusy(false); }
  }

  async function clearPending() {
    if (busy) return;
    setBusy(true);
    try {
      if (!await confirmDialog({
        title: 'Clear pending requests',
        body: 'Clear all pending device logins? Each waiting login is cancelled and must be started again, and retained denials are removed. Logins already approved, and API tokens already issued, are kept.',
        confirmLabel: 'Clear', cancelLabel: 'Keep', destructive: true,
      })) return;
      setClearStatus(null);
      const { cleared } = await api.device.clearPending();
      setClearStatus({ ok: true, text: `Cleared ${cleared} ${cleared === 1 ? 'request' : 'requests'}.` });
    } catch (e) {
      setClearStatus({ ok: false, text: e instanceof Error ? e.message : 'unexpected error' });
    } finally { setBusy(false); void reloadPending(); }
  }

  function folderNames(scope: string[]): string {
    if (!scope.length) return 'no folders suggested';
    return scope.map(s => folders.find(f => `folder:${f.id}` === s)?.name ?? s).join(', ');
  }

  return <div>
    <h2>API tokens</h2>
    <p>Tokens can read mail in their granted folders until they expire. Use mymail-token login or create to obtain a token; existing token secrets cannot be shown again.</p>
    {error && <div class="settings-error" role="alert">{error}</div>}
    <DeviceApproval resources={folders} scopePrefix="folder" resourcesLoading={foldersLoading} onDecision={() => void reload()} />
    <section class="device-pending" aria-labelledby="device-pending-heading">
      <h3 id="device-pending-heading">Pending device requests</h3>
      <p>Logins started from a terminal and waiting for a decision. To approve one, enter the code shown in that terminal above.</p>
      <p class="device-requester-note">{REQUESTER_NOTE}</p>
      {clearStatus && (clearStatus.ok
        ? <p role="status">{clearStatus.text}</p>
        : <p class="settings-error device-clear-error" role="alert">Could not clear pending requests: {clearStatus.text}</p>)}
      {pendingError && <p class="settings-error" role="alert">{pendingError}</p>}
      {/* The user code is only the list key: it is never rendered and never pre-fills approval. */}
      {pendingLoading ? <p>Loading pending requests…</p> : pendingError ? null : pending.length === 0 ? <p>No pending device requests.</p> : <ul>{pending.map(p => {
        const requester = splitRequester(p.requester);
        return <li key={p.user_code}>
          <strong>{p.name}</strong> — {p.client_id}<br />
          Requested: {folderNames(p.scope)}, for {p.lifetime} — {minutesAgo(p.created_at)} minutes ago<br />
          Observed client address: <span class="device-requester">{requester.address}</span><br />
          User-Agent (supplied by the client): <span class="device-requester">{requester.userAgent || '(none)'}</span>
        </li>;
      })}</ul>}
      <button class="btn btn-secondary" type="button" disabled={busy} onClick={() => void clearPending()}>Clear pending requests</button>
    </section>
    <h3>Existing tokens</h3>
    {tokensLoading ? <p role="status">Loading API tokens…</p> : !error && tokens.length === 0 ? <p>No API tokens.</p> : <ul>{tokens.map(t => <li key={t.slug}>
      <strong>{t.name}</strong> (<code>{t.slug}</code>) {new Date(t.expires_at).getTime() <= Date.now() ? '(expired)' : ''} — expires {new Date(t.expires_at).toLocaleString()} — {t.folder_ids.map(id => folders.find(f => f.id === id)?.name ?? `Folder ${id}`).join(', ')}
      {' '}<button class="btn btn-secondary" disabled={busy} onClick={() => void revoke(t.slug)}>Revoke</button>
    </li>)}</ul>}
  </div>;
}
