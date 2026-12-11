# Desktop shell (placeholder)

This folder will hold the Tauri 2 desktop shell and the TypeScript UI.

Current status:

- No Tauri toolchain is required to build the Rust core workspace yet.
- UI talks to the local core only over a local Unix domain socket. It will not open network listeners.

Planned layout:

```
apps/desktop/
  src/           TypeScript UI
  src-tauri/     Tauri 2 host (later)
  package.json
```

Build the local core from the repository root with `cargo test --workspace`.
