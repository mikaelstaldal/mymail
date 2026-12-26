import type { Renderer } from '../util/renderer.js';
import { showNetworkErrorToast } from '../util/toast.js';
import type { components, paths } from './types.js';

type Folder = components['schemas']['Folder'];
type MessageSummary = components['schemas']['MessageSummary'];
type Identity = components['schemas']['Identity'];
type IdentityRequest = components['schemas']['IdentityRequest'];
type Filter = components['schemas']['Filter'];
type FilterRequest = components['schemas']['FilterRequest'];
type SpamFilterSettings = components['schemas']['SpamFilterSettings'];
type Contact = components['schemas']['Contact'];
type DraftRequest = components['schemas']['DraftRequest'];

/**
 * The orderings `GET /messages/search` accepts. Read off the generated schema
 * rather than written out, so adding or renaming one in openapi.yaml is a type
 * error here instead of a request the server rejects at runtime.
 */
export type SearchSort =
  NonNullable<NonNullable<paths['/messages/search']['get']['parameters']['query']>['sort']>;

const BASE = 'api/v1';

export class NotFoundError extends Error {
  constructor() { super('Not found'); this.name = 'NotFoundError'; }
}

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  const isSafe = ['GET', 'HEAD'].includes((init.method ?? 'GET').toUpperCase());
  let pastAutoRetry = false;
  while (true) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (isSafe && !pastAutoRetry) {
        // Safe method: auto-retry once after 2 s before involving the user.
        await delay(2000);
        pastAutoRetry = true;
        continue;
      }
      // Non-idempotent method (or past the auto-retry window): go straight to
      // the persistent Retry toast so the user consciously decides whether to
      // resubmit the state-changing request.
      await new Promise<void>(resolve => {
        showNetworkErrorToast('Network error. Please check your connection.', resolve);
      });
    }
  }
}

async function requestStatus(method: string, path: string): Promise<{ status: number; data: unknown }> {
  const res = await fetchWithRetry(BASE + path, { method, headers: { 'Content-Type': 'application/json' } });
  if (res.status === 401) { window.location.reload(); throw new Error('Unauthorized'); }
  const data = await res.json() as unknown;
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return { status: res.status, data };
}

async function requestMultipart<T>(method: string, path: string, body: unknown, files: File[]): Promise<T> {
  const fd = new FormData();
  fd.append('message', JSON.stringify(body));
  for (const f of files) fd.append('attachments', f);
  const res = await fetchWithRetry(BASE + path, { method, body: fd });
  if (res.status === 401) { window.location.reload(); throw new Error('Unauthorized'); }
  if (res.status === 404) throw new NotFoundError();
  if (res.status === 204) return undefined as T;
  const data = await res.json() as unknown;
  if (!res.ok) throw new Error((data as { error?: string }).error ?? res.statusText);
  return data as T;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  } else {
    init.headers = { 'Content-Type': 'application/json' };
  }

  const res = await fetchWithRetry(BASE + path, init);

  if (res.status === 401) {
    window.location.reload();
    throw new Error('Unauthorized');
  }

  if (res.status === 404) {
    throw new NotFoundError();
  }

  if (res.status === 204) return undefined as T;

  const data = await res.json() as unknown;
  if (!res.ok) {
    const err = data as { error?: string };
    throw new Error(err.error ?? res.statusText);
  }

  return data as T;
}

