# ADR 008: Per-Streamer Viewer Sockets with Client Liveness

**Status: Accepted**
**Date: 2026-12-06**

## Context

Issue #154: chat in a background tab sometimes stopped updating, the messages from the gap
were missing, and only a page refresh brought it back. Reproducing it against a mock gateway
found two independent defects in the service worker's socket handling.

1. **One global socket for every tab.** The service worker held a single `wsConnection`.
   When a second tab (or an SPA navigation, or a pop-out) requested a different streamer, the
   worker closed the first streamer's socket, cleared its `?since=` watermark, and tagged all
   further frames with the new streamer. The first tab's relay dropped every frame as "for a
   different streamer", so it went silent with no error. Bringing it back to the front did
   nothing, and the keepalive alarm only checked that *a* socket was open. A refresh
   reconnected it without `?since=` (the watermark was gone), so the gap was never replayed,
   and the other tab went silent in turn.
2. **No client-side liveness check.** The extension relied on the gateway's protocol-level
   pings, which browsers answer without telling JS anything. A half-open connection (Wi-Fi
   blip, NAT timeout, sleep/wake) kept `readyState === OPEN` with `onclose` never firing. The
   alarm skipped it because it looked open, and `CONNECT_WEBSOCKET` from a refreshed page
   returned early with "Already connected". The gateway already answers an app-level `ping`
   with `pong`, and the web overlay's stream core already uses it; the extension did not.

A smaller defect sat next to them: when the alarm woke an evicted worker, both the startup
restore and the alarm handler called `connectWebSocket` before either had assigned the
socket, leaving an orphan socket that delivered every frame twice.

## Decision

1. **One socket per streamer, held by tabs.** The service worker keeps a map of
   streamer → socket state. `CONNECT_WEBSOCKET` makes the sending tab (`sender.tab.id`; a
   pop-out window is a tab too) a holder of that streamer. A tab holds at most one streamer;
   requesting another releases the previous one. Closing a tab (`chrome.tabs.onRemoved`)
   releases what it held. A streamer with no holders has its socket closed and its watermark
   dropped. The holder bookkeeping is pure (`src/lib/streamerHolders.ts`) and the holder map
   is persisted in `chrome.storage.session`, so a restarted worker reconnects every held
   streamer.
2. **Frames go only to the holders of their streamer.** Chat frames and connection states
   are sent to the tabs (or pop-out ports) holding that streamer, tagged with the streamer
   name. A tab never sees another streamer's connection state, so the tab-bar dot and the
   chat iframe reflect their own socket. `GET_CONNECTION_STATE` answers for the streamer the
   asking tab holds.
3. **Watermarks are per streamer and survive other tabs.** The `?since=` watermark is no
   longer cleared because some other streamer was requested, only when a streamer is released.
4. **App-level liveness, same numbers as the overlay.** Each socket sends `{"type":"ping"}`
   every 20 s and is declared dead after 40 s without any inbound frame
   (`src/lib/liveness.ts`, ported from `overlayStreamCore.ts`). A dead socket is replaced
   through the normal backoff path, so the reconnect carries `?since=` and the gateway
   replays the gap. The keepalive alarm and `CONNECT_WEBSOCKET` treat a stale socket as dead
   instead of trusting `readyState`. In Chrome the ping traffic also keeps the MV3 worker
   alive while a socket is held, which is what Chrome recommends for WebSockets in service
   workers.
5. **One connect at a time per streamer.** Concurrent connect requests for the same
   streamer share one in-flight attempt, and every entry point (startup restore, alarm,
   messages, tab removal) waits for the persisted state to be restored before acting.

## Consequences

- Watching several All-Chat streamers in different tabs now opens one gateway socket per
  streamer instead of making them fight over one.
- A tab that navigates to a non-All-Chat page keeps holding its last streamer until it
  closes or requests another one, so at most one idle socket per such tab stays open. This
  is a deliberate ceiling; the upgrade path is to release on navigation once there is a
  reliable signal for it.
- The worker stays alive while any streamer is held, because the pings count as activity.
  It idles out as soon as the last holder tab closes.
- `DISCONNECT_WEBSOCKET` was never sent by anything and is removed.
- Test builds pointed at a non-production gateway now add that origin to the manifest's
  `connect-src` (production output is unchanged), so the Playwright suite can drive the real
  socket against the mock gateway (`tests/test-ws-resilience.spec.ts`). That spec covers
  the second-tab case, a half-open socket, and a worker evicted over CDP
  (`ServiceWorker.stopAllWorkers`) and woken by the alarm. Natural idle eviction is not
  covered: Playwright's attached debugger keeps the worker alive on its own.
