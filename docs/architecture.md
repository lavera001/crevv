# Crevv Architecture & Local Core

This document covers the internal layout, local core process, IPC/adapter protocols, benchmarks, and data directory profiles for Crevv. For a quick product overview and getting-started steps, see the root [README.md](../README.md). For macOS packaging and installation, see [install.md](install.md).

## Workspace layout

```
apps/desktop/     Desktop shell (Tauri 2) and React + TypeScript UI (separate Cargo workspace under src-tauri/)
crates/core/      Resident local core process (crevv-core)
crates/ipc/       Newline-delimited JSON-RPC on a Unix domain socket
crates/adapters/  Supervisor for local CLI and MCP sessions
crates/plugins/   Deterministic plugin execution helpers and host skeleton (out-of-process runtime planned)
crates/store/     Local data layout and persistence helpers
docs/             Installation and architecture documentation
scripts/          macOS packaging and verification scripts
```

## Local core

`crevv-core` listens on a Unix domain socket and answers newline-delimited JSON-RPC until a client sends `shutdown`. The process stays up across requests. It does not open a network port.

```bash
crevv-core --socket /tmp/crevv.sock
```

The core keeps two adapter sessions — a local CLI child process and an MCP session (either a local stdio child process or a remote Streamable HTTP endpoint):

- The CLI session writes one JSON line per request to the child's stdin and reads one JSON line from its stdout. Stdout carries protocol frames only; the child may log to stderr freely.
- Over stdio, the MCP session speaks MCP in both eras: `2026-07-28` (no handshake, protocol version declared per request) and `2025-11-25` (`initialize`, then `notifications/initialized`). It probes the era once per session with `server/discover` and falls back to the handshake only when the peer does not answer as a modern server. In the modern era each request carries the protocol version, the client name and the client capabilities in the namespaced `_meta` fields that era asks for; in the legacy era the version is agreed once in `initialize`.
- Over Streamable HTTP, the MCP session is client-only and synchronous (it never opens a TCP listening port) and implements only the `2026-07-28` single-POST subset. `adapter.mcp.ensure` probes with `ping` (`establishments` increments on success, `calls` does not move, and `pid` is `None`); each request sends `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28` (matching `_meta`), `Mcp-Method`, and `Mcp-Name` (on `tools/call`, `resources/read`, and `prompts/get`), and reads `application/json` or `text/event-stream` responses up to 8 MiB under a 5s connect timeout and a 30s per-request deadline. HTTPS is mandatory outside literal `127.0.0.1` or `[::1]` loopback endpoints (hostnames resolving to loopback are rejected), userinfo and URL fragments are rejected, `3xx` redirects are never followed and `Location` is never echoed, and every resolved IP is checked before dialing (link-local/metadata `169.254.0.0/16`, multicast, unspecified, and DNS-loopback are always denied; RFC1918/ULA private ranges are denied unless `CREVV_ADAPTER_MCP_ALLOW_PRIVATE` permits them). HTTP `401`/`403` closes the session and returns `-32002` (`mcp_not_ready`), whereas JSON-RPC `error` payloads on HTTP `400`/`404`/`200` map to `-32003` with `data.peer_error` and keep the session warm; `adapter.mcp.cancel` succeeds idempotently on a warm HTTP session without sending `notifications/cancelled`.

Callers establish each session first with `adapter.cli.ensure` or `adapter.mcp.ensure` before sending `adapter.cli.call` or `adapter.mcp.call`; calls on an unready session are rejected rather than auto-started, and once ready the session is reused for later calls. A child that times out, breaks the protocol or exits is closed, which shows up as an error on that call; the next ensure rebuilds the session.

The MCP side has requests of its own. `adapter.mcp.tools` lists the tools the peer offers, and `adapter.mcp.call` calls one, sending the tool name and its arguments unchanged. Next to them sit `adapter.mcp.resources` and `adapter.mcp.resources.read` (list the peer's resources; read one by URI), `adapter.mcp.prompts` and `adapter.mcp.prompts.get` (list the peer's prompts; get one by name, with arguments passed through as given), `adapter.mcp.roots` (list the peer's roots), and `adapter.mcp.logging_set_level` (set the peer's minimum log level). Three of the four listings — `adapter.mcp.tools`, `adapter.mcp.resources` and `adapter.mcp.prompts` — take an optional `cursor` and hand the peer's `nextCursor` back unchanged, one page per request; `adapter.mcp.roots` takes no input. The log-level request needs only a `level`. A listing is not a business call and does not move the call counter; a resource read, a prompt get and a successful log-level request do. A call has three possible outcomes, kept apart on purpose:

- The peer answered: the tool result comes back, including a tool that reports `isError: true`. A tool that failed is a call that ran, so the session stays warm and the call counter moves.
- The peer rejected the request in protocol terms (an unknown tool, for example): the call comes back as this product's `-32003` with the peer's own `{code, message, data}` attached, and the session is left untouched so the next call can still succeed.
- The channel itself failed (write error, no reply, a frame that is neither a result nor an error): the session is closed and the call reports `-32002`, the same code an unready session reports.

A request this product cannot read as a call is answered with the standard `-32602` before the session is consulted, so a malformed call is never mistaken for an unready one.

Reading a resource and getting a prompt keep that same three-way split: a peer answer comes back as a tool result does, a peer `error` frame comes back as `-32003` with the peer's own `{code, message, data}` attached and the session left usable, and a broken channel closes the session and reports `-32002`. A request with a shape of its own is refused the same way a malformed call is, before the session is touched.

