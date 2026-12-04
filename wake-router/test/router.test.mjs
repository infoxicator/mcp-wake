import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const publisher = 'local-publisher-sensitive';
const admin = 'local-admin-sensitive';
const museToken = 'local-muse-sensitive';
const grokBearer = 'local-grok-sensitive';
const webhookKey = Buffer.from('a local test signing key with sufficient length');
const webhookSecret = 'whsec_' + webhookKey.toString('base64');
const calls = [];
let mock, mockOrigin, router;

async function eventually(read, timeout = 2000) {
  const expires = performance.now() + timeout;
  while (performance.now() < expires) {
    const match = await read();
    if (match) return match;
    await delay(10);
  }
  assert.fail(`Condition was not met within ${timeout} ms`);
}

async function listening(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function wrangler(vars, entry = 'src/index.ts') {
  const reserve = createServer();
  const port = await listening(reserve);
  await close(reserve);
  const temp = await mkdtemp(join(tmpdir(), 'wake-router-test-'));
  const outputFile = join(temp, 'variables.env');
  await writeFile(outputFile, Object.entries(vars).map(([key, value]) => {
    return `${key}='${typeof value === 'string' ? value : JSON.stringify(value)}'`;
  }).join('\n') + '\n');
  const child = spawn(process.execPath, [
    join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', entry, '--local', '--ip', '127.0.0.1',
    '--port', String(port), '--inspector-port', '0', '--persist-to', join(temp, 'data'), '--env-file', outputFile
  ], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(temp, 'wrangler.log') }
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { output += part; });
  const base = 'http://127.0.0.1:' + port;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await rm(temp, { recursive: true, force: true });
  };
  try {
    await eventually(async () => {
      if (child.exitCode !== null) assert.fail('Local Wrangler exited:\n' + output);
      const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(300) }).catch(() => null);
      return response?.status === 200 && (await response.json()).ok;
    }, 20_000);
  } catch (error) {
    await stop();
    throw new Error(error.message + '\n' + output);
  }
  return { base, stop };
}

before(async () => {
  mock = createServer(async (req, res) => {
    const raw = await Array.fromAsync(req).then((chunks) => Buffer.concat(chunks).toString());
    const path = new URL(req.url, mockOrigin).pathname;
    calls.push({ path, headers: req.headers, raw, at: performance.now() });
    const count = calls.filter((call) => call.path === path).length;
    if (path === '/redirect') {
      res.writeHead(307, { Location: mockOrigin + '/trap?bearer=' + grokBearer });
    } else if (path === '/retry503' && count === 1 || path === '/cancel' || path === '/slow' && count === 1) {
      if (path === '/slow') await delay(350);
      res.writeHead(503);
    } else if (path === '/retry429' && count === 1) {
      res.writeHead(429, { 'Retry-After': '6' });
    } else if (path === '/network' && count === 1) {
      req.socket.destroy();
      return;
    } else {
      res.writeHead(200);
    }
    res.end(`${publisher} ${admin} ${museToken} ${grokBearer} ${webhookSecret} ${mockOrigin}/private`);
  });
  mockOrigin = 'http://127.0.0.1:' + await listening(mock);
  const push = Object.fromEntries(['grokbot', 'retry503', 'retry429', 'cancel', 'slow', 'network', 'redirect'].map((name) => [
    name, { url: mockOrigin + '/' + name + '?routine=private', bearer: grokBearer }
  ]));
  router = await wrangler({
    PUBLISHER_KEY: publisher, ADMIN_KEY: admin,
    WAKE_TOKENS: { muse: museToken, grokbot: 'local-grok-wake-sensitive', collision: publisher, aborted: 'local-abort-wake-sensitive' },
    PUSH_TARGETS: push,
    WEBHOOK_TARGETS: { grokbot: { url: mockOrigin + '/hooks/demo?route=private', secret: webhookSecret } },
    MUSE_WAKE_PUBLIC: '1', ALLOW_INSECURE_LOCAL_TARGETS: '1'
  });
}, { timeout: 25_000 });

after(async () => {
  await router?.stop();
  if (mock?.listening) await close(mock);
});

