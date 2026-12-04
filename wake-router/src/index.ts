import { DurableObject } from 'cloudflare:workers';
import { Configuration, hops, type Env, type Hop } from './config';
import { compareVersions, deliver, isVersion, maxRetries, recoveryMs, retryDelay, type Version } from './delivery';

interface Bindings extends Env {
  HUB: DurableObjectNamespace<WakeRouterHub>;
}

interface Recipient extends Record<string, SqlStorageValue> {
  recipient: string;
  pending: 0 | 1;
  version: string;
  correlation_id: string | null;
  event_id: string | null;
  updated_at: number;
  last_notified_at: number | null;
  last_cleared_at: number | null;
}

interface Job extends Recipient {
  hop: Hop;
  attempt: number;
  due_at: number;
}

type Waiter = (row?: Recipient) => void;

const noStore = { 'Cache-Control': 'no-store' };
const route = /^\/(notify|clear|wake)\/([A-Za-z0-9_-]{1,64})$/;
const waiterHeader = 'X-Kody-Waiter-Id';

function waitSeconds(url: URL): number {
  const wait = Number(url.searchParams.get('wait') ?? 0);
  return Number.isFinite(wait) ? Math.min(20, Math.max(0, wait)) : 0;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: noStore });
}

function idle(): Response {
  return new Response(null, { status: 204, headers: noStore });
}

function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

async function objectBody(request: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // The caller returns a generic validation error.
  }
}

