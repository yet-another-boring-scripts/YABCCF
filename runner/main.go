// yabccf-runner: lets a YABCCF server run Claude Code on THIS computer.
// It dials the server, and for each chat starts the real `claude` here. Everything the CLI sends to the model goes
// to a loopback port of this program, which hands it to the server: this machine never contacts Anthropic.
package main

import (
	"fmt"
	"os"
	"strings"
)

var version = "dev"

const usage = `yabccf-runner ` + "%s" + `

  yabccf-runner [run]        connect to the server and wait for chats (asks for the settings on first start)
  yabccf-runner setup        ask for the server address and token again
  yabccf-runner install      start automatically when you sign in
  yabccf-runner uninstall    remove that
  yabccf-runner doctor       check the settings, the connection and this computer
  yabccf-runner version

Flags for run: --server URL  --token TOKEN  --name NAME  --claude PATH  (or YABCCF_SERVER, YABCCF_TOKEN)
Settings live in %s
`

func main() {
	args := os.Args[1:]
	cmd := "run"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "run":
		err = run(args)
	case "setup":
		err = setup(args)
	case "install":
		err = install(true)
	case "uninstall":
		err = install(false)
	case "doctor":
		err = doctor(args)
	case "version", "--version":
		fmt.Println(version)
	default:
		fmt.Printf(usage, version, configDir())
		if cmd != "help" && cmd != "-h" && cmd != "--help" {
			os.Exit(2)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
