# Releasing

- Client: bump `version` in `client/package.json` and `client/src-tauri/tauri.conf.json` (they must match; `npm run check:versions`
  verifies it), then push a tag `client-vX.Y.Z`. The `client` workflow builds and publishes the release.
- Runner: push a tag `runner-vX.Y.Z`. The `runner` workflow publishes the binaries; the release body is
  [runner-release-notes.md](runner-release-notes.md).
- Server overlay: there is no versioned release; installs track `main` through `install.sh` / `install-server.sh`.

Do not delete or rename existing tags: the in-app download links use them.
