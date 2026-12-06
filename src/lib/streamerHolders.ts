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
 * Which tabs hold which streamer's viewer socket (ADR 008).
 *
 * The service worker keeps one socket per streamer, opened while at least one
 * tab (a platform tab or a pop-out window) wants it. A tab holds at most one
 * streamer: requesting another releases the previous one. A streamer left with
 * no holders is "released" and its socket is closed.
 *
 * Pure functions over a plain record, so the map can be persisted to
 * chrome.storage.session as-is and the decisions tested without a browser.
 */

/** streamer username -> ids of the tabs holding its socket. */
export type StreamerHolders = Record<string, number[]>;

export interface HolderChange {
  holders: StreamerHolders;
  /** Streamers that no tab holds any more; their sockets should close. */
  released: string[];
}

/** Drop `tabId` from every streamer, e.g. because the tab closed. */
export function releaseTab(holders: StreamerHolders, tabId: number): HolderChange {
  const next: StreamerHolders = {};
  const released: string[] = [];
  for (const [streamer, tabs] of Object.entries(holders)) {
    const rest = tabs.filter((t) => t !== tabId);
    if (rest.length > 0) next[streamer] = rest;
    else released.push(streamer);
  }
  return { holders: next, released };
}

/** `tabId` now wants `streamer`, replacing whatever it held before. */
export function holdStreamer(holders: StreamerHolders, tabId: number, streamer: string): HolderChange {
  const { holders: next, released } = releaseTab(holders, tabId);
  next[streamer] = [...(next[streamer] ?? []), tabId];
  return { holders: next, released: released.filter((s) => s !== streamer) };
}

/** The streamer `tabId` holds, or null. */
export function streamerForTab(holders: StreamerHolders, tabId: number): string | null {
  return Object.keys(holders).find((s) => holders[s].includes(tabId)) ?? null;
}
