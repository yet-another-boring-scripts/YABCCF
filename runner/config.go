package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

type Config struct {
	Server string `json:"server"`
	Token  string `json:"token"`
	Name   string `json:"name"`
	Claude string `json:"claude,omitempty"` // use this claude instead of the one the server provides
}

func configDir() string {
	d, err := os.UserConfigDir()
	if err != nil {
		d = os.TempDir()
	}
	return filepath.Join(d, "yabccf-runner")
}

func configFile() string { return filepath.Join(configDir(), "config.json") }

func loadConfig() Config {
	var c Config
	if b, err := os.ReadFile(configFile()); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	return c
}

func saveConfig(c Config) error {
	if err := os.MkdirAll(configDir(), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	return os.WriteFile(configFile(), b, 0o600)
}

func normalizeServer(s string) (string, error) {
	s = strings.TrimRight(strings.TrimSpace(s), "/")
	if !strings.Contains(s, "://") && s != "" {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("the server address must look like https://your-server.example")
	}
	return s, nil
}

func prompt(label, old string) string {
	if old != "" {
		fmt.Printf("%s [%s]: ", label, old)
	} else {
		fmt.Printf("%s: ", label)
	}
	line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	line = strings.TrimSpace(line)
	if line == "" {
		return old
	}
	return line
}

// flags layers --flags and the environment over the saved settings.
func flags(name string, args []string) (Config, error) {
	c := loadConfig()
	if v := os.Getenv("YABCCF_SERVER"); v != "" {
		c.Server = v
	}
	if v := os.Getenv("YABCCF_TOKEN"); v != "" {
		c.Token = v
	}
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.StringVar(&c.Server, "server", c.Server, "server address")
	fs.StringVar(&c.Token, "token", c.Token, "runner token")
	fs.StringVar(&c.Name, "name", c.Name, "name of this computer")
	fs.StringVar(&c.Claude, "claude", c.Claude, "path to an existing claude")
	if err := fs.Parse(args); err != nil {
		return c, err
	}
	return c, nil
}

func setup(args []string) error {
	c, err := flags("setup", args)
	if err != nil {
		return err
	}
	fmt.Println("Open YABCCF in the browser → Computers → Add a computer, and copy the address and the token.")
	c.Server = prompt("Server address", c.Server)
	c.Token = prompt("Token", c.Token)
	host, _ := os.Hostname()
	if c.Name == "" {
		c.Name = host
	}
	c.Name = prompt("Name of this computer", c.Name)
	if c.Server, err = normalizeServer(c.Server); err != nil {
		return err
	}
	if c.Token == "" {
		return errors.New("the token is empty")
	}
	if err := saveConfig(c); err != nil {
		return err
	}
	fmt.Println("Saved to", configFile())
	return nil
}
