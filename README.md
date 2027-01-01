<p align="center"><img src="assets/icon.png" width="128" alt=""></p>

<p align="center">
  <a href="https://github.com/yet-another-boring-scripts/YABCCF/stargazers"><img src="https://img.shields.io/github/stars/yet-another-boring-scripts/YABCCF?style=flat&logo=github" alt="Stars"></a>
  <a href="https://github.com/yet-another-boring-scripts/YABCCF/releases"><img src="https://img.shields.io/github/v/release/yet-another-boring-scripts/YABCCF?filter=client-v*&label=client" alt="Client release"></a>
  <a href="https://github.com/yet-another-boring-scripts/YABCCF/actions/workflows/client-check.yml"><img src="https://img.shields.io/github/actions/workflow/status/yet-another-boring-scripts/YABCCF/client-check.yml?label=client%20check" alt="Client check"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/yet-another-boring-scripts/YABCCF" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/yet-another-boring-scripts/YABCCF/commits/main"><img src="https://img.shields.io/github/last-commit/yet-another-boring-scripts/YABCCF" alt="Last commit"></a>
  <a href="https://github.com/yet-another-boring-scripts/YABCCF/issues"><img src="https://img.shields.io/github/issues/yet-another-boring-scripts/YABCCF" alt="Issues"></a>
  <img src="https://img.shields.io/badge/CloudCLI-1.37.11-3a6ea5" alt="CloudCLI 1.37.11">
</p>

# YABCCF — Yet Another Boring CloudCLI Fork

English · [Русский](README.ru.md)

