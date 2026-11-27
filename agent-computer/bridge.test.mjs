import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { startBridge, readBatch } from './bridge.mjs';
import { destination } from './targets.mjs';

const fixture = fileURLToPath(new URL('../claude-code/test/fixture-events-server.ts', import.meta.url));
async function until(fn) {
    const deadline = Date.now() + 12000;
    while (!fn()) {
        if (Date.now() >= deadline) throw Error('Timed out waiting for fixture');
        await sleep(25);
    }
}
function world(t, target, mode = 'push') {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-wake-test-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const source = join(dir, 'source.jsonl');
    const log = join(dir, 'rpc.jsonl');
    const config = {target, event: 'ticket.created', arguments: {priority: 'high'}, minGapSeconds: 1, batchMs: 80,
        upstream: {command: process.execPath, args: [fixture], env: {FIXTURE_UPSTREAM: source, FIXTURE_LOG: log,
            FIXTURE_TICKET_DELIVERY: mode, FIXTURE_POLL_MS: '30', FIXTURE_HEARTBEAT_MS: '100'}}};
    const env = {HOME: dir, MCP_EVENTS_MIN_POLL_MS: '30', MUSE_ADDRESS: 'bot@muse.ai', MUSE_VERIFIED_FROM: 'me@example.org',
        RESEND_API_KEY: 'test-mail-key', GROK_ROUTINE_URL: 'https://example.org/bot', GROK_ROUTINE_KEY: 'test-bot-key'};
    const calls = [];
    let fail = false, stop;
    const post = async (url, opts) => {
        calls.push({url: String(url), opts, body: JSON.parse(opts.body)});
        return Response.json(fail ? {} : {id: 'test-message-id'}, {status: fail ? 503 : 200});
    };
    async function close() { if (stop) { await stop(); stop = undefined; } }
    t.after(close);
    return {dir, config, calls, close, setFail(value) { fail = value; },
        async start(opts = {}) {
            stop = await startBridge({dir, config, env, post, log: () => {}, ...opts});
            await until(() => readFileSync(log, 'utf8').includes('"events/' + ({push: 'stream', webhook: 'subscribe', poll: 'poll'}[mode]) + '"'));
            await sleep(150);
        },
        emit(id, priority = 'high') { appendFileSync(source, JSON.stringify({eventId: id, name: 'ticket.created',
            timestamp: new Date().toISOString(), data: {title: 'private server text', priority}}) + '\n'); },
        acknowledged() { return JSON.parse(readFileSync(join(dir, 'delivery.json'))).through; }
    };
}

for (const [target, mode] of [['grok', 'push'], ['muse', 'poll']]) {
    test(target + ': idle, filter, replay, batch, read, restart', async t => {
        const w = world(t, target, mode);
        await w.start();
        w.emit('irrelevant', 'low');
        await sleep(450);
        assert.equal(w.calls.length, 0);
        w.emit('one'); w.emit('one'); w.emit('two');
        await until(() => w.acknowledged() === 2);
        assert.equal(w.calls.length, 1);
        const {opts, body, url} = w.calls[0];
        assert.equal(opts.method, 'POST');
        assert.equal(opts.redirect, 'error');
        assert.ok(!opts.body.includes('private server text'));
        if (target === 'grok') {
            assert.equal(url, 'https://example.org/bot');
            assert.deepEqual(body, {source: 'mcp-events', batch: 'e1-e2'});
            assert.equal(opts.headers.authorization, 'Bearer test-bot-key');
        } else {
            assert.equal(url, 'https://api.resend.com/emails');
            assert.deepEqual(body.to, ['bot@muse.ai']);
            assert.equal(body.from, 'me@example.org');
            assert.match(body.text, /e1-e2/);
            assert.ok(opts.headers['Idempotency-Key']);
            assert.equal(opts.headers.authorization, 'Bearer test-mail-key');
        }
        assert.deepEqual(readBatch(w.dir, 'e1-e2').map(r => r.eventId), ['one', 'two']);
        await w.close();
        await w.start();
        await sleep(450);
        assert.equal(w.calls.length, 1);
        w.emit('three');
        await until(() => w.acknowledged() === 3);
    });
}

test('unknown outcome stays held after restart; explicit mail retry reuses the same key', async t => {
    const w = world(t, 'muse');
    w.setFail(true);
    await w.start();
    w.emit('one');
    await until(() => w.calls.length === 1);
    await w.close();
    w.setFail(false);
    await w.start();
    w.emit('two');
    await sleep(400);
    assert.equal(w.calls.length, 1);
    await w.close();
    await w.start({retry: true});
    await until(() => w.acknowledged() === 2);
    assert.equal(w.calls[0].opts.headers['Idempotency-Key'], w.calls[1].opts.headers['Idempotency-Key']);
    assert.equal(w.calls[0].opts.body, w.calls[1].opts.body);
    assert.match(w.calls[2].body.subject, /e2-e2/);
});

