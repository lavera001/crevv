# Crevv

Crevv is a local workbench for creators and small teams.

Bring your own API keys. Use it to draft, publish, and automate content workflows on your machine. Crevv stays local: your credentials and drafts remain under your control.

## What it does

- Helps you create and organize content
- Helps you distribute work across the channels you already use
- Helps you automate repeatable steps with tools you configure yourself

Crevv starts the tool programs you point it at and keeps those sessions warm on this machine. It speaks its own CLI line protocol and MCP over stdio; it does not speak any third-party CLI's private call format yet, so those still need a shim (later card).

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

The core keeps two local sessions, each on a real child process it starts itself:

- The CLI session writes one JSON line per request to the child's stdin and reads one JSON line from its stdout. Stdout carries protocol frames only; the child may log to stderr freely.
- The MCP session speaks MCP over stdio in both eras: `2026-07-28` (no handshake, protocol version declared per request) and `2025-11-25` (`initialize`, then `notifications/initialized`). It probes the era once per session with `server/discover` and falls back to the handshake only when the peer does not answer as a modern server. In the modern era each request carries the protocol version, the client name and the client capabilities in the namespaced `_meta` fields that era asks for; in the legacy era the version is agreed once in `initialize`.

Callers establish each session first with `adapter.cli.ensure` or `adapter.mcp.ensure` before sending `adapter.cli.call` or `adapter.mcp.call`; calls on an unready session are rejected rather than auto-started, and once ready the session is reused for later calls. A child that times out, breaks the protocol or exits is closed, which shows up as an error on that call; the next ensure rebuilds the session.

The MCP side has two requests of its own: `adapter.mcp.tools` lists the tools the peer offers, and `adapter.mcp.call` calls one, sending the tool name and its arguments unchanged. Listing is not a call and does not move the call counter. A call has three possible outcomes, kept apart on purpose:

- The peer answered: the tool result comes back, including a tool that reports `isError: true`. A tool that failed is a call that ran, so the session stays warm and the call counter moves.
- The peer rejected the request in protocol terms (an unknown tool, for example): the call comes back as this product's `-32003` with the peer's own `{code, message, data}` attached, and the session is left untouched so the next call can still succeed.
- The channel itself failed (write error, no reply, a frame that is neither a result nor an error): the session is closed and the call reports `-32002`, the same code an unready session reports.

A request this product cannot read as a call is answered with the standard `-32602` before the session is consulted, so a malformed call is never mistaken for an unready one.

Both sessions need a program. Point Crevv at one with `CREVV_ADAPTER_CLI_PROGRAM` and `CREVV_ADAPTER_MCP_PROGRAM` (optional `CREVV_ADAPTER_CLI_ARGS` / `CREVV_ADAPTER_MCP_ARGS`); with nothing configured the CLI session stays cold and MCP calls are rejected. Shutdown closes each child's stdin, waits briefly, then terminates whatever is left.

What this does not do yet: MCP `inputRequired` / elicitation round trips (a result that asks for more input is returned as it arrived, and no second round is started), sampling, resources, prompts, subscription notifications, `tools/list` pagination and `list_changed`, `execution.taskSupport` and asynchronous tasks, MCP Streamable HTTP, third-party CLI call formats (a per-CLI shim comes in a later card), Windows named pipes, concurrent requests or pipelining (one request at a time per session), and the packaged desktop shell.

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
- `core_warm_session_overhead` — time the core spends inside an already-warm CLI call and an already-warm MCP tool listing
- `external_cold_start` — time to start an external program, labeled `external`

External cold-start time is not included in the core overhead line.

The warm-session figures need a program to talk to, so set `CREVV_ADAPTER_CLI_PROGRAM` and `CREVV_ADAPTER_MCP_PROGRAM` before running it; without them the run exits non-zero instead of printing a figure it did not measure.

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