A fork of [CloudCLI UI](https://github.com/siteboon/claudecodeui) (`@cloudcli-ai/cloudcli` **1.37.11**),
the web UI for Claude Code, Codex, Cursor CLI and OpenCode. It is shipped as an overlay on top of the
npm package rather than as a rebuilt source tree.

## Desktop and Android client

Download the client from the [release page](https://github.com/yet-another-boring-scripts/YABCCF/releases/tag/client-v0.2.0):
Windows (`.msi`, `-setup.exe`), Linux (`.deb`, `.rpm`, `AppImage`, pacman), macOS (`.dmg`, Apple Silicon) and Android (`.apk`).
The builds are not signed; the release notes say what that means on each platform.

The client keeps a list of servers (stored only on the device) and opens the last one on start. On desktop it also
has **Server → Install server…**: give it an IP, an SSH password or key, and pick *Personal* or *Production Server*.
It runs [`install-server.sh`](install-server.sh) on the machine over SSH (Debian, Ubuntu or Fedora; root or passwordless
sudo): Node 22, CloudCLI, the fork, a systemd service, the admin account and, for production, the mode flag. Then the
server is added to the list. The same script works without the client: set `YABCCF_MODE`, `YABCCF_ADMIN_USER`,
`YABCCF_ADMIN_PASS` (8+ characters) and pipe it into `sh -s` over `ssh`. Install needs the system `ssh`, so it is not
offered on Android.

## Claude Code on your own computer

The **runner** lets the web interface drive the real `claude` on *your* computer, with native access to its files, git and
tools, while the server keeps the interface and your Claude login. The computer talks only to your server: every model call
is tunnelled through it, so it works where Anthropic is blocked. Download `yabccf-runner` from the
[releases](https://github.com/yet-another-boring-scripts/YABCCF/releases?q=runner), add the computer at `/computers` on your
server, and add a project folder. How it works, what runs where and the limits are in [docs/runner.md](docs/runner.md).

## Cheaper Claude Code

The fork runs [yabtsp](https://github.com/yet-another-boring-scripts/yabtsp) (Yet Another Boring Token Shortening
Plugin) inside every Claude Code chat, and the sidebar entry **Agent plugins** shows what it saved and switches
between its *Save Money* and *Save Tokens* presets. It shortens what the model reads, not what you see in the chat.
Measured on real output (characters before → after):

| Output | Before | After |
|---|---:|---:|
| `git log -n 60` in a real repo | 138,369 | 5,939 |
| `ls -la` of a real `node_modules` | 36,992 | 6,533 |
| `curl` of a 476-item JSON response | 923,212 | 4,954 |
| `Read` of a 447-line source file (outline) | 11,969 | 2,406 |

The unshortened text is saved to a file that the shortened output points to, so the agent can open it when it needs
the rest. Claude Code only lets hooks shorten the output of commands that succeeded, so failing test runs are not
shortened here; the yabtsp README lists this and the other limits.

The bigger lever is chat length: Claude re-reads the whole chat on every step, so the plugin dialog also has
**Compact long chats at** (on at 200K by default, any size from 60K to 1000K or off, new chats only; a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set on the
server wins). Measured and estimated numbers, with their limits, are in the yabtsp README; the short version is that the
cap cuts tokens but, in an 11-step chat that read ten big files, cost 4-16% more money and took 1.5-2 times as long,
because a compaction rewrites the prompt cache, so it is a bet on long chats. The benchmark behind them is
`tools/savings-bench.mjs`; it takes the model and key from `BENCH_*` environment variables and keeps your Claude login
and plugin settings out of the run. It runs every task with no plugin, with *Save Money* and with *Save Tokens* and
prints a table of turns, input and output (tokens and dollars), reply time and the share saved.

The same table is kept live for your own chats: **Agent plugins** has *Spent per mode*, filled from every finished
Claude reply and grouped by the mode it ran in (set the preset to **Off**, which runs new chats with no plugin hooks
and no compaction cap, for a while to get a no-plugin baseline). Money there is the API list price of the model that
answered, not a subscription bill, and *Saved* compares money per reply between chats that were not the same task, so
it is a rough figure. The sidebar *Claude usage* card shows the last and the average reply time.

## What's different

**Sidebar**
- **Options -> Subagent model** (off by default): forces `CLAUDE_CODE_SUBAGENT_MODEL` (Sonnet or Haiku) on every agent a new chat run starts, because long-running Opus agents were the biggest limit burner in our logs. It also overrides agents with a fixed model, and is skipped when it would be dearer than the chat.
- **Claude usage**: 5-hour and weekly limits with reset times, for every connected Claude account, and under the week bar
  "≈ N five-hour sessions left": the server learns how many weekly points one full 5-hour window costs from its own readings
  (`~/.cloudcli/limit-sessions.json`, an estimate that needs about 30 points of 5-hour use first, whole percents only).
  The card body scrolls when there are many accounts.
- **Agents**: scheduled agents. Run a prompt in a project manually, every N minutes, daily or by cron, with its own
  model, permissions, timeout and Telegram report; run history with output.
- **Models**: one place for model sources, with tabs per agent:
  - built-in models and extra model IDs;
  - **OpenRouter** catalog (search, prices, one-click add; runs through Claude Code via OpenRouter's Anthropic API);
  - **Custom API**: any Anthropic-compatible (→ Claude Code) or OpenAI-compatible (→ Codex) endpoint. The model
    list is fetched by the server, and the key is stored once per endpoint and reused;
  - **Combos**: one picker entry that falls back across models/accounts on usage thresholds, errors or rate limits.
- GitHub star, issue/Discord links, Prompt Vault and Pro upsells removed.
- **Agents talk to each other**: every chat can search and read the others, message their agents and share a common room; see [docs/agent-chat.md](docs/agent-chat.md).
- **MCP pushes**: an MCP server can wake a chat (an answer on Telegram an hour later) through `POST /chat-notify`; see [docs/chat-notify.md](docs/chat-notify.md).

**Agent plugins** (OpenCode-style plugins inside Claude Code chats)
- Drop plugin files (`.ts`, `.js`, `.mjs`, each `export default { setup(ctx) }`, the same format OpenCode loads) into
  `~/.cloudcli/agent-plugins`. A sidebar entry lists them, shows the hooks each one uses and any load error, and has
  an on/off switch and a reload button.
- They run in a separate process, so a slow or crashing plugin (for example `tsc` in a typecheck plugin) cannot stall
  the server. A plugin call that takes too long is skipped, and the worker restarts after three in a row.
- What a plugin can do, by OpenCode hook:

  | OpenCode hook | Claude Code event | Effect |
  |---|---|---|
  | `tool.execute.before` | `PreToolUse` | `throw` denies the tool call; an edited `input` replaces the call's input |
  | `tool.execute.after` | `PostToolUse`, `PostToolUseFailure` | an edited `result.output` / `result.content` replaces what the model reads (Bash, Read, Grep, WebFetch); for other tools the text becomes a note |
  | `session.prompt` | `UserPromptSubmit` | sees the user's message, e.g. to switch modes |
  | `session.context` | `UserPromptSubmit`, after each tool | `event.system` rules go out once per change; text added to the end of the last message goes out as a note |
  | `session.compaction` | `PreCompact` | runs before the conversation is compacted |

- **Steering:** notes travel as `additionalContext`, which the model reads at its next step of the same turn, and
  `ctx.session.steer(sessionID, text)` pushes a message straight into the running turn.
- Limits, stated plainly: Claude Code keeps its own history, so plugins cannot rewrite earlier messages (the sliding
  pruning of `prune-tool-outputs` has nothing to act on, while its output compression does); tool names are mapped to
  OpenCode's (`Bash` is `shell`, `Read` is `read`, ...) and `file_path` arrives as `filePath`.
- The [yabtsp](https://github.com/yet-another-boring-scripts/yabtsp) pack works unchanged. Checked against a real model:
  smart outline reads (a 12 KB file read as 2.4 KB), Bash output compression (3.0 KB to 0.6 KB), the guard against
  destructive commands, and standing rules.

**Chat**
- **Auto steer**: while a turn runs, Enter steers the message into it (read at the next tool call); Ctrl/⌘+Enter
  queues it for after. Steered messages keep their place when the history reloads.
  It also works after the turn has "finished" while background agents or commands keep the process open: the message
  goes into that process (nothing is stopped), and a queued message goes at once instead of waiting for all the
  background work. A steer is still read only at the next tool call, so a long foreground tool or subagent delays it.
- **GitHub** row in the sidebar: asks whether to open this fork or the official CloudCLI repository.
- Reply time under every answer (question to the answer that ended the turn), next to the model name, followed by the clock time the answer finished; the tooltip gives when a 5-minute and a 1-hour prompt cache run out.
- **Model menu** in the chat composer: the newest Fable, Opus, Sonnet and Haiku on top, a folded **Кастомы** block with your custom models, and **Другие** with one folded group per family for older versions plus the aliases (Default, Best available, Opus Plan...). Long lists of other agents (OpenCode) fold by provider prefix. Custom models exist only for the agent they were added to: a chat is bound to its agent, and the Codex CLI needs the Responses API, which many Anthropic/chat-completions gateways do not serve.
- Telegram panel (sidebar row and Settings): bot token, one-time pairing link, notification switches. Russian UI.
- **Options** row in the sidebar, two switches, both off by default: resume a chat after a limit reset (when a turn ends on
  "You've hit your 5-hour limit · resets 11:10pm (Europe/Tallinn)", the text you choose, "Try again" by default, is scheduled
  for that chat at the reset time; it never aborts a run you started meanwhile, and gives up after 8 tries in a row), and
  "think in English, answer in Russian" (see Server).
- Long command output is folded to its head and tail with a "+N lines" expander, like the Claude Code CLI.
- Clawd keeps you company while Claude works.
- Fixes: chat crash (TDZ), Hub panels that never loaded (wrong fetch helper), "Logged in as Authenticated",
  combo event clearing (route order), lazy diagram chunks loading a second copy of the app.

**Server**
- **Production Server mode** (off by default, switch on `/admin`): an admin panel with users, model groups and `ck_` API keys
  (`/api/admin`), closed registration, and a separate workspace per account: every non-admin user gets their own CloudCLI
  process with its own chats, projects and files, behind a gateway on the main server. A group of models decides what an
  account can use, in the app and on `/v1`. Logical isolation only (one OS user, about 130 MB per active user), details in
  [docs/production-server.md](docs/production-server.md). Key-only `api` accounts, per-group limits (tokens, requests, requests at once, a spendable balance), and a
  [Telegram bot](bot/README.md) with five tiers (trial, check-ins, applications, paid) that hands out keys for one model.
- Services: autonomous agents, Claude accounts and limits, model router (combos), marketplace, PC bridge
  (Windows PCs over an SSH reverse tunnel), a Telegram bot (below).
- Telegram bot (Russian): control CloudCLI chats from the phone. `/chats` lists chats (⏳ marks running ones), tap one to
  open it, `/history` pages through the conversation with the reply time of each answer, `/new` starts a chat in a
  project, `/stop` aborts the turn, plain text goes into the current chat (a busy chat is steered, or the message is
  queued), `/status` shows limits, PCs, combos and agents. A reply to a message sent from Telegram arrives in full with
  its reply time; other chats send a short notice. Only the bound private chat is obeyed, and binding needs the one-time
  code from the panel. The token is stored on the server and never sent back to the browser. A persistent button keyboard
  (chats, current chat, history, new, stop, status, PC, combos, agents) sits under the input field; a chat bound before it
  existed gets it once, on the first start.
- Options service (`hub-options.service.js`, `hub-options.config.js`, `GET/PUT /api/providers/hub-options`): the limit-resume
  scheduler rides on the scheduled-messages dispatcher (survives restarts, shows as a banner in the chat, can be cancelled)
  and reads the reset time printed in the limit message; "think in English" appends one rule to the Claude system prompt
  of new runs. It is a soft instruction, and on Claude it saves nothing: thinking tokens for 3 Russian tasks x 2 runs on
  Haiku 5.5 (medium effort, from `usage.output_tokens_details.thinking_tokens`) were 6070 by default, 6598 with "reason in
  English" (+9%, within noise) and 9004 with "reason in Russian" (+48%). The model already reasons mostly in English, so the
  switch only matters for models that think in the language of the question. Off by default.
- `POST /api/providers/:provider/models/discover`, per-endpoint key reuse, a refusal to save a custom endpoint
  without a key (the CLI would otherwise send your account token to it).

## Install

```sh
npm install -g @cloudcli-ai/cloudcli@1.37.11
git clone https://github.com/yet-another-boring-scripts/YABCCF.git && cd YABCCF
./install.sh            # or ./install.sh /path/to/@cloudcli-ai/cloudcli
```

The script backs up what it replaces. Then restart CloudCLI (the plugin host and its routes are server code). Optional environment: `CLOUDCLI_VPS_HOST` (the server's public host name, shown in the PC bridge setup guide). The Telegram bot token is entered in the
Telegram panel, not in the environment.

## Layout

| Path | What |
|---|---|
| `overlay/` | Files copied over the installed package (built UI bundle, patched/added server modules, tests that ship with them) |
| `src/bundle.pretty.js` | Not in git: the shipped UI bundle pretty-printed for reading, made by `tools/make-pretty.sh` |
| `src/hub.jsx` | Sidebar usage card, Agents and Models dialogs, Clawd |
| `overlay/dist/theme.css` | The design layer (tokens, shapes, type, density), linked after the stock stylesheet; delete the `<link>` and the UI is stock again |
| `patches/` | UI bundle changes for review: `client-bundle.diff` (stock 1.37.11 to the readable working source, as of 2026-12-17), `client-bundle-later.diff` (edits made to the built bundle since, up to 2027-01-01) |
| `plugins/` | UI plugins installed with the overlay: background tasks, not-in-Git, ports, common room, server, tokens |
| `client/` | Desktop and Android client (Tauri) |
| `runner/` | The runner (Go): lets the web UI drive `claude` on your own computer |
| `bot/` | Telegram bot of the Production Server mode ([bot/README.md](bot/README.md)) |
| `install.sh`, `install-server.sh` | Apply the overlay to an installed package / install a whole server over SSH |
| `docs/` | [Runner](docs/runner.md), [Production Server mode](docs/production-server.md), [releasing](docs/RELEASING.md) |
| `tools/` | Bundle build and checks (`build-hub.mjs`, `deploy.sh`, TDZ checks), Playwright screenshots and crawler, `server-test.mjs`, `agent-plugins-e2e.mjs`, `savings-bench.mjs` |
| `tests/` | Offline tests of the overlay, the runner, the bot and the installer |

Only Tailwind classes already present in the stock CSS work; `tools/build-hub.mjs` lists missing ones.

Tests run against an installed copy (set `CLOUDCLI_APP` if it is not the global npm install); see [CONTRIBUTING.md](CONTRIBUTING.md):

```sh
npm test                 # every tests/*.test.mjs
npm run test:overlay     # the tests that ship in overlay/ (after ./install.sh)
npm run test:go          # runner: go vet + go test
node tools/server-test.mjs         # provider routes incl. /agent-plugins
node tools/agent-plugins-e2e.mjs   # the plugin host against a real model (a few Haiku calls)
```

Install the yabtsp pack on the server (`install.sh` already does this when the folder is empty; `YABCCF_NO_PLUGINS=1` skips it):

```sh
mkdir -p ~/.cloudcli/agent-plugins && curl -fsSL https://github.com/yet-another-boring-scripts/yabtsp/archive/refs/heads/main.tar.gz | tar xz --strip-components=2 -C ~/.cloudcli/agent-plugins yabtsp-main/plugins
```

## License

AGPL-3.0, same as CloudCLI (see `LICENSE` and `NOTICE`; the full source is this repository). Not affiliated with CloudCLI or Anthropic. Claude and Clawd are
trademarks of Anthropic.
