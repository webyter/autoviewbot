# AutoViewer

A lightweight multi-user WhatsApp automation platform with a web dashboard, QR linking, auto-status viewing, anti-delete recovery, and AI chat integration.

> **Disclaimer:** AutoViewer uses the unofficial WhatsApp Web API via Baileys. Use responsibly and at your own risk.

---

## Features

- **Auto Status & Reactions:** Automatically view statuses and react with emojis.
- **Message Recovery:** Anti-delete, anti-edit (before/after text alerts), and view-once media retrieval.
- **Real-Time Dashboard:** Live Server-Sent Events (`/api/events`) push status, QR, pairing codes, settings, and notifications instantaneously with automatic polling fallback.
- **AI Integration (Groq):** Smart auto-reply, persona customization, and voice note transcription.
- **Group Management:** Anti-link protection, admin tools, kick/promote, announcements, and polls.
- **Multi-User Dashboard:** Web panel with QR or international phone-number pairing. A stop preserves credentials; an explicit admin unlink removes them. Pairing codes are not logged and have a local display expiration.

---

## Quick Start

### Requirements
- Node.js >= 22.13
- npm

### Installation

```bash
git clone https://github.com/webyter/autoviewbot.git
cd autoviewbot
npm install
cp .env.example .env
npm start
```

Open `http://localhost:3000` in your browser. The first registered account automatically becomes the administrator. Register it before exposing a new instance to the internet. For production, use HTTPS, set NODE_ENV=production, COOKIE_SECURE=true, and configure TRUST_PROXY only for a trusted reverse proxy. Keep SESSION_DIR on persistent private storage.

---

## Key Environment Variables

Configure these in `.env`:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | Web dashboard port | `3000` |
| `SESSION_SECRET` | Session cookie encryption secret | Auto-generated |
| `GROQ_API_KEY` | Groq API key for ChatAI & audio transcription | *(Optional)* |
| `INVITE_CODE` | Registration codes (comma-separated) | *(Optional)* |
| `PUBLIC_URL` | Public base URL for invite links & webhooks | *(Optional)* |

See [`.env.example`](.env.example) for all available options.

---

## Dashboard accounts

Use the header toggle to switch between **Light** and **Dark** themes.

Under **Link WhatsApp**, choose a **Device Identity**: `Android Companion (View-Once)` is the default for view-once delivery on compatible personal Android accounts. Switch to `Web · Chrome (iPhone / Business)` and re-pair if WhatsApp rejects Android companion pairing with code `516`/`401`.

Expand **Contacts & access lists** to edit your auto-reply Allowlist, Blocklist, and Bot Admins from the dashboard. Expand **Settings backup & restore** to export (`GET /api/backup/export`) or import (`POST /api/backup/import`) non-secret workspace settings as JSON.

Open **Account** to edit your workspace display name, check your role and access dates, or change your password. Changing the password invalidates other web logins and keeps the current browser signed in. Your workspace display name is independent of your WhatsApp profile and ChatAI persona.

**Stop bot** preserves the link. **Restart worker** uses the saved credentials. **Unlink WhatsApp** removes local credentials and cached recovery data after confirmation. When the worker is online it also requests device logout. Check **Linked devices** on your phone to confirm removal, especially if the worker was offline.

Under **Signed-in browsers**, review sign-in times and network addresses. Sign out one browser or all other browsers without interrupting WhatsApp. A saved link requires a WhatsApp device identity and keys. Only an online connection confirms WhatsApp still accepts that link.

Under **Accounts and bots**, filter members by subscription status or suspension. **Suspend account** stops the worker and invalidates browser sessions while keeping settings and the saved link. **Restore access** allows a fresh login. Start the worker separately. Subscription time continues during suspension.

Expand **Account features** to see current settings. Check the features a member may use and choose **Save permissions**. Removing permission switches the feature off and prevents reactivation through the dashboard or WhatsApp commands. Restoring permission leaves it off until the member enables it.

Members see a dashboard reminder during the last 7 days, 3 days and 24 hours of their subscription. Dismissing a reminder hides it for that stage. Renewing recalculates the schedule. These reminders do not send WhatsApp messages.

The **Administration** page also includes an **Audit log** viewer (`/api/admin/audit`) and a **Max concurrent bots** setting (`/api/admin/config`) under **System settings**.

## Architecture

- **`autoviewer.js`** — thin server entrypoint wiring `lib/server/` (`security`, `event-hub`, `worker-manager`, `routes-auth`, `routes-settings`, `routes-admin`, `routes-health`) and `lib/compat-api.js`.
- **`bot_worker.js`** — per-account WhatsApp worker delegating to `lib/worker/` (`socket-config`, `message-utils`, `anti-viewonce`, `anti-delete`, `anti-edit`, `status-handler`, `antilink`, `ai-handler`).
- **`public/`** — zero-build vanilla HTML/CSS/JS SPA using `baileys@7.3.1` on the backend and a CSP-safe Emerald & Slate design system with Light/Dark theme support.

