# Make it yours — full setup guide

Every brand value, payment credential and phone number in this project is a
**placeholder**. Nothing of the original owner's account ships in this repo: no
LivePay account number, no API key, no webhook secret, no bank or MoMo details.
You bring your own.

Work through this once and the panel is fully yours.

---

## 1. Panel basics

```bash
cp .env.example .env
```

| Set this | To |
|---|---|
| `PORT` | the port the API listens on (default `4000`) |
| `MONGODB_URI` | e.g. `mongodb://127.0.0.1:27017/maddix_portal_v2` |
| `JWT_SECRET` | a long random string — `openssl rand -hex 32` |
| `PUBLIC_URL` | how the panel reaches itself: `http://1.2.3.4:4000` is fine, no domain needed |
| `CLIENT_URL` | optional. Empty (default) = accept any origin. Set it only to lock the panel down, e.g. `https://panel.example.com,http://1.2.3.4:4000` |

`install.sh` writes these for you and asks for the admin email, the admin
password, your WhatsApp number and — optionally — a domain.

### Domain? Not required

Out of the box the panel is reachable at **`http://YOUR-SERVER-IP:4000`**:

```
PORT=4000
PUBLIC_URL=http://YOUR-SERVER-IP:4000
CLIENT_URL=
```

`CLIENT_URL` empty means "accept any origin". Even when you set it, the panel
still accepts bare-IP origins and origins matching the request's `Host` header,
so `http://IP:4000` never stops working after you add a domain.

Only steps 8 (HTTPS) in this guide need a domain — skip it and everything else
works over plain HTTP. The one exception is the LivePay **webhook**, which needs
a URL LivePay can reach: point it at `http://YOUR-SERVER-IP:4000/api/webhooks/livepay`
if LivePay accepts plain HTTP for your account, otherwise use a domain/tunnel.
The panel also polls LivePay every 20 s, so payments still settle without a
webhook.

First login: the admin account created by `install.sh`
(`ADMIN_EMAIL` / `ADMIN_PASSWORD`). **Change the password immediately** after
logging in.

---

## 2. Payments — your own LivePay account

1. Create an account at **https://livepay.me** (the SDK this project uses is
   `codrone/livepay`). Note your **account number** (looks like `LP#############`).
2. Create an **API key** in the LivePay portal and copy it.
3. In the LivePay portal → webhooks, add a **Collection** webhook pointing to:

   ```
   https://YOUR-PANEL-DOMAIN/api/webhooks/livepay
   ```

   LivePay allows **one Collection webhook per account**, so this URL replaces any
   other you had.
4. Copy the **webhook signing secret** it shows you.
5. Whitelist your server's IP — LivePay requires IP whitelisting.
6. Fill in `.env`:

   ```env
   LIVEPAY_API_KEY=your_api_key
   LIVEPAY_ACCOUNT_NUMBER=LP#############
   LIVEPAY_WEBHOOK_SECRET=your_signing_secret
   LIVEPAY_TTL_MINUTES=30
   ```

7. Restart: `pm2 restart maddix-portal-v2`.

How the money is confirmed:

- the webhook signature is verified (`x-webhook-signature: t=…,v=…`, HMAC-SHA256
  over the callback URL + timestamp + sorted payload values),
- the payment is then **re-checked against `GET /transaction-status`** — a signed
  "success" that the provider reports as failed credits nothing,
- a poller keeps checking while the prompt is still pending,
- `POST /api/admin/payments/reconcile` (admin token) audits every paid/pending
  payment against LivePay; add `?fix=1` to correct mismatches.

---

## 3. Prices and plans

Log in as admin → **Admin → Bots / Packages**:

- set the **price** and **duration** for each bot template (bot-one, bot-two),
- or create custom **packages** (e.g. "VIP 7 days") with their own price and days,
- prices are stored in Mongo, so no redeploy is needed.

Payments in this codebase are UGX (MTN + Airtel). The amount charged comes from
the plan the customer picks.

---

## 4. Branding, owner number and links

`OWNER_NUMBER` gates owner-only commands (`.autopost`, admin tools). Set it to
**the WhatsApp number that will run the bot** — the number stays empty until you
set it, on purpose.

```env
OWNER_NUMBER=256700000000          # the bot's own number, digits only
BRAND_OWNER_NUMBER=256700000000    # the number printed in branding text
CHANNEL_JID=                       # e.g. 1203630xxxxxxxxx@newsletter
```

Everything else is editable from **Admin → Bot Branding** (written into each bot
instance's `.env` at deploy time):

| Setting | Meaning |
|---|---|
| `BOT_NAME`, `BOT_OWNER` | how the bot introduces itself |
| `PACKNAME`, `AUTHOR` | sticker watermark |
| `CHANNEL_LINK` | WhatsApp channel behind the CTA button |
| `GROUP_LINK` | support group invite (optional) |
| `PROMO_LABEL`, `PROMO_URL` | one-off promo line (optional) |

Promo links (the "QUICK LINKS" block appended to every reply) are managed in the
panel as a list — add your own label, icon and URL, or switch the styling to
plain.

### Posting to your own channel

For `.autopost` → channel, the bot's number must be an **admin** of that channel
(*Channel info → Admins*). Check with `.autopost channels` — it prints your role.
Media posts to channels also need the newsletter media patch described in the
Baileys note below.

---

## 5. Bot templates

Each template lives in `bots/bot-one` and `bots/bot-two`. When a customer hires a
bot, the panel copies the template into `bots/<template>/instances/<ID>/`, writes
an `.env` with their number and branding, and starts it with `node index.js`.

Requirements per template:

```bash
cd bots/bot-one && npm install
cd ../bot-two && npm install
```

Optional but recommended: `ffmpeg`, `yt-dlp` and `deno` for the media download
commands.

### Baileys version note

The bots run `@whiskeysockets/baileys@7.0.0-rc14`. Two patches are needed on that
release and both are small, documented code edits in `node_modules` (they are not
committed here because `node_modules` is ignored):

1. **Connection validation** — in `lib/Utils/validate-connection.js` set
   `passive: false` and remove the `lidDbMigrated: false,` line; in
   `lib/Socket/socket.js` drop the `await` from `noise.finishInit()`.
2. **Channel media (WhatsApp ack error 479)** — newsletter uploads must use
   `/newsletter/newsletter-*` paths, omit `url` from the media proto, and set the
   `mediatype` attribute on the `plaintext` node. This is upstream issue
   `WhiskeySockets/Baileys#2199`.

Without patch 2, images sent to a channel are accepted and silently dropped.

---

## 6. HTTPS

`install.sh` configures nginx + certbot for the domain you give it. If you do it
by hand: reverse-proxy `127.0.0.1:4000`, keep the webhook path public (LivePay
must reach it), and keep `/admin` behind normal auth.

---

## 7. After setup checklist

```bash
pm2 status                       # panel online
curl -s -X POST http://127.0.0.1:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"YOUR_ADMIN_EMAIL","password":"YOUR_PASSWORD"}'   # 200 + token
```

- [ ] admin password changed
- [ ] `.env` filled in and not committed
- [ ] LivePay keys + webhook + IP whitelist in place
- [ ] prices set in the admin panel
- [ ] `OWNER_NUMBER` set, bot paired, owner commands answer
- [ ] channel/status posting verified with `.autopost selftest`
- [ ] Mongo + instance directories in your backup routine
