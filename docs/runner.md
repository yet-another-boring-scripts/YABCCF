# Run Claude Code on your own computer

YABCCF runs on a server and you use it in the browser. By default Claude Code runs on the server too, so it can only
reach your own computer through bridges. The **runner** turns that around: a small program on your computer dials your
server, and the chats of a project that lives on that computer run the real `claude` **there**, with direct access to
its files, git, tools and MCP servers, while the interface and your Claude login stay on the server.

```
browser ── YABCCF server ══ one WebSocket (outbound from the PC) ══ yabccf-runner ── claude (real CLI)
              │  Agent SDK (spawnClaudeCodeProcess)                      │ loopback port
              └── Anthropic ◄── model calls, with the server's login ◄───┘
```

**The computer never contacts Anthropic.** `claude` there is pointed at a loopback port of the runner
(`ANTHROPIC_BASE_URL`), the runner hands each model call to the server, and the server forwards it with the server's
Claude login (or the key of the custom provider the chosen model uses). Telemetry, updates and error reporting are
switched off, and the runner's own proxy (`HTTPS_PROXY` for `claude` and the tools it starts) does not dial
`anthropic.com`, `claude.ai`, `claude.com` or the telemetry hosts: a connection to them is relayed through the server
(`cn`/`cd`/`cx` frames; the server opens the socket, port 443 and those hosts only), so nothing is ever sent from the
computer toward Anthropic, not even through its own proxy.
`claude` itself is downloaded from your server, not from Anthropic. This is for computers where Claude Code does not
work because the network blocks Anthropic.

## In the desktop app (0.4.0+)
The runner is built into the YABCCF desktop app (Windows, macOS, Linux). Open your server in the app: once it asks
**Подключить этот компьютер?** After a yes the app starts the runner by itself every time it opens that server and
stops it on exit; on Windows and macOS your home folder becomes the computer's first project. Add more folders, or
connect again, on `/computers`. The log is `runner.log` in the app's log folder.

The server page gets no app commands: it navigates to `/yabccf-app/runner`, the app asks on its own page, and only
after a yes accepts the token from `/yabccf-app/token#<id>.<token>` of the same server, once.

**Browser on computers.** Settings → Browser → «Браузер на подключённых компьютерах»: chats of a computer's project get
a browser MCP server (Playwright, or Camoufox) that starts on that computer. It needs Node.js 22+ there.

## Remote control (Windows; app 0.5.0+ or runner 0.2.0+)

Agents can see the screen of a connected computer and use its mouse and keyboard. It is off until you tick **Remote
control** for that computer on `/computers`; after that every Claude chat (from its next message) has the tool
`computer`, without asking at each click.

- While an agent works, a banner at the top of the screen says **YABCCF is using computer. ESC to cancel.** The banner
  does not appear in the agent's screenshots.
- **ESC** pressed by you takes control away at once, also in the middle of typing; the key does not reach your
  application. Chats get the computer back only with your next message. An ESC the agent sends itself goes to the
  application as usual.
- One chat at a time. The banner goes away when the chat's turn ends, or after 90 seconds without an action.
- Limits: the primary monitor only; windows running as administrator, the lock screen and permission prompts cannot be
  controlled; macOS and Linux are not supported yet.

Anyone who can use your chats can use the computer this way while it is ticked, and so can a model that is tricked by
text it reads. Untick it when you do not need it.

## Set up without the app

