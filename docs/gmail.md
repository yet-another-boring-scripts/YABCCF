# Gmail for agents (MCP)

`mcp/gmail.mjs` gives chats one Gmail account over OAuth: `gmail_search`, `gmail_read`, `gmail_attachment`,
`gmail_draft`, `gmail_send`, `gmail_modify` (read, archive, star, spam, bin, labels). No dependencies, Node.js 22+.
The scope is `gmail.modify`: nothing can be deleted for good, and account settings cannot be changed.

## Google side (once)

1. [Create a project](https://console.cloud.google.com/projectcreate) and [enable the Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com).
2. [Google Auth Platform](https://console.cloud.google.com/auth/overview): app name and your address, audience **External**.
3. [Audience](https://console.cloud.google.com/auth/audience): **Publish app**. Left in "Testing", Google ends the sign-in after 7 days.
   Verification is not needed for your own account; the consent page warns that the app is unverified.
4. [Clients](https://console.cloud.google.com/auth/clients): **Create client**, type **Desktop app**, download the JSON.

## Server side

```sh
install -Dm644 mcp/gmail.mjs ~/.cloudcli/mcp/gmail.mjs
install -Dm600 client_secret_*.json ~/.config/yabccf-gmail/client.json
claude mcp add -s user gmail -- node ~/.cloudcli/mcp/gmail.mjs
```

For Codex, in `~/.codex/config.toml`: `[mcp_servers.gmail]` with `command = "node"` and `args = ["<home>/.cloudcli/mcp/gmail.mjs"]`.

Then say in a new chat "войди в Gmail": open the link, press **Allow**, and paste back the address of the page that
fails to open (it starts with `http://127.0.0.1:53682/`).

## Know this

- A mail is text written by a stranger that the model reads. So `gmail_send` always asks you to confirm the recipients and
  text, also in chats that skip permission prompts; a client that cannot ask gets a draft instead. The model can still
  read, archive and bin mails without asking.
- The sign-in is stored in `~/.config/yabccf-gmail/token.json` on the server. To revoke it:
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
- One account. Outgoing mail is plain text without attachments.
- Chats of a project on your own computer do not get the server's MCP servers, so no Gmail there.
