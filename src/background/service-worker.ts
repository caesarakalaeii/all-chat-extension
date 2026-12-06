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
 * Service Worker (Background Script)
 *
 * Handles:
 * - API proxy for content scripts (bypass CORS)
 * - Viewer WebSocket management (one socket per streamer, docs/adr/008)
 * - Token storage and validation
 * - Message relay to content scripts
 */

import {
  ExtensionMessage,
  ExtensionResponse,
  StreamerInfo,
  ViewerInfo,
} from '../lib/types/extension';
import { POPOUT_PORT_NAME } from '../lib/types/popout';
import {
  getApiGatewayUrl,
  getViewerToken,
  getSyncStorage,
  setLocalStorage,
  setSyncStorage,
  clearViewerAuth,
  markIntentionalLogout,
  clearLogoutIntent,
  setNameGradient,
  DEFAULT_SETTINGS,
} from '../lib/storage';
import { computeBackoffDelay } from '../lib/backoff';
import { isConfirmedNotPublic } from '../lib/closeDecision';
import {
  HEARTBEAT_INTERVAL_MS,
  LIVENESS_TIMEOUT_MS,
  WATCHDOG_INTERVAL_MS,
  isConnectionStale,
} from '../lib/liveness';
import { StreamerHolders, holdStreamer, releaseTab, streamerForTab } from '../lib/streamerHolders';
import {
  advancesWatermark,
  buildViewerSocketUrl,
  coerceWatermark,
  extractMessageTimestamp,
  lastSeenKey,
  nextWatermark,
} from '../lib/lastSeen';

// Registry of connected pop-out window ports
const popoutPorts: Set<chrome.runtime.Port> = new Set();

// --- Viewer sockets: one per streamer, held by tabs (docs/adr/008) ---

type ConnectionState = 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'failed';

interface StreamerSocket {
  socket: WebSocket | null;
  state: ConnectionState;
  /**
   * Reconnect attempt counter driving the exponential backoff. There is no
   * maximum: like the web overlay, the extension retries indefinitely so a
   * long redeployment never leaves the socket dead.
   */
  attempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  watchdogTimer: ReturnType<typeof setInterval> | null;
  /**
   * In-memory mirror of the persisted `ws_last_seen` watermark, so the hot
   * message path does not await storage on every frame (see ../lib/lastSeen).
   */
  lastSeenMs: number;
  /** When the socket was created or last received anything (../lib/liveness). */
  lastActivityMs: number;
}

const sockets = new Map<string, StreamerSocket>();
// Which tabs hold which streamer's socket (../lib/streamerHolders).
let holders: StreamerHolders = {};
// One connect at a time per streamer: concurrent requests share the attempt.
const connectsInFlight = new Map<string, Promise<void>>();
// viewer_public per streamer from the most recent GET_STREAMER_INFO fetch.
// Consumed by the socket close handler; full contract in lib/closeDecision.
const viewerPublicByStreamer = new Map<string, boolean | null>();

// Alarm name used to wake the service worker periodically so it can detect
// and recover from WebSocket drops caused by MV3 service worker termination.
// chrome.alarms is the only reliable wake-up mechanism in MV3 (setInterval
// does not survive the worker being evicted).
const KEEPALIVE_ALARM = 'allchat-ws-keepalive';

// chrome.storage.session keys. Session storage (not local) so they are cleared
// when the browser closes. The holder map lets a restarted worker reconnect
// every held streamer. The attempt counters let it resume the existing backoff:
// without them a worker evicted mid-outage restarts at attempt 0 on wake, and
// every evicted worker hammers the server in lockstep on recovery.
const SESSION_HOLDERS_KEY = 'ws_holders';
const SESSION_ATTEMPTS_KEY = 'ws_reconnect_attempts_by_streamer';

/** Tabs are the holders; a pop-out window is a tab too. */
function holderId(tab: chrome.tabs.Tab | undefined): number {
  // ponytail: a sender without a tab (not seen in practice) shares bucket -1
  // and is never released by tab removal.
  return tab?.id ?? -1;
}

function socketEntry(streamer: string): StreamerSocket {
  let entry = sockets.get(streamer);
  if (!entry) {
    entry = {
      socket: null,
      state: 'disconnected',
      attempts: 0,
      reconnectTimer: null,
      heartbeatTimer: null,
      watchdogTimer: null,
      lastSeenMs: 0,
      lastActivityMs: 0,
    };
    sockets.set(streamer, entry);
  }
  return entry;
}

/** Persist the holder map and keep the keepalive alarm running while anything is held. */
function persistHolders(): void {
  chrome.storage.session.set({ [SESSION_HOLDERS_KEY]: holders }).catch(() => {});
  if (Object.keys(holders).length > 0) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.9 });
  } else {
    chrome.alarms.clear(KEEPALIVE_ALARM);
  }
}

/** Mirror the in-memory reconnect counters to session storage (best-effort). */
function persistAttempts(): void {
  const attempts = Object.fromEntries([...sockets].map(([streamer, entry]) => [streamer, entry.attempts]));
  chrome.storage.session.set({ [SESSION_ATTEMPTS_KEY]: attempts }).catch(() => {});
}

