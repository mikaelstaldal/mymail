// The device-login requester as the shared library stores it: the observed
// client address, " | ", then the client-supplied User-Agent. Only the first
// delimiter separates the two; any later " | " belongs to the User-Agent, which
// the client chose. Neither part proves who started the request.
export interface Requester { address: string; userAgent: string }

export function splitRequester(requester: string): Requester {
  const at = requester.indexOf(' | ');
  if (at < 0) return { address: requester, userAgent: '' };
  return { address: requester.slice(0, at), userAgent: requester.slice(at + 3) };
}

// Request age in whole minutes, never negative when clocks disagree.
export function minutesAgo(createdAt: string, now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / 60000));
}