## Common WhatsApp Commands

Both `.ping` and `. ping` work in direct chats and groups. Spacing works with other commands and custom prefixes too. Unknown commands and invalid arguments are ignored silently. Send `.menu` to see commands with their aliases and usage, one entry per line. Send `.help` to learn what each command does, or `.help roll` for a specific example. Aliases and spaced prefixes also work, including `.help vn` and `.help . ping`. Either works in a message or media caption. Command replies use framed headings, including errors and usage hints. ChatAI writes conversational text without the command frame. Native polls and forwarded messages keep their original format. The owner can change the prefix with `.prefix !`. Commands then accept both `!help` and `.help`.

Choose **Command access** on the dashboard or send a mode command from the linked phone. The mode controls who can run commands in direct chats and groups. You can always run owner commands from your linked account.

| Command | Access |
| --- | --- |
| `.mode self` | Only the linked account |
| `.mode private` | The linked account and listed admins |
| `.mode public` | Anyone can run public commands. Admin and owner restrictions still apply. |

Existing self-mode accounts with listed admins move to Private when loaded. Select Self to turn off admin access without deleting the list. Only the owner can change access, manage the admin list, change the prefix, save media or leave a group. Group moderation also requires `.groupadmin on` and WhatsApp admin rights for the sender and linked account.

The menu uses the command registry and your configured prefix. General public menus omit moderation commands. Group tools check current membership and roles when called.

Ordinary replies appear in the chat where you sent the command. Settings, persona and number lists are sent privately. In a group, a successful `.vv` can post media to everyone there; use `.vv2` (aliases `.pvv`, `.rvo`) or reply with a single emoji (such as `👀`) as the owner to reveal privately to your self-chat. Only test with media you have permission to share. WhatsApp may withhold media from linked devices.

To check routing, send `.ping` from the linked phone in a direct chat and a test group. Each should receive one response. Send `.settings` in the group and check that the details arrive privately. A server acknowledgment alone does not confirm delivery to a phone.

- **Automation:** `.autostatus`, `.statusreact`, `.antidelete`, `.antiedit`, `.antivv` (`on/off`, `dm on/off`, `group on/off/reset`, `groups on/off`, `status`)
- **AI Chat:** `.chatai on/off`, `.persona <text>`, `.voicenotes on/off`, `.voicereplies on/off`, `.imageai on/off`
- **Tools:** `.vv`, `.vv2` (private), `.media`, `.save`, `.poll`
- **Group Admin:** `.antilink on/off`, `.tagall`, `.mute`, `.kick`

---

## ChatAI

Set `GROQ_API_KEY` in the server environment or save the key in Administration. Use **Test ChatAI** to send a short sample prompt to Groq with the saved key. The test does not send WhatsApp messages or conversation history.

Enable **Auto-Reply** or send `.chatai on` from your linked phone. Test with an incoming message from another account. In groups, enable `.groupai on` and mention the linked account. Incoming messages and enabled voice notes are processed using Groq. Historical messages do not trigger AI replies.

ChatAI skips standalone one- and two-letter replies except `hi`. Acknowledgements such as `ok`, `okay` and `kk` also stop a pending reply for that speaker. Punctuation and capitalization do not matter. Longer messages such as “Okay, what time?” still get through.

Set an explicit name with `.persona Name: Ama. Keep replies friendly and short.` or enter the same instruction in **AI Persona**. Common name questions use that name locally, then the linked WhatsApp profile name. Without either, ChatAI asks what to be called. Display names of contacts and phone numbers are excluded. Changing the tone preset keeps a leading `Name:` field. Reset removes the persona.

Two optional direct-chat settings are off by default. **Photo Analysis** sends ordinary JPEG and PNG photos up to 3 MiB to Groq. View-once photos are excluded. **Voice Replies** requires **Voice Notes** and sends replies up to 200 characters to Groq for speech synthesis. Longer replies and speech failures fall back to text. These requests may incur provider charges. The dashboard saves these preferences in `users.json`.

## Frontend tests

Run `npm run test:frontend` with Google Chrome installed. You can set `CHROME_PATH` to a different Chromium executable. To use a matching Playwright browser installation, set `FRONTEND_BROWSER=firefox` or `FRONTEND_BROWSER=webkit`. Use `FRONTEND_BROWSER_PATH` for a custom browser executable.

The tests use local pairing fixtures and an isolated dashboard server with temporary accounts. They never pair a WhatsApp account or call Groq.

## Documentation

- [Production Guide](docs/PRODUCTION.md) — VPS, Docker, and Render deployment guides.
- [Operations Guide](docs/OPERATIONS.md) — Backups, updates, and maintenance.

---

## License

Apache-2.0
