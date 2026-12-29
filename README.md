# Crevv

Crevv is a local workbench for creators and small teams.

Bring your own API keys. Use it to draft, publish, and automate content workflows on your machine. Crevv stays local: your credentials and drafts remain under your control.

## What it does

- Helps you create and organize content
- Helps you distribute work across the channels you already use
- Helps you automate repeatable steps with tools you configure yourself

Crevv starts the tool programs you point it at and keeps those sessions warm on this machine, or talks to an explicitly configured remote MCP server over Streamable HTTP. It speaks its own CLI line protocol and MCP over stdio or Streamable HTTP; it does not speak any third-party CLI's private call format yet, so those still need a shim (later card).

## Layout

```
apps/desktop/     Desktop shell (Tauri 2) and React UI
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

The core keeps two sessions — a local CLI child process and an MCP session (either a local stdio child process or a remote Streamable HTTP endpoint):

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

What this does not do yet: following a listing's pages for you (one request returns one page plus the `nextCursor` to ask for the next, and the loop is the caller's), automatically re-fetching lists on `list_changed`, returning buffered `notifications/message` logs over the socket, `notifications/resources/updated` and resource subscription notifications, `execution.taskSupport` and asynchronous tasks, MCP `2025-11-25` Streamable HTTP (`initialize` handshake, `Mcp-Session-Id`, `GET` SSE streams, `Last-Event-ID` resumption, or `DELETE`) and deprecated `2024-11-05` HTTP+SSE, Streamable HTTP `x-mcp-header` parameter mirroring (deferred), OAuth flows or UI/discovery configuration for HTTP endpoints, third-party CLI call formats (a per-CLI shim comes in a later card), Windows named pipes, concurrent requests or pipelining (one request at a time per session), and the packaged desktop shell.

## Build

Requires a Rust stable toolchain.

```bash
cargo test --workspace
cargo run -p crevv-core --bin crevv-bench
```

The desktop shell and UI are in the repository under `apps/desktop/`; signed installer packages and GitHub Releases have not been published yet. For macOS local packaging, verification, and installation instructions, see [docs/install.md](docs/install.md) and `apps/desktop/README.md`.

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
