# Operations Guide

## The service is managed by systemd

`autoviewer.service` runs the manager. **Do not start the manager manually** —
a second instance would fight the service for port 3000 and kill the workers.

```bash
sudo systemctl status autoviewer.service   # status + recent logs
sudo systemctl restart autoviewer.service  # restart (picks up new code)
sudo systemctl stop autoviewer.service
sudo systemctl start autoviewer.service
journalctl -u autoviewer.service -f        # live logs
journalctl -u autoviewer.service --since "-10m"
```

Each account runs in its own Node.js process with a dedicated WhatsApp socket,
credential directory, settings, recovery cache and chat history. If a worker crashes,
the manager schedules a restart for that account when it is still marked as running.
Set `MAX_INSTANCES` to limit concurrent accounts and `WORKER_MEM_MB` to limit the
JavaScript heap of each worker.

### Single-instance guard

The manager writes its PID to `session/autoviewer.lock`. A second manager exits
with a `Manager lock exists` error to prevent duplicate WhatsApp connections.

## Keep-alive (idle hosts)

Hosts that sleep on idle (Render Free spins down after 15 min) are detected
automatically (`RENDER`, `RAILWAY_ENVIRONMENT`, `FLY_APP_NAME`, `REPL_ID`).
When a public URL is known the app requests `<public url>/health` every
~9 minutes so it never reaches the idle window.

| Variable | Purpose |
| --- | --- |
| `PUBLIC_URL` | The app's public address (used for invite links AND keep-alive) |
| `KEEPALIVE_URL` | Override the URL that gets pinged |
| `KEEPALIVE_INTERVAL_MIN` | Ping interval in minutes (2-14, default 9) |

`GET /health` reports the keep-alive telemetry (`keepAlive.pings`,
`failures`, `lastPingAt`, `lastStatus`) — a background job with no visible
signal is indistinguishable from one that silently died.

Self-ping **prevents** sleep; it cannot **wake** a sleeping service. Use the
shipped `.github/workflows/keep-alive.yml` (set the `SELF_URL` repo secret) or
an external monitor (UptimeRobot / cron-job.org) to wake it after a spin-down.

## Layout

```
autoviewer.js         manager: HTTP dashboard, API, per-user bot lifecycle
bot_worker.js         account runtime and worker entry point
commands.js           command routing, authorization and shared helpers
lib/command-registry.js  names, aliases, permissions, menu and scheduling
lib/commands/         command handlers, including shared toggle handlers
lib/group-commands.js group tools with live role checks
lib/
  db.js               user database (session/users.json) + write queue
  invites.js          invite codes
  session-store.js    file-backed express-session store
  groqAI.js           Groq chat + Whisper transcription, model fallback
  media.js            resilient media download + re-upload (view-once, anti-delete)
  store.js            durable recovery cache (survives restarts)
  backup.js           settings import (export was removed)
  audit.js            append-only admin audit log
  forward.js          shared message forward/copy helper
  render-config.js    auto-generated Render blueprint
  keepalive.js        idle-sleep keep-alive (Render & friends)
session/
  users.json          user database
  web-sessions/       dashboard logins
  <user>/             WhatsApp credentials + recovery-cache.json
```

## Upgrading existing installations

At startup the manager moves saved dashboard logins from the old
`sessions/` directory to `web-sessions/` within `SESSION_DIR`. WhatsApp files
for an account named `sessions` stay in place. Keep the same signing secret
and include both directories in backups.

Older versions copied both public and private notifications to
`announcement.json` without recording the audience. The dashboard hides
unmarked copies. The original notifications keep their audience. Republish
any standalone announcement that should remain visible to everyone.

New dashboard invite links are single-use and expire after the selected
number of hours. Existing links keep their original limits and expiry.
Revoke older reusable links that should no longer grant access.

## Feature map

