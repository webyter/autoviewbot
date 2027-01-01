# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.2]

### Added
- **Real-time dashboard updates (SSE)** — added authenticated `GET /api/events`
  powered by `lib/server/event-hub.js` with per-user/global stream caps, 25s
  heartbeats, Nginx `X-Accel-Buffering: no`, clean shutdown via
  `eventHub.closeAll()`, instant reconnect/polling fallback in `public/app.js`
  and `public/admin.js`, and immediate stream teardown on logout, password
  change, suspension, or session revocation.
- **Anti-Edit recovery** (`lib/worker/anti-edit.js`) — detects edited incoming
  WhatsApp messages via `messages.update` and `messages.upsert`, merges caption
  edits onto keyed media in `RecoveryCache`, deduplicates multi-path deliveries,
  and sends before/after alerts privately to the owner. Wired across
  `.antiedit on/off`, `.settings`, dashboard Protection toggle, admin feature
  permissions, `PATCH /api/settings` (`antiEdit`), and backup export/import.

### Fixed
- **Keep Alive workflow** (`.github/workflows/keep-alive.yml`) — scheduled cron
  runs now emit a `::notice::` and exit `0` when `SELF_URL` is unset, while
  manual `workflow_dispatch` runs still fail clearly.

## [1.2.1]

### Added
- **Media-score retention in `RecoveryCache`** (`lib/store.js`) — prevents
  empty or stripped follow-up updates from overwriting cached messages that hold
  a valid 32-byte `mediaKey` and download URL/path, and upgrades stubs from
  `messages.update`.
- **Granular Auto View-Once scopes** — separate DM (`antivvDm`), group default
  (`antivvGroups`), and per-group (`antivvGroupOverrides`) controls via
  `.antivv dm/group/groups/status`, dashboard sub-toggles, backup export/import,
  and `PATCH /api/settings`.
- **Private view-once reveal shortcuts** — `.vv2` (aliases `.pvv`, `.rvo`)
  always reveals view-once media to your self-chat even when run in a group;
  owners can also reply to a view-once message with a single emoji (e.g. `👀`).

## [1.2.0]

### Added
- **Refined Emerald & Slate UI with Dark Mode** — redesigned dashboard, admin
  console, sign-in, and registration pages with a CSP-safe Light/Dark theme
  toggle (`public/theme.js`) and zero inline styles or scripts.
- **Device Identity switcher** — per-account `Android Companion (View-Once)`
  default (`browserMode: 'android'`) with `Web · Chrome (iPhone / Business)`
  fallback in the dashboard and `WA_BROWSER_MODE` env override.
- **Contacts & Access Lists UI** — manage auto-reply Allowlist, Blocklist, and
  Bot Admins directly in the dashboard (`POST /settings/update-lists`).
- **Settings Backup & Restore UI** — added non-secret `GET /api/backup/export`
  alongside `POST /api/backup/import` with dashboard export/import controls.
- **Admin Audit Log & Max Bots UI** — wired the `/api/admin/audit` viewer and
  `/api/admin/config` concurrent-bot limit control into the Admin console.

### Changed
- **Modular architecture** — decomposed `autoviewer.js` into `lib/server/*`
  (`security`, `worker-manager`, `routes-auth`, `routes-settings`,
  `routes-admin`, `routes-health`) and `bot_worker.js` into `lib/worker/*`
  (`socket-config`, `message-utils`, `anti-viewonce`, `anti-delete`,
  `status-handler`, `antilink`, `ai-handler`).
- Upgraded `baileys` to `7.3.1` (resolving status reaction `479` errors and
  using native paginated offline catch-up), `ws` to `8.23.4`, and `axios` to
  `1.23.0` (0 `npm audit` vulnerabilities).
- Removed stale `artifacts/*.json` audit files and scrubbed hardcoded test
  phone numbers.

