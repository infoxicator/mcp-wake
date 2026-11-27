import { createHash } from 'node:crypto';

function required(env, name) {
    if (!env[name]?.trim()) throw Error('Set ' + name + ' for this destination.');
    return env[name];
}

function address(value) {
    if (!/^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) throw Error('Expected a single email address.');
    return value;
}

// The upstream event and watch arguments never enter a wake message.
export function destination(target, env = process.env, post = fetch) {
    if (target === 'console') return { identity: 'console', send: async batch => console.log('MCP Events batch ' + batch) };
    let url, key, identity, request;
    if (target === 'grok') {
        url = new URL(required(env, 'GROK_ROUTINE_URL'));
        if (url.protocol !== 'https:' || url.username || url.password) throw Error('Expected an HTTPS Grok routine URL.');
        key = required(env, 'GROK_ROUTINE_KEY');
        identity = url.href;
        request = batch => ({ source: 'mcp-events', batch });
    } else if (target === 'muse') {
        const from = address(required(env, 'MUSE_VERIFIED_FROM'));
        const to = address(required(env, 'MUSE_ADDRESS'));
        if (!to.toLowerCase().endsWith('@muse.ai')) throw Error('Expected the agent’s @muse.ai address.');
        url = 'https://api.resend.com/emails';
        key = required(env, 'RESEND_API_KEY');
        identity = from + '/' + to;
        request = batch => ({
            from, to: [to], subject: 'MCP Events batch ' + batch,
            text: 'Please read batch ' + batch + ' with the local MCP Events reader and follow the watch instructions we agreed in chat.'
        });
    } else throw Error('target must be grok, muse, or console.');

    return {
        identity: createHash('sha256').update(identity).digest('hex'),
        async send(batch, deliveryId) {
            const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
            if (target === 'muse') headers['Idempotency-Key'] = deliveryId;
            const res = await post(url, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
                headers, body: JSON.stringify(request(batch))
            });
            if (res.status !== 200) {
                await res.body?.cancel();
                throw Error('Destination returned HTTP ' + res.status);
            }
            if (target === 'muse') {
                if (typeof (await res.json()).id !== 'string') throw Error('Mail provider returned no message ID.');
            } else await res.body?.cancel();
        }
    };
}