| Area | Commands / API |
| --- | --- |
| Status & media | `.save`, `.media`, `.vv`, `.antivv on/off` |
| ChatAI | `.chatai`, `.persona`, `.allow`, `.block` |
| Group moderation | `.kick .promote .demote .mute .unmute .tagall`, `.antilink`, `.requests .approve .reject`, `.ephemeral`, `.joinmode`, `.addmode`, `.desc`, `.revoke`, `.leave`, `.rules` |
| Engagement | `.poll`, `.flip .roll .pick .8ball .love .joke .quote` |
| Dashboard API | `/api/backup/import` |

### View-once / expired media

`lib/media.js` implements a download path that works around three upstream
Baileys rc14 bugs (see `test/media.js`):

1. Baileys checks `error.status`, but Boom keeps the status in
   `error.output.statusCode` → its built-in re-upload never fired.
2. Baileys rejects media that has no `url` key (current WhatsApp delivers
   view-once media with only `directPath` + `mediaKey`).
3. `getMediaRetryKey()` does not decode a base64 `mediaKey` → wrong retry key.

If the media is gone from the CDN, the bot requests re-upload through the
primary phone. Recovery requires the original encryption key and an available
copy. Some view-once quotes omit the key and download location; `.vv` requests
the original from the primary phone, but cannot decrypt it if that metadata
is not returned. A successful mock test does not establish recoverability of
such a message.

## Environment

| Variable | Purpose |
| --- | --- |
| `SESSION_DIR` | where sessions + the DB live (default `./session`) |
| `SESSION_SECRET` | signs the dashboard session cookies |
| `GROQ_API_KEY` | ChatAI + transcription |
| `GROQ_MODEL` | chat model (default `openai/gpt-oss-120b`; must exist for the key) |
| `MAX_INSTANCES` | max concurrent bots (also settable in the admin panel) |
| `PUBLIC_URL` | public base URL for invite links + keep-alive ping |
| `ADMIN_USERNAMES` | comma-separated usernames promoted to platform admin |
| `INVITE_CODE` | extra registration codes (also managed in the admin panel) |

## Pre-flight check

```bash
scripts/preflight.sh
```
Validates the runtime, dependencies, session dir + permissions, secrets,
proxy/TLS cookie settings, port availability, the service state and whether
more than one manager is running. Run it before a deploy and after a reboot.

## Backups

### Creating a backup
```bash
scripts/backup.sh /var/backups/autoviewer
```
Writes a `0600` tarball containing the complete configured `SESSION_DIR`,
including encryption keys, user DB, invite store, session secret, administrator
settings and login sessions. It loads the same configuration files as the app
and follows a symlink used as the session-directory path. Store the archive
privately and choose a destination outside `SESSION_DIR`.

For a consistent snapshot, stop the service before backup. To restore, stop
the service, extract the archive to a staging directory, copy the extracted
`session/` contents into the configured `SESSION_DIR`, then start the service.
The live manager lock is excluded from the archive.

Settings export (`GET /api/backup/export`) downloads a JSON file containing
only non-secret user-editable settings (including device identity and contact
lists). `POST /api/backup/import` restores validated user-editable settings;
account roles, rental expiry, lifecycle state and secrets cannot be imported or
exported. This API does not export or restore WhatsApp credentials; the full
archive above does.

### Manager lock and graceful restart

On Linux with `flock`, the manager holds an advisory lock on
`autoviewer.lock.guard` in `SESSION_DIR`. The kernel releases it when the manager
dies. On restart, the manager can reclaim a matching PID marker when the old
process has exited or the operating system has assigned its PID to this manager.
Keep the guard file in place. Use one manager per session directory on a local
filesystem that supports locking.

Without `flock`, startup uses exclusive PID file creation. If startup is blocked,
inspect the PID in `autoviewer.lock` and check all service supervisors. Remove
only a verified stale PID file. Leave the session directory and credentials intact.

Give the manager at least 12 seconds to shut down. Replacing an account waits
for the previous worker to exit. Unexpected worker exits trigger retries after
3, 6, 12, 24 and 48 seconds. A sixth rapid exit pauses the account until a manual
restart. A worker that lasts at least a minute resets the retry sequence.
Crash recovery preserves credentials. A confirmed WhatsApp logout still requires
linking again.

