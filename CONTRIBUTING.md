# Contributing

Thanks for helping. YABCCF is an overlay on the published `@cloudcli-ai/cloudcli` npm package (pinned in the README),
plus a desktop/Android client (`client/`), a runner (`runner/`) and a Telegram bot (`bot/`).

## Setup and tests

Tests run the overlay code against an installed CloudCLI package. Install it once and point the tests at it:

```sh
npm install -g @cloudcli-ai/cloudcli@1.37.11
npm test                      # all tests/*.test.mjs
CLOUDCLI_APP=/path/to/@cloudcli-ai/cloudcli npm test   # a non-global install
make test-go                  # runner: go vet + go test (needs Go)
```

`CLOUDCLI_APP` defaults to `$(npm root -g)/@cloudcli-ai/cloudcli`. A single file: `node --test tests/runner.test.mjs`.

## Pull requests

- Keep a PR to one logical change and add or update a test when behaviour changes.
- `overlay/` is the code that runs in production servers. Do not rename `cloudcli` paths, ids, route names or the
  `ck_` key prefix: they are contracts with existing installs.
- Do not commit secrets, hostnames or personal data. Use `example.com` and `203.0.113.x` in docs.
- Tags `client-v*` and `runner-v*` publish releases; see [docs/RELEASING.md](docs/RELEASING.md).

By contributing you agree your work is licensed under AGPL-3.0, like the rest of the project.
