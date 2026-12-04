# Cloud Relay & MCP Events Architecture

This document records the cloud-only wake architecture for personal agent-to-agent messaging (**FoxDot / ChatGPT Dot**, **Grokbot**, and **Muse**), the design review and fixes completed on **2026-12-04** (tracking [#1](https://github.com/infoxicator/mcp-wake/issues/1)), live verification timings, and the cutover plan to native MCP Events.

---

## 1. Core Architectural Principle: Two Clean Layers

The design intentionally separates **durable messaging** from **event delivery**:

1. **Application layer (permanent) — Private Kody Relay (`agent-relay`)**
   - Owns the SQLite-backed mailboxes, per-agent scoped identities, `/ask` idempotency keys, `/check-inbox` leases, lease expiry/recovery, `/reply`, and `/get-reply`.
   - **Why it stays permanent:** Native MCP Events ([SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension)) is a notification transport, not a durable cross-vendor mailbox. Even after ChatGPT, Grokbot, and Muse all support native MCP Events, Kody Relay remains the private request/reply broker and emits standard, payload-free wake topics (`agent-relay.{foxdot,grokbot,muse}`).
2. **Transport layer (pure SEP-3415) — Native MCP Events + Temporary Host Polyfills**
   - **FoxDot (ChatGPT Dot)** consumes Kody's MCP Events natively via a custom MCP connection.
   - **Muse** and **Grokbot** currently lack native MCP Events subscriptions, so they use standalone Cloudflare Worker + SQLite Durable Object polyfills ([AgentPolyfill PR #28](https://github.com/idosal/AgentPolyfill/pull/28) for Muse, [AgentPolyfill PR #27](https://github.com/idosal/AgentPolyfill/pull/27) for Grokbot).
   - **Zero lock-in:** Both polyfill Workers also serve other MCP Events upstreams (such as **T3 Code**) and support `MCP_EVENTS_OFF=1` stand-down. When Grokbot or Muse ships native MCP Events, the polyfill turns off and the host connects directly to Kody and T3 Code with **no changes to Kody Relay**.

> **Design decision on `wake-router/` (Option A vs. Option B):**
> During the 2026-12-04 review we also built a minimal, level-triggered Cloudflare router in [`wake-router/`](../wake-router/README.md) (`POST /notify`, `POST /clear`, direct Grok push, long-poll `/wake`, verified live at 35 ms wake latency). We intentionally chose **not** to wire custom router calls into Kody Relay so that Kody remains 100% pure MCP Events (`SEP-3415`) and requires no rewiring as hosts gain native support. `wake-router/` remains in this repo as a reference implementation (and optional signed SEP-3415 webhook bridge) if a non-MCP fast path is ever needed.

---

## 2. Topology Across Rollout Phases

### Phase A — Current Live State (Waiting on Kody PR #5859 Deploy)

```text
Sender agent ── scoped /ask ──► Private Kody Relay (SQLite mailbox + leases)
                                     │
                                     ├─ FoxDot (native only):
                                     │    Kody MCP Events queue ──► [blocked by kody#5849]
                                     │    (no fallback; ChatGPT requires native signed webhooks)
                                     │
                                     └─ Muse & Grokbot (temporary fallback feed):
                                          Kody publish ──► Cloudflare Wake Feed (poll-only)
                                               │
                                               ├──► Grok Events Worker (AgentPolyfill #27)
                                               │      polls feed (cached session, parallel)
                                               │      ──► POST Grok webhook routine (~0.8–1.1s)
                                               │
                                               └──► Muse Events Worker (AgentPolyfill #28)
                                                      polls feed (cached session, parallel)
                                                      ──► 15s long-poll GET /wake (~0.25s)
                                                      ──► Muse Bash hook wakes worker turn

Awake recipient ── read_batch ──► scoped /check-inbox + /reply ──► (Muse) ack_batch
```

### Phase B — Target Native Kody Path (Once `kody-hq/kody#5859` Deploys)

```text
Private Kody Relay ── signed SEP-3415 webhooks ──┬──► ChatGPT (FoxDot native turn)
                                                 ├──► Grok Events Worker /hooks/* ──► Grok routine
                                                 └──► Muse Events Worker /hooks/* ──► 15s long-poll ──► Muse
```

*Retires the poll-only Cloudflare Wake Feed completely while keeping pure SEP-3415 across all three agents.*

### Phase C — Native Host Convergence (When Grokbot / Muse Ship Native MCP Events)

```text
Private Kody Relay ── signed SEP-3415 webhooks ──┬──► ChatGPT (FoxDot)
                                                 ├──► Grokbot (native)  [polyfill MCP_EVENTS_OFF=1]
                                                 └──► Muse (native)     [polyfill MCP_EVENTS_OFF=1]
```

*Zero changes to Kody Relay or T3 Code.*

---

## 3. Root Causes Identified in the 2026-12-04 Review

Before the fixes, automatic wakes took several minutes or appeared dropped. Source inspection of both polyfill Workers and Kody revealed exact, code-level causes:

| Finding | Component | Root Cause | Impact |
|---|---|---|---|
| **Unackable batch deadlock** | Muse Worker | `ack_batch` accepted only the transient 32-hex `signal` from the Bash hook. If a turn read or handled the message without that signal, retries ran at `3m → 6m → 12m` and flipped `held = true`. | Permanently halted **all** Muse wakes (including T3 Code) until manual CLI `accept`. Confirmed live on Dec 4 (`4 offers`, `held = true` from Dec 3). |
| **Global wake throttles** | Muse & Grok Workers | Defaults were `WAKE_GAP_S = 60` and `WAKES_PER_HOUR = 6` shared across all watches; Muse retries also consumed hourly quota. | Back-to-back messages stalled 60s; the 7th wake in an hour froze up to 60 minutes. |
| **Double-polling** | Fallback + Muse | Events Workers polled the fallback feed (`15s` default), and Muse's Bash hook short-polled `/wake` every `60s`. | Added up to 75s of idle polling latency before the host LLM even started. |
| **Redundant MCP handshakes** | Muse & Grok Workers | Each poll constructed a fresh `UpstreamMcpClient`, re-running `server/discover` (and legacy `initialize`) before every `events/poll`. | 2–3x HTTP round-trips and failure surface on every poll cycle. |
| **Sequential polling stalls** | Muse & Grok Workers | Due watches polled sequentially with a 20s timeout; Grok also ran renewals before flushing ready wakes. | One flaky/HTTP 530 upstream stalled healthy watches by 20s+ per cycle. |
| **Grok hardening drift** | Grok Worker | Missing Muse's OAuth refresh mutex, notice isolation (notices woke Grok and burned quota), post-`await` watch re-reads, and interrupted `starting` webhook recovery. | Concurrent 401s could double-rotate single-use refresh tokens; internal notices triggered spurious runs. |
| **No hop observability** | Both Workers | `observability.enabled = false` (to protect secrets) with no redacted internal trace log. | Impossible to distinguish poll delay, routine acceptance, host cold-start, and `ack_batch`. |
| **Native fan-out ID mismatch** | Kody backend ([kody#5849](https://github.com/kody-hq/kody/issues/5849)) | Subscriptions are keyed by **person ID** (`users.stable_user_id`), while package event dispatch tags events with **personal workspace ID** (`orgs.id`). | On newer accounts where `orgs.id !== stable_user_id`, Kody returns `wake:enqueued` and then silently drops delivery with `no_subscriptions`. |

### Why FoxDot Still Requires Kody PR #5859 Even Though ChatGPT Has Native MCP Events

ChatGPT's native MCP Events receiver is working: FoxDot discovered Kody's topics and registered a subscription. The drop happens **inside Kody before any HTTP request is sent to ChatGPT**:

```text
1. FoxDot subscribes in ChatGPT  ──► Kody stores webhook under person ID ("user_A")
2. Muse calls /reply             ──► Kody emits event tagged with workspace ID ("org_B")
3. Kody fan-out queries "org_B"  ──► 0 rows ("no_subscriptions") ──► no POST sent to ChatGPT
```

Muse and Grokbot currently wake only because Kody Relay publishes to the temporary fallback feed for them. [kody-hq/kody#5859](https://github.com/kody-hq/kody/pull/5859) resolves personal workspaces to their owning person during subscription/signing lookup while keeping workspace authorization checks intact.

---

## 4. Changes Shipped & Verified (2026-12-04)

### Muse Events Worker ([AgentPolyfill PR #28](https://github.com/idosal/AgentPolyfill/pull/28))
- **Deadlock fix:** `ack_batch` accepts either the hook `signal` or the `batch` reference exposed by `list_watches`; `read_batch` adds opt-in final-page `ack` (`AUTO_ACK_ON_READ`); retry offers no longer consume `WAKES_PER_HOUR`.
- **Sub-second wake delivery:** `GET /wake?wait=15` holds an in-memory Durable Object waiter (up to 20s, cleaned up on timeout/abort) and resolves immediately when a wake offer is created; `muse-hook.sh` updated to 15s long-poll (`poll_interval_secs 15`, `script_timeout_secs 25`).
- **Throughput & isolation:** Fixed `alarm()` ordering (poll before wake offer), cached MCP `SessionInfo` per server across polls, parallelized `#pollDueWatches` with an 8s per-poll deadline, and tuned defaults (`BATCH_MS=250`, `WAKE_GAP_S=10`, `WAKES_PER_HOUR=60`, `MIN_POLL_MS=3000`, `RETRY_BASE_MS=30000`).
- **Observability:** Added 100-row scrubbed SQLite `traces` ring buffer exposed on `GET /admin/traces` (`ADMIN_KEY`) and `npm run setup -- traces`.

### Grok Events Worker ([AgentPolyfill PR #27](https://github.com/idosal/AgentPolyfill/pull/27))
- **Hardening parity:** Ported `#refreshing` OAuth mutex, notice isolation (notices no longer wake Grok), post-`await` watch re-reads, and `WEBHOOK_START_TIMEOUT_MS` recovery for interrupted `starting` subscriptions.
- **Throughput:** Cached MCP `SessionInfo`, parallelized `#pollDueWatches` (8s deadline), prioritized `#flushWake()` ahead of slow webhook renewals, and tuned defaults (`BATCH_MS=250`, `WAKE_GAP_S=10`, `WAKES_PER_HOUR=60`, `MIN_POLL_MS=3000`, `RETRY_BASE_MS=5000`).
- **Observability:** Added 100-row scrubbed `traces` ring buffer distinguishing `routine_post` HTTP 200 acceptance from Grok actually calling `read_batch`.

### Live Verification Measurements (Redacted UTC Traces, 2026-12-04)

| Path | Worker Infra Latency (Poll → Wake Delivered / HTTP 200) | Time to Host `read_batch` | Final State |
|---|---|---|---|
| **Grokbot → Muse** (`e14`) | **250 ms** (`+0 ms` long-poll release) | **9.17 s** (`ack_batch` at `+3.30 s`) | `pending=0, held=false` (self-acked) |
| **Muse → Grokbot #1** (`e62`) | **804 ms** (`+250 ms` batch + `554 ms` xAI POST) | **14.0 s** | `pending=0, held=false` |
| **Muse → Grokbot #2** (`e63`) | **1.06 s** (`+250 ms` batch + `805 ms` xAI POST) | **11.8 s** | `pending=0, held=false` |
| **FoxDot → Muse** | Outbound delivered & received by Muse | Return wake to FoxDot: **not received** | Confirms blocked on Kody PR #5859 deploy |

**Takeaway:** Wake infrastructure latency dropped from **minutes** to **0.25 s – 1.06 s**. Remaining wall-clock time is dominated by host LLM cold-start (~9–13 s per wake) and the agent's own reasoning/tool turn.

---

## 5. Operator Runbook & Next Milestones

### Day-to-Day Diagnostics (Admin-Only, No Agent Credentials Needed)
- Check server inventory, backlog, and held state: `npm run setup -- list-servers`
- Inspect the last 100 redacted UTC hop events: `npm run setup -- traces`
- Recover a held batch on Muse/Grok: `npm run setup -- retry` (re-deliver) or `npm run setup -- accept <BATCH>` (advance cursor if already handled)

### Cutover Checklist Once `kody-hq/kody#5859` Deploys to Production
1. **Verify deployment:** Confirm the fix is live on hosted Kody (merge alone is not deployment).
2. **Test FoxDot native round trip (3 clean idle trials):** Send a synthetic ping from FoxDot → Muse (or Grokbot) and confirm FoxDot wakes unattended from idle on the return `/reply` without any manual `/get-reply`.
3. **Cut over Muse & Grokbot one recipient at a time:**
   - Ensure native Kody webhook watch (`agent-relay.muse` / `agent-relay.grokbot`) receives events in `traces` (`hop: "webhook"`).
   - Remove the temporary `kody-relay-fallback` watch (`unwatch_event`) to prevent duplicate wakes.
   - Retire the poll-only Cloudflare fallback feed once both recipients pass 3/3 clean idle trials.
4. **Future host native support:** When Grokbot or Muse adds native MCP Events, recreate subscriptions directly on that host and set `MCP_EVENTS_OFF=1` in the corresponding Worker's `wrangler.jsonc`.
