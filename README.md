<div align="center">

# 🤖 Maddix Bot Panel

**Self-hosted WhatsApp bot hosting panel — sell bots, collect Mobile Money, deploy in one click.**

![Node.js](https://img.shields.io/badge/Node.js-20.x-339933?logo=node.js&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?logo=mongodb&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.x-000000?logo=express&logoColor=white)
![Baileys](https://img.shields.io/badge/WhatsApp-Baileys%207.0.0--rc14-25D366?logo=whatsapp&logoColor=white)
![LivePay](https://img.shields.io/badge/Payments-LivePay%20MoMo-FFB000)
![License](https://img.shields.io/badge/License-MIT-blue)

</div>

---

A complete panel for running a WhatsApp bot business: customers register, pick a
plan, pay with MTN or Airtel Mobile Money, and the panel pairs their number and
runs their own bot process for the days they paid for. Admins get live process
control, prices, packages, user management and a payment audit trail.

## ✨ What it does

### 🌐 No domain needed
- Runs out of the box at `http://SERVER-IP:4000` — no DNS, no certificate, no
  reverse proxy.
- CORS accepts bare IP / `localhost` origins and anything matching the incoming
  `Host` header, so adding Apache, nginx or Cloudflare later cannot break the
  plain IP:PORT URL.
- `install.sh` skips nginx and certbot entirely when you leave the domain blank.

### 💳 Payments — Mobile Money that cannot be faked
- **LivePay** collections (UGX, MTN + Airtel) from the customer's own number.
- The webhook is HMAC-verified **and** re-checked against LivePay's
  `transaction-status` before a bot is credited — a signed "success" that the
  provider later refused deploys nothing.
- A poller settles payments when webhooks cannot be delivered.
- `POST /api/admin/payments/reconcile` audits every paid/pending payment against
  the provider and reports (or fixes) mismatches.

### 🗓️ Day bank — pay once, split or move the days
- Buy 30 days and run **one bot for 30 days, or two bots for 15 each**.
- Delete a bot and its **unused days return to the balance**; deploy a new bot
  without paying again.
- Fractions work: 7.5 days per bot is a valid split.

### 🤖 Bot deployment
- One isolated process per customer bot (`bots/<template>/instances/<ID>`), with
  its own data directory and WhatsApp session.
- Pair by code, live logs in the dashboard, restart / stop / delete from the panel.
- Expiry enforcement, automatic resume after a panel restart, stale-process
  cleanup, and a session guard so a reconnect never logs the user out.

### 📅 `.autopost` — schedule anything, anywhere
- Post to **groups, status or channels**, in any combination, on a schedule.
- Wizard: *where → which ones → when → repeat → content*.
- Destinations are listed **by name** — pick by number or just type `@Family`.
- Repeat: once, `7d`, `every 3h`, `5 every 2h`, `3d every 6h`, endless.
- Content: text, photo, video, audio, sticker — with caption.
- Full management menu: pause / resume / edit / show / delete, per job.
- **Delivery proof:** every channel/status post is confirmed with WhatsApp and the
  real error code (e.g. `479`) is reported instead of a blind "ok".
- Status audience control: address book only, or every number the bot knows.

### 🎵 Media & downloads
- `.song <title>` returns an MP3 **as a document named after the track**, with
  zero-maintenance cookies (browser session reuse + POT provider) — no expired
  cookie messages to keep re-pasting.

### 🪄 Branding
- Multi promo-link block on every reply and every caption, styled, editable from
  the panel; channel CTA button on each reply.

### 👑 Admin
- Live bot monitoring, terminal log reader, stop/restart/delete any instance.
- Editable prices and durations per bot type, custom rental packages.
- Award **free bots** to any user, split balances, on/off bots for admins.
- Payment reconciliation and user management.

## 🏗️ Architecture

```
                    ┌──────────────────────────────┐
   browser  ──────► │  frontend/ (static + socket)  │
                    └──────────────┬───────────────┘
                                   │ REST + socket.io
                    ┌──────────────▼───────────────┐        ┌──────────────┐
                    │  backend/ (Express + JWT)     │◄──────►│  MongoDB     │
                    │  routes · services · pollers  │        │  maddix_...  │
                    └───┬──────────────────────┬───┘        └──────────────┘
                        │ spawn() per instance │ webhooks (HMAC)
        ┌───────────────▼──────────────┐       │
        │ bots/<template>/instances/<ID>│      ┌▼─────────────┐
        │  node index.js  (Baileys)     │      │   LivePay    │
        │  session · commands · data/   │      │  (MoMo UGX)  │
        └───────────────────────────────┘      └──────────────┘
```

## 📁 Repository layout

```
backend/            Express API — models, routes, services (LivePay, day bank, deployer)
frontend/           Panel UI (HTML/CSS/JS + socket.io)
bots/bot-one/       Bot template #1 — commands, plugins, Baileys session logic
bots/bot-two/       Bot template #2
scripts/            Maintenance helpers (e.g. downloader health check)
install.sh          One-shot installer for Ubuntu (Node, Mongo, pm2, TLS)
```

## 🚀 Requirements

| Component | Version |
|---|---|
| Node.js | 20.x |
| MongoDB | 6+ (7/8 fine) |
| PM2 | 5+ |
| ffmpeg | any recent (audio) |
| yt-dlp + deno | only for `.song` downloads |
| Optional | nginx + certbot — only if you want a domain and HTTPS |

## ⚡ Quick start

**No domain required.** The panel serves itself at `http://<server-ip>:4000` —
HTTPS and a hostname are optional extras, not prerequisites.

```bash
git clone https://github.com/maddix123/MADDIX-BOT-PANEL.git
cd MADDIX-BOT-PANEL
sudo bash install.sh          # installs Node, MongoDB, pm2
                              # press Enter at the domain prompt to skip TLS
```

Manual install:

```bash
# 1. dependencies
cd backend && npm ci && cd ..
cd bots/bot-one && npm ci && cd ../..

# 2. configuration (never commit this file)
cp .env.example .env
$EDITOR .env          # Mongo URI, JWT secret, LivePay keys, owner number

# 3. run
pm2 start ecosystem.config.cjs
pm2 save
```

Panel: **`http://<server-ip>:4000`** · first admin is created by `install.sh`
(change the password immediately). No domain, DNS record or certificate is
needed for that — open the IP and port from any browser.

If you *do* point a domain at it later, keep the IP working by listing both in
`CLIENT_URL`, or just leave `CLIENT_URL` empty (the default) and the panel
accepts every origin — including `http://IP:4000`.

## 🛠️ Configure your own instance

Nothing of the original owner's account ships here — no LivePay account number,
API key, webhook secret or MoMo details, and every phone number, channel link and
promo URL is a placeholder. See **[CONFIGURATION.md](CONFIGURATION.md)** for the
complete walkthrough: LivePay keys + webhook + IP whitelist, prices and packages,
owner number, branding and promo links, bot templates, HTTPS and a go-live
checklist.

## 🔧 Environment variables

| Variable | Purpose |
|---|---|
| `PORT` | API port (default `4000`) |
| `MONGODB_URI` | Mongo connection string (`maddix_portal_v2` database) |
| `JWT_SECRET` | token signing key — long and random |
| `LIVEPAY_API_KEY` | LivePay API token |
| `LIVEPAY_ACCOUNT_NUMBER` | LivePay collection account |
| `LIVEPAY_WEBHOOK_SECRET` | HMAC secret for `x-webhook-signature` |
| `LIVEPAY_TTL_MINUTES` | how long an unpaid request stays pending |
| `PUBLIC_URL` | how the panel reaches itself, e.g. `http://1.2.3.4:4000` (webhooks) |
| `CLIENT_URL` | optional comma separated origin allowlist; **empty = allow all**, which is what IP-only installs need |
| `OWNER_NUMBER` | bot owner's WhatsApp number (owner-only commands) |
| `BRAND_OWNER_NUMBER` | number shown in branding/CTA text |
| `CHANNEL_JID` | WhatsApp channel used by the CTA button |

`.env` is git-ignored. `bots/*/data/`, `bots/*/instances/` and any
`baileys_store.json` are ignored too — session material never leaves the server.

## 💬 Bot commands (owner)

| Command | What it does |
|---|---|
| `.autopost` | menu: post something new, or manage existing jobs |
| `.autopost list` | jobs with ids; pick one by number to act on it |
| `.autopost pause/resume <id\|all>` | stop or restart posting, keep the job |
| `.autopost edit <id>` | where / when / repeat / content / text |
| `.autopost delete <id\|all>` | remove the job and its saved media |
| `.autopost channels` | every channel + your role there |
| `.autopost audience` | status recipients: contacts or everyone known |
| `.autopost selftest` · `undo` | throwaway channel test / delete the last post |
| `.end autopost` | cancel any step of the wizard |
| `.song <title>` | MP3 delivered as a document named after the track |
| `.menu` / `.help` | command list |

## 🌐 API overview

| Group | Base | Notes |
|---|---|---|
| Auth | `/api/auth` | register, login, reset |
| User | `/api/user` | dashboard, balance, profile |
| Bots | `/api/bot` | deploy, list, restart, stop, delete, `from-days` |
| Payments | `/api/payments` | `initiate`, status, history |
| Webhooks | `/api/webhooks/livepay` | HMAC-signed, no auth |
| Admin | `/api/admin` | bots, users, prices, packages, logs, `payments/reconcile` |

## 🩺 Operations

```bash
pm2 logs maddix-portal-v2            # panel logs
pm2 restart maddix-portal-v2         # deploy a change
curl -X POST -H "Authorization: Bearer <admin-token>" \
  http://127.0.0.1:4000/api/admin/payments/reconcile   # audit vs LivePay
mongodump --db maddix_portal_v2 --out /root/backups/$(date +%F)
```

Autopost state lives in `bots/<template>/instances/<ID>/data/autopost.json`
(+ `autopost-media/`). Payment state is in Mongo. Bot sessions are in
`bots/*/instances/<ID>/auth/`. **Back up Mongo and the instance directories.**

## 🔐 Security notes

- Never commit `.env`, keys or session folders — `.gitignore` blocks them.
- Put the panel behind HTTPS; keep the admin password strong and unique.
- LivePay webhooks are HMAC-verified **and** re-confirmed with the provider before
  any credit.
- Commands that can post to channels or read download media are **owner-only**.
- Revoke any token you paste into a chat after use.

## 📄 License

MIT — see [LICENSE](LICENSE). WhatsApp automation relies on
[Baileys](https://github.com/WhiskeySockets/Baileys); use it within WhatsApp's
terms.

<div align="center"><sub>Built with Node.js, MongoDB and a lot of patience for WhatsApp.</sub></div>
