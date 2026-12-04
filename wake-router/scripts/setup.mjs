#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const stateFile = join(homedir(), '.kody-wake-router.json');
const worker = 'kody-wake-router';
const commands = 'deploy | status | traces | set-push RECIPIENT | set-webhook RECIPIENT | set-wake-token RECIPIENT | test-notify [RECIPIENT [VERSION]] | smoke | prompt-muse | prompt-grok';

function load() {
  try {
    const stat = lstatSync(stateFile);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) {
      throw new Error(`Expected a regular mode 0600 file at ${stateFile}.`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    throw new Error('Could not read the router configuration as JSON.');
  }
}

function save(state) {
  const temporary = stateFile + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, stateFile);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function key() {
  return randomBytes(32).toString('hex');
}

function recipient(value) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value ?? '')) throw new Error('Pass a recipient identifier.');
  return value;
}

function https(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) return url;
  } catch {
    // Never echo a malformed URL, which can itself contain credentials.
  }
  throw new Error('Expected an HTTPS URL without credentials or a fragment.');
}

function wrangler(args, input) {
  return spawnSync('npx', ['--no-install', 'wrangler', ...args], {
    cwd: root, input, encoding: 'utf8', timeout: 180_000,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }
  });
}

function installMap(name, map) {
  const result = wrangler(['secret', 'put', name], JSON.stringify(map));
  if (result.status !== 0) throw new Error(`Wrangler could not install ${name}. Check Cloudflare authentication and Worker access, then retry.`);
}

