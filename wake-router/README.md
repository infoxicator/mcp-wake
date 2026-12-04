# Kody Wake Router

A standalone Cloudflare Worker and SQLite Durable Object. Kody Relay owns asks, claims, lease expiry, and replies. The router stores the newest pending version for each recipient and sends wake metadata. Muse can hold a wake request open in its native Bash hook. Grok Bot can receive a direct routine POST.

## Set up

From `wake-router/` with Node 22.12+ and an authenticated Wrangler session:

```sh
npm ci
npm run setup -- deploy
npm run setup -- set-wake-token muse
npm run setup -- prompt-muse
npm run setup -- prompt-grok
```

`deploy` provisions `kody-wake-router` on `workers.dev` and initializes separate publisher and admin keys. The operator configuration at `~/.kody-wake-router.json` has mode `0600`. Reuse that file for subsequent deploys and do not commit it. The setup CLI never prints credentials.

Give the private relay its own copy of the publisher key. Give the Muse hook the `muse` wake token as `MUSE_WAKE_TOKEN` through its secure environment. The generated prompt installs the native hook and tells the awakened model to use the private Relay connector to call `/check-inbox` and `/reply`. The Bash hook runs a 15-second HTTP hold with a 22-second curl deadline, exits silently on idle or repeated versions, and stores version fingerprints locally. It requires Bash, curl, jq, shasum and the native hook runtime. To opt into anonymous Muse wake metadata, set `MUSE_WAKE_PUBLIC=1` in Wrangler configuration and leave the `muse` token map entry absent. A configured Muse token always takes precedence.

For Grok, supply the routine URL and bearer in `KODY_PUSH_URL` and `KODY_PUSH_BEARER` through your private environment, then run `npm run setup -- set-push grokbot`. The routine receives `{ source, recipient, version, correlationId }`. The routine and the Muse hook use separate Relay access to drain available leases and reply.

To bridge into an existing SEP-3415 watch, set `KODY_WEBHOOK_URL` to its HTTPS `/hooks/<hookId>` callback and `KODY_WEBHOOK_SECRET` to that watch's signing key. Then run `npm run setup -- set-webhook RECIPIENT`. The bridge sends a stable `eventId`, UTC timestamp, and the wake metadata in `data`. The event ID stays stable across retries and each attempt is signed with its own timestamp. The receiving hub must already have an active watch that owns that hook and key. Choose the bridge when you want wake delivery through that hub and its existing downstream behavior. [Standard Webhooks signature specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md#signature-scheme)

## Wire the private Kody Relay

Persist a monotonically increasing wake version per recipient with the relay's existing state. Advance it when an ask commits and when a lease expiry makes asks claimable again. Retry an outbound notify using the same version and correlation ID. When `/check-inbox` claims all available asks, clear through the version of that **same** relay transaction. Use a versioned clear so a newer ask can remain pending during races.

Use decimal integer strings for counters beyond JavaScript's safe integer range. The router compares decimal strings and safe integer numbers numerically. Other strings sort lexicographically after numeric versions, so keep one version format per recipient.

```ts
async function wakeRouter(action: 'notify' | 'clear', recipient: string, body: object) {
  const response = await fetch(
    `${env.KODY_WAKE_ROUTER_URL}/${action}/${encodeURIComponent(recipient)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.KODY_WAKE_PUBLISHER_KEY}`,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
    },
  );
  if (!response.ok) throw new Error(`Wake router returned ${response.status}`);
}

// After /ask commits, and after lease expiry makes asks claimable again.
await wakeRouter('notify', recipient, {
  version: committedWakeVersion.toString(),
  correlationId,
  pendingCount,
});

// After /check-inbox commits and all available asks have been claimed.
await wakeRouter('clear', recipient, {
  throughVersion: claimedThroughVersion.toString(),
  correlationId,
});
```

Keep router calls outside the relay transaction. On a transient failure retry from the relay's committed state. Opaque version strings sort lexicographically after decimal versions. Use decimal strings to preserve precision above JavaScript's safe integer range. Equal and older notifications do not reopen a cleared version. A versioned clear recorded before its matching notify also suppresses that notify.

## HTTP surface

| Call | Authorization | Behavior |
| --- | --- | --- |
| `GET /healthz` | Public | Service health |
| `POST /notify/:recipient` | `PUBLISHER_KEY` | Marks a new version pending, releases open polls, and starts configured delivery |
| `POST /clear/:recipient` | `PUBLISHER_KEY` | Clears pending through `throughVersion`; omitting it clears the current level |
| `GET /wake/:recipient?wait=15` | Token in `WAKE_TOKENS`, or public Muse opt-in | `200` with pending metadata, or `204` when idle. `wait` defaults to zero and is capped at 20 seconds |
| `GET /admin/status` | `ADMIN_KEY` | Current recipient state and direct push retry status |
| `GET /admin/traces` | `ADMIN_KEY` | Latest 100 redacted trace rows, newest first, with UTC timestamps and hop latency |

Direct push uses a 10-second request timeout and treats HTTP 200 as receipt. A receipt leaves the pending level set until the relay clears it. HTTP 408, 429, 5xx and network errors can trigger up to eight retries. Exponential delays start at 5 seconds and cap at 120 seconds before applying `Retry-After` as a minimum. Redirects end the attempt without being followed. Clearing or superseding the version cancels its scheduled retries. A receiver can already have accepted a request by the time a clear arrives, so the receiver should always consult Relay for leases.

## Verify

```sh
npm run typecheck
npm test
npm run setup -- set-wake-token smoke-test
npm run setup -- smoke
npm run setup -- status
npm run setup -- traces
```

The local suite starts Wrangler and a loopback routine receiver. It injects an abort signal at the Worker boundary to exercise waiter cleanup. The live smoke command checks health and admin access, sends a notify while a long poll is open, checks that clear restores idle, and prints the matching UTC trace without printing keys. It uses the dedicated `smoke-test` recipient.