/**
 * Read the persisted watermark for a streamer. Returns 0 when there is none,
 * which is the first-ever-connect case: no `?since=` is sent, preserving the
 * gateway's deliberate "no history flood for a first-time viewer" policy.
 */
async function loadLastSeen(streamerUsername: string): Promise<number> {
  try {
    const key = lastSeenKey(streamerUsername);
    const stored = await chrome.storage.local.get(key);
    return coerceWatermark(stored[key]);
  } catch {
    // Storage unavailable: fall back to no watermark. Losing the replay is bad;
    // failing to connect at all is worse.
    return 0;
  }
}

/** Advance the watermark if this message is newer, and persist it. */
function advanceLastSeen(streamerUsername: string, entry: StreamerSocket, timestampMs: number): void {
  const next = nextWatermark(entry.lastSeenMs, timestampMs);
  if (next === entry.lastSeenMs) return;
  entry.lastSeenMs = next;
  chrome.storage.local.set({ [lastSeenKey(streamerUsername)]: next }).catch(() => {});
}

/**
 * Locate the content-script-owning tab for a pop-out native-send request.
 *
 * We prefer a tab whose URL references the same video_id (for YouTube,
 * that's the /watch?v= or /live/ path segment). On the other platforms
 * the tab URL contains the streamer login instead. Returns the most
 * recently focused matching tab so users with multiple streams open get
 * the one they're actively watching.
 */
async function findNativeSendTab(
  platform: 'youtube' | 'twitch' | 'kick' | 'tiktok',
  videoId: string | undefined,
  streamer: string,
): Promise<number | null> {
  const urlPatterns: Record<typeof platform, string[]> = {
    youtube: ['*://www.youtube.com/watch*', '*://www.youtube.com/live/*'],
    twitch: ['*://www.twitch.tv/*'],
    kick: ['*://kick.com/*'],
    tiktok: [],
  };
  const patterns = urlPatterns[platform];
  if (patterns.length === 0) return null;

  const tabs = await chrome.tabs.query({ url: patterns });
  if (tabs.length === 0) return null;

  // For YouTube, match by videoId first — multiple streams may be open.
  if (platform === 'youtube' && videoId) {
    const match = tabs.find(
      t => t.url?.includes(`v=${videoId}`) || t.url?.includes(`/live/${videoId}`),
    );
    if (match?.id != null) return match.id;
  }

  // Otherwise match by streamer handle in the URL path.
  const streamerLower = streamer.toLowerCase();
  const byStreamer = tabs.find(t => t.url?.toLowerCase().includes(`/${streamerLower}`));
  if (byStreamer?.id != null) return byStreamer.id;

  // Fall back to the most-recently-focused tab of the platform.
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return tabs[0]?.id ?? null;
}

// Handle pop-out window port connections
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== POPOUT_PORT_NAME) return;

  console.log('[AllChat] Pop-out window connected via port');
  popoutPorts.add(port);

  port.onDisconnect.addListener(() => {
    console.log('[AllChat] Pop-out window disconnected');
    popoutPorts.delete(port);

    // Firefox authoritative close signal: the content script's Window reference
    // from `window.open()` is a dead cross-compartment wrapper, so it can't
    // detect the close via polling. The port disconnect is the only reliable
    // lifecycle event when the pop-out goes away (self-close, user X, navigate).
    // Broadcast POPOUT_CLOSED to all platform tabs so the in-page iframes
    // restore their normal view. Tabs with no active pop-out ignore the message
    // (their iframes aren't in the "popped out" banner state).
    chrome.tabs.query({
      url: ['https://www.twitch.tv/*', 'https://www.youtube.com/*', 'https://kick.com/*', 'https://studio.youtube.com/*'],
    }, (tabs) => {
      tabs.forEach((tab) => {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, { type: 'POPOUT_CLOSED_REMOTE' }).catch(() => { /* tab not listening */ });
        }
      });
    });
  });
});

// Restore the holder map if the service worker was restarted while sockets
// were held (e.g. MV3 idle eviction). Every entry point that touches the map
// awaits this first, so a wake-up event can never act on an empty map.
const restored: Promise<void> = (async () => {
  try {
    const result = await chrome.storage.session.get([SESSION_HOLDERS_KEY, SESSION_ATTEMPTS_KEY]);
    holders = (result[SESSION_HOLDERS_KEY] as StreamerHolders | undefined) ?? {};
    const attempts = (result[SESSION_ATTEMPTS_KEY] as Record<string, number> | undefined) ?? {};
    // Resume each streamer's existing backoff rather than restarting at attempt 0.
    for (const streamer of Object.keys(holders)) {
      socketEntry(streamer).attempts = attempts[streamer] ?? 0;
    }
  } catch {
    holders = {};
  }
})();

restored.then(() => {
  const held = Object.keys(holders);
  if (held.length === 0) return;
  console.log('[AllChat] Service worker restarted — restoring sockets for:', held);
  held.forEach((streamer) => connectWebSocket(streamer));
});

