# src-tauri

Tauri 2 host (`host`, package `crevv-desktop`) plus the pure local-UDS bridge
(`crates/bridge`, package `crevv-desktop-bridge`) for the Crevv desktop shell.

This directory is an **independent Cargo workspace**. The repository-root
workspace lists its members explicitly, so a headless environment (no
webkit/GUI toolchain) builds and tests the core workspace untouched:

- `crates/bridge` — zero-Tauri local UDS client. Newline JSON-RPC over a Unix
  domain socket with an injectable read timeout (default ≥ 60s). Computes the
  data root via `crevv_store` (`DataRoots::under($HOME/.crevv)`) and the
  socket path via the `crevv_core` export, spawns `crevv-core` with an
  explicit `--socket` only after a `ping` probe finds no running instance,
  and forwards the shell's fixed method set (`ping`, `adapter.status`,
  `adapter.mcp.ensure`, `adapter.mcp.tools`, `adapter.mcp.list_changed`,
  `shutdown`).
- `host` — Tauri 2 binary. `#[tauri::command]` functions forward to the
  bridge and hold no business logic. Built at packaging time; headless gates
  never compile it.

Headless commands (run inside this directory):

```
cargo check -p crevv-desktop-bridge
cargo test  -p crevv-desktop-bridge            # add --features dev-data for the dev profile
```

Platform scope: macOS and Linux (Unix domain socket). The UI never opens a
network listener; the only wire is a local UDS.
