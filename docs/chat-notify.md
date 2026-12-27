# MCP pushes into a chat

An MCP server (or anything it talks to) can wake a chat: a person answers on Telegram an hour later, a long job
ends, a webhook fires. The text arrives in the chat as `🔔 [source] text` and Claude acts on it.

Every Claude Code chat gets three variables. The CLI passes its environment to the stdio MCP servers it starts, so
the servers see them too:

| Variable | Meaning |
|---|---|
| `YABCCF_NOTIFY_URL` | `http://127.0.0.1:<port>/chat-notify` |
| `YABCCF_NOTIFY_TOKEN` | credential for this one chat (an HMAC of the chat id; it cannot write into another chat) |
| `YABCCF_SESSION_ID` | the chat id |

```
POST $YABCCF_NOTIFY_URL
Authorization: Bearer $YABCCF_NOTIFY_TOKEN
{"sessionId": "...", "text": "Ivan replied: ok", "source": "telegram", "holdMinutes": 60}
```

- `text` (optional): the push. A process that is still open takes it as a follow-up turn; a running turn that refuses
  it gets it queued; an idle chat starts a new turn. The reply says which: `steered`, `queued` or `started`.
- `holdMinutes` (optional, at most 240): keep this chat's Claude process open for that long after the turn ends. A
  stdio MCP server lives exactly as long as that process, so a server that waits for an answer asks for the hold when
  it sends the question. Send it again to extend; a new run of the chat starts without the previous hold.

Without a hold the process is let go when the turn ends, and a later push starts a fresh turn that resumes the chat
(the MCP server starts again then, so it has to find the answer on its own, e.g. by reading its inbox).

An agent can also ask for the hold itself with `curl` from a Bash call: the role prompt says how.

Limits: a project that runs on your own computer through the runner has its CLI there, where `127.0.0.1` is the
computer, so the endpoint does not reach the server from that side.

In the chat a push is shown as a notification line, not as a message of the user.
