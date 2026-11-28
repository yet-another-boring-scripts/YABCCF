<p align="center"><img src="assets/icon.png" width="128" alt=""></p>

# YABCCF — Yet Another Boring CloudCLI Fork

Part of *yet another boring scripts*. A personal fork of [CloudCLI UI](https://github.com/siteboon/claudecodeui) (`@cloudcli-ai/cloudcli` **1.37.11**),
the web UI for Claude Code, Codex, Cursor CLI and OpenCode. It is shipped as an overlay on top of the
npm package rather than as a rebuilt source tree.

## What's different

**Sidebar**
- **Claude usage**: 5-hour and weekly limits with reset times, for every connected Claude account.
- **Agents**: scheduled agents. Run a prompt in a project manually, every N minutes, daily or by cron, with its own
  model, permissions, timeout and Telegram report; run history with output.
- **Models**: one place for model sources, with tabs per agent:
  - built-in models and extra model IDs;
  - **OpenRouter** catalog (search, prices, one-click add; runs through Claude Code via OpenRouter's Anthropic API);
  - **Custom API**: any Anthropic-compatible (→ Claude Code) or OpenAI-compatible (→ Codex) endpoint. The model
    list is fetched by the server, and the key is stored once per endpoint and reused;
  - **Combos**: one picker entry that falls back across models/accounts on usage thresholds, errors or rate limits.
- GitHub star, issue/Discord links, Prompt Vault and Pro upsells removed.

**Chat**
- **Auto steer**: while a turn runs, Enter steers the message into it (read at the next tool call); Ctrl/⌘+Enter
  queues it for after. Steered messages keep their place when the history reloads.
- Long command output is folded to its head and tail with a "+N lines" expander, like the Claude Code CLI.
- Clawd keeps you company while Claude works.
- Fixes: chat crash (TDZ), Hub panels that never loaded (wrong fetch helper), "Logged in as Authenticated",
  combo event clearing (route order), lazy diagram chunks loading a second copy of the app.

**Server**
- Services: autonomous agents, Claude accounts and limits, model router (combos), marketplace, PC bridge
  (Windows PCs over an SSH reverse tunnel), Telegram notifications.
- `POST /api/providers/:provider/models/discover`, per-endpoint key reuse, a refusal to save a custom endpoint
  without a key (the CLI would otherwise send your account token to it).

## Install

```sh
npm install -g @cloudcli-ai/cloudcli@1.37.11
git clone https://github.com/yet-another-boring-scripts/YABCCF.git && cd YABCCF
./install.sh            # or ./install.sh /path/to/@cloudcli-ai/cloudcli
```

The script backs up what it replaces. Then restart CloudCLI. Optional environment: `TELEGRAM_BOT_TOKEN`
(default bot for notifications) and `CLOUDCLI_VPS_HOST` (used in the PC bridge setup guide).

## Layout

| Path | What |
|---|---|
| `overlay/` | Files copied over the installed package (built UI bundle, patched/added server modules) |
| `src/bundle.pretty.js` | The UI bundle, pretty-printed: the source the client is built from |
| `src/hub.jsx` | Sidebar usage card, Agents and Models dialogs, Clawd |
| `patches/client-bundle.diff` | Every change to the stock UI bundle, for review |
| `tools/` | Build (`deploy.sh`), TDZ checks, Tailwind class check, Playwright screenshots and site crawler |

Only Tailwind classes already present in the stock CSS work; `tools/build-hub.mjs` lists missing ones.

## License

AGPL-3.0, same as CloudCLI (see `LICENSE`). Not affiliated with CloudCLI or Anthropic. Claude and Clawd are
trademarks of Anthropic.
