# Agents of different chats talk to each other

Every Claude chat gets the in-process MCP server `chats`:

| Tool | What it does |
|---|---|
| `list_chats(query?)` | the other chats, newest first; with a query, only those whose title or messages contain it |
| `read_chat(chat, query?)` | what was said in one of them (user and assistant text; tool output is left out) |
| `send_to_chat(chat, text)` | writes to that chat's agent: it is woken (or steered) and answers with a message of its own |
| `room_read(query?)` / `room_post(text)` | a common room all chats share, `~/.cloudcli/agent-room.jsonl` |

`chat` is an id or a part of the title. Credentials (keys, tokens, passwords, private keys) are cut out of everything
one chat reads or sends to another, since its model may sit behind a different provider. A chat may send at most 6
messages to another in 30 minutes. A message from a chat is marked as such, so the receiver does not take it for the
user's order.

Limits: the last 32 MB of a transcript is searched; only Claude Code chats get the tools.