### Fixed
- Fixed `public/admin.js` error fallback selector (`#user-list` → `#admin-users`).
- Fixed `test/status-crypto.js` mock `keys` for `baileys@7.3.1` (`transactWith`).
- Added clear `516`/`401` Android pairing hints advising iPhone/Business
  accounts to switch Device Identity to `Web (Chrome)`.

## [1.1.0]

### Added
- **View-once / anti-delete media recovery** — `.vv` reveals view-once media,
  `.antivv on` auto-reveals incoming view-once to the owner, `.media` saves
  any photo/video/audio/document. Expired media is recovered by asking the
  sender's device to re-upload it.
- **Durable recovery cache** (`lib/store.js`) — the message/status cache is
  written to disk, so recovery survives a bot restart.
- **Group moderation**: join-request approval (`.requests/.approve/.reject`),
  disappearing messages (`.ephemeral`), join-approval and member-add modes
  (`.joinmode/.addmode`), group description (`.desc`), invite revocation
  (`.revoke`), group info (`.rules`).
- **Engagement**: native polls (`.poll`).
- **Admin panel**: live feature matrix per user, invite generator, announcement
  broadcast, Max Bots control, search.
- **Session manager** — an account can list its logins and revoke the others
  (`/api/sessions`, `/api/sessions/revoke-all`).
- **Audit log** (`lib/audit.js`) — append-only record of privileged actions,
  exposed at `/api/admin/audit`.
- **Health probes** — `/livez` (liveness), `/readyz` (readiness: DB + session
  dir), `/health` (full telemetry incl. keep-alive state).
- **Keep-alive** (`lib/keepalive.js`) — detects Render/Railway/Fly/Replit and
  pings the public URL every ~9 minutes so idle hosts never spin down.
- **Auto-generated Render blueprint** (`lib/render-config.js`,
  `npm run render:init`) — the deploy config is generated from the code, never
  writes secrets, and is refreshed at runtime on Render.
- **GitHub Actions keep-alive workflow** — the external pinger that can *wake*
  a sleeping service.
- **Production tooling**: hardened systemd unit (`deploy/autoviewer.service`),
  `scripts/preflight.sh`, `scripts/backup.sh`.
- **Tests**: 88 checks across 9 suites (smoke, media, media streaming,
  features, worker boot, rendered pages, keep-alive, render config, groq key).

### Fixed
- **Media download on Baileys rc14** — three upstream bugs made view-once
  recovery impossible: the re-upload path checked `error.status` while Boom
  keeps the code in `error.output.statusCode`; media without a `url` key (the
  normal shape for view-once) was rejected outright; and a base64 `mediaKey`
  produced a wrong retry key.
- **View-once detection** now uses Baileys' `key.isViewOnce` in addition to
  wrapper inspection.
- **Anti-delete recovery** reads through to the durable cache, so a delete
  that arrives after a restart is still recovered.
- **Dashboard** — a single broken character in the inline script killed every
  control on the page (toggles, save buttons, QR polling). The rendered pages
  are now parsed by a test so it cannot regress.
- **Admin panel** — number inputs stretched to full width (a `flex:1` rule
  overrode their width) and their native spinners rendered as white boxes in
  the dark UI; the "copy invite link" button used the destructive red style
  next to Delete.
- **A code crash no longer logs users out** — the manager distinguishes code
  crashes from session failures and never wipes a linked session.
- **Media is streamed to disk** instead of buffered, so a large video no
  longer has to fit in RAM (Render free instances have 512 MB).

### Security
- Strict `Content-Security-Policy`, HSTS (when TLS is used),
  `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`.
- Rate limits on every mutating endpoint.
- `COOKIE_SECURE` control so plain-HTTP deployments do not silently lose the
  session cookie.

### Changed
- Anti-Link is a **group-admin tool**: it requires "Group Admin Tools" to be
  enabled, and turning that off also switches anti-link off.
- The ChatAI prompt is tuned to reply like a real person, with no business scoping.

## [1.0.0]

- Initial multi-user platform: per-user WhatsApp linking, auto status
  viewing/reactions, anti-delete, ChatAI (Groq), group moderation, invite-only
  registration, admin panel.