// Wake up every ~1 minute and reconnect any held streamer whose socket dropped
// (or went silent) while the worker was suspended.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  await restored;
  for (const streamer of Object.keys(holders)) {
    if (!isSocketLive(streamer)) {
      console.log('[AllChat] Keepalive alarm: reconnecting WebSocket for:', streamer);
      connectWebSocket(streamer);
    }
  }
});

// A closed tab (or pop-out window) stops holding its streamer.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restored;
  if (streamerForTab(holders, tabId) === null) return;
  const change = releaseTab(holders, tabId);
  holders = change.holders;
  change.released.forEach(dropStreamer);
  persistHolders();
});

/**
 * Extension installation handler
 */
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('[AllChat] Extension installed');
    setSyncStorage(DEFAULT_SETTINGS);
  } else if (details.reason === 'update') {
    console.log('[AllChat] Extension updated to', chrome.runtime.getManifest().version);
    setSyncStorage({ apiGatewayUrl: DEFAULT_SETTINGS.apiGatewayUrl });
    // Trigger migration for existing users by reading storage (migration runs in getSyncStorage)
    getSyncStorage();
  }
  // Always reset API URL on install/update to clear stale localhost values
  setSyncStorage({ apiGatewayUrl: DEFAULT_SETTINGS.apiGatewayUrl });
});

/**
 * Message handler - listens for messages from content scripts
 */
chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case 'GET_STREAMER_INFO': {
          const info = await fetchStreamerInfo(message.username);
          viewerPublicByStreamer.set(info.username, info.viewer_public ?? null);
          sendResponse({ success: true, data: info });
          break;
        }

        case 'CONNECT_WEBSOCKET': {
          await restored;
          const streamer = message.streamerUsername;
          const change = holdStreamer(holders, holderId(sender.tab), streamer);
          holders = change.holders;
          change.released.forEach(dropStreamer);
          persistHolders();
          if (isSocketLive(streamer)) {
            // Re-send the current state so a fresh tab bar / iframe (page
            // reload, SPA navigation) picks it up.
            console.log('[AllChat] Already connected to streamer:', streamer);
            broadcastConnectionState(streamer, socketEntry(streamer).state);
          } else {
            await connectWebSocket(streamer);
          }
          sendResponse({ success: true });
          break;
        }

        case 'SEND_CHAT_MESSAGE':
          await sendChatMessage(message.streamerUsername, message.message);
          sendResponse({ success: true });
          break;

        case 'SEND_NATIVE_CHAT': {
          // Pop-out path: the pop-out window has no parent tab to
          // postMessage to, so it asks us to route the send through the
          // content script on the original YouTube tab. Using the
          // content script keeps the InnerTube call inside a document
          // that owns YouTube's cookies (SAPISID for the auth hash).
          try {
            const tabId = await findNativeSendTab(message.platform, message.videoId, message.streamer);
            if (tabId == null) {
              sendResponse({
                success: false,
                error: 'Open the stream in a YouTube tab to send native-style messages from the pop-out',
              });
              break;
            }
            const result = await chrome.tabs.sendMessage(tabId, {
              type: 'SEND_NATIVE_CHAT',
              message: message.message,
            });
            sendResponse(result ?? { success: false, error: 'No response from content script' });
          } catch (err: unknown) {
            sendResponse({
              success: false,
              error: err instanceof Error ? err.message : 'Failed to route pop-out send',
            });
          }
          break;
        }

        case 'DO_LOGIN': {
          const loginUrl = await initiateAuthUrl(message.platform, message.streamerUsername);
          sendResponse({ success: true, data: { loginUrl } });
          break;
        }

        case 'OPEN_AUTH_TAB': {
          await openAuthTab(message.platform, message.streamerUsername);
          sendResponse({ success: true });
          break;
        }

        case 'SAVE_NAME_COLOR':
          await saveNameColor(message.color);
          sendResponse({ success: true });
          break;

        case 'SAVE_NAME_GRADIENT': {
          const gradientMsg = message as { type: 'SAVE_NAME_GRADIENT'; gradient: string | null };
          await setNameGradient(gradientMsg.gradient);
          // Clear name_color when gradient is saved (mutual exclusion)
          if (gradientMsg.gradient !== null) {
            await setLocalStorage({ viewer_name_color: undefined });
          }
          sendResponse({ success: true });
          break;
        }

        case 'GET_AUTH_STATUS':
          const token = await getViewerToken();
          const viewerInfo = token ? await fetchViewerMe(token) : null;
          sendResponse({ success: true, data: { authenticated: !!token, viewerInfo } });
          break;

        case 'GET_COSMETICS': {
          const cosToken = await getViewerToken();
          if (!cosToken) {
            sendResponse({ success: true, data: null });
            break;
          }
          const apiUrl = await getApiGatewayUrl();
          const cosResp = await fetch(`${apiUrl}/api/v1/auth/viewer/cosmetics`, {
            headers: { Authorization: `Bearer ${cosToken}` },
          });
          if (cosResp.ok) {
            const cosmetics = await cosResp.json();
            // Sync to local storage so it's available offline
            if (cosmetics.name_gradient) {
              await setLocalStorage({ viewer_name_gradient: JSON.stringify(cosmetics.name_gradient) });
            }
            if (cosmetics.name_color) {
              await setLocalStorage({ viewer_name_color: cosmetics.name_color });
            }
            sendResponse({ success: true, data: cosmetics });
          } else {
            sendResponse({ success: true, data: null });
          }
          break;
        }

        case 'LOGOUT':
          // Deliberate logout: mark intent before clearing so the overlay's storage.onChanged
          // recovery flips to logged-out silently rather than toasting "Session expired" (item 2).
          await markIntentionalLogout();
          await clearViewerAuth();
          sendResponse({ success: true });
          break;

        case 'STORE_VIEWER_TOKEN':
          await storeViewerToken(message.token);
          sendResponse({ success: true });
          break;

        case 'SET_CURRENT_PLATFORM':
          await chrome.storage.session.set({ current_platform: message.platform });
          // Update toolbar icon based on platform's enabled state (per D-07)
          {
            const settings = await getSyncStorage();
            const platform = message.platform as keyof typeof settings.platformEnabled;
            const enabled = settings.platformEnabled[platform] ?? true;
            const iconPath = enabled
              ? { 16: 'assets/icon-16.png', 32: 'assets/icon-32.png' }
              : { 16: 'assets/icon-16-gray.png', 32: 'assets/icon-32-gray.png' };
            if (sender.tab?.id) {
              chrome.action.setIcon({ tabId: sender.tab.id, path: iconPath });
            }
          }
          sendResponse({ success: true });
          break;

        case 'GET_CONNECTION_STATE': {
          // Answer for the streamer the asking tab holds.
          await restored;
          const streamer = streamerForTab(holders, holderId(sender.tab));
          const entry = streamer ? sockets.get(streamer) : undefined;
          sendResponse({
            success: true,
            data: {
              state: entry?.state ?? 'disconnected',
              attempts: entry?.attempts ?? 0,
            },
          });
          break;
        }

        case 'CLOSE_POPOUT_WINDOWS':
          // Firefox fallback: content scripts can't reliably call `popoutWindow.close()`
          // on an extension-page popup. Tell every connected pop-out to self-close.
          broadcastToPorts({ type: 'POPOUT_SELF_CLOSE' });
          sendResponse({ success: true });
          break;

        // --- Engagement (polls / predictions / points, PR #524 / backend ADR-0031;
        //     extension-side architecture: docs/adr/007) ---
        // The SW is the API proxy: it resolves the base URL, attaches the viewer JWT,
        // and calls the streamer-keyed endpoints, so the overlay id never reaches a
        // page context and background fetches (no Origin) pass the gateway OriginCheck.
        case 'ENGAGEMENT_ACTIVE': {
          // Public aggregate — no token needed. A 404 (no public overlay / went private) is
          // a DEFINITIVE "no round" → data:null so the panel clears; a 5xx/transport error
          // is transient → success:false so the client keeps the last render.
          const res = await engagementFetch(message.streamerUsername, '/active', { method: 'GET', auth: false });
          if (res.ok) {
            sendResponse({ success: true, data: res.data });
          } else if (res.status >= 400 && res.status < 500 && res.status !== 401) {
            // Any 4xx except 401 is a DEFINITIVE answer, not a transient blip: 404 = overlay
            // went private / no public round, 400 = bad request. Map to data:null so the panel
            // clears. Only 5xx / transport errors stay transient (success:false → the client
            // keeps the last render). 401 is excluded defensively — /active is unauthenticated,
            // so a 401 signals a gateway misconfig, not "no round" (item 4).
            sendResponse({ success: true, data: null });
          } else {
            sendResponse({ success: false, error: readErrorMessage(res.data) || 'ACTIVE_FAILED' });
          }
          break;
        }

        case 'ENGAGEMENT_ME': {
          // Per-viewer snapshot (balance + this viewer's vote/wager). Logged-out is a
          // normal state, not an error: return null so the panel shows aggregates only.
          const token = await getViewerToken();
          if (!token) {
            sendResponse({ success: true, data: null });
            break;
          }
          const res = await engagementFetch(message.streamerUsername, '/me', { method: 'GET', auth: true });
          // A server 401 on a token still valid *locally* means it was revoked/rotated (key
          // rotation, ban) — drop it so the overlay's storage.onChanged recovery re-prompts
          // login instead of leaving a stale authed UI whose every vote/wager 401s. Keep
          // data:null (preserve) for 5xx/transport, mirroring the ACTIVE handler's split (item 8).
          if (res.status === 401) {
            await clearViewerAuth();
          }
          sendResponse(res.ok
            ? { success: true, data: res.data }
            : { success: true, data: null });
          break;
        }

        case 'ENGAGEMENT_VOTE': {
          const res = await engagementFetch(message.streamerUsername, '/vote', {
            method: 'POST',
            auth: true,
            body: { poll_id: message.pollId, option_idx: message.optionIdx },
          });
          sendResponse(res.ok
            ? { success: true, data: res.data }
            : { success: false, error: readErrorMessage(res.data) || 'VOTE_FAILED', data: res.data });
          break;
        }

        case 'ENGAGEMENT_WAGER': {
          const res = await engagementFetch(message.streamerUsername, '/wager', {
            method: 'POST',
            auth: true,
            body: { prediction_id: message.predictionId, outcome_idx: message.outcomeIdx, amount: message.amount },
          });
          // Carry the machine-readable `reason` (insufficient, already_wagered, …) through
          // on `data` so the panel can render actionable copy.
          sendResponse(res.ok
            ? { success: true, data: res.data }
            : { success: false, error: readErrorMessage(res.data) || 'WAGER_FAILED', data: res.data });
          break;
        }

        case 'ENGAGEMENT_HEARTBEAT': {
          const res = await engagementFetch(message.streamerUsername, '/heartbeat', { method: 'POST', auth: true, body: {} });
          sendResponse(res.ok
            ? { success: true, data: res.data }
            : { success: false, error: readErrorMessage(res.data) || 'HEARTBEAT_FAILED' });
          break;
        }

        default:
          sendResponse({ success: false, error: 'Unknown message type' });
      }
    } catch (error: any) {
      console.error('[AllChat] Service worker error:', error);
      sendResponse({ success: false, error: error.message });
    }
  })();

  return true; // Keep channel open for async response
});