export const api = {
  device: {
    get: (code: string) => request<components['schemas']['DeviceRequest']>('GET', `/oauth/device/${encodeURIComponent(code)}`),
    decide: (code: string, decision: components['schemas']['DeviceDecision']) => request<{ approved: boolean }>('POST', `/oauth/device/${encodeURIComponent(code)}`, decision),
    // Owner recovery. The response carries user codes; never use them to
    // pre-fill approval — the code must come from the requester's own terminal.
    pending: () => request<components['schemas']['DeviceRequest'][]>('GET', '/oauth/device/pending'),
    clearPending: () => request<{ cleared: number }>('POST', '/oauth/device/clear-pending'),
  },
  tokens: {
    list: () => request<{ total: number; items: ApiToken[] }>('GET', '/tokens'),
    create: (body: { name: string; expires_at: string; folder_ids: number[] }) =>
      request<ApiToken & { token: string }>('POST', '/tokens', body),
    revoke: (slug: string) => request<void>('DELETE', `/tokens/${encodeURIComponent(slug)}`),
  },
  folders: {
    list: () =>
      request<{ total: number; items: Folder[] }>('GET', '/folders'),

    create: (name: string) =>
      request<Folder>('POST', '/folders', { name }),

    patch: (id: number, body: { name?: string; position?: number }) =>
      request<Folder>('PATCH', `/folders/${id}`, body),

    delete: (id: number) =>
      request<void>('DELETE', `/folders/${id}`),

    reorder: (ids: number[]) =>
      request<{ updated: number }>('PATCH', '/folders/reorder', { ids }),

    listMessages: (folderId: number, limit: number, offset: number) => {
      const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      return request<{ total: number; items: MessageSummary[] }>(
        'GET', `/folders/${folderId}/messages?${q}`
      );
    },

    markAllRead: (folderId: number) =>
      request<{ updated: number }>('POST', `/folders/${folderId}/mark-all-read`),

    deleteAllMessages: (folderId: number) =>
      request<{ moved_to_trash: number; permanently_deleted: number }>(
        'DELETE', `/folders/${folderId}/messages`
      ),
  },

  messages: {
    get: (id: number) =>
      request<components['schemas']['MessageDetail']>('GET', `/messages/${id}`),

    patch: (id: number, updates: { folder_id?: number; read?: boolean; flagged?: boolean }) =>
      request<components['schemas']['MessageSummary']>('PATCH', `/messages/${id}`, updates),

    markRead: (id: number) =>
      request<void>('PUT', `/messages/${id}/read`),

    deleteSingle: (id: number) =>
      request<void>('DELETE', `/messages/${id}`),

    setRenderer: (id: number, renderer_id: string | null) => request<void>('PUT', `/messages/${id}/renderer`, { renderer_id }),
    reapplyRenderers: (ids: number[]) => request<void>('POST', '/messages/reapply-renderers', { ids }),
    bulkUpdate: (ids: number[], updates: { read?: boolean; flagged?: boolean }) =>
      request<{ updated: number }>('PATCH', '/messages', { ids, ...updates }),

    move: (ids: number[], folder_id: number) =>
      request<{ updated: number }>('POST', '/messages/move', { ids, folder_id }),

    delete: (ids: number[]) =>
      request<{ moved_to_trash: number; permanently_deleted: number }>(
        'DELETE', '/messages', { ids }
      ),

    search: (q: string, opts: { folder_id?: number; date_from?: string; date_to?: string; from_addr?: string; to_addr?: string; sort?: SearchSort; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams({ q });
      if (opts.folder_id != null) p.set('folder_id', String(opts.folder_id));
      if (opts.date_from) p.set('date_from', opts.date_from);
      if (opts.date_to) p.set('date_to', opts.date_to);
      if (opts.from_addr) p.set('from_addr', opts.from_addr);
      if (opts.to_addr) p.set('to_addr', opts.to_addr);
      // Blank is not "unset" for this one: the enum has no empty member, so an
      // empty value is a 400 rather than the default (see the demo's sortParam).
      if (opts.sort) p.set('sort', opts.sort);
      if (opts.limit != null) p.set('limit', String(opts.limit));
      if (opts.offset != null) p.set('offset', String(opts.offset));
      return request<{ total: number; items: (MessageSummary & { snippet?: string })[] }>('GET', `/messages/search?${p}`);
    },

    thread: (id: number) =>
      request<{ total: number; truncated: boolean; items: components['schemas']['MessageSummary'][] }>(
        'GET', `/messages/${id}/thread`
      ),

    snooze: (id: number, until: string) =>
      request<{ id: number; folder_id: number; snoozed_until: string; snooze_folder_id: number | null }>(
        'POST', `/messages/${id}/snooze`, { until }
      ),

    markJunk: (id: number) =>
      request<{ id: number; folder_id: number; blocked_sender?: string }>('POST', `/messages/${id}/mark-junk`),

    markNotJunk: (id: number) =>
      request<{ id: number; folder_id: number; blocked_sender?: string }>('POST', `/messages/${id}/mark-not-junk`),

    cancelSnooze: (id: number) =>
      request<{ id: number; folder_id: number }>('DELETE', `/messages/${id}/snooze`),

    getHeaders: async (id: number): Promise<string> => {
      const res = await fetchWithRetry(BASE + `/messages/${id}/headers`, { method: 'GET' });
      if (res.status === 401) { window.location.reload(); throw new Error('Unauthorized'); }
      if (res.status === 404) throw new NotFoundError();
      if (!res.ok) {
        const data = await res.json() as { error?: string };
        throw new Error(data.error ?? res.statusText);
      }
      return res.text();
    },
  },

  scheduled: {
    cancel: (id: number) =>
      request<{ id: number; folder_id: number }>('DELETE', `/scheduled/${id}`),

    reschedule: (id: number, sendAt: string) =>
      request<{ id: number; folder_id: number; send_at: string }>('PATCH', `/scheduled/${id}`, { send_at: sendAt }),

    sendNow: (id: number) =>
      request<{ id: number; folder_id: number }>('POST', `/scheduled/${id}/send`),
  },

  identities: {
    list: () =>
      request<{ total: number; items: Identity[] }>('GET', '/identities'),

    create: (body: IdentityRequest) =>
      request<Identity>('POST', '/identities', body),

    update: (id: number, body: IdentityRequest) =>
      request<Identity>('PUT', `/identities/${id}`, body),

    delete: (id: number) =>
      request<void>('DELETE', `/identities/${id}`),

    reorder: (ids: number[]) =>
      request<{ updated: number }>('PATCH', '/identities/reorder', { ids }),
  },

  renderers: { list: () => request<Renderer[]>('GET', '/renderers') },

  filters: {
    list: () =>
      request<{ total: number; items: Filter[] }>('GET', '/filters'),

    create: (body: FilterRequest) =>
      request<Filter>('POST', '/filters', body),

    update: (id: number, body: FilterRequest) =>
      request<Filter>('PUT', `/filters/${id}`, body),

    delete: (id: number) =>
      request<void>('DELETE', `/filters/${id}`),

    reorder: (ids: number[]) =>
      request<{ updated: number }>('PATCH', '/filters/reorder', { ids }),
  },

  spamFilter: {
    get: () =>
      request<SpamFilterSettings>('GET', '/spam-filter'),

    update: (body: SpamFilterSettings) =>
      request<SpamFilterSettings>('PUT', '/spam-filter', body),
  },

  blockedSenders: {
    list: (params: { q?: string; limit?: number; offset?: number } = {}) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) query.set(key, String(value));
      }
      return request<{ total: number; items: components['schemas']['BlockedSender'][] }>(
        'GET', `/blocked-senders?${query}`);
    },
    add: (address: string) => request<components['schemas']['BlockedSender']>('POST', '/blocked-senders', { address }),
    remove: (id: number) => request<void>('DELETE', `/blocked-senders/${id}`),
  },

  contacts: {
    list: (opts: { q?: string; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams();
      if (opts.q != null && opts.q !== '') p.set('q', opts.q);
      if (opts.limit != null) p.set('limit', String(opts.limit));
      if (opts.offset != null) p.set('offset', String(opts.offset));
      const qs = p.toString();
      return request<{ total: number; items: Contact[] }>('GET', `/contacts${qs ? `?${qs}` : ''}`);
    },

    create: (body: { address: string; name?: string }) =>
      request<Contact>('POST', '/contacts', body),

    update: (id: number, body: { address: string; name?: string }) =>
      request<Contact>('PUT', `/contacts/${id}`, body),

    delete: (id: number) =>
      request<void>('DELETE', `/contacts/${id}`),
  },

  drafts: {
    create: (body: DraftRequest) =>
      request<{ id: number; updated_at: string }>('POST', '/drafts', body),

    createWithAttachments: (body: DraftRequest, files: File[]) =>
      requestMultipart<{ id: number; updated_at: string }>('POST', '/drafts-with-attachments', body, files),

    update: (id: number, body: DraftRequest) =>
      request<{ id: number; updated_at: string }>('PUT', `/drafts/${id}`, body),

    updateWithAttachments: (id: number, body: DraftRequest, files: File[]) =>
      requestMultipart<{ id: number; updated_at: string }>('PUT', `/drafts-with-attachments/${id}`, body, files),

    delete: (id: number) =>
      request<void>('DELETE', `/drafts/${id}`),

    deleteAttachment: (id: number, attachmentId: number) =>
      request<void>('DELETE', `/drafts/${id}/attachments/${attachmentId}`),

    send: (id: number) =>
      requestStatus('POST', `/drafts/${id}/send`),
  },
};

export interface ApiToken {
  slug: string;
  name: string;
  created_at: string;
  expires_at: string;
  folder_ids: number[];
}
