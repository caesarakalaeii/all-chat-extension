# All-Chat Browser Extension

**Just watching? See every chat yourself.** This extension replaces native Twitch, YouTube, and Kick chat with [All-Chat](https://allch.at), so you see messages from every platform the streamer broadcasts to. It takes over chat only on channels whose streamer uses All-Chat. Everywhere else, native chat stays as it is.

**[Get it at allch.at/browser-extension](https://allch.at/browser-extension)**, or straight from the [Chrome Web Store](https://chromewebstore.google.com/detail/all-chat-extension/ioneembbnocfljgbhgfknbbnpfeadacm) or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/all-chat-extension/).

Part of [All-Chat](https://allch.at) — the free, open-source multi-platform chat overlay for streamers.

[![Build Status](https://github.com/caesarakalaeii/all-chat-extension/workflows/Build%20and%20Release/badge.svg)](https://github.com/caesarakalaeii/all-chat-extension/actions)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/ioneembbnocfljgbhgfknbbnpfeadacm)](https://chromewebstore.google.com/detail/all-chat-extension/ioneembbnocfljgbhgfknbbnpfeadacm)
[![Firefox Add-on](https://img.shields.io/amo/v/all-chat-extension)](https://addons.mozilla.org/en-US/firefox/addon/all-chat-extension/)

## Features

- **Every platform in one chat** — Twitch, YouTube, YouTube Studio, and Kick chat unified in a single panel
- **Toggle per site** — Enable or disable All-Chat independently on each platform from the popup
- **Messages appear instantly** — Real-time delivery via WebSocket, no polling delay
- **Send with your existing account** — Log in with Twitch, YouTube, or Kick — no extra accounts needed
- **Your identity carries over** — Avatars, name gradients, avatar frames, and flair from your All-Chat profile
- **Full emote support** — Emotes, badges, and user colors render correctly across platforms
- **Emote autocomplete** — Type `:` to search 7TV, BTTV, and FFZ emotes (global + channel-specific)
- **Never miss a message** — Notices dropped or silently stalled connections, reconnects with a visual countdown, and replays the messages you missed
- **Several streams at once** — Each All-Chat stream you have open in a tab or pop-out keeps its own live connection
- **Visual send feedback** — Confirmation appears directly in the input field when your message is sent
- **Rate limiting with feedback** — 20 messages/min, 100/hour with clear visual indicators
- **Polls, predictions & points** — The streamer's live All-Chat polls and predictions appear right above the chat. Vote or wager your points with one click and watch the tallies update in real time. Sign in to take part; works the same across every platform the streamer broadcasts to.

### Polls, Predictions & Viewer Points

When a streamer runs an All-Chat poll or prediction (the cross-platform kind — separate from Twitch's own Channel Points rounds), a compact panel appears above the chat feed:

- **See it live** — Question/title, per-option tallies, percentages, and the live state (open, locked, final/winner) update in real time over the same connection that delivers chat.
- **One-click participation** — Sign in with your platform account and click an option to vote, or enter an amount and pick an outcome to wager your points. Your current vote/wager and points balance are shown inline.
- **Twitch-native rounds are read-only** — If the streamer runs a poll/prediction through Twitch's own UI, All-Chat mirrors the live tallies for display but voting/wagering happens on Twitch (it settles in Twitch Channel Points, never All-Chat points).

The extension participates by streamer username and never handles a streamer's private overlay id.

### Twitch: Tab Bar and Native Widgets

On Twitch, All-Chat adds a persistent tab bar at the top of the chat area with two tabs: **[∞ AllChat]** and **[Twitch Chat]**. A connection status dot next to the AllChat label shows your live connection state.

- **Tab switching** — Click either tab to instantly toggle between All-Chat (cross-platform messages from all connected platforms) and native Twitch chat. The tab bar stays visible at all times — you are always one click from switching back.
- **Interactive widgets** — Channel points, predictions, polls, hype trains, and raid banners appear alongside All-Chat when the AllChat tab is active. Clicking them — claiming channel points, voting on a prediction — triggers the real Twitch action. You lose no Twitch interactivity while using All-Chat.
- **Pop-out mode** — A pop-out button in the chat area opens All-Chat in a standalone window (useful for OBS or multi-monitor setups). Closing the pop-out restores the in-page chat.

## Installation

### Install from Store (Recommended)

- **Chrome / Edge / Brave:** [Chrome Web Store](https://chromewebstore.google.com/detail/all-chat-extension/ioneembbnocfljgbhgfknbbnpfeadacm)
- **Firefox:** [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/all-chat-extension/)

### Browser Support

- **Chrome** 88+
- **Edge** 88+
- **Firefox** 115+
- **Brave** (should work via Chrome Web Store)
- **Opera** (should work via Chrome Web Store)

### Build from Source

> **Prerequisite:** Node.js 24 (the current LTS) — see [`.nvmrc`](.nvmrc). With [nvm](https://github.com/nvm-sh/nvm) installed, run `nvm use` to match.

```bash
git clone https://github.com/caesarakalaeii/all-chat-extension.git
cd all-chat-extension
npm install
npm run build
```

Then load the `dist/` folder as an unpacked extension:
- Chrome: `chrome://extensions/` → Enable Developer mode → Load unpacked
- Edge: `edge://extensions/` → Enable Developer mode → Load unpacked
- Firefox: See [Firefox Installation Guide](docs/INSTALLATION_FIREFOX.md)

## Usage

1. Install the extension from the store links above
2. Visit any Twitch, YouTube, or Kick stream where All-Chat sources are set up
3. Native chat is automatically replaced with the All-Chat feed
4. Click the extension icon to toggle All-Chat on or off per platform
5. Sign in to send messages with your existing platform account
6. Type `:` to autocomplete emotes from 7TV, BTTV, and FFZ

### Connection States

- **Connected** — Receiving messages in real-time
- **Connecting/Reconnecting** — Establishing connection (shows countdown)
- **Failed** — The streamer's overlay is not public for viewers (click reload to retry)
- **Disconnected** — Not connected to chat

### Notes

- **YouTube**: Only public, currently live streams are supported. Unlisted, private, and scheduled streams do not work — stream discovery relies on YouTube's public search API.

## Development

### Scripts

```bash
npm run dev          # Development build with watch mode
npm run build        # Production build
npm run type-check   # TypeScript validation
npm run lint         # ESLint
npm run test         # Playwright E2E tests
npm run test:agent   # Agent-tagged tests
npm run test:unit    # Vitest unit/component tests (jsdom + Testing Library)
npm run package      # Create distributable ZIP
```

Two test layers:

- **Playwright** (`tests/*.spec.ts`) — drives the packed extension in a real browser, plus
  lightweight source-level regression guards for wiring that needs a running backend to
  exercise live. It loads `dist/` built against the mock gateway the suite starts on
  `localhost:8080` (`tests/fixtures/mock-ws-server.ts`), so build with
  `API_URL=http://localhost:8080 npm run build` first. A build pointed at a non-production
  gateway gets that origin added to the manifest's `connect-src`.
- **Vitest** (`tests/unit/*.test.ts`) — fast jsdom unit/component tests for pure logic such as
  the engagement hook and panel (optimistic rollback, request sequencing, native read-only
  gating, `allow_change` locking). Kept out of the Playwright run via `testIgnore`.

### Project Structure

```
all-chat-extension/
├── .github/workflows/          # CI/CD automation
├── src/
│   ├── background/
│   │   └── service-worker.ts   # WebSocket, API proxy, connection mgmt
│   ├── content-scripts/
│   │   ├── base/
│   │   │   └── PlatformDetector.ts
│   │   ├── twitch.ts
│   │   ├── youtube.ts
│   │   ├── youtube-studio.ts
│   │   └── kick.ts
│   ├── ui/
│   │   ├── components/
│   │   │   ├── ChatContainer.tsx    # Main chat UI
│   │   │   ├── MessageInput.tsx     # Message input + inline feedback
│   │   │   ├── Autocomplete.tsx     # Emote autocomplete dropdown
│   │   │   ├── LoginPrompt.tsx      # OAuth login
│   │   │   ├── UserAvatar.tsx       # User profile pictures
│   │   │   ├── AllChatBadge.tsx     # All-Chat badge
│   │   │   ├── PremiumBadge.tsx     # Premium badge
│   │   │   ├── Toast.tsx            # Notifications
│   │   │   ├── ErrorDisplay.tsx     # Error rendering
│   │   │   ├── ErrorBoundary.tsx    # React error boundary
│   │   │   └── InfinityLogo.tsx     # Logo component
│   │   ├── index.tsx
│   │   └── styles.css
│   ├── lib/
│   │   ├── types/
│   │   │   ├── message.ts
│   │   │   ├── extension.ts
│   │   │   ├── viewer.ts
│   │   │   └── errors.ts
│   │   ├── emoteAutocomplete.ts
│   │   ├── renderMessage.tsx
│   │   ├── twitchBadges.ts
│   │   ├── badgeOrder.ts
│   │   ├── errorParser.ts
│   │   ├── errorMessages.ts
│   │   └── storage.ts
│   ├── popup/
│   │   ├── popup.html
│   │   └── popup.tsx
│   └── config.ts
├── tests/                      # Playwright E2E suite
│   └── unit/                   # Vitest unit/component tests (jsdom)
├── docs/adr/                   # Architecture Decision Records
├── assets/                     # Extension icons
├── manifest.json               # Manifest V3
├── webpack.config.js
├── tailwind.config.js
├── tsconfig.json
└── package.json
```

### Adding a New Platform

1. Create `src/content-scripts/platform-name.ts`
2. Extend `PlatformDetector` base class
3. Implement `detect()`, `injectUI()`, `getUsername()`
4. Add to `webpack.config.js` entry points
5. Add to `manifest.json` content_scripts

See `twitch.ts` for a complete example.

## Releasing a New Version

1. Update `version` in `manifest.json`
2. Commit, tag, and push:
   ```bash
   git tag v1.x.x
   git push origin main --tags
   ```
3. GitHub Actions builds, type-checks, and creates a release with the ZIP attached

## Related Projects

- **[All-Chat](https://github.com/caesarakalaeii/all-chat)** — Main backend services
- **[All-Chat Frontend](https://github.com/caesarakalaeii/all-chat/tree/main/frontend)** — Web overlay interface

## Documentation

- [Emote Autocomplete Guide](docs/EMOTE_AUTOCOMPLETE_GUIDE.md)
- [Firefox Installation Guide](docs/INSTALLATION_FIREFOX.md)
- [Browser Compatibility](docs/BROWSER_COMPATIBILITY.md)
- [Build Configuration](docs/BUILD_CONFIGURATION.md)
- [Testing Quick Start](docs/TESTING_QUICKSTART.md)

## License

AGPL-3.0 — see [LICENSE](LICENSE) for details.

## Contributing

Contributions welcome! Please:
1. Fork the repository
2. Create a feature branch
3. Run `npm run type-check` and `npm run lint`
4. Submit a pull request

## Support

For issues, questions, or feature requests:
- Open an [issue](https://github.com/caesarakalaeii/all-chat-extension/issues)
- See the main [All-Chat documentation](https://github.com/caesarakalaeii/all-chat)

---

**Free. Open source. Built for streamers who refuse to pick just one platform.**
