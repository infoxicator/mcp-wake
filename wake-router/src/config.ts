export interface Env {
  PUBLISHER_KEY?: string;
  ADMIN_KEY?: string;
  WAKE_TOKENS?: string;
  MUSE_WAKE_PUBLIC?: string;
  PUSH_TARGETS?: string;
  WEBHOOK_TARGETS?: string;
  ALLOW_INSECURE_LOCAL_TARGETS?: string;
}

export interface Target {
  url: string;
  credential: string;
}

export type Hop = 'push' | 'webhook';
export const hops: readonly Hop[] = ['push', 'webhook'];

function parseMap(value: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed configuration does not authorize a request or create a destination.
  }
  return {};
}

function isBearer(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

function sameToken(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const expected = encoder.encode(right);
  const supplied = encoder.encode(left);
  return supplied.length === expected.length && crypto.subtle.timingSafeEqual(supplied, expected);
}

function authorized(request: Request, token: unknown): boolean {
  const supplied = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  return isBearer(token) && supplied !== undefined && sameToken(supplied, token);
}

export function signingKey(secret: string): Uint8Array<ArrayBuffer> {
  const encoded = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

export class Configuration {
  private readonly wakeTokens: Record<string, unknown>;
  private readonly targets: Record<Hop, Record<string, unknown>>;
  private readonly sensitive: string[];

  constructor(private readonly env: Env) {
    this.wakeTokens = parseMap(env.WAKE_TOKENS);
    this.targets = { push: parseMap(env.PUSH_TARGETS), webhook: parseMap(env.WEBHOOK_TARGETS) };
    const targetValues = Object.values(this.targets).flatMap((map) => Object.values(map));
    const secrets: unknown[] = [env.PUBLISHER_KEY, env.ADMIN_KEY, ...Object.values(this.wakeTokens)];
    for (const value of targetValues) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      secrets.push(entry.url, entry.bearer, entry.secret);
      if (typeof entry.secret === 'string' && entry.secret.startsWith('whsec_')) {
        secrets.push(entry.secret.slice(6));
      }
    }
    this.sensitive = [...new Set(secrets.filter((value): value is string => typeof value === 'string' && value.length > 0))]
      .sort((left, right) => right.length - left.length);
  }

  private get separateKeys(): boolean {
    return isBearer(this.env.PUBLISHER_KEY) && isBearer(this.env.ADMIN_KEY) && this.env.PUBLISHER_KEY !== this.env.ADMIN_KEY;
  }

  allows(request: Request, role: 'publisher' | 'admin'): boolean {
    return this.separateKeys && authorized(request, role === 'admin' ? this.env.ADMIN_KEY : this.env.PUBLISHER_KEY);
  }

  allowsWake(request: Request, recipient: string): boolean {
    if (!Object.hasOwn(this.wakeTokens, recipient)) {
      return recipient === 'muse' && this.env.MUSE_WAKE_PUBLIC === '1';
    }
    const token = this.wakeTokens[recipient];
    return token !== this.env.PUBLISHER_KEY && token !== this.env.ADMIN_KEY && authorized(request, token);
  }

  target(hop: Hop, recipient: string): Target | undefined {
    const entries = this.targets[hop];
    if (!Object.hasOwn(entries, recipient)) return;
    const target = entries[recipient];
    if (!target || typeof target !== 'object') return;
    const { url, bearer, secret, source } = target as Record<string, unknown>;
    if (typeof url !== 'string') return;
    try {
      const parsed = new URL(url);
      const loopback = this.env.ALLOW_INSECURE_LOCAL_TARGETS === '1' &&
        parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
      if ((!loopback && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash) return;
      if (hop === 'push' && (source === undefined || source === 'kody-relay') && isBearer(bearer)) {
        return { url: parsed.href, credential: bearer };
      }
      if (hop === 'webhook' && typeof secret === 'string' && signingKey(secret).length >= 24) {
        return { url: parsed.href, credential: secret };
      }
    } catch {
      // Invalid URLs and signing keys are never used for delivery.
    }
  }

  redact<T extends string | number | null>(value: T): T | string {
    if (typeof value !== 'string') return value;
    let safe: string = value;
    for (const secret of this.sensitive) safe = safe.replaceAll(secret, '[redacted]');
    return safe.replace(/\b(?:https?:\/\/|bearer\s+)[^\s]+/gi, '[redacted]');
  }
}
