# CloudCLI Production Server mode

Status: stage 1 implemented (server, admin API, `/admin` page, instances, model groups), covered by `tests/production.test.mjs`.
Not done yet: the DANGER ZONE switch inside the chat app's Settings (needs a client build); the switch lives on `/admin` until then.
Stage 2 (page customization) is planned, see the end.

## Decisions (from the owner, 2026-12-04)

1. Every account has its own chats and projects.
2. Model groups: the admin creates groups (for example "Claude Code" with the Claude models, "GPT" with the Codex models)
   and gives each account one group. An account only sees and can only use the models of its group.
3. The mode is a flag in Settings → Options → DANGER ZONE. It is off by default, so the current single-user login is
   unchanged until someone turns it on.
4. Nobody enters another person's account. Admins can reset passwords, nothing more (no impersonation, no "login as").
5. Open registration stays closed. New accounts are created by an admin in the panel.
6. The first existing user becomes the admin (the lowest-id active user, when no admin exists).

## Endpoints

| Path | What | Auth |
| --- | --- | --- |
| `/api/...` | panel and app API (JSON) | login token (JWT) |
| `/api/admin/...` | users, groups, API keys, mode (admin only) | admin JWT |
| `/v1/messages`, `/v1/models` | Anthropic-compatible models | `ck_` key |
| `/v1/chat/completions`, `/v1/responses` | OpenAI-compatible models | `ck_` key |
| `/admin` | admin panel page | admin login |
| `/chat` | chat page | login |

On `/v1` a custom model whose id ends in `#N` (for example `gpt-6.1-sol#2`, a second account for `gpt-6.1-sol`) is listed
and accepted without the suffix. A request for the plain name goes to the first model of that name the key may use; the
exact id always works too, and an exact match the key may use wins. Group items name the full id (`gpt-6.1-sol#2`).

`/api/admin` is the API of the panel: everything the panel does can be done with it, including creating `ck_` keys
for `/v1` (`POST /api/admin/users/:id/api-keys`).

## Limits of a group

A group can carry limits (empty = unlimited), set in the panel or with `limits` on `POST`/`PATCH /api/admin/groups`; a limit that
is not mentioned in a `PATCH` keeps its value:

| Limit | Counts | Resets |
| --- | --- | --- |
| `dailyTokens` | tokens (input + output) per user | 00:00 UTC |
| `poolTokens` | tokens of the whole group | 00:00 UTC |
| `perMinute` | requests per user (in memory) | sliding minute |
| `concurrent` | requests per user running at the same moment (a stream counts until it ends), plus the user's `extraConcurrent` | when they finish |
| `useBalance` | every answer is paid from the user's token balance; an empty balance stops the key | never (the balance is filled by hand or by the bot) |

Over a limit `/v1` answers 429: `rate_limit_error` with `retry-after`, or `insufficient_quota` for an empty balance. Tokens are
counted when an answer ends, from the `usage` of the upstream reply (JSON or stream; estimated as bytes/4 when the upstream
sends none), so one request can overshoot a cap and parallel requests overshoot more (shortcut: no reservation). Admins are
never limited or counted. `GET /api/admin/users/:id/usage` returns today's tokens and requests, the group limits, the balance,
`extraConcurrent` and the pool total. `POST /api/admin/users/:id/balance` takes `{add: n}` (negative takes away) or `{set: n}`;
`PATCH /api/admin/users/:id` takes `extraConcurrent` (0 to 100).

## Keys bot

[`bot/keys-bot.mjs`](../bot/README.md) is a Telegram bot with five tiers (a trial, two free tiers earned by time and check-ins,
one by an application with a selfie, and a paid one). It talks only to `/api/admin`, `/v1` and Telegram.

## Rules

- Mode off: `/api/admin/*` answers 404 except `GET /api/admin/status` and the switch `PUT /api/admin/mode`
  (allowed for any admin; the only user counts as admin). Nothing else changes. Users with the `user` role cannot sign in,
  use `/api`, `/v1` keys or WebSockets while the mode is off.
- Mode on: `users.role` is `admin`, `user` or `api`. A user without a group has no models (least privilege).
  The last active admin cannot be removed, demoted or deactivated.
- The `api` role is for key holders only: no workspace, no instance process, `/api` answers 403 `API_ONLY` and WebSockets
  are refused. Such an account costs no RAM, so it is the role for handing keys to many people.
- A `ck_` key belongs to a user. `/v1` checks the model against the group of the key's owner.
- Passwords are hashed with the same bcrypt code as the login. A reset forces nothing else; old tokens stay valid
  until they expire (shortcut: no token revocation list yet).

## Isolation (separate processes, not a sandbox)

The main server is a gateway. Admins use the main server with their own data, as before. Every other user gets
their own CloudCLI process ("instance"), started on the first request and kept until the admin stops it or the server stops:

- own `HOME` (`~/.cloudcli/users/<id>/home`, so own `~/.claude`, `~/.codex`, projects and chats), own database,
  own workspace folder, listening on `127.0.0.1` on a free port;
- platform mode: no login of its own, the gateway has already checked the user and passes a per-start secret
  (`x-yabccf-gateway`); the instance refuses everything without it (HTTP and WebSocket, `/health` excepted);
- the gateway (`/api` middleware and a WebSocket upgrade dispatcher) decides by the token or `ck_` key on each request:
  admin or no credentials stay on the main server, a non-admin is piped to their instance. A user's own `/v1` keys
  (`/api/settings/api-keys`) stay on the main server because `/v1` runs there;
- the instance gets a whitelisted environment (PATH, locale, proxies), never the main server's provider keys.

Models: a group is a list of `{provider, modelId}`; `modelId` `*` means every model of the provider. For each user the
gateway writes into the instance database the custom models of the group, pointing at this server's `/v1` with an
internal key of that user (named `instance`), so the upstream keys never leave the main server and the group is enforced
again on `/v1`. The instance also stores the allowance and hides or refuses any other model (built-in subscription
models included). Changing a group or a user's group updates running instances without a restart.

Limits to know:

- Logical separation only: all processes run as one OS user, so an agent with shell access in one instance could read
  another user's folder. Real separation needs one OS user or container per account.
- Built-in subscription logins (Claude, Codex) are per instance, so each user signs in to their own. The admin shares paid
  access through custom API-key models placed in groups.
- About 130 MB of memory per running instance. The number of running instances is capped by `YABCCF_MAX_INSTANCES`
  (default 10); there is no idle shutdown yet, the admin stops an instance in the panel.
- A user cannot add custom models of their own inside the instance: only the models of the group are usable.
- Per-user plugins (for example yabtsp) are not installed into user instances.
- Deleting a user keeps their folder on disk unless `?purge=true`.

## Stage 2: page customization

Any page (login, `/chat`, `/admin`, settings) can change its look: per-page theme and CSS overrides, stored per
account with an admin default for the whole server. Details are decided after stage 1 (how far the layout may change,
and whether overrides may carry scripts).
