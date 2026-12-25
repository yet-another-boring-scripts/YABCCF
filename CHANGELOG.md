# Changelog

Releases are tagged `client-v*` (desktop and Android client) and `runner-v*` (runner). Details are on the
[releases page](https://github.com/yet-another-boring-scripts/YABCCF/releases).

## Unreleased
- The interface and messages say YABCCF, not CloudCLI (internal paths and variables keep their names).
- Less RAM: the transcript cache holds 32 MB of files instead of 256 MB and drops what nobody has read for 90 s.
- Agents of different chats can find, read and write to each other and share a common room: [docs/agent-chat.md](docs/agent-chat.md).
- MCP pushes into a chat (`POST /chat-notify`, per-chat token in the CLI environment, optional hold of the process): [docs/chat-notify.md](docs/chat-notify.md).
- Project hygiene: contributing guide, security policy, CI that runs all tests, one-command `npm test`.

## Client 0.3.0, 0.2.0, 0.1.x; Runner 0.1.1, 0.1.0
See the release notes of each tag.