async function request(path, { token, body, signal, base = router.base } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(22_000)
  });
}

const notify = (name, body) => request('/notify/' + name, { token: publisher, body });
const clear = (name, body) => request('/clear/' + name, { token: publisher, body });
const status = async (name) => (await (await request('/admin/status', { token: admin })).json()).recipients.find((row) => row.recipient === name);
const traces = async () => (await (await request('/admin/traces', { token: admin })).json()).traces;
const hits = (name) => calls.filter((call) => call.path === '/' + name);

test('health and strict role separation, including a configured wake token on public Muse', async () => {
  assert.deepEqual(await (await request('/healthz')).json(), { ok: true, service: 'kody-wake-router' });
  for (const method of ['notify', 'clear']) {
    for (const token of [undefined, admin, museToken]) {
      assert.equal((await request(`/${method}/muse`, { body: { version: 1 }, token })).status, 401);
    }
  }
  for (const endpoint of ['status', 'traces']) {
    for (const token of [undefined, publisher, museToken]) {
      assert.equal((await request('/admin/' + endpoint, { token })).status, 401);
    }
    assert.equal((await request('/admin/' + endpoint, { token: admin })).status, 200);
  }
  assert.equal((await request('/wake/muse')).status, 401);
  assert.equal((await request('/wake/muse', { token: publisher })).status, 401);
  assert.equal((await request('/wake/unknown')).status, 401);
  assert.equal((await request('/wake/collision', { token: publisher })).status, 401);
  assert.equal((await notify('__proto__', { version: 1 })).status, 200);
});

test('equal or missing privileged keys fail closed and public Muse is opt-in', { timeout: 25_000 }, async (t) => {
  const other = await wrangler({ PUBLISHER_KEY: publisher, ADMIN_KEY: publisher, MUSE_WAKE_PUBLIC: '1' });
  t.after(other.stop);
  const base = other.base;
  assert.equal((await request('/admin/status', { base, token: publisher })).status, 401);
  assert.equal((await request('/notify/muse', { base, token: publisher, body: { version: 1 } })).status, 401);
  assert.equal((await request('/wake/muse', { base })).status, 204);
  assert.equal((await request('/wake/grokbot', { base })).status, 401);

  const missing = await wrangler({ PUBLISHER_KEY: publisher });
  t.after(missing.stop);
  assert.equal((await request('/notify/muse', { base: missing.base, token: publisher, body: { version: 1 } })).status, 401);
  assert.equal((await request('/wake/muse', { base: missing.base })).status, 401);
});

test('immediate Grok push, signed SEP-3415 delivery and version-idempotence', async (t) => {
  const start = performance.now();
  const correlationId = 'grok-flow-123';
  assert.deepEqual(await (await notify('grokbot', { version: 7, correlationId, pendingCount: 10 })).json(), { accepted: true, pending: true });
  const grok = await eventually(() => hits('grokbot')[0]);
  const pushMs = Math.round(grok.at - start);
  t.diagnostic(`Notify to Grok mock receipt: ${pushMs} ms`);
  assert.ok(pushMs < 500);
  assert.equal(grok.headers.authorization, 'Bearer ' + grokBearer);
  assert.deepEqual(JSON.parse(grok.raw), { source: 'kody-relay', recipient: 'grokbot', version: 7, correlationId });

  const hook = await eventually(() => hits('hooks/demo')[0]);
  const { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature } = hook.headers;
  assert.equal(signature, 'v1,' + createHmac('sha256', webhookKey).update(`${id}.${timestamp}.${hook.raw}`).digest('base64'));
  const event = JSON.parse(hook.raw);
  assert.equal(event.eventId, id);
  assert.deepEqual(event.data, JSON.parse(grok.raw));
  assert.equal(hook.headers.authorization, undefined);

  const row = await eventually(async () => {
    const value = await status('grokbot');
    return value?.last_delivery_status === 'delivered' && value;
  });
  assert.equal(row.pending, true);
  assert.equal(row.retry_attempt, 0);
  assert.equal(row.next_retry_at, null);
  for (const version of [7, '0007', 6]) {
    assert.deepEqual(await (await notify('grokbot', { version })).json(), { accepted: false, pending: true });
  }
  await delay(30);
  assert.equal(hits('grokbot').length, 1);
  assert.equal(hits('hooks/demo').length, 1);
  const timeline = (await traces()).filter((row) => row.correlation_id === correlationId);
  assert.deepEqual(timeline.map((row) => row.hop).sort(), ['notify', 'push', 'webhook']);
  for (const row of timeline) {
    assert.ok(Number.isInteger(row.latency_ms) && row.latency_ms >= 0);
    assert.equal(new Date(row.ts).toISOString(), row.ts);
  }
});

