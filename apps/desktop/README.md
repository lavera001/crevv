# Desktop shell

This folder holds the Tauri 2 desktop shell and the React + TypeScript UI.

Layout:

```
apps/desktop/
  src/                      React + TypeScript UI
  src-tauri/host/           Tauri 2 host (package crevv-desktop)
  src-tauri/crates/bridge/  Local Unix domain socket bridge to crevv-core
  tests/                    UI tests (vitest)
  package.json
```

Status: the desktop shell and UI are in the repository; signed installer packages and GitHub Releases have not been published yet. For macOS local packaging (`../../scripts/package-macos.sh`), verification, and installation instructions, see [docs/install.md](../../docs/install.md).

The src-tauri folder is its own Cargo workspace, separate from the repository-root workspace, so the root workspace does not need the Tauri toolchain to build or test the core. The UI talks to the local core only over a local Unix domain socket and does not open network listeners. See `apps/desktop/src-tauri/README.md`.

Build the local core from the repository root with `cargo test --workspace`.

Once the `crevv-core` sidecar is staged (see `docs/install.md`), build the macOS `.app` and `.dmg` bundles from this directory with `npm run tauri:build`.
