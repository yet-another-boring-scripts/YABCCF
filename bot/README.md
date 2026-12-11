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
| 5 Paid | `/buy` with Telegram Stars | no limit | 5 |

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
| `PRICE_STARS` | none | unlimited tier; a product without a price is not offered |
| `SLOT_PRICE_STARS` | none | one extra simultaneous request |
| `REF_ON` | on | `0` turns the referral rewards off (see Telegram's rules below) |
| `REF_TIERS` | `2=1,3=3,4=6` | early tiers for the inviter: tier=counted friends needed (tiers 2 to 4 only; past tier 4 a friend brings tokens only); `none` turns it off |
| `SITE_PRICE_RUB` | 200 | roubles for 5 billion tokens, which is the unlimited tier for `PAID_DAYS`; any whole half-billion pack costs its share (40 ₽ per billion). The prices show on the site with or without cisPay; the order button needs cisPay |
| `SITE_ULTRA_RUB` | 550 | roubles for "Ultra" on the site: the unlimited tier for `PAID_DAYS` + 5 more requests at once + the premium models (one order) |
| `SITE_SLOT_LADDER` | `100,75,50,45,40,35,30` | roubles for the 1st, 2nd, ... extra request at once a person owns (the last price repeats, 30 slots at most); the page shows only the total of the chosen count |
| `PREMIUM_MODELS` | none | ids `premium/<name>` (records of the pool, paid for by the owner): only a person with a paid subscription (bought, or the 💎 button) gets them, in the groups «Tier 5 Paid Premium» / «Tier 6 Elite Premium»; a tier given by hand is not a paid subscription. An id with «claude» in its name is served on `/messages`, others on the OpenAI formats |
| `FRONTIER_FROM` | 1 | first tier that gets the frontier models (`FRONTIER_MODELS` / the panel list); 1 = every model on every tier, the tier quotas still apply |
| `PREMIUM_DAILY_TOKENS` | 3000000 | tokens a day per person and premium model; `0` = no cap |
| `DONATE_FIRST` / `DONATE_DAILY` / `DONATE_SHARE_PERCENT` | 1000000 / 500000 / 75 | `/reg` (a key from an account registered via the owner's referral link): tokens at the first request through the key, per day it works, and the % of tokens that pass; referral links per provider host: kv `donate:refs` = `{"host":"url"}` |
| z.ai keys (code constants `Z_*`) | host `api.z.ai` | owner-only `/zkey @name KEY` hands in a Coding Plan key for a person (a key the provider does not accept yet waits in kv `donate:wait`, retried every 10 minutes for 3 days); `/zkeys` is the ledger. The first payment per key is 1M, 30M from the person's 5th key, 50M from the 20th (which also gives tier 4); every 2 working keys add +1 simultaneous request while they work |
| `GITHUB_BONUS` | 5000000 | tokens for `/github` (a GitHub account 12+ months old, proven by a personal code in its bio; one GitHub account = one bonus); `0` turns it off |
| `GITHUB_MONTHS` | 12 | minimum GitHub account age, for `/github` and for the website key (which needs a GitHub account with a personal code in its bio; one GitHub account = one key) |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | none | a GitHub OAuth app turns on «Войти через GitHub» on the site (callback `<SITE_URL>/auth/github/callback`, no scopes); a returning GitHub account just logs in (a 30-day cookie; the key stays). The site and the bot are one account: `/github` in the bot (or «Привязать GitHub» on the site) attaches a GitHub, «Привязать Telegram» on the site + `/link <code>` in the bot attaches a Telegram; balance, tier and the daily check-in are shared, and the referral program (`?ref=<id>` links) works on the site too. Without them the site uses the code-in-bio way |
| `POW_BITS` | 18 | difficulty of the browser puzzle behind the website sign-up without OAuth |
| `GITHUB_TOKEN` | – | optional GitHub token (raises the 60/h unauthenticated limit) |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` / `WEBHOOK_PORT` | none / none / 8788 | webhook instead of long polling (see below) |

Webhook (optional): with `WEBHOOK_URL` (an https address that forwards to `WEBHOOK_PORT` of this machine, e.g. a secret path on your reverse proxy with the
prefix stripped) and `WEBHOOK_SECRET` (16-256 characters of `A-Za-z0-9_-`, checked on every request) Telegram pushes the updates to the bot. At start the bot
sends a test request to the address through the internet and only then registers it; if that fails, or Telegram keeps failing to deliver for 6 minutes, the bot
goes back to long polling by itself. Without `WEBHOOK_URL` it polls as before.

Payments: Stars only. Telegram's bot terms (6.2) allow digital goods to be sold for Stars alone; crypto and card payments inside the bot were removed because a bot that takes other payment is terminated.

## Bring Your Key (`/byok`)

A person brings an https endpoint and a key for one of our models. The server tries the key
with one small request and keeps it as a **private** custom model (`byok-xxxxxxxx`, reachable by admin keys only). While it is private the
person has a temporary tier 4; the owner gets buttons: *Оригинал* (the record becomes `name:ABK#N`, Allow Bring Key: it serves only requests for `name:ABK`, never the plain name, because the endpoint's owner can read the prompts; the person gets tier 5),
*Подделка* (the record is deleted), *Спросить модель* (asks it who it is). Every `BYOK_CHECK_MINUTES` (10) the key is tried again: 3 failures
in a row, or a refused key, switch the person's tier off and take a verified record out of the pool; the next successful check brings both back.
Endpoints must be https and resolve to public addresses; the key is never stored in the bot (only its hash, to refuse the same key twice).
The server side is `/api/admin/byok*` (`production/byok.js`).

## Languages (`/lang`)

The bot speaks Russian and English. A new person gets English when their Telegram app language is not one of ru, uk, be, kk, uz, ky, tg, az, hy, ka (and Russian when Telegram sends no language); `/lang` or the "Язык / Language" button switches it at any time, also before the channel gate. The choice is kept in the bot's `kv` (`lang:<tg id>`) and removed by `/forget`. The command list ("/" menu) follows it: default and `en` lists are published at start, and a chat-scope list is set when someone switches. Admin panel, owner messages (applications, `/verify` reports) and the application questions the owner reads stay Russian. A new language is one more `en`-style argument pair in `keys-bot.mjs` / `byok.mjs`: user texts are written as `t('ru', 'en')`.

## Honest limits

- Tokens are counted when an answer ends, so one request can run over the balance and parallel ones more. The balance floors at 0.
- One person can make several Telegram accounts and take the trial and tier 2 each time. `MAX_PEOPLE` and the model group's
  daily pool (`/admin`) protect the upstream; there is no phone or payment check.
- The selfie is forwarded to the owner's chat and not kept by the bot (Telegram keeps it in that chat).
- The bot shows the full key once and does not store it. The server keeps `ck_` keys as CloudCLI does, so protect its database.
- Tokens decided while the server is unreachable are stored in the bot's memory and credited by the next tick.

## Admin panel (`/admin`)

The owner (and the admins the owner adds) get a button menu inside Telegram. Nothing needs a restart:

- **Users**: list with filters (all, with key, paid, banned, new, by tier), search by id, @username or name. A card shows the tier,
  balance and today's usage from the server, the key preview, slots and check-in. Buttons: add / subtract / set tokens (`5m`, `500k`,
  `2,5 млн`, `1b`), change tier (up gives the tier's reward, down only moves), unlimited +7/+30/+90 days or off, extra slot +1/−1,
  reset check-in, revoke the key, write to the person, ban / unban (also switches the server account off), delete the account.
- **Applications**: pending tier 3/4 applications with approve / reject (admins may decide, not only the owner).
- **Payments**: the last 10; a pending one can be accepted by hand or cancelled.
- **Statistics**, **Server** (connection, groups and their limits, credits waiting, run the clock now, re-check everyone's group,
  restart the bot) and **Log** of every admin action.
- **Tiers and limits**: reward, check-in, weekly amount and simultaneous requests per tier (the last goes to the server group at
  once), days in the bot before tier 2, channels for tier 2.
- **Prices and payment**: prices in ⭐ for both products, paid days.
- **Settings / ENV**: every setting with its current value (secrets masked); the editable ones are marked ✏️ when the panel
  overrides the env file. Also the switch for new keys (`SIGNUPS=closed` in the env file does the same at start).
- **Broadcast**: to everyone or a group (banned people are skipped); a preview first, then it is sent in the background at about
  20 messages a second.
- **Admins** (owner only): add or remove admins by Telegram id.

Values set in the panel are stored in the bot's SQLite file and win over the env file; "reset panel changes" clears them (the env
values come back after a restart). The Telegram token, the server login, the model and the state file stay in the env file.
At start the bot puts each tier's simultaneous-request limit on the server group, so a value changed by hand in the web `/admin`
is overwritten by the bot's own. Keep the SQLite file private (0600).

## Referrals (`/ref`)

Everyone gets a link `https://t.me/<bot>?start=ref<their id>`. A person who opens the bot for the first time through it is tied to the inviter.
After `refHours` (1 h), once the friend has made at least one request to the model and is a member of the tier-2 channels (`REQUIRED_CHANNELS`, checked at that moment; the bot must be an admin there), the inviter gets 100M tokens and the friend 50M. Paid once per friend; an inviter is paid for at most `refMax` (50) friends, the friend still gets the bonus; pending links expire after 14 days; a banned inviter or friend cancels it.
Amounts, hours, the cap and the on/off switch are edited in `/admin` → 🤝 Рефералка (saved in the bot's database, not in env). The server's `/users/:id/usage` reports `totalRequests` for this (round 38 or later).
Limits: it cannot tell one person with several Telegram accounts from several people; the conditions (an hour, channels, a request, the cap) only make farming slower.

## Тиры: реформа

- Токены: тир 1 — 2 млн, тир 2 — 10 млн (+1 млн за чек-ин), тир 3 — 50 млн (+5 млн), тир 4 — 150 млн в неделю; тир 5 и 6 без лимита.
- Заявку (`/apply`) может подать только тир 2 и выше.
- Модели открываются вместе с тиром: поле `model_tiers` в `/admin` (`имя=тир`). Не указанная модель — с тира 1, фронтир — с тира 4.
- Провайдеры открываются вместе с тиром: поле `provider_tiers` (`хост=тир`). Ниже этого тира группа получает `except-host` для хоста.
- Уже выданные балансы не уменьшались.

## Telegram's rules (bot developer terms, checked 2026-12-07)

What the bot does about them, and what stays your job:

- Digital goods: Stars only (6.2). The bot has `/paysupport`, which Telegram requires of a bot that sells for Stars.
- No unsolicited messages (5.2b): nobody is written to who blocked the bot (until they write first); broadcasts only reach people who started the bot; sending stays under 1 message/s per chat, 3 s per group, and waits out `retry_after`.
- Social growth manipulation (5.2d) is forbidden. Required channel subscriptions are off. The referral rewards are on at the owner's decision; if Telegram objects, `REF_ON=0` or the panel switch turns them off.
- Privacy (4): `/privacy` says what is kept and that requests go to third-party model providers; `/forget` deletes a person (account, key, applications, own keys). Set a privacy policy link in @BotFather (the bot cannot do that).
- Do not name or brand the bot after Telegram, and do not describe models as something they are not (5.2c, 5.2d).
- Reselling access to third-party AI services is the grey zone (5.2h): Telegram decides what is "questionable"; code cannot fix that.