test('503, 429 and a dropped connection retry through the alarm, while clear cancels retry', { timeout: 18_000 }, async (t) => {
  const names = ['retry503', 'retry429', 'network', 'cancel'];
  await Promise.all(names.map((name) => notify(name, { version: 1, correlationId: name + '-trace' })));
  for (const name of names) {
    const row = await eventually(async () => {
      const value = await status(name);
      return value?.retry_attempt === 1 && value;
    });
    assert.ok(row.next_retry_at);
  }
  assert.equal((await status('retry503')).last_delivery_status, 'http_503');
  assert.equal((await status('retry429')).last_delivery_status, 'http_429');

  assert.deepEqual(await (await clear('cancel', { throughVersion: 1 })).json(), { cleared: true, pending: false });
  for (const name of names.slice(0, -1)) {
    await eventually(async () => (await status(name))?.last_delivery_status === 'delivered', 14_000);
    assert.equal(hits(name).length, 2);
    const elapsed = Math.round(hits(name)[1].at - hits(name)[0].at);
    t.diagnostic(`${name} mock request interval: ${elapsed} ms`);
    assert.ok(elapsed >= (name === 'retry429' ? 5975 : 4975), 'Retry happened too early');
    const row = await status(name);
    assert.equal(row.retry_attempt, 0);
    assert.equal(row.next_retry_at, null);
  }
  assert.equal(hits('cancel').length, 1);
  const row = await status('cancel');
  assert.equal(row.pending, false);
  assert.equal(row.last_delivery_status, 'cancelled');
  assert.equal(row.next_retry_at, null);
});

test('a stale in-flight delivery cannot reschedule after a newer notify or clear', async () => {
  await notify('slow', { version: 2, correlationId: 'old-slow' });
  await eventually(() => hits('slow').length);
  await notify('slow', { version: 3, correlationId: 'new-slow' });
  await eventually(async () => (await status('slow'))?.last_delivery_status === 'delivered');
  assert.equal((await clear('slow', {})).status, 200);
  await delay(400);
  const row = await status('slow');
  assert.equal(row.version, 3);
  assert.equal(row.pending, false);
  assert.equal(row.next_retry_at, null);
  assert.equal((await traces()).find((trace) => trace.hop === 'push' && trace.correlation_id === 'old-slow'), undefined);
});

test('Muse wakes every in-flight poll promptly, keeps the level, and returns to idle on clear', async (t) => {
  const token = museToken;
  const pending = Array.from({ length: 3 }, () => request('/wake/muse?wait=15', { token }));
  assert.equal(await Promise.race([Promise.race(pending), delay(150)]), undefined);
  const start = performance.now();
  const correlationId = 'muse-lease-flow';
  const accepted = notify('muse', { version: '90071992547409930', correlationId });
  const responses = await Promise.all(pending);
  const ms = Math.round(performance.now() - start);
  t.diagnostic(`Notify to all three Muse long-poll responses: ${ms} ms`);
  assert.ok(ms < 250);
  assert.equal((await accepted).status, 200);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { pending: true, recipient: 'muse', version: '90071992547409930', correlationId });
  }
  assert.equal((await request('/wake/muse', { token })).status, 200);
  assert.deepEqual(await (await clear('muse', { throughVersion: '90071992547409929' })).json(), { cleared: false, pending: true });
  assert.deepEqual(await (await clear('muse', { throughVersion: '90071992547409931' })).json(), { cleared: true, pending: false });
  assert.equal((await request('/wake/muse', { token })).status, 204);
  assert.deepEqual(await (await notify('muse', { version: '90071992547409931' })).json(), { accepted: false, pending: false });
  const idleStart = performance.now();
  const idle = await request('/wake/muse?wait=1', { token });
  const idleMs = Math.round(performance.now() - idleStart);
  t.diagnostic(`One-second idle Muse poll: ${idleMs} ms`);
  assert.equal(idle.status, 204);
  assert.ok(idleMs >= 950 && idleMs < 1800);
  assert.equal(idle.headers.get('cache-control'), 'no-store');
});