## Worker memory

The manager sends each worker its own settings over IPC at startup and after
settings updates. Managed workers skip loading the entire user database.
Workers default to V8 size optimization and a 2 MiB maximum semi-space size.
Set `WORKER_COMPACT=0` to restore the normal V8 defaults if garbage collection
affects throughput. The optional old-space limit does not cap total process memory.

### Offline worker benchmark

Run from the project directory with dependencies installed.

```bash
npm run benchmark:workers -- 4 15 5000
npm run benchmark:workers -- 4 86400 5000
```

Arguments specify worker count, duration in seconds and synthetic account count.
The second command runs for 24 hours. Each worker loads Baileys and processes
a synthetic self-chat `.ping` about four times per second through the real command
handler. The socket and authentication store are simulated. No live account is
needed. The test stops on missing or duplicate replies and prints per-worker
averages at startup, every minute and at completion. Peak RSS is the mean of
individual process high-water marks. RSS includes shared pages, so summing it
can overstate host memory use. Measure live media and reconnect workloads separately.

### Cache limits

Each account holds one recovery cache in memory. It retains up to 300 messages or 4 MiB of serialized message data, and up to 200 statuses or 2 MiB of serialized status data. Each pool evicts its oldest entries when either limit is reached. A single entry larger than its pool is skipped. These limits cover cached payloads only. The worker also needs memory for Node.js, WhatsApp, network buffers and active tasks.

The recovery file keeps its existing JSON format. ChatAI keeps up to 128 recent conversations per account for up to 30 minutes of inactivity. Voice transcription streams through a private temporary file of up to 20 MiB per note. Allow space for simultaneous uploads in the system temporary directory.


## Command delivery and recovery

Open **Worker activity** in the account dashboard. Reports cover the current worker lifetime and survive socket reconnects. A worker restart resets them. The administrator overview totals the current workers. Counters exclude message contents, phone numbers, chat IDs and command arguments.

- **Received** counts command-shaped messages after filtering and deduplication.
- **Processed** counts handlers that completed, including replies with usage instructions. This does not certify that a requested action succeeded.
- **Ignored** includes permission denials. **Failed** counts handler failures and queue overload. Work in progress may temporarily leave the counts out of balance.
- **Server ACKs / replies** compares positively acknowledged outgoing command messages with completed sends. One command can send multiple replies. A device or read receipt can also confirm acceptance. Pending receipts are tracked for up to one hour and at most 512 IDs. Late acknowledgments can be missed.
- Worker memory comes from the 30-second heartbeat. A report more than 90 seconds old is flagged. Reconnect attempts include the last disconnect code and retry time when available.

When testing, first send `.ping` from the linked phone. If Received stays unchanged after refreshing, verify the account, command prefix and connection. If Ignored increases, check access mode. If replies increase without acknowledgments, investigate the connection before repeating an action.

A connection attempt that produces neither a pairing QR nor an open socket in 90 seconds stops the worker for supervised restart. The worker drains pending writes and refuses key updates from a retired socket. Baileys manages its own session keys. Monitor disk usage because reconnects no longer prune credentials by age.

### Adding commands

Add a handler in `lib/commands/` and register its names, access level and usage in `lib/command-registry.js`. Reuse a handler for aliases. Keep state-changing handlers serialized. Mark a command independent only when it can safely run alongside work in other chats. Keep private responses out of groups using the private reply option. Run `node test/command-registry.js`, `npm test` and `npm run test:frontend` before deployment.

## ChatAI media

Enable Auto-Reply before enabling Photo Analysis or Voice Notes. Both send selected direct-chat content to Groq. Set `GROQ_VISION_MODEL` to override the vision model. For Voice Replies, install FFmpeg with libopus on PATH or set `FFMPEG_PATH` to its executable. The Docker image includes FFmpeg. Test with a short voice note. Missing speech access or encoding errors result in a text reply.
