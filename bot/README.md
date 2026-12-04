# Keys bot

A Telegram bot for a YABCCF **Production Server** that hands out and sells API keys (`ck_...`) for one model, in five tiers.
For every person it creates an `api` account (`tg<id>`) on the server: no workspace, no process, no RAM. The server spends the
token balance and stops a key at zero; the bot fills the balance and moves the person between model groups.

| Tier | How to get it | Tokens | Requests at once |
| --- | --- | --- | --- |
| 1 Trial | `/key`, no application | 10M once | 1 |
| 2 Member | 3 days in the bot and a subscription to the channels (`/upgrade`) | 100M once, then 5M a day with `/checkin` | 1 |
| 3 Approved | `/apply`, the owner approves | 500M once, then 50M a day with `/checkin` | 1 |
| 4 Verified | `/strict`: three answers and a selfie, the owner approves | balance set to 1B every week | 2 |
| 5 Paid | `/buy` with Telegram Stars or crypto (@CryptoBot / @send) | no limit | 5 |

"Requests at once" are model calls running at the same moment (a sub-agent starts several). An extra simultaneous request is
sold as a separate product (`/buy`, `SLOT_PRICE_*`), or set by hand in `/admin` (Extra slots). Tokens are counted from the
upstream `usage` (input plus output), when an answer ends.

Check-ins reset at 00:00 UTC. Tier 4 does not add up: each week the balance is *set* to 1B. Paid time and extra slots expire
after `PAID_DAYS` (30) and the person falls back to the highest tier they earned, balance untouched.

## Before you start

1. Production Server mode is **on** (`/admin`). The bot refuses to start otherwise.
2. The model exists in Settings as a custom model, for example `gpt-6.1-sol#2`. A `#N` suffix is hidden from people: they see and
   send `gpt-6.1-sol`.
3. `/v1/*` of the server is reachable by the people you give keys to (a domain or a reverse-proxy path). The bot exposes
   nothing itself; put the address into `PUBLIC_API_URL`.
4. A bot token from @BotFather, and an admin account of the server for the bot (a dedicated one, not yours).
5. For tier 2: the bot is an **administrator** of every channel in `REQUIRED_CHANNELS` (Telegram only lets admins check members).

## Run

```bash
export TELEGRAM_BOT_TOKEN=...   YABCCF_ADMIN_USER=bot-admin   YABCCF_ADMIN_PASS=...
export PUBLIC_API_URL=https://api.example.com/v1
export OWNER_CLAIM_CODE=some-secret            # then send "/owner some-secret" to the bot once: you receive the applications
node bot/keys-bot.mjs                          # Node 22+, no dependencies
```

On the first start the bot creates the groups `Tier 1 Trial` ... `Tier 5 Paid` (the model, the concurrency, whether the group spends
the balance). After that `/admin` owns them: change limits, models and names there.

| Variable | Default | |
| --- | --- | --- |
| `YABCCF_URL` | `http://127.0.0.1:3001` | where the admin API is |
| `MODEL_PROVIDER` / `MODEL_ID` | `codex` / `gpt-6.1-sol#2` | the model every tier holds (full id) |
| `REQUIRED_CHANNELS` | none | `@channel,@other` for tier 2; empty = only the 3 days |
| `OWNER_ID` / `OWNER_CLAIM_CODE` | none | who receives applications; the claim code works once |
| `MAX_PEOPLE` | 5000 | accounts the bot may create |
| `STATE_DB` | `keys-bot.sqlite` | the bot's memory (tiers, applications, payments) |
| `PAID_DAYS` | 30 | length of a purchase |
| `PRICE_STARS`, `PRICE_USDT` | none | unlimited tier; a product without a price is not offered |
| `SLOT_PRICE_STARS`, `SLOT_PRICE_USDT` | none | one extra simultaneous request |
| `CRYPTO_PAY_TOKEN`, `CRYPTO_PAY_URL` | none, `https://pay.crypt.bot/api` | create the app in @CryptoBot or @send with `/pay` |

Payments: Stars need nothing else. Crypto invoices are polled every 30 s, so no webhook or open port is needed. More providers
(Platega) plug in next to Stars and Crypto Pay in `keys-bot.mjs` (`offers`, `startPayment`, `tickNow`).

## Honest limits

- Tokens are counted when an answer ends, so one request can run over the balance and parallel ones more. The balance floors at 0.
- One person can make several Telegram accounts and take the trial and tier 2 each time. `MAX_PEOPLE` and the model group's
  daily pool (`/admin`) protect the upstream; there is no phone or payment check.
- The selfie is forwarded to the owner's chat and not kept by the bot (Telegram keeps it in that chat).
- The bot shows the full key once and does not store it. The server keeps `ck_` keys as CloudCLI does, so protect its database.
- Tokens decided while the server is unreachable are stored in the bot's memory and credited by the next tick.
