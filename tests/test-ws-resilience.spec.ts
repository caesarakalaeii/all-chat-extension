/**
 * Viewer socket resilience (issue #154, ADR 008).
 *
 * Drives the real service worker against the mock gateway on localhost:8080
 * (tests/fixtures/mock-ws-server.ts) and watches both ends: which sockets the
 * gateway sees, and what the in-page chat iframe renders.
 *
 * Requires a test build: API_URL=http://localhost:8080 npx webpack --mode production
 */
import { test, expect, chromium, BrowserContext, Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';

const EXTENSION_PATH = path.resolve(__dirname, '../dist');
const MOCK = 'http://localhost:8080/__mock';
const TWITCH_HTML = fs.readFileSync(path.resolve(__dirname, 'fixtures/twitch-mock.html'), 'utf8');

interface MockConnection { streamer: string; since: string | null; open: boolean }

async function mock(pathname: string, body?: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${MOCK}${pathname}`, body
    ? { method: 'POST', body: JSON.stringify(body) }
    : undefined);
  return res.json();
}

const connections = () => mock('/connections') as Promise<MockConnection[]>;
const openSockets = async (streamer: string) =>
  (await connections()).filter((c) => c.streamer === streamer && c.open);
const chat = (streamer: string, text: string) => mock('/chat', { streamer, text });

async function openStream(context: BrowserContext, streamer: string): Promise<Page> {
  const page = await context.newPage();
  await page.route('https://www.twitch.tv/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: TWITCH_HTML })
  );
  await page.goto(`https://www.twitch.tv/${streamer}`, { waitUntil: 'domcontentloaded' });
  await expect.poll(async () => (await openSockets(streamer)).length, { timeout: 15000 }).toBe(1);
  return page;
}

function chatFrame(page: Page) {
  return page.frameLocator('iframe[src*="chat-container.html"]');
}

test.describe('viewer socket resilience (#154)', () => {
  let context: BrowserContext;

  test.beforeEach(async () => {
    await mock('/reset', {});
    context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--no-sandbox',
      ],
      viewport: { width: 1280, height: 800 },
    });
  });

  test.afterEach(async () => {
    await context.close();
  });

  test('a tab for a second streamer does not silence the first', async () => {
    const tabA = await openStream(context, 'streamera');
    const tabB = await openStream(context, 'streamerb');

    // Opening B must not have closed A's socket.
    expect(await openSockets('streamera')).toHaveLength(1);

    await chat('streamera', 'only-for-a');
    await chat('streamerb', 'only-for-b');
    await expect(chatFrame(tabA).getByText('only-for-a')).toBeVisible({ timeout: 10000 });
    await expect(chatFrame(tabB).getByText('only-for-b')).toBeVisible({ timeout: 10000 });
    await expect(chatFrame(tabA).getByText('only-for-b')).toHaveCount(0);
    await expect(chatFrame(tabB).getByText('only-for-a')).toHaveCount(0);

    // Closing the only tab holding B releases B's socket; A keeps its own.
    await tabB.close();
    await expect.poll(async () => (await openSockets('streamerb')).length, { timeout: 10000 }).toBe(0);
    expect(await openSockets('streamera')).toHaveLength(1);
    await chat('streamera', 'a-still-alive');
    await expect(chatFrame(tabA).getByText('a-still-alive')).toBeVisible({ timeout: 10000 });
  });

  test('a half-open socket is replaced by a reconnect that replays the gap', async () => {
    test.setTimeout(120000);
    const tab = await openStream(context, 'streamera');
    await chat('streamera', 'before-freeze');
    await expect(chatFrame(tab).getByText('before-freeze')).toBeVisible({ timeout: 10000 });

    // Server goes silent without closing: the browser still reports OPEN.
    await mock('/freeze', { streamer: 'streamera' });

    // The liveness watchdog must notice and reconnect with ?since= so the
    // gateway replays what was missed.
    await expect.poll(
      async () => (await openSockets('streamera')).filter((c) => c.since !== null).length,
      { timeout: 75000, intervals: [1000] }
    ).toBe(1);

    await chat('streamera', 'after-recovery');
    await expect(chatFrame(tab).getByText('after-recovery')).toBeVisible({ timeout: 10000 });
  });

  test('a worker woken by the keepalive alarm reconnects with exactly one socket', async () => {
    test.setTimeout(150000);
    const tab = await openStream(context, 'streamera');

    // Evict the worker the way MV3 idle termination does. Its socket dies with it.
    const cdp = await context.newCDPSession(tab);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await expect.poll(async () => (await openSockets('streamera')).length, { timeout: 10000 }).toBe(0);

    // The alarm (period 0.9 min) wakes the worker: startup restore and the alarm
    // handler both run, and must not each open a socket.
    await expect.poll(async () => (await openSockets('streamera')).length, { timeout: 90000, intervals: [1000] }).toBe(1);
    await tab.waitForTimeout(3000);
    expect(await openSockets('streamera')).toHaveLength(1);

    await chat('streamera', 'after-wake');
    await expect(chatFrame(tab).getByText('after-wake')).toBeVisible({ timeout: 10000 });
  });
});
