<p align="center">
  <img src="public/brand.svg" width="52" height="52" alt="AutoViewer">
</p>

<h1 align="center">AutoViewer</h1>

<p align="center">
  Lightweight multi-user WhatsApp automation platform with a real-time web dashboard.
</p>

> Uses the unofficial WhatsApp Web API via Baileys. Use responsibly and at your own risk.

## Features

- **Auto Status & Reactions** — View statuses automatically and react with emojis.
- **Message Recovery** — Anti-delete, anti-edit alerts, and view-once media retrieval (`.vv`, `.vv2`).
- **ChatAI (Groq)** — Auto-reply with custom persona, voice-note transcription, and optional voice/photo replies.
- **Group Moderation** — Anti-link protection, member tools, announcements, and polls.
- **Real-Time Multi-User Dashboard** — QR or pairing-code login, per-user settings, live SSE updates, Light/Dark mode, and admin controls.

## Quick Start

Requires **Node.js >= 22.13**.

```bash
git clone https://github.com/webyter/autoviewbot.git
cd autoviewbot
npm install
cp .env.example .env
npm start
```

Open `http://localhost:3000`. The first account registered becomes the admin.

## Configuration

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | Dashboard port | `3000` |
| `SESSION_SECRET` | Session signing secret | Auto-generated |
| `GROQ_API_KEY` | Groq API key for ChatAI & voice transcription | *(Optional)* |
| `INVITE_CODE` | Comma-separated invite codes | *(Optional)* |
| `PUBLIC_URL` | Public URL for invite links & keep-alive | *(Optional)* |

See [`.env.example`](.env.example) for all options.

## Commands

- **Automation:** `.autostatus`, `.statusreact`, `.antidelete`, `.antiedit`, `.antivv`
- **AI:** `.chatai`, `.persona`, `.voicenotes`, `.voicereplies`, `.imageai`
- **Tools:** `.vv`, `.vv2` (private), `.media`, `.save`, `.poll`
- **Groups:** `.antilink`, `.tagall`, `.mute`, `.kick`

Send `.menu` or `.help <command>` in WhatsApp for full usage.

## Docs & License

- [Production Guide](docs/PRODUCTION.md) · [Operations Guide](docs/OPERATIONS.md) · [Changelog](CHANGELOG.md)
- Licensed under [Apache-2.0](LICENSE).
