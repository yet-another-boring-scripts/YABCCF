# Free keys bot

A Telegram bot for a YABCCF **Production Server**: every person who writes to it gets one key (`ck_...`) for one model
group, with limits you set in `/admin`. Commands: `/key`, `/newkey` (new key, the old one stops working), `/me` (tokens left
today), `/help`.

How it works: for each Telegram id the bot creates an `api` account `tg<id>` in the group (no workspace, no process, no RAM)
and a key named `bot`. It uses only the admin API of your server, keeps no keys of its own and needs no database.
Groups and private chats only: messages in groups are ignored.

## Before you start

1. Production Server mode is **on** (`/admin`). The bot refuses to start otherwise.
2. A model that is reachable from outside: the custom model exists in Settings (for example `gpt-6.1-sol#2`). A `#N` suffix
   is hidden from users: they see and send `gpt-6.1-sol`.
3. `/v1/*` of the server is reachable by the people you give keys to (a domain or a reverse-proxy path). The bot does not
   expose anything itself; put the address in `PUBLIC_API_URL`.
4. A bot token from @BotFather and an admin account of the server (a dedicated one is better than the owner's).

## Run

```bash
export TELEGRAM_BOT_TOKEN=...            # from @BotFather
export YABCCF_ADMIN_USER=bot-admin
export YABCCF_ADMIN_PASS=...
export PUBLIC_API_URL=https://api.example.com/v1
node bot/free-keys-bot.mjs               # Node 20+, no dependencies
```

| Variable | Default | |
| --- | --- | --- |
| `YABCCF_URL` | `http://127.0.0.1:3001` | where the admin API is |
| `FREE_MODEL_PROVIDER` / `FREE_MODEL_ID` | `codex` / `gpt-6.1-sol#2` | the model the group holds (full id) |
| `FREE_GROUP` | `Free` | group name; created on the first start if missing |
| `FREE_DAILY_TOKENS` / `FREE_POOL_TOKENS` / `FREE_PER_MINUTE` | 500000 / 20000000 / 10 | limits of a **new** group |
| `MAX_USERS` | 1000 | sign-ups close above this many accounts in the group |
| `STATE_FILE` | `free-keys-bot.state.json` | Telegram update offset |

The limits are applied only when the bot creates the group. After that change them in `/admin` (Groups); the bot reads
them for `/me`. A disabled account (`active: false`) gets no new keys. Delete the `tg<id>` user in `/admin` to remove a person.

## Limits of this bot

- The day is UTC. Counting is per finished answer, so one request can run over the daily cap (see
  [docs/production-server.md](../docs/production-server.md)).
- One person can make several Telegram accounts. The caps (`MAX_USERS`, the group pool) are what protects the upstream.
- The bot shows the full key once and does not store it; the admin API lists only a preview, so a lost key means `/newkey`.
  (The server itself keeps `ck_` keys as CloudCLI does, in its database, so protect that file.)