/**
 * Fetch streamer info from API
 */
async function fetchStreamerInfo(username: string): Promise<StreamerInfo> {
  const apiUrl = await getApiGatewayUrl();
  const fetchUrl = `${apiUrl}/api/v1/auth/streamers/${encodeURIComponent(username)}`;
  console.log('[AllChat SW] Fetching streamer info from:', fetchUrl);

  const response = await fetch(fetchUrl);

  if (response.status === 404) {
    throw new Error('STREAMER_NOT_FOUND');
  }

  if (!response.ok) {
    throw new Error('FETCH_FAILED');
  }

  return response.json();
}

/**
 * True when the streamer has a socket that is open (or still opening) and has
 * not gone silent. `readyState` alone is not enough: a half-open socket stays
 * OPEN forever (../lib/liveness).
 */
function isSocketLive(streamer: string): boolean {
  const entry = sockets.get(streamer);
  const socket = entry?.socket;
  if (!entry || !socket) return false;
  const opening = socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING;
  return opening && !isConnectionStale(entry.lastActivityMs, Date.now());
}

/**
 * Stop the entry's timers (including a pending reconnect), detach its socket
 * and close it. The socket's close event is then ignored.
 */
function retireSocket(entry: StreamerSocket): void {
  if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
  if (entry.watchdogTimer) clearInterval(entry.watchdogTimer);
  if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
  entry.heartbeatTimer = null;
  entry.watchdogTimer = null;
  entry.reconnectTimer = null;
  const socket = entry.socket;
  entry.socket = null;
  socket?.close();
}

/**
 * Forget a streamer nobody holds any more: close its socket, stop reconnecting
 * and drop its watermark, so a later visit starts as a first-time viewer.
 */
function dropStreamer(streamer: string): void {
  const entry = sockets.get(streamer);
  if (entry) {
    retireSocket(entry);
    sockets.delete(streamer);
    persistAttempts();
  }
  if (holders[streamer]) {
    const { [streamer]: _dropped, ...rest } = holders;
    holders = rest;
    persistHolders();
  }
  chrome.storage.local.remove(lastSeenKey(streamer)).catch(() => {});
}

/**
 * Connect the streamer's viewer socket. Concurrent calls for the same streamer
 * (startup restore and the alarm firing on the same wake-up, a reload racing
 * the watchdog) share one attempt instead of each opening a socket.
 */
function connectWebSocket(streamer: string): Promise<void> {
  const inFlight = connectsInFlight.get(streamer);
  if (inFlight) return inFlight;
  const attempt = openSocket(streamer).finally(() => connectsInFlight.delete(streamer));
  connectsInFlight.set(streamer, attempt);
  return attempt;
}

/**
 * Open a viewer socket for one streamer, replacing any previous one.
 * Uses /ws/chat/{streamer}, which does NOT trigger YouTube polling and does
 * not expose the secret overlay ID.
 */
