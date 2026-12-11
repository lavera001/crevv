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
crates/core/      Resident local core process
crates/ipc/       Newline-delimited JSON-RPC on a Unix domain socket
crates/adapters/  Supervisor for local CLI and MCP sessions
crates/plugins/   Plugin host (placeholder)
crates/store/     Local data layout
```

## Local core

`crevv-core` listens on a Unix domain socket and answers newline-delimited JSON-RPC until a client sends `shutdown`. The process stays up across requests. It does not open a network port.

```bash
crevv-core --socket /tmp/crevv.sock
```

The core keeps two local sessions: a synthetic CLI stand-in and a synthetic MCP stand-in. Callers establish each session first with `adapter.cli.ensure` or `adapter.mcp.ensure` before sending `adapter.cli.call` or `adapter.mcp.call`; calls on an unready session are rejected rather than auto-started, and once ready the session is reused for later calls. These stand-ins are part of Crevv. They are not user-installed CLIs and they do not connect to an MCP server.

## Build

Requires a Rust stable toolchain.

```bash
cargo test --workspace
cargo run -p crevv-core --bin crevv-bench
```

The desktop app shell is not packaged yet. See `apps/desktop/README.md`.

## Benchmark

`crevv-bench` prints three measurements on separate lines:

- `local_socket_roundtrip` — one JSON-RPC round trip on the local socket
- `core_warm_session_overhead` — time the core spends inside an already-warm CLI call and an already-warm MCP call
- `external_cold_start` — time to start an external program, labeled `external`

External cold-start time is not included in the core overhead line.

## Data directories

The data directory is selected when the crate is compiled.

- Default build: everyday-use directory (`crevv`). This build cannot open the development data directory.
- Development build (`--features dev-data`): development directory (`crevv-dev`). This build cannot open the everyday-use data directory.

```bash
cargo build -p crevv-core
cargo build -p crevv-core --features dev-data
```

## License

Licensed under the Apache License, Version 2.0. See `LICENSE`.