test('aborting a long poll removes only its waiter before a notify', async (t) => {
  // Inject the abort at the Worker boundary so the development proxy cannot swallow it.
  const abortable = await wrangler({
    PUBLISHER_KEY: publisher, ADMIN_KEY: admin, WAKE_TOKENS: { aborted: museToken }
  }, 'test/abort-worker.ts');
  t.after(abortable.stop);
  const { base } = abortable;
  const path = '/wake/aborted?wait=15';
  const live = request(path, { base, token: museToken });
  const aborted = await request(path + '&inject-abort=1', { base, token: museToken });
  assert.ok(aborted.status === 204 || aborted.status === 499);
  await request('/notify/aborted', { base, token: publisher, body: { version: 1, correlationId: 'aborted-test' } });
  assert.equal((await live).status, 200);
  const log = await (await request('/admin/traces', { base, token: admin })).json();
  assert.deepEqual(log.traces.filter((row) => row.correlation_id === 'aborted-test').map((row) => row.hop), ['wake', 'notify']);
});

test('a clear arriving first establishes a watermark, and lease expiry can publish a fresh version', async () => {
  assert.equal((await clear('watermark', { throughVersion: 'event-002' })).status, 200);
  assert.deepEqual(await (await notify('watermark', { version: 'event-001' })).json(), { accepted: false, pending: false });
  assert.deepEqual(await (await notify('watermark', { version: 'event-002' })).json(), { accepted: false, pending: false });
  assert.deepEqual(await (await notify('watermark', { version: 'event-003' })).json(), { accepted: true, pending: true });
  assert.equal((await status('watermark')).version, 'event-003');
  assert.equal((await notify('watermark', { version: 1.5 })).status, 400);
  assert.equal((await notify('watermark', { version: {}, pendingCount: 9 })).status, 400);
  assert.equal((await clear('watermark', { throughVersion: [] })).status, 400);
});

test('redirect is terminal and status and traces redact destination and auth data', async () => {
  const correlationId = [publisher, admin, museToken, grokBearer, webhookSecret, mockOrigin + '/private'].join(' ');
  await notify('redirect', { version: 1, correlationId });
  const row = await eventually(async () => {
    const value = await status('redirect');
    return value?.last_delivery_status === 'redirect_refused' && value;
  });
  assert.equal(row.next_retry_at, null);
  assert.equal(hits('trap').length, 0);
  assert.equal(row.correlation_id, Array(6).fill('[redacted]').join(' '));
  const log = await traces();
  assert.ok(log.some((item) => item.hop === 'push' && item.status === 'redirect_refused' && item.correlation_id === row.correlation_id));
  const everything = JSON.stringify({ row, log });
  for (const secret of [publisher, admin, museToken, grokBearer, webhookSecret, mockOrigin, 'routine=private']) {
    assert.ok(!everything.includes(secret));
  }
});

test('traces retain the latest 100 rows in reverse order', async () => {
  for (let version = 1; version <= 103; version++) {
    const response = await notify('ring', { version, correlationId: 'ring-' + version });
    assert.equal(response.status, 200);
    await response.json();
  }
  const log = await traces();
  assert.equal(log.length, 100);
  assert.equal(log[0].correlation_id, 'ring-103');
  assert.equal(log.at(-1).correlation_id, 'ring-4');
  assert.ok(log.every((row, index) => index === 0 || row.id === log[index - 1].id - 1));
});
