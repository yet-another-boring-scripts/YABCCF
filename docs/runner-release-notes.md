Run Claude Code on your own computer from your YABCCF server.

Only for machines without the YABCCF app (a server with no screen): the desktop app already has the runner inside.

1. Download the file for your system (`yabccf-runner-windows-amd64.exe` for most Windows PCs).
2. Run it. It asks for the server address and a token (YABCCF → `/computers` → Add a computer).
3. `yabccf-runner install` starts it when you sign in; `yabccf-runner doctor` checks the setup.

New in 0.2.1: long chats with many screenshots no longer drop the connection ("terminated by signal SIGHUP").

New in 0.2.0 (Windows): remote control. Tick it for the computer on `/computers`; while an agent uses the mouse and keyboard a banner is shown and ESC cancels.

The computer talks to your server only. Claude itself is downloaded from your server, and every model call goes through it.
Details and limits: [docs/runner.md](https://github.com/yet-another-boring-scripts/YABCCF/blob/main/docs/runner.md).
The builds are not signed; Windows SmartScreen may ask you to confirm.
