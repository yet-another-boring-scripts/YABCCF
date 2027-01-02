# Changelog

Releases are tagged `client-v*` (desktop and Android client) and `runner-v*` (runner). Details are on the
[releases page](https://github.com/yet-another-boring-scripts/YABCCF/releases).

## Unreleased
- Chats on your computer no longer die with "terminated by signal SIGHUP" when the conversation is large (many screenshots). Client 0.5.1, Runner 0.2.1.
- Gmail for agents: an MCP server with OAuth sign-in ([docs/gmail.md](docs/gmail.md)).
- Remote control of your Windows computer: agents see the screen and use mouse and keyboard, with a banner on top and ESC to cancel ([docs/runner.md](docs/runner.md)). Client 0.5.0, Runner 0.2.0.
- While background work runs, a new message goes straight into the chat (steer) instead of opening a dialog.
- New UI plugins: Background tasks (with a Stop button), Not in Git, Ports. Catalog entries that duplicate built-in features are gone.
- Russian interface strings, a link to your computers, and a browser for chats that run on your computer.

- The interface and messages say YABCCF, not CloudCLI (internal paths and variables keep their names).
- Less RAM: the transcript cache holds 32 MB of files instead of 256 MB and drops what nobody has read for 90 s.
- Agents of different chats can find, read and write to each other and share a common room: [docs/agent-chat.md](docs/agent-chat.md).
- MCP pushes into a chat (`POST /chat-notify`, per-chat token in the CLI environment, optional hold of the process): [docs/chat-notify.md](docs/chat-notify.md).
- Project hygiene: contributing guide, security policy, CI that runs all tests, one-command `npm test`.

## Client 0.4.0 (2026-12-27)
- The computer runner is built into the desktop app: open your server, confirm once, and chats of this computer's folders run `claude` there ([docs/runner.md](docs/runner.md)).
- Turns started without an open client keep the chat's permission mode.

## Client 0.3.0, 0.2.0, 0.1.x; Runner 0.1.1, 0.1.0
See the release notes of each tag.
