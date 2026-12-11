# Crevv

Crevv is a local workbench for creators and small teams.

Connect your own CLI tools and your own API keys. Use it to draft, publish, and automate content workflows on your machine. Crevv stays local: your credentials and drafts remain under your control.

## What it does

- Helps you create and organize content
- Helps you distribute work across the channels you already use
- Helps you automate repeatable steps with tools you configure yourself

You bring the keys and the CLIs. Crevv orchestrates them locally.

## Layout

```
apps/desktop/     Desktop shell and UI (placeholder)
crates/core/      Local core process
crates/ipc/       Local IPC (Unix socket / Windows named pipe)
crates/adapters/  CLI, API, and MCP adapters (skeleton)
crates/plugins/   Plugin host (skeleton)
crates/store/     Local data layout
```

## Build (core skeleton)

Requires a Rust stable toolchain.

```bash
cargo test --workspace
cargo run -p crevv-core --bin crevv-bench
```

The desktop app shell is not packaged yet. See `apps/desktop/README.md`.

## Data directories

Development builds use a separate data directory from everyday use. Dev builds refuse to open the everyday-use data directory by default.

## License

Licensed under the Apache License, Version 2.0. See `LICENSE`.