export class WakeRouterHub extends DurableObject<Bindings> {
  private readonly sql = this.ctx.storage.sql;
  private readonly config = new Configuration(this.env);
  private readonly waiters = new Map<string, Map<string, Waiter>>();
  private readonly flights = new Map<string, Map<Hop, AbortController>>();

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS recipients (
        recipient TEXT PRIMARY KEY,
        pending INTEGER NOT NULL,
        version TEXT NOT NULL,
        correlation_id TEXT,
        event_id TEXT,
        updated_at INTEGER NOT NULL,
        last_notified_at INTEGER,
        last_cleared_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        recipient TEXT NOT NULL,
        hop TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        due_at INTEGER,
        PRIMARY KEY (recipient, hop)
      );
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(due_at) WHERE due_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        recipient TEXT NOT NULL,
        correlation_id TEXT,
        hop TEXT NOT NULL,
        status TEXT NOT NULL,
        latency_ms INTEGER NOT NULL,
        detail TEXT
      );
    `);
  }

  private read(recipient: string): Recipient | undefined {
    return this.sql.exec<Recipient>('SELECT * FROM recipients WHERE recipient = ?', recipient).toArray()[0];
  }

  private trace(
    recipient: string, correlation: string | null, hop: string, status: string, started: number, detail: string | null = null
  ): void {
    const now = Date.now();
    this.sql.exec(
      'INSERT INTO traces (ts, recipient, correlation_id, hop, status, latency_ms, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
      iso(now), this.config.redact(recipient), this.config.redact(correlation), hop, status, Math.max(0, now - started),
      this.config.redact(detail)
    );
    this.sql.exec('DELETE FROM traces WHERE id <= last_insert_rowid() - 100');
  }

  private signal(row: Recipient) {
    return {
      recipient: this.config.redact(row.recipient),
      version: this.config.redact(JSON.parse(row.version) as Version),
      correlationId: this.config.redact(row.correlation_id)
    };
  }

  private clearFlights(recipient: string): void {
    for (const controller of this.flights.get(recipient)?.values() ?? []) controller.abort();
    this.flights.delete(recipient);
  }

  private syncAlarm(): Promise<void> {
    const { due } = this.sql.exec<{ due: number | null }>('SELECT min(due_at) AS due FROM deliveries WHERE due_at IS NOT NULL').one();
    return due === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(due);
  }

  private dueJobs(now: number, recipient?: string): Job[] {
    const select = `SELECT r.*, d.hop, d.attempt, d.due_at FROM deliveries d
      JOIN recipients r USING (recipient) WHERE d.due_at <= ? AND r.pending = 1`;
    return recipient === undefined
      ? this.sql.exec<Job>(`${select} ORDER BY d.due_at LIMIT 16`, now).toArray()
      : this.sql.exec<Job>(`${select} AND r.recipient = ?`, now, recipient).toArray();
  }

  private async startJobs(jobs: Job[]): Promise<void> {
    const deliveries = jobs.map((job) => this.send(job));
    await Promise.all([this.syncAlarm(), ...deliveries]);
  }

  private async send(job: Job): Promise<void> {
    const { recipient, hop, attempt, event_id: eventId } = job;
    const active = this.flights.get(recipient) ?? new Map<Hop, AbortController>();
    if (active.has(hop) || eventId === null) return;
    const target = this.config.target(hop, recipient);
    if (!target) {
      this.sql.exec(`UPDATE deliveries SET status = 'target_unavailable', due_at = NULL WHERE recipient = ? AND hop = ?`, recipient, hop);
      this.trace(recipient, job.correlation_id, hop, 'target_unavailable', Date.now());
      return;
    }

    const controller = new AbortController();
    active.set(hop, controller);
    this.flights.set(recipient, active);
    const started = Date.now();
    // The watchdog makes a current attempt recoverable if the isolate restarts during delivery.
    this.sql.exec(`UPDATE deliveries SET status = 'sending', due_at = ? WHERE recipient = ? AND hop = ?`, started + recoveryMs, recipient, hop);
    try {
      const result = await deliver(hop, target, this.signal(job), eventId, job.last_notified_at ?? started, controller.signal);
      if (controller.signal.aborted) return;
      const retry = result.retryable && attempt < maxRetries;
      const detail = retry ? `retry ${attempt + 1} scheduled` : result.retryable ? 'retries exhausted' : null;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          'UPDATE deliveries SET status = ?, attempt = ?, due_at = ? WHERE recipient = ? AND hop = ?',
          result.status, retry ? attempt + 1 : result.status === 'delivered' ? 0 : attempt,
          retry ? Date.now() + retryDelay(attempt, result.retryAfter) : null, recipient, hop
        );
        this.trace(recipient, job.correlation_id, hop, result.status, started, detail);
      });
      await this.syncAlarm();
    } finally {
      active.delete(hop);
      if (!active.size && this.flights.get(recipient) === active) this.flights.delete(recipient);
    }
  }

  async alarm(): Promise<void> {
    await this.startJobs(this.dueJobs(Date.now()));
  }

  private async notify(recipient: string, body: Record<string, unknown>, started: number): Promise<Response> {
    const { version, correlationId, pendingCount } = body;
    if (!isVersion(version) || this.config.redact(version) !== version ||
        (pendingCount !== undefined && !(typeof pendingCount === 'number' && Number.isSafeInteger(pendingCount) && pendingCount >= 0))) {
      return json({ error: 'Invalid version or pendingCount' }, 400);
    }
    const old = this.read(recipient);
    if (old && compareVersions(version, JSON.parse(old.version) as Version) <= 0) {
      return json({ accepted: false, pending: Boolean(old.pending) });
    }

    const eventId = `wake_${crypto.randomUUID()}`;
    const correlation = correlationId === undefined ? null : this.config.redact(correlationId as string);
    const now = Date.now();
    this.clearFlights(recipient);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`
        INSERT INTO recipients (recipient, pending, version, correlation_id, event_id, updated_at, last_notified_at)
        VALUES (?, 1, ?, ?, ?, ?, ?)
        ON CONFLICT (recipient) DO UPDATE SET pending = 1, version = excluded.version,
          correlation_id = excluded.correlation_id, event_id = excluded.event_id,
          updated_at = excluded.updated_at, last_notified_at = excluded.last_notified_at
      `, recipient, JSON.stringify(version), correlation, eventId, now, now);
      this.sql.exec('DELETE FROM deliveries WHERE recipient = ?', recipient);
      for (const hop of hops) {
        if (this.config.target(hop, recipient)) {
          this.sql.exec('INSERT INTO deliveries VALUES (?, ?, ?, 0, ?)', recipient, hop, 'queued', now);
        }
      }
      this.trace(recipient, correlation, 'notify', 'accepted', started);
    });

    const row = this.read(recipient);
    for (const resolve of this.waiters.get(recipient)?.values() ?? []) resolve(row);
    const jobs = this.dueJobs(now, recipient);
    this.ctx.waitUntil(this.startJobs(jobs));
    return json({ accepted: true, pending: true });
  }

  private async clear(recipient: string, body: Record<string, unknown>, started: number): Promise<Response> {
    const { throughVersion, correlationId } = body;
    if (throughVersion !== undefined && (!isVersion(throughVersion) || this.config.redact(throughVersion) !== throughVersion)) {
      return json({ error: 'Invalid throughVersion' }, 400);
    }
    const old = this.read(recipient);
    const oldVersion = old ? JSON.parse(old.version) as Version : undefined;
    const order = throughVersion === undefined || oldVersion === undefined ? 0 : compareVersions(throughVersion, oldVersion);
    if (order < 0) return json({ cleared: false, pending: Boolean(old?.pending) });
    if (!old?.pending && (throughVersion === undefined || (old && order === 0))) {
      return json({ cleared: false, pending: false });
    }

    // Keep a watermark when a clear reaches the router before its matching notify.
    const version = oldVersion === undefined || order > 0 ? throughVersion : oldVersion;
    const correlation = this.config.redact((correlationId as string | undefined) ?? old?.correlation_id ?? null);
    const now = Date.now();
    this.clearFlights(recipient);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`
        INSERT INTO recipients (recipient, pending, version, correlation_id, updated_at, last_cleared_at)
        VALUES (?, 0, ?, ?, ?, ?)
        ON CONFLICT (recipient) DO UPDATE SET pending = 0, version = excluded.version,
          correlation_id = excluded.correlation_id, event_id = NULL, updated_at = excluded.updated_at,
          last_cleared_at = excluded.last_cleared_at
      `, recipient, JSON.stringify(version), correlation, now, now);
      this.sql.exec(`
        UPDATE deliveries SET status = CASE WHEN due_at IS NOT NULL THEN 'cancelled' ELSE status END,
          attempt = 0, due_at = NULL WHERE recipient = ?
      `, recipient);
      this.trace(recipient, correlation, 'clear', 'cleared', started);
    });
    await this.syncAlarm();
    return json({ cleared: true, pending: false });
  }

  private wakeResponse(row: Recipient, started: number): Response {
    this.trace(row.recipient, row.correlation_id, 'wake', 'pending', started);
    return json({ pending: true, ...this.signal(row) });
  }

  cancelWaiter(recipient: string, id: string): void {
    this.waiters.get(recipient)?.get(id)?.();
  }

  private wake(recipient: string, wait: number, request: Request, started: number): Response | Promise<Response> {
    const row = this.read(recipient);
    if (row?.pending) return this.wakeResponse(row, started);
    const id = request.headers.get(waiterHeader);
    const { signal } = request;
    if (!wait || !id || signal.aborted) return idle();
    return new Promise((resolve) => {
      const waiters = this.waiters.get(recipient) ?? new Map<string, Waiter>();
      const onAbort = () => finish();
      const timer = setTimeout(onAbort, wait * 1000);
      const finish: Waiter = (pending) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        waiters.delete(id);
        if (!waiters.size) this.waiters.delete(recipient);
        resolve(pending ? this.wakeResponse(pending, started) : idle());
      };
      waiters.set(id, finish);
      this.waiters.set(recipient, waiters);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private status(): Response {
    const rows = this.sql.exec<Recipient & { last_delivery_status: string | null; retry_attempt: number; next_retry_at: number | null }>(`
      SELECT r.*, d.status AS last_delivery_status, coalesce(d.attempt, 0) AS retry_attempt,
        CASE WHEN d.status NOT IN ('queued', 'sending') THEN d.due_at END AS next_retry_at
      FROM recipients r LEFT JOIN deliveries d ON r.recipient = d.recipient AND d.hop = 'push'
      ORDER BY r.recipient
    `).toArray();
    return json({ recipients: rows.map((row) => {
      const signal = this.signal(row);
      return {
        recipient: signal.recipient, pending: Boolean(row.pending), version: signal.version, correlation_id: signal.correlationId,
        updated_at: iso(row.updated_at), last_notified_at: iso(row.last_notified_at), last_cleared_at: iso(row.last_cleared_at),
        last_delivery_status: row.last_delivery_status, retry_attempt: row.retry_attempt, next_retry_at: iso(row.next_retry_at)
      };
    }) });
  }

  async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const { pathname } = url;
    const unauthorized = () => json({ error: 'Unauthorized' }, 401);

    if (request.method === 'GET' && (pathname === '/admin/status' || pathname === '/admin/traces')) {
      if (!this.config.allows(request, 'admin')) return unauthorized();
      if (pathname === '/admin/status') return this.status();
      const traces = this.sql.exec('SELECT * FROM traces ORDER BY id DESC LIMIT 100').toArray().map((row) => ({
        ...row,
        recipient: this.config.redact(row.recipient as string),
        correlation_id: this.config.redact(row.correlation_id as string | null),
        detail: this.config.redact(row.detail as string | null)
      }));
      return json({ traces });
    }

    const match = route.exec(pathname);
    if (!match) return json({ error: 'Not found' }, 404);
    const [, action, recipient] = match;
    if (request.method === 'GET' && action === 'wake') {
      if (!this.config.allowsWake(request, recipient)) return unauthorized();
      return this.wake(recipient, waitSeconds(url), request, started);
    }
    if (request.method === 'POST' && (action === 'notify' || action === 'clear')) {
      if (!this.config.allows(request, 'publisher')) return unauthorized();
      if (this.config.redact(recipient) !== recipient) return json({ error: 'Invalid recipient' }, 400);
      const body = await objectBody(request);
      if (!body || (body.correlationId !== undefined &&
          (typeof body.correlationId !== 'string' || body.correlationId.length > 256))) {
        return json({ error: 'Invalid JSON object or correlationId' }, 400);
      }
      return action === 'notify' ? this.notify(recipient, body, started) : this.clear(recipient, body, started);
    }
    return json({ error: 'Method not allowed' }, 405);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return json({ ok: true, service: 'kody-wake-router' });
    }
    const hub = env.HUB.getByName('wake-router');
    const match = route.exec(url.pathname);
    if (request.method !== 'GET' || match?.[1] !== 'wake' || !waitSeconds(url)) return hub.fetch(request);

    const id = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set(waiterHeader, id);
    const abort = () => {
      // The public connection can close before the DO's internal HTTP signal fires.
      ctx.waitUntil(hub.cancelWaiter(match[2], id));
    };
    request.signal.addEventListener('abort', abort, { once: true });
    try {
      return await hub.fetch(new Request(request, { headers }), { signal: request.signal });
    } finally {
      request.signal.removeEventListener('abort', abort);
    }
  }
} satisfies ExportedHandler<Bindings>;