A listing keeps those shapes too: `cursor` is an opaque string and is passed on byte for byte, an empty string included, because a peer may hand one out and treating it as "no cursor" would restart the listing forever; `null` means the first page and no `cursor` key is sent at all. Deciding that a listing is finished is the caller's job — a `nextCursor` that is missing or `null` is the last page, and nothing here loops for you. Two different `-32602` answers exist and they mean different things: one from this product, before the session is touched, says the request's shape is wrong; one arriving inside `-32003` under `data.peer_error` says the peer got the request and did not accept that cursor, which leaves the session usable.

Notifications the peer sends on its own are read during request exchanges (and from Streamable HTTP POST `text/event-stream` responses). `notifications/tools/list_changed`, `notifications/resources/list_changed`, `notifications/prompts/list_changed`, and `notifications/roots/list_changed` are deduplicated in first-seen order per session and drained on demand by `adapter.mcp.list_changed` (accepting omitted params, `null`, or `{}` and returning `{"changed": ["tools" | "resources" | "prompts" | "roots", ...]}` without moving `calls` or `establishments`; stdio performs a non-blocking drain of already-buffered frames and closes the session on EOF or framing errors, while HTTP drains buffered SSE notifications with zero network I/O). This forwards invalidation signals only — callers re-fetch the corresponding listing themselves. `notifications/message` frames are filtered against the level last set — anything below it is dropped — and the rest are held for the session, though no request returns them yet.

The CLI session needs `CREVV_ADAPTER_CLI_PROGRAM` (optional `CREVV_ADAPTER_CLI_ARGS`). The MCP session takes either `CREVV_ADAPTER_MCP_PROGRAM` (optional `CREVV_ADAPTER_MCP_ARGS`) for stdio or `CREVV_ADAPTER_MCP_URL` (optional `CREVV_ADAPTER_MCP_AUTH` sent only in the outbound `Authorization` header and never echoed, plus optional `CREVV_ADAPTER_MCP_ALLOW_PRIVATE=1|true` for private RFC1918/ULA IPs) for Streamable HTTP. With nothing configured the sessions stay cold and calls are rejected; setting both `CREVV_ADAPTER_MCP_PROGRAM` and `CREVV_ADAPTER_MCP_URL` (or an invalid HTTP URL, auth value, or `CREVV_ADAPTER_MCP_ALLOW_PRIVATE` flag) fails `adapter.mcp.ensure` with `-32602` without starting a child process or touching the network. Shutdown closes each child's stdin, waits briefly, then terminates whatever is left.

Sampling and elicitation — the two requests MCP `2026-07-28` lets a tool raise mid-call — are driven in the adapter library, one round each. A caller that supplies a handler (`AdapterSupervisor::invoke_mcp_with_sampling`, `invoke_mcp_with_elicitation`, or `invoke_mcp_with_mrtr` for both) has that capability advertised for the call and gets a single follow-up request carrying its answers; a result that asks again is refused, not answered. Elicitation is form mode only: a `url`-mode request, an unrecognised mode, a form nested inside the follow-up, and one that mixes sampling with elicitation are all refused locally. A sampling request is refused if it carries `tools` or `toolChoice`, or asks for context other than `none`. The core's own `adapter.mcp.call` advertises neither capability and passes no handler, so over the socket a tool result that asks for input comes back as `-32003` with a `client_policy:` rejection under `data.peer_error`, rather than a second round.

### Current adapter limits

- Does not automatically follow listing pages (one request returns one page plus `nextCursor`).
- Does not automatically re-fetch lists on `list_changed`.
- Does not return buffered `notifications/message` logs over the socket.
- Does not yet support `notifications/resources/updated` or resource subscription notifications.
- Does not yet support `execution.taskSupport` or asynchronous tasks.
- Does not yet support MCP `2025-11-25` Streamable HTTP (`initialize` handshake, `Mcp-Session-Id`, `GET` SSE streams, `Last-Event-ID` resumption, or `DELETE`) or deprecated `2024-11-05` HTTP+SSE.
- Does not yet support Streamable HTTP `x-mcp-header` parameter mirroring (deferred).
- Does not yet support OAuth flows or UI/discovery configuration for HTTP endpoints.
- Third-party CLI call formats use per-CLI non-interactive runners in `crates/core/src/engine/` rather than the generic `adapter.cli.*` line protocol.
- Windows named pipes are not supported yet (macOS and Linux Unix domain sockets only).
- One request at a time per adapter session (no concurrent requests or pipelining).

## Credentials and local storage

- Engine API keys and social platform secrets are stored in the OS credential store via `crevv-core`'s keyring wrapper (macOS Keychain, Windows Credential Manager, Linux Secret Service).
- Non-secret account metadata, adapter configuration (`adapters.json`), drafts, and workspace state are stored under the build's local data directory.
- Workspace backup export/import operates on a single build data root and excludes OS keychain entries.

## Build and test

Requires a Rust stable toolchain.

```bash
cargo test --workspace
cargo test --workspace --features dev-data
cargo run -p crevv-core --bin crevv-bench
```

For the desktop bridge (headless, no GUI toolchain required):

```bash
cd apps/desktop/src-tauri
cargo test -p crevv-desktop-bridge
cargo test -p crevv-desktop-bridge --features dev-data
```

For the desktop UI tests and build (requires Node.js):

```bash
cd apps/desktop
npm ci --legacy-peer-deps
npm run typecheck
npm test
npm run build
```

For macOS desktop packaging and verification, see [install.md](install.md) and [../apps/desktop/README.md](../apps/desktop/README.md).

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

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE).