1. On the server open `/computers` (sign in to the chat first), **Add a computer**, copy the address and the token.
2. On the computer download `yabccf-runner-<system>` from the
   [releases](https://github.com/yet-another-boring-scripts/YABCCF/releases?q=runner) and run it. It asks for the
   address, the token and a name, and saves them (`%AppData%\yabccf-runner\config.json` on Windows, `~/.config/yabccf-runner`
   elsewhere). The first start downloads `claude` from the server (a large file: the CLI is a few hundred MB unpacked; once per version).
3. `yabccf-runner install` starts it when you sign in (Windows: a hidden launcher in the Startup folder; Linux: a
   systemd user unit; macOS: a LaunchAgent). `yabccf-runner doctor` checks the settings, the connection and Git for Windows
   (Claude Code needs its bash on Windows).
4. On `/computers` add the **folder** of a project on that computer (`C:\Users\me\code\app`). It appears in the chat's
   project list; chats in it run on the computer. Stop the runner and the project's chats say the computer is offline.

Flags and environment: `--server`, `--token`, `--name`, `--claude <path>` (use your own claude instead of the server's),
`YABCCF_SERVER`, `YABCCF_TOKEN`. Your own `HTTPS_PROXY`, if you need one for the internet, is used by the runner for
everything except Anthropic.

## What runs where

| | |
|---|---|
| `claude` process, its tools (Bash, Read, Edit …), hooks, `CLAUDE.md`, `.claude/`, the project's `.mcp.json` and your user MCP servers | on the computer |
| the chat interface, your Claude login, model routing, the usage plugins, notifications | on the server |
| session transcripts | written on the computer, mirrored to the server as they grow (for the chat history) |

## Limits (the first version)

- **Files tab**: browsing, opening and saving files of a computer's project works (the runner serves them: `fs`/`fsr` frames, only inside the project folder, up to 10 MB per file). Creating, renaming, deleting and uploading are not offered yet and answer "not available". The **Git and Terminal tabs** still look at the server's disk, so they do not show a computer's project.
  Chat, tools and history work.
- Editing an earlier message (rewind) changes the server's copy of the transcript, not the computer's.
- MCP servers configured on the *server* are not passed to the computer (they could not start there); the computer's own
  configuration is used.
- Attaching files from the web interface: uploads live on the server, so they are not visible to `claude` on the computer yet.
- Only one runner per token; a second connection replaces the first.
- The Windows build is cross-compiled; it was not run on a Windows machine by its author. Binaries are unsigned.

## Trust

Whoever controls the server (and the token) can run commands on the computer as you: that is the point of the feature.
Use it with a server you run yourself. The token is stored hashed on the server; delete the computer on `/computers` to
revoke it. Use an `https://` address, or reach the server through an SSH tunnel (`--server http://127.0.0.1:3001` with a forwarded port is fine): the token and the traffic must not cross a network in clear text.

## Protocol

JSON text frames over `wss://<server>/runner/ws` (header `Authorization: Bearer <token>`); binary data is base64.

| Direction | Frame | Meaning |
|---|---|---|
| runner → server | `hello {name, os, arch, version, claude, home, sep}` | sent on connect and again when `claude` is ready |
| server → runner | `cu {rid, act}` | one remote-control step (`screenshot`, `left_click`, `type`, `key` …, `release`), answered by `fsr` |
| runner → server | `cu-esc` | the user pressed ESC |
| server → runner | `spawn {id, args, cwd, env}` | start `claude` there; `env` is only the allow-listed claude switches |
| server → runner | `in {id, d}` · `inend {id}` · `kill {id, sig}` | stdin, close stdin, signal |
| runner → server | `out {id, d}` · `err {id, d}` · `exit {id, code, sig, err}` | stdout, stderr, end |
| runner → server | `req {rid, proc, method, path, headers, body}` | a model call of process `proc` |
| server → runner | `res {rid, status, headers}` · `chunk {rid, d}` · `end {rid}` | its answer, streamed |
| runner → server | `abort {rid}` | the CLI gave up on the call |
| runner → server | `tr {rel, off, d, reset?}` | append `d` to `~/.claude/projects/<rel>` at byte `off`; `d` empty = ask |
| server → runner | `tr-at {rel, size}` | how many bytes of `rel` the server holds (resume from there) |

HTTP: `GET /runner/claude/<platform>` (runner token) returns the gzipped `claude` of the server's version (fetched once
from the npm package `@anthropic-ai/claude-code-<platform>`); `GET/POST/DELETE /api/runners…` (signed-in user) manage
computers and project folders.

## Tests

`node --test tests/runner.test.mjs` builds the Go runner and drives it with a fake `claude`: the tunnel, the login
injection, a custom provider's key, the proxy relay (a connection to Anthropic is opened by the server, not the computer), transcript mirroring and
indexing, the download from the server, kill and offline handling. `node tools/runner-live.mjs` does one real turn with
the real `claude` and the real API; with `RUNNER_STRACE=<file>` it records every `connect()` of the runner and `claude`
(in the author's run: two, both to `127.0.0.1`).