test('operator can confirm an ambiguous delivery; hourly allowance survives restart', async t => {
    const w = world(t, 'grok');
    w.config.maxWakesPerHour = 1;
    w.setFail(true);
    await w.start();
    w.emit('one');
    await until(() => w.calls.length === 1);
    await w.close();
    w.setFail(false);
    await w.start({acceptedBatch: 'e1-e1'});
    w.emit('two');
    await until(() => { try {return readBatch(w.dir, 'e2-e2').length === 1;} catch {return false;} });
    await sleep(1250);
    assert.equal(w.calls.length, 1);
    assert.equal(w.acknowledged(), 1);
});

test('Grok Bot requires a TLS endpoint and the documented 200 response', async () => {
    const env = {GROK_ROUTINE_URL: 'http://example.org', GROK_ROUTINE_KEY: 'test'};
    assert.throws(() => destination('grok', env), /HTTPS/);
    env.GROK_ROUTINE_URL = 'https://example.org';
    await assert.rejects(destination('grok', env, async () => new Response(null, {status: 202})).send('e1-e1'), /202/);
});

test('webhook-only subscription verifies the callback and delivers an event', async t => {
    const {createServer} = await import('node:net');
    const probe = createServer();
    await new Promise((ok, fail) => probe.once('error', fail).listen(0, '127.0.0.1', ok));
    const port = probe.address().port;
    await new Promise(ok => probe.close(ok));
    const w = world(t, 'grok', 'webhook');
    w.config.upstream.env.FIXTURE_ALLOW_HTTP = '1';
    await w.start({env: {HOME: w.dir, MCP_EVENTS_DEV: '1',
        MCP_EVENTS_PUBLIC_URL: 'http://127.0.0.1:' + port, MCP_EVENTS_RECEIVER_PORT: String(port),
        GROK_ROUTINE_URL: 'https://example.org/bot', GROK_ROUTINE_KEY: 'test'}});
    w.emit('signed-one');
    await until(() => w.acknowledged() === 1);
    assert.equal(w.calls.length, 1);
    assert.equal(readBatch(w.dir, 'e1-e1')[0].eventId, 'signed-one');
});

test('shared Grok routine routes identical event IDs across two servers, shares the wake limit and resumes on configuration changes', async t => {
    const first = world(t, 'grok');
    const other = world(t, 'grok', 'poll');
    const config = {
        target: 'grok', minGapSeconds: 1, batchMs: 300, maxWakesPerHour: 2,
        servers: {alpha: {upstream: first.config.upstream}, beta: {upstream: other.config.upstream}},
        watches: [{server: 'alpha', event: 'ticket.created', name: 'urgent', arguments: {priority: 'high'}}]
    };
    await first.start({config});
    first.emit('warmup');
    await until(() => first.acknowledged() === 1);
    await first.close();

    config.watches.push({server: 'beta', event: 'ticket.created', name: 'incoming'});
    // A misconfigured third source must not disrupt the healthy pair.
    config.servers.offline = {upstream: {url: 'https://example.invalid/mcp'}, upstreamBearerEnv: 'ABSENT_TOKEN'};
    config.watches.push({server: 'offline', event: 'ticket.created'});
    await first.start({config});
    await until(() => readFileSync(join(other.dir, 'rpc.jsonl'), 'utf8').includes('"events/poll"'));
    first.emit('shared-id');
    other.emit('shared-id');
    first.emit('shared-id');
    await until(() => first.acknowledged() === 3);
    const inbox = JSON.parse(readFileSync(join(first.dir, 'delivery.json'))).inbox;
    assert.match(inbox, /^[a-f0-9]{32}$/);
    assert.deepEqual(first.calls.map(x => x.body.batch), [inbox + '.e1-e1', inbox + '.e2-e3']);
    assert.throws(() => readBatch(first.dir, 'e2-e3'), /another inbox/);
    const entries = readBatch(first.dir, first.calls[1].body.batch).sort((a,b) => a.server.localeCompare(b.server));
    assert.deepEqual(entries.map(r => [r.server, r.watchName, r.eventId]), [
        ['alpha', 'urgent', 'shared-id'], ['beta', 'incoming', 'shared-id']
    ]);
    assert.notEqual(entries[0].watch, entries[1].watch);

    await first.close();
    config.watches = config.watches.filter(w => w.server === 'alpha');
    await first.start({config});
    other.emit('removed-watch');
    first.emit('four');
    await until(() => { try {return readBatch(first.dir, inbox + '.e4-e4')[0].eventId === 'four';} catch {return false;} });
    await sleep(1200);
    assert.equal(first.calls.length, 2);
    await first.close();
    config.servers.alpha.upstream = {url:'https://example.invalid/different'};
    await assert.rejects(first.start({config}), /changed endpoint/);
});