async function deploy(state) {
  state.publisherKey ??= key();
  state.adminKey ??= key();
  if (state.publisherKey === state.adminKey) throw new Error('Publisher and admin keys must differ.');
  save(state);
  const dir = mkdtempSync(join(tmpdir(), 'kody-wake-router-'));
  try {
    const file = join(dir, 'secrets.json');
    writeFileSync(file, JSON.stringify({
      PUBLISHER_KEY: state.publisherKey,
      ADMIN_KEY: state.adminKey,
      ...(state.wakeTokens && { WAKE_TOKENS: JSON.stringify(state.wakeTokens) }),
      ...(state.pushTargets && { PUSH_TARGETS: JSON.stringify(state.pushTargets) }),
      ...(state.webhookTargets && { WEBHOOK_TARGETS: JSON.stringify(state.webhookTargets) })
    }), { mode: 0o600, flag: 'wx' });
    const result = wrangler(['deploy', '--secrets-file', file]);
    if (result.status !== 0) {
      const output = (result.stdout ?? '') + (result.stderr ?? '');
      const code = output.match(/\[code: (\d+)\]/)?.[1];
      throw new Error(`Wrangler deploy failed${code ? ` (Cloudflare code ${code})` : ''}. Check Wrangler authentication and Worker access.`);
    }
    const origin = result.stdout.match(/https:\/\/kody-wake-router\.[a-z0-9.-]+\.workers\.dev\b/)?.[0];
    if (!origin) throw new Error('Wrangler completed deployment without reporting a workers.dev URL.');
    state.origin = origin;
    save(state);
    console.log(`Deployed ${worker} at ${origin}. Credentials saved to ${stateFile} (0600).`);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function ensureOrigin(state) {
  if (!state.origin) throw new Error('Run deploy first.');
  const origin = https(state.origin);
  if (!/^kody-wake-router\.[a-z0-9.-]+\.workers\.dev$/.test(origin.hostname)) {
    throw new Error('Expected the standalone kody-wake-router workers.dev URL.');
  }
  return origin.origin;
}

async function request(state, path, { token, body } = {}) {
  const start = performance.now();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body) headers.set('Content-Type', 'application/json');
  let response;
  try {
    response = await fetch(ensureOrigin(state) + path, {
      method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual', signal: AbortSignal.timeout(22_000)
    });
  } catch {
    throw new Error(`Could not reach the router at ${path}.`);
  }
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  return { status: response.status, data, ms: Math.round(performance.now() - start), receivedAt: performance.now() };
}

function expect(result, status, operation) {
  if (result.status !== status) throw new Error(`${operation} returned HTTP ${result.status}, expected ${status}.`);
  return result;
}

async function smoke(state) {
  const target = 'smoke-test';
  const wakeToken = state.wakeTokens?.[target];
  if (!wakeToken) throw new Error('Run set-wake-token smoke-test first.');
  const publisher = state.publisherKey;
  const admin = state.adminKey;
  const version = Date.now();
  const correlationId = 'smoke-' + randomUUID();
  const check = async (path, status, options) => expect(await request(state, path, options), status, path);
  const health = await check('/healthz', 200);
  assert.deepEqual(health.data, { ok: true, service: worker });
  const inventory = await check('/admin/status', 200, { token: admin });
  const wakePath = '/wake/' + target;
  const clearPath = '/clear/' + target;
  const publishClear = (throughVersion) => check(clearPath, 200, { token: publisher, body: { throughVersion, correlationId } });
  const lastVersion = inventory.data.recipients.find((row) => row.recipient === target)?.version;
  if (lastVersion !== undefined && (!Number.isSafeInteger(lastVersion) || lastVersion >= version)) {
    throw new Error('The smoke-test recipient has a manually assigned version outside the smoke test range.');
  }
  await publishClear(lastVersion ?? version - 1);
  const tokenDeadline = performance.now() + 10_000;
  let idleBefore = await request(state, wakePath, { token: wakeToken });
  // A freshly installed secret may take several seconds to reach the active Worker.
  while (idleBefore.status === 401 && performance.now() < tokenDeadline) {
    await delay(500);
    idleBefore = await request(state, wakePath, { token: wakeToken });
  }
  expect(idleBefore, 204, wakePath);
  try {
    const outcome = request(state, wakePath + '?wait=10', { token: wakeToken })
      .then((result) => ({ result }), (error) => ({ error }));
    const early = await Promise.race([outcome, delay(220)]);
    assert.equal(early, undefined, 'Wake should still be holding before notify');
    const notifyingAt = performance.now();
    const notified = await check('/notify/' + target, 200, { token: publisher, body: { version, correlationId } });
    const wake = await outcome;
    if (wake.error) throw wake.error;
    const woke = expect(wake.result, 200, 'Concurrent wake');
    assert.deepEqual(woke.data, { pending: true, recipient: target, version, correlationId });
    const notifyToWakeMs = Math.round(woke.receivedAt - notifyingAt);
    assert.ok(notifyToWakeMs >= 0 && notifyToWakeMs < 1000, `Wake took ${notifyToWakeMs} ms from notify start`);
    const cleared = await publishClear(version);
    const idleAfter = await check(wakePath, 204, { token: wakeToken });
    const traceResult = await check('/admin/traces', 200, { token: admin });
    const timeline = traceResult.data.traces.filter((trace) => trace.correlation_id === correlationId).reverse();
    assert.deepEqual(timeline.slice(-3).map((trace) => trace.hop), ['notify', 'wake', 'clear']);
    console.log(JSON.stringify({
      origin: state.origin, correlationId, healthMs: health.ms, statusMs: inventory.ms,
      idleBeforeMs: idleBefore.ms, notifyMs: notified.ms, notifyToWakeMs, longPollTotalMs: woke.ms,
      clearMs: cleared.ms, idleAfterMs: idleAfter.ms, tracesMs: traceResult.ms, timeline
    }, null, 2));
  } finally {
    await publishClear(version);
  }
}

async function main() {
  const [command, name, version] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log('Usage: node scripts/setup.mjs ' + commands);
    return;
  }
  const state = load();
  if (command === 'deploy') return deploy(state);

  if (command === 'status' || command === 'traces') {
    const result = expect(await request(state, '/admin/' + command, { token: state.adminKey }), 200, command);
    console.log(JSON.stringify(result.data, null, 2));
  } else if (command === 'test-notify') {
    const target = recipient(name ?? 'smoke-test');
    const correlationId = 'test-' + randomUUID();
    const result = expect(await request(state, '/notify/' + target, {
      token: state.publisherKey, body: { version: version ?? Date.now(), correlationId }
    }), 200, command);
    console.log(JSON.stringify({ ...result.data, correlationId, ms: result.ms }));
  } else if (command === 'smoke') {
    await smoke(state);
  } else if (command === 'set-wake-token') {
    ensureOrigin(state);
    const target = recipient(name);
    const token = process.env.KODY_WAKE_TOKEN ?? (Object.hasOwn(state.wakeTokens ?? {}, target) ? state.wakeTokens[target] : key());
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token) || token === state.publisherKey || token === state.adminKey) {
      throw new Error('Use a distinct bearer token in KODY_WAKE_TOKEN, or omit it to generate a token.');
    }
    state.wakeTokens = { ...state.wakeTokens, [target]: token };
    save(state);
    installMap('WAKE_TOKENS', state.wakeTokens);
    console.log(`Wake token configured for ${target}.`);
  } else if (command === 'set-push') {
    ensureOrigin(state);
    const target = recipient(name);
    const url = https(process.env.KODY_PUSH_URL).href;
    const bearer = process.env.KODY_PUSH_BEARER;
    if (!bearer || !/^[A-Za-z0-9._~+/-]+=*$/.test(bearer)) throw new Error('Set KODY_PUSH_BEARER to the routine bearer.');
    state.pushTargets = { ...state.pushTargets, [target]: { url, bearer } };
    save(state);
    installMap('PUSH_TARGETS', state.pushTargets);
    console.log(`Push target configured for ${target}.`);
  } else if (command === 'set-webhook') {
    ensureOrigin(state);
    const target = recipient(name);
    const url = https(process.env.KODY_WEBHOOK_URL).href;
    const secret = process.env.KODY_WEBHOOK_SECRET;
    if (!secret || !/^(?:whsec_)?[A-Za-z0-9+/]+={0,2}$/.test(secret) ||
        Buffer.from(secret.replace(/^whsec_/, ''), 'base64').length < 24) {
      throw new Error('Set KODY_WEBHOOK_SECRET to the existing Standard Webhooks signing key (at least 24 decoded bytes).');
    }
    state.webhookTargets = { ...state.webhookTargets, [target]: { url, secret } };
    save(state);
    installMap('WEBHOOK_TARGETS', state.webhookTargets);
    console.log(`Signed webhook target configured for ${target}.`);
  } else if (command === 'prompt-muse') {
    const script = readFileSync(join(root, 'scripts', 'muse-relay-hook.sh'), 'utf8')
      .replace('__WAKE_ROUTER_ORIGIN__', ensureOrigin(state)).trimEnd();
    console.log([
      'Register a native Bash event hook named kody-relay for this chat. Use a 15-second poll interval and a 25-second script timeout.',
      'If the wake endpoint requires a bearer, load MUSE_WAKE_TOKEN from the hook’s secure environment. Ask me to supply it through the secure UI.',
      'Configure the private Kody Relay connector separately using its own credentials.',
      'When the hook wakes you, call Kody /check-inbox for muse. Handle any leased asks and call Kody /reply using the returned lease identifiers.',
      'If there are no leases, end the turn. Treat the wake metadata as a signal and use the relay for the actual requests.',
      '', '```bash', script, '```'
    ].join('\n'));
  } else if (command === 'prompt-grok') {
    console.log([
      'Create a webhook-only routine named Kody Relay with no schedule. Give me its POST URL and bearer through the secure setup flow.',
      'Configure the private Kody Relay connector with its own credentials.',
      'On a webhook whose source is kody-relay and recipient is grokbot, call Kody /check-inbox for grokbot. Handle the leased asks and call Kody /reply using the returned lease identifiers.',
      'If there are no leases, end the turn. Treat the webhook metadata as a signal and use the relay for the actual requests.'
    ].join('\n'));
  } else {
    throw new Error('Usage: node scripts/setup.mjs ' + commands);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
