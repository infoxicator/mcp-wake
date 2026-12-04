import { signingKey, type Hop, type Target } from './config';

export type Version = string | number;
export interface WakeSignal {
  recipient: string;
  version: Version;
  correlationId: string | null;
}

const decimal = /^-?\d+$/;
export function isVersion(value: unknown): value is Version {
  return typeof value === 'number'
    ? Number.isSafeInteger(value)
    : typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0');
}

export function compareVersions(left: Version, right: Version): number {
  const a = String(left);
  const b = String(right);
  const aIsDecimal = decimal.test(a);
  const bIsDecimal = decimal.test(b);
  if (aIsDecimal && bIsDecimal) {
    const first = BigInt(a);
    const second = BigInt(b);
    return first < second ? -1 : first > second ? 1 : 0;
  }
  if (aIsDecimal !== bIsDecimal) return aIsDecimal ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const timeoutMs = 10_000;
export const recoveryMs = 15_000;
export const maxRetries = 8;

interface DeliveryResult {
  status: string;
  retryable: boolean;
  retryAfter: number;
}

export function retryDelay(attempt: number, retryAfter: number): number {
  return Math.max(Math.min(5_000 * 2 ** attempt, 120_000), retryAfter);
}

function retryAfterMs(header: string | null, now: number): number {
  if (!header) return 0;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isSafeInteger(delay) && now + delay <= 8.64e15 ? Math.max(0, delay) : 0;
}

export async function deliver(
  hop: Hop,
  target: Target,
  wake: WakeSignal,
  eventId: string,
  notifiedAt: number,
  cancel: AbortSignal
): Promise<DeliveryResult> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]);
  try {
    const data = { source: 'kody-relay', ...wake };
    const headers = new Headers({ 'Content-Type': 'application/json' });
    let body: string;
    if (hop === 'push') {
      body = JSON.stringify(data);
      headers.set('Authorization', `Bearer ${target.credential}`);
    } else {
      body = JSON.stringify({ eventId, timestamp: new Date(notifiedAt).toISOString(), data });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const key = await crypto.subtle.importKey('raw', signingKey(target.credential), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${eventId}.${timestamp}.${body}`));
      headers.set('webhook-id', eventId);
      headers.set('webhook-timestamp', timestamp);
      headers.set('webhook-signature', `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`);
    }

    const response = await fetch(target.url, { method: 'POST', headers, body, redirect: 'manual', signal });
    const code = response.status;
    const retryAfter = retryAfterMs(response.headers.get('Retry-After'), Date.now());
    response.body?.cancel().catch(() => {});
    if (hop === 'push' ? code === 200 : response.ok) {
      return { status: 'delivered', retryable: false, retryAfter: 0 };
    }
    return {
      status: code >= 300 && code < 400 ? 'redirect_refused' : `http_${code}`,
      retryable: code === 408 || code === 429 || code >= 500,
      retryAfter
    };
  } catch {
    return { status: cancel.aborted ? 'cancelled' : signal.aborted ? 'timeout' : 'network_error', retryable: !cancel.aborted, retryAfter: 0 };
  }
}