async function openSocket(streamer: string): Promise<void> {
  const entry = socketEntry(streamer);
  retireSocket(entry);

  const apiUrl = await getApiGatewayUrl();

  // Recover the gap. The viewer endpoint requires an explicit ?since= to replay
  // anything at all: a missing value means "send nothing", so a first-time
  // viewer is not dropped into five minutes of chat they never saw. A
  // watermark of 0 means we never saw a message from this streamer, so no
  // ?since= goes out and that policy is inherited deliberately.
  entry.lastSeenMs = await loadLastSeen(streamer);

  // Released while we awaited storage: nobody wants this socket any more.
  if (!holders[streamer] || sockets.get(streamer) !== entry) return;

  // Auth is sent as the first WebSocket message instead of a URL parameter.
  const url = buildViewerSocketUrl(apiUrl.replace(/^http/, 'ws'), streamer, entry.lastSeenMs);
  console.log('[AllChat] Connecting to viewer WebSocket:', url);
  broadcastConnectionState(streamer, entry.attempts > 0 ? 'reconnecting' : 'connecting');

  const socket = new WebSocket(url);
  // The close handler classifies against the attempt count THIS socket was
  // created with (lib/closeDecision).
  const socketAttempts = entry.attempts;
  entry.socket = socket;
  // Counting from creation means a handshake that hangs goes stale too.
  entry.lastActivityMs = Date.now();
  entry.heartbeatTimer = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
  }, HEARTBEAT_INTERVAL_MS);
  entry.watchdogTimer = setInterval(() => {
    if (!isConnectionStale(entry.lastActivityMs, Date.now())) return;
    console.warn(`[AllChat] No traffic from ${streamer} for ${LIVENESS_TIMEOUT_MS}ms; replacing the socket`);
    retireSocket(entry);
    scheduleReconnect(streamer, entry);
  }, WATCHDOG_INTERVAL_MS);

  socket.onopen = async () => {
    if (entry.socket !== socket) return;
    console.log('[AllChat] WebSocket connected successfully!', streamer);
    entry.attempts = 0;
    persistAttempts();

    const token = await getViewerToken();
    if (token && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'auth', data: { token } }));
    }

    chrome.action.setBadgeBackgroundColor({ color: '#00ff00' });
    chrome.action.setBadgeText({ text: '✓' });
    chrome.action.setTitle({ title: 'AllChat' });
    broadcastConnectionState(streamer, 'connected');
  };

  socket.onmessage = (event) => {
    // A retired socket's late frames would duplicate what its replacement delivers.
    if (entry.socket !== socket) return;
    entry.lastActivityMs = Date.now();
    try {
      const message = JSON.parse(event.data);
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        console.warn('[AllChat] Ignoring WebSocket message with invalid structure');
        return;
      }

      // Advance the `ws_last_seen` watermark on anything carrying a message
      // timestamp, so the next reconnect asks for the gap starting here.
      // Replayed frames count too: they are messages we have now seen.
      if (advancesWatermark(message.type)) {
        advanceLastSeen(streamer, entry, extractMessageTimestamp(message));
      }

      handleWebSocketMessage(streamer, message);
    } catch (error) {
      console.error('[AllChat] Failed to parse WebSocket message:', error);
    }
  };

  socket.onerror = (error) => {
    console.error('[AllChat] WebSocket error:', error, 'URL:', url, 'readyState:', socket.readyState);
    if (entry.socket !== socket) return;
    chrome.action.setBadgeBackgroundColor({ color: '#ff0000' });
    chrome.action.setBadgeText({ text: '✗' });
  };

  socket.onclose = (event) => {
    console.log('[AllChat] WebSocket closed - Code:', event.code, 'Reason:', event.reason, 'Clean:', event.wasClean);
    // Retired or superseded: its replacement owns the timers, badge and state.
    if (entry.socket !== socket) return;
    retireSocket(entry);
    chrome.action.setBadgeBackgroundColor({ color: '#888888' });
    chrome.action.setBadgeText({ text: '' });

    if (isConfirmedNotPublic({
      code: event.code,
      attempts: socketAttempts,
      viewerPublic: viewerPublicByStreamer.get(streamer) ?? null,
      viewerPublicStreamer: viewerPublicByStreamer.has(streamer) ? streamer : null,
      streamer,
    })) {
      console.error('[AllChat] Streamer fetched as not public for viewers; giving up on first-attempt 1006');
      chrome.action.setBadgeBackgroundColor({ color: '#ff9900' });
      chrome.action.setBadgeText({ text: '!' });
      broadcastConnectionState(streamer, 'failed', {
        error: 'OVERLAY_NOT_PUBLIC',
        message: `${streamer} has not enabled "Public for Viewers" on their overlay. They need to enable this setting at allch.at`,
      });
      // Settle: neither the alarm nor a worker restart may silently resume a
      // streamer we just told the user is not public. The Retry button reloads
      // the page, which re-runs the full fetch -> connect flow.
      dropStreamer(streamer);
      return;
    }

    scheduleReconnect(streamer, entry);
  };
}

/**
 * Retry with exponential backoff and jitter. No attempt cap (matches the web
 * overlay), so a long redeploy never leaves the socket permanently dead.
 */
function scheduleReconnect(streamer: string, entry: StreamerSocket): void {
  entry.attempts++;
  persistAttempts();
  const delay = computeBackoffDelay(entry.attempts);
  console.log(`[AllChat] Reconnecting ${streamer} in ${Math.round(delay)}ms (attempt ${entry.attempts})`);

  // Reconnecting badge (orange) + tooltip: a visible signal that the socket is
  // down and retrying, rather than the ambiguous cleared badge.
  chrome.action.setBadgeBackgroundColor({ color: '#ff9900' });
  chrome.action.setBadgeText({ text: '↻' });
  chrome.action.setTitle({ title: 'AllChat — reconnecting…' });
  broadcastConnectionState(streamer, 'reconnecting', { reconnectIn: delay });

  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = null;
    if (sockets.get(streamer) === entry) connectWebSocket(streamer);
  }, delay);
}

/**
 * Broadcast a message to all connected pop-out window ports.
 */
function broadcastToPorts(message: Record<string, unknown>): void {
  popoutPorts.forEach((port) => postToPort(port, message));
}

