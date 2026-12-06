/**
 * This file is part of All-Chat Extension.
 * Copyright (C) 2026 caesarakalaeii
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Viewer socket liveness, ported from the web overlay's stream core
 * (all-chat: frontend/src/core/overlayStreamCore.ts) so both clients detect a
 * dead connection identically.
 *
 * Browsers never surface the WebSocket's protocol-level ping/pong to JS, so a
 * half-open connection (Wi-Fi blip, NAT/proxy idle timeout, sleep/wake) leaves
 * `readyState === OPEN` with `onclose` never firing: messages silently stop.
 * The client therefore sends its own app-level `ping` (the gateway answers with
 * `pong`) and treats prolonged inbound silence as a dead socket.
 *
 * In an MV3 service worker the ping has a second job: WebSocket traffic resets
 * the worker's idle timer (Chrome 116+), so the worker is not evicted while a
 * socket is held.
 */

/** How often the client sends an app-level `ping` liveness probe. */
export const HEARTBEAT_INTERVAL_MS = 20000;

/**
 * How long the client tolerates total inbound silence before declaring the
 * socket dead. Exceeds HEARTBEAT_INTERVAL_MS (one missed probe doesn't trip it)
 * and stays under the gateway's 60s PongWait, so the client, not the server,
 * drives recovery and the `?since=` replay.
 */
export const LIVENESS_TIMEOUT_MS = 40000;

/** How often the watchdog re-evaluates staleness (bounds detection latency). */
export const WATCHDOG_INTERVAL_MS = 5000;

/**
 * True when the connection has gone silent for longer than `timeoutMs`. A
 * non-positive `lastActivityMs` means no activity was recorded yet, which is
 * never stale.
 */
export function isConnectionStale(
  lastActivityMs: number,
  nowMs: number,
  timeoutMs: number = LIVENESS_TIMEOUT_MS
): boolean {
  if (lastActivityMs <= 0) return false;
  return nowMs - lastActivityMs > timeoutMs;
}