function postToPort(port: chrome.runtime.Port, message: Record<string, unknown>): void {
  try {
    port.postMessage(message);
  } catch (err) {
    console.warn('[AllChat] Failed to send to pop-out port, removing:', err);
    popoutPorts.delete(port);
  }
}

/**
 * Deliver a message to the tabs holding `streamer`: a pop-out window over its
 * port, a platform tab through its content script (which relays to its iframe).
 * Other tabs never see it, so their chat and tab-bar dot reflect only their own
 * streamer's socket.
 */
function sendToHolders(streamer: string, message: Record<string, unknown>): void {
  for (const tabId of holders[streamer] ?? []) {
    const port = [...popoutPorts].find((p) => holderId(p.sender?.tab) === tabId);
    if (port) {
      postToPort(port, message);
      continue;
    }
    chrome.tabs.sendMessage(tabId, message).catch((err) => {
      console.warn(`[AllChat] Failed to send ${message.type} to tab ${tabId}:`, err.message);
    });
  }
}

/** Record and deliver a streamer's connection state to the tabs holding it. */
function broadcastConnectionState(streamer: string, state: ConnectionState, details?: Record<string, unknown>): void {
  const entry = sockets.get(streamer);
  if (entry) entry.state = state;
  console.log('[AllChat] Connection state:', streamer, state);
  sendToHolders(streamer, {
    type: 'CONNECTION_STATE',
    data: { state, attempts: entry?.attempts ?? 0, ...details },
    streamer,
  });
}

/** Deliver a WebSocket frame to the tabs holding its streamer. */
function handleWebSocketMessage(streamer: string, message: { type: string }): void {
  console.log('[AllChat] WebSocket message:', streamer, message.type);
  sendToHolders(streamer, { type: 'WS_MESSAGE', data: message, streamer });
}

/**
 * Get the OAuth login URL for the given platform without modifying the redirect_uri.
 * The content script opens a popup to this URL and the allch.at callback posts the token back.
 */
async function initiateAuthUrl(platform: string, streamerUsername?: string): Promise<string> {
  const apiUrl = await getApiGatewayUrl();
  const platformEndpoints: Record<string, string> = {
    twitch: '/api/v1/auth/viewer/twitch/login',
    youtube: '/api/v1/auth/viewer/youtube/login',
    kick: '/api/v1/auth/viewer/kick/login',
  };
  const endpoint = platformEndpoints[platform];
  if (!endpoint) throw new Error('Unsupported platform');
  const url = new URL(`${apiUrl}${endpoint}`);
  if (streamerUsername) url.searchParams.set('streamer', streamerUsername);
  const response = await fetch(url.toString());
  const data = await response.json();
  return data.auth_url;
}

/**
 * Save viewer name color locally and persist to backend
 */
async function saveNameColor(color: string | null): Promise<void> {
  if (color) {
    await setLocalStorage({ viewer_name_color: color });
  } else {
    await new Promise<void>((resolve) => chrome.storage.local.remove('viewer_name_color', resolve));
  }

  const token = await getViewerToken();
  if (!token) return;

  const apiUrl = await getApiGatewayUrl();
  await fetch(`${apiUrl}/api/v1/auth/viewer/cosmetics`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name_color: color }),
  });
}

/**
 * Store viewer token and fetch viewer info
 */
async function storeViewerToken(token: string): Promise<void> {
  await setLocalStorage({ viewer_jwt_token: token });
  // Fresh session — clear any stale logout-intent marker so it can't later mask a genuine
  // expiry as if it were a deliberate logout (item 2).
  await clearLogoutIntent();

  try {
    const viewerInfo = await fetchViewerMe(token);
    await setLocalStorage({ viewer_info: viewerInfo });
  } catch (error) {
    console.error('[AllChat] Failed to fetch viewer info:', error);
  }

  // Fetch cosmetics (name color, gradient) so the popup can display them
  try {
    const apiUrl = await getApiGatewayUrl();
    const resp = await fetch(`${apiUrl}/api/v1/auth/viewer/cosmetics`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (resp.ok) {
      const cosmetics = await resp.json();
      if (cosmetics.name_gradient) {
        await setLocalStorage({ viewer_name_gradient: JSON.stringify(cosmetics.name_gradient) });
      }
      if (cosmetics.name_color) {
        await setLocalStorage({ viewer_name_color: cosmetics.name_color });
      }
    }
  } catch (error) {
    console.error('[AllChat] Failed to fetch viewer cosmetics:', error);
  }
}

/**
 * Fetch viewer info
 */
async function fetchViewerMe(token: string): Promise<ViewerInfo> {
  const apiUrl = await getApiGatewayUrl();

  const response = await fetch(`${apiUrl}/api/v1/auth/viewer/me`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch viewer info');
  }

  return response.json();
}

/**
 * Send chat message
 */
async function sendChatMessage(streamerUsername: string, message: string): Promise<void> {
  const token = await ensureValidToken();
  if (!token) {
    throw new Error('NOT_AUTHENTICATED');
  }

  const apiUrl = await getApiGatewayUrl();

  const response = await fetch(`${apiUrl}/api/v1/auth/viewer/chat/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      streamer_username: streamerUsername,
      message,
    }),
  });

  if (response.status === 429) {
    const data = await response.json();
    throw { error: 'RATE_LIMITED', data: { reset_time: data.reset_time } };
  }

  if (!response.ok) {
    const data = await response.json();
    throw new Error(data.error || 'SEND_FAILED');
  }
}

/**
 * Ensure token is valid (not expired)
 */
async function ensureValidToken(): Promise<string | null> {
  const token = await getViewerToken();
  if (!token) return null;

  try {
    // Decode JWT to check expiration (without validation)
    const payload = JSON.parse(atob(token.split('.')[1]));
    const expiresAt = payload.exp * 1000; // Convert to milliseconds

    if (Date.now() >= expiresAt) {
      // Token expired, clear it
      console.log('[AllChat] Token expired, clearing');
      await clearViewerAuth();
      return null;
    }

    return token;
  } catch (error) {
    console.error('[AllChat] Failed to decode token:', error);
    await clearViewerAuth();
    return null;
  }
}

/** Narrow the `error` string out of an engagement response body without an `any` cast (item 6). */
function readErrorMessage(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'error' in data) {
    const { error } = data as { error?: unknown };
    if (typeof error === 'string') return error;
  }
  return undefined;
}

/**
 * Call a streamer-keyed engagement endpoint (PR #524 / backend ADR-0031). Centralizes the
 * base-URL resolution, viewer-JWT attachment, and JSON parsing for the engagement
 * message handlers. Authenticated calls use ensureValidToken so an expired session is
 * cleared and reported as 401 rather than silently failing. Returns the parsed body
 * (or null) alongside ok/status so callers can surface the `reason` on a rejection.
 */
async function engagementFetch(
  streamer: string,
  path: string,
  init: { method: 'GET' | 'POST'; auth: boolean; body?: unknown },
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const apiUrl = await getApiGatewayUrl();
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (init.auth) {
    const token = await ensureValidToken();
    if (!token) {
      return { ok: false, status: 401, data: { error: 'NOT_AUTHENTICATED' } };
    }
    headers['Authorization'] = `Bearer ${token}`;
  }
  const url = `${apiUrl}/api/v1/engagement/streamers/${encodeURIComponent(streamer)}${path}`;
  const response = await fetch(url, {
    method: init.method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    /* empty or non-JSON body */
  }
  return { ok: response.ok, status: response.status, data };
}

/**
 * Open a browser tab for OAuth and monitor it for the auth-success redirect.
 * Used for platforms (YouTube, Kick) whose OAuth providers do not accept the
 * extension's chrome.identity redirect URI. The backend handles the OAuth
 * callback and redirects to allch.at/chat/auth-success?token=... — we watch
 * for that URL, extract the token, store it, and broadcast AUTH_COMPLETE.
 */
async function openAuthTab(platform: string, streamerUsername?: string): Promise<void> {
  const loginUrl = await initiateAuthUrl(platform, streamerUsername);

  const tab = await chrome.tabs.create({ url: loginUrl, active: true });
  const tabId = tab.id;
  if (!tabId) return;

  const listener = async (
    updatedTabId: number,
    changeInfo: chrome.tabs.OnUpdatedInfo,
    updatedTab: chrome.tabs.Tab,
  ) => {
    if (updatedTabId !== tabId) return;
    if (changeInfo.status !== 'complete') return;

    const url = updatedTab.url ?? '';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return;
    }
    if (parsedUrl.hostname !== 'allch.at' || !parsedUrl.pathname.startsWith('/chat/auth-success')) return;

    // Stop watching immediately to avoid duplicate handling
    chrome.tabs.onUpdated.removeListener(listener);
    chrome.tabs.remove(tabId).catch(() => {});

    const params = new URL(url).searchParams;
    const code = params.get('code');
    if (!code) {
      broadcastToAllExtensionContexts({ type: 'AUTH_COMPLETE', success: false, error: 'No auth code in callback URL' });
      return;
    }

    // Exchange short-lived code for JWT token
    try {
      const apiUrl = await getApiGatewayUrl();
      const resp = await fetch(`${apiUrl}/api/v1/auth/viewer/token/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (!resp.ok) {
        broadcastToAllExtensionContexts({ type: 'AUTH_COMPLETE', success: false, error: 'Code exchange failed' });
        return;
      }
      const data = await resp.json() as { token: string };
      await storeViewerToken(data.token);
      broadcastToAllExtensionContexts({ type: 'AUTH_COMPLETE', success: true });
    } catch (err) {
      console.error('[AllChat] Token exchange failed:', err);
      broadcastToAllExtensionContexts({ type: 'AUTH_COMPLETE', success: false, error: 'Code exchange error' });
    }
  };

  chrome.tabs.onUpdated.addListener(listener);
}

/**
 * Broadcast a message to all extension contexts (popup, content scripts, pop-out ports).
 */
function broadcastToAllExtensionContexts(message: Record<string, unknown>): void {
  // Popup / other extension pages
  chrome.runtime.sendMessage(message).catch(() => {});
  // Pop-out windows connected via ports
  broadcastToPorts(message);
}

console.log('[AllChat] Service worker initialized');
