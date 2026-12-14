//! Test-only peer for the MCP stdio transport.
//!
//! Not a product entry point: this binary exists so the adapter tests can
//! speak the MCP stdio wire format against a real child process. It is never
//! installed or documented.
//!
//! `MCP_FIXTURE_MODE` selects the behaviour:
//!
//! - `modern` answers `server/discover` with a `DiscoverResult`.
//! - `unsupported` answers `server/discover` with `-32022` plus
//!   `data.supported`, unless the requested version is on that list.
//! - `legacy` answers `server/discover` with `-32601` and answers
//!   `initialize` like a `2025-11-25` server.
//! - `silent` never answers anything, which lets a test exercise the probe
//!   timeout.
//! - `ignore-eof` behaves like `modern` but keeps running after stdin closes.
//! - `die-on-call` behaves like `modern` but exits as soon as it reads a
//!   `tools/call`, `resources/read`, or `prompts/get`, which lets a test
//!   exercise "the peer went away mid-call".
//! - `silent-after-init` behaves like `modern` but never answers a
//!   `tools/call`, `resources/read`, or `prompts/get`, which lets a test
//!   narrow the call deadline and watch the read time out.
//! - `broken-reply` behaves like `modern` but answers `tools/call`,
//!   `resources/read`, or `prompts/get` with a frame that has neither
//!   `result` nor `error`, which is a protocol break.
//! - `input-required` behaves like `modern` but `tools/call` returns an
//!   `InputRequiredResult` (`2026-07-28` MRTR Map format with `requestState`);
//!   on valid retry returns `{"resultType":"complete","ok":true}`, then treats
//!   further calls on the same session as complete.
//! - `input-required-nested` behaves like `input-required` but on retry
//!   returns another `InputRequiredResult` with `requestState: "state-2"`.
//! - `input-required-multi` behaves like `input-required` with keyed
//!   `"s1"` / `"s2"` entries and `requestState: "state-multi"`.
//! - `fail-on-retry` behaves like `input-required` on initial `tools/call`,
//!   then closes stdout and exits immediately (EOF) when a retry arrives.
//! - `elicitation-success-accept` behaves like `modern` but `tools/call` returns an
//!   `InputRequiredResult` containing a form-mode `elicitation/create` entry
//!   (with `requestState: "elicit-state-1"` by default, or omitted when
//!   `MCP_FIXTURE_ELICIT_VARIANT=absent-requeststate`); on valid retry returns
//!   `{"resultType":"complete","ok":true,"responses":N}`, then treats further
//!   calls as complete.
//! - `elicitation-success-decline` and `elicitation-success-cancel` share the
//!   same initial wire behavior as `elicitation-success-accept`, driven by
//!   client-side decline / cancel handlers.
//! - `elicitation-timeout` behaves like `elicitation-success-accept` on initial
//!   `tools/call`, then emits no reply on retry so the client hits call timeout.
//! - `elicitation-url` returns an `InputRequiredResult` with `elicitation/create`
//!   (`mode: "url"`) and rejects any unexpected retry.
//! - `elicitation-mixed` returns an `InputRequiredResult` containing both
//!   `sampling/createMessage` and `elicitation/create` entries, and rejects any
//!   unexpected retry.
//! - `roots` behaves like `modern` but answers `roots/list` with two fixed roots.
//! - `roots-changed` behaves like `modern` but emits a `notifications/roots/list_changed`
//!   notification after answering `roots/list`.
//! - `logging-set-level-success` behaves like `modern` and answers `logging/setLevel`
//!   with `{}` for valid RFC-5424 levels (`-32602` otherwise).
//! - `paged` behaves like `modern` but the three listings are paginated:
//!   `tools/list` and `resources/list` have three pages each, `prompts/list`
//!   four (its third page hands out an empty cursor), and an unknown cursor is
//!   refused with `-32602`.
//! - `logging-notification-on-call` extends `logging-set-level-success`: when
//!   `tools/call` invokes `"emit"` with `arguments.levels` (array of strings), it writes
//!   one `notifications/message` frame per level to stdout before writing the `tools/call` reply.
//! - `progress` behaves like `modern` but `tools/call` on the names `progress`,
//!   `progress-malformed` and `progress-error` first emits `notifications/progress`
//!   frames taken from `arguments.frames` (an array of `params` objects), then
//!   replies: normal result for `progress`, the default four malformed frames for
//!   `progress-malformed`, and a protocol `error` for `progress-error`.
//! - `list-changed` behaves like `modern`, emits `notifications/*/list_changed`
//!   (and optional non-target notifications) from `arguments.methods` before
//!   replying to `tools/call` `"emit_list_changed"`, and emits
//!   `list_changed` frames before replying to `tools/list`, `resources/list`,
//!   or `prompts/list` when `params.cursor == "emit-changed"`.
//! - `slow` behaves like `modern` but `tools/call` on the names `slow`,
//!   `slow-quiet`, `slow-error` and `slow-noreply` holds its reply until the
//!   matching `notifications/cancelled` (or a `test/release` control frame)
//!   arrives: `slow` then still sends the late reply, `slow-error` sends a
//!   late protocol `error` frame, `slow-quiet` sends nothing, and `slow-noreply`
//!   never replies at all. The hold is the main loop's blocked read on the
//!   next line, so there is no timer and no thread to race.
//!
//! `tools/call` is dispatched on `params.name`: `echo` (a success result with
//! `isError: false`), `fail` (`isError: true`), `structured` (a result with
//! `structuredContent`), `input_required` (`resultType: "input_required"`),
//! and anything else with `-32602`. `echo` answers a fixed result rather than
//! repeating its arguments: the arguments it received are in the log, and a
//! fixed payload is what lets a test compare the result field by field.
//!
//! `resources/read` is dispatched on `params.uri`:
//! - `file:///test/resource` → fixed content (`text`, `mimeType`)
//! - `error://resource` → `isError: true` payload (for AC-RES-6)
//! - anything else → `-32601`
//!
//! `prompts/list` returns a fixed list of prompts with `nextCursor`.
//! `prompts/get` is dispatched on `params.name`:
//! - `test_prompt` → fixed prompt with `messages`
//! - `error://prompt` → `isError: true` payload (for AC-PRO-6)
//! - anything else → `-32601`
//!
//! `MCP_FIXTURE_LOG`, if set, receives one JSON line per received request:
//! `{"seq":N,"id":…,"method":"…","params":…,"probe_round":N|null,"input_required":bool,"sampling_requests":N,"elicitation_requests":N,"retry":bool,"input_responses":N,"logical_call_id":…}`.
//! `seq` starts at 1 and counts up. `probe_round` is the probe round the
//! request belongs to, or `null` for anything that is not a probe: a new
//! `server/discover` opens a round, the `-32022` retry that follows it stays
//! in the same round, and the legacy `initialize` after a rejected
//! `server/discover` stays in that round too. A request without `params` (a
//! notification) is logged with `"params": null`.
//!
//! `MCP_FIXTURE_PID_FILE`, if set, receives this process id at startup.

use std::io::{BufRead, Write};

const MODERN_VERSIONS: [&str; 2] = ["2026-07-28", "2025-11-25"];
/// The single version this peer accepts in `unsupported` mode.
const ONLY_VERSION: [&str; 1] = ["2025-11-25"];
/// Where a modern request declares its version: a namespaced key, never bare.
const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";

/// What to do with one request line.
enum Action {
    Reply(serde_json::Value),
    /// Write zero or more notification frames before writing the JSON-RPC reply.
    NotifyThenReply {
        notifications: Vec<serde_json::Value>,
        reply: serde_json::Value,
    },
    /// Nothing goes out: the peer stays up but says nothing.
    Nothing,
    /// Hold this reply until its request is cancelled or released (`slow`).
    ///
    /// Carries the would-be reply, the tool name, and whether a late reply is
    /// still sent once the hold opens (`slow` sends it, `slow-quiet` does not).
    Hold {
        reply: serde_json::Value,
        tool: String,
        request_id: Option<serde_json::Value>,
        send_late: bool,
        frames: Vec<serde_json::Value>,
    },
    /// The peer exits right away.
    Exit,
}

/// Which probe round the session is in.
///
/// A round is one attempt to settle the era. The `-32022` retry is part of the
/// attempt it follows, and so is the legacy `initialize` that replaces a
/// `server/discover` the peer refused.
struct ProbeRounds {
    round: u64,
    retry_pending: bool,
}

/// Track if roots/list has been answered for roots-changed mode.
struct RootsChangedState {
    answered_roots_list: bool,
}

/// Per-session MRTR state for `input-required*` / `fail-on-retry` / `elicitation-*`.
struct SamplingState {
    done: bool,
    elicit_variant: String,
}

impl ProbeRounds {
    fn new() -> Self {
        Self {
            round: 0,
            retry_pending: false,
        }
    }

    /// The round this request belongs to, or `None` when it is not a probe.
    fn enter(&mut self, method: &str) -> Option<u64> {
        match method {
            "server/discover" => {
                if self.retry_pending {
                    self.retry_pending = false;
                } else {
                    self.round += 1;
                }
                Some(self.round)
            }
            "initialize" => {
                // A legacy peer answers `server/discover` with `-32601` first,
                // which already opened the round; a peer that never saw one
                // still counts as round one.
                if self.round == 0 {
                    self.round = 1;
                }
                Some(self.round)
            }
            _ => None,
        }
    }

    /// The last reply was `-32022`, so the next `server/discover` is a retry
    /// inside the same round.
    fn await_retry(&mut self) {
        self.retry_pending = true;
    }
}

fn main() {
    if let Some(path) = std::env::var_os("MCP_FIXTURE_PID_FILE") {
        if !path.is_empty() {
            let _ = std::fs::write(path, std::process::id().to_string());
        }
    }
    let mode = std::env::var("MCP_FIXTURE_MODE").unwrap_or_else(|_| "modern".to_string());
    let elicit_variant = std::env::var("MCP_FIXTURE_ELICIT_VARIANT").unwrap_or_default();
    let log = std::env::var_os("MCP_FIXTURE_LOG");
    let mut rounds = ProbeRounds::new();
    let mut roots_changed = RootsChangedState {
        answered_roots_list: false,
    };
    let mut sampling = SamplingState {
        done: false,
        elicit_variant,
    };
    let mut pending_logical_call_id: Option<serde_json::Value> = None;
    let mut seq: u64 = 0;

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    // One lock for the whole run: the hold below keeps reading from this same
    // iterator, because a second `stdin.lock()` would block forever (the
    // first lock is still held by the outer loop's iterator).
    let mut input_lines = stdin.lock().lines();
    while let Some(line) = input_lines.next() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(request) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let method = request
            .get("method")
            .and_then(|value| value.as_str())
            .unwrap_or("<missing>")
            .to_string();
        let params = request
            .get("params")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        let probe_round = rounds.enter(&method);
        let id = request.get("id").cloned();

        let action = if mode == "silent" {
            Action::Nothing
        } else {
            respond(
                &mode,
                &method,
                id.clone(),
                &params,
                &mut rounds,
                &mut roots_changed,
                &mut sampling,
            )
        };

        seq += 1;
        let is_retry = method == "tools/call"
            && (params.get("inputResponses").is_some() || params.get("requestState").is_some());
        let reply_mrtr = match &action {
            Action::Reply(reply) => reply.get("result").filter(|res| {
                res.get("resultType").and_then(|v| v.as_str()) == Some("input_required")
                    && (res.get("inputRequests").is_some() || res.get("requestState").is_some())
            }),
            _ => None,
        };
        let is_input_required = reply_mrtr.is_some();
        let req_map = reply_mrtr
            .and_then(|res| res.get("inputRequests"))
            .and_then(|v| v.as_object());
        let sampling_requests = req_map
            .map(|m| {
                m.values()
                    .filter(|entry| {
                        entry.get("method").and_then(|v| v.as_str())
                            == Some("sampling/createMessage")
                    })
                    .count()
            })
            .unwrap_or(0);
        let elicitation_requests = req_map
            .map(|m| {
                m.values()
                    .filter(|entry| {
                        entry.get("method").and_then(|v| v.as_str()) == Some("elicitation/create")
                    })
                    .count()
            })
            .unwrap_or(0);
        let input_responses = if is_retry {
            params
                .get("inputResponses")
                .and_then(|v| v.as_object())
                .map(|m| m.len())
                .unwrap_or(0)
        } else {
            0
        };
        let logical_call_id = if is_retry {
            let orig = pending_logical_call_id.take().or_else(|| id.clone());
            if is_input_required {
                pending_logical_call_id = orig.clone();
            }
            orig
        } else if is_input_required {
            pending_logical_call_id = id.clone();
            id.clone()
        } else {
            id.clone()
        };

        if let Some(path) = &log {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let entry = serde_json::json!({
                    "seq": seq,
                    "id": id.clone().unwrap_or(serde_json::Value::Null),
                    "method": method,
                    "params": params,
                    "probe_round": probe_round,
                    "input_required": is_input_required,
                    "sampling_requests": sampling_requests,
                    "elicitation_requests": elicitation_requests,
                    "retry": is_retry,
                    "input_responses": input_responses,
                    "logical_call_id": logical_call_id.unwrap_or(serde_json::Value::Null),
                });
                let _ = writeln!(file, "{entry}");
            }
        }

        match action {
            Action::Hold {
                reply,
                tool,
                request_id,
                send_late,
                frames: held_frames,
            } => {
                // Emit the held call's progress frames first, then hold: the
                // loop keeps reading lines until the matching cancel or a
                // `test/release` frame arrives. No timer, no thread — the
                // hold *is* the blocked read.
                for frame in &held_frames {
                    let note = serde_json::json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/progress",
                        "params": frame,
                    });
                    if write_json_line(&mut stdout, &note).is_err() {
                        break;
                    }
                }
                let _ = &tool;
                let released = hold_until_released(&mut input_lines, &request_id, &log, &mut seq);
                if released && send_late && write_json_line(&mut stdout, &reply).is_err() {
                    break;
                }
            }
            Action::Nothing => {}
            Action::Exit => {
                let _ = stdout.flush();
                return;
            }
            Action::Reply(reply) => {
                if write_json_line(&mut stdout, &reply).is_err() {
                    break;
                }
            }
            Action::NotifyThenReply {
                notifications,
                reply,
            } => {
                let write_ok = notifications
                    .iter()
                    .try_for_each(|notif| write_json_line(&mut stdout, notif))
                    .and_then(|()| write_json_line(&mut stdout, &reply));
                if write_ok.is_err() {
                    break;
                }
            }
        }

        // After answering roots/list in roots-changed mode, emit the notification.
        if mode == "roots-changed" && roots_changed.answered_roots_list {
            let notification = serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/roots/list_changed",
                "params": {}
            });
            if writeln!(stdout, "{notification}")
                .and_then(|()| stdout.flush())
                .is_err()
            {
                break;
            }
            roots_changed.answered_roots_list = false; // Only emit once per session
        }
    }

    if mode == "ignore-eof" {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    }
}

/// Answer one request, or say why not.
fn respond(
    mode: &str,
    method: &str,
    id: Option<serde_json::Value>,
    params: &serde_json::Value,
    rounds: &mut ProbeRounds,
    roots_changed: &mut RootsChangedState,
    sampling: &mut SamplingState,
) -> Action {
    // AC-CALL-11 / AC-RES-11 / AC-PRO-11: a modern request declares its version
    // under a namespaced key. The bare key was the old, non-conforming shape,
    // so refusing it makes a regression here impossible to miss.
    if let Some(meta) = params.get("_meta") {
        if meta.get("protocolVersion").is_some() {
            return Action::Reply(error_reply(
                id,
                -32602,
                "protocolVersion must be namespaced under _meta",
                None,
            ));
        }
    }
    let version = params
        .get("_meta")
        .and_then(|meta| meta.get(META_VERSION))
        .and_then(|value| value.as_str())
        .unwrap_or("");

    // Check if this is a prompts/* method for meta validation
    let is_prompts_method = method == "prompts/list" || method == "prompts/get";

    match method {
        "server/discover" if mode == "legacy" => {
            Action::Reply(error_reply(id, -32601, "method not found", None))
        }
        "server/discover" if mode == "unsupported" && !ONLY_VERSION.contains(&version) => {
            rounds.await_retry();
            Action::Reply(error_reply(
                id,
                -32022,
                "unsupported protocol version",
                Some(serde_json::json!({ "supported": ONLY_VERSION })),
            ))
        }
        "server/discover" => {
            let chosen = if mode == "unsupported" {
                version.to_string()
            } else {
                MODERN_VERSIONS[0].to_string()
            };
            Action::Reply(result_reply(
                id,
                serde_json::json!({
                    "protocolVersion": chosen,
                    "supportedVersions": MODERN_VERSIONS,
                    "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
                }),
            ))
        }
        "initialize" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "protocolVersion": "2025-11-25",
                "capabilities": { "tools": {}, "resources": {}, "prompts": {} },
                "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
            }),
        )),
        "notifications/initialized" => Action::Nothing,
        "tools/list" if mode == "paged" => paged_list_reply("tools", id, params),
        "tools/list"
            if mode == "list-changed"
                && params.get("cursor").and_then(|v| v.as_str()) == Some("emit-changed") =>
        {
            Action::NotifyThenReply {
                notifications: vec![
                    serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed", "params": {} }),
                    serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/prompts/list_changed", "params": {} }),
                ],
                reply: result_reply(
                    id,
                    serde_json::json!({
                        "tools": [ { "name": "echo", "description": "echo input" } ]
                    }),
                ),
            }
        }
        "tools/list" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "tools": [ { "name": "echo", "description": "echo input" } ]
            }),
        )),
        "resources/list" if mode == "paged" => paged_list_reply("resources", id, params),
        "resources/list"
            if mode == "list-changed"
                && params.get("cursor").and_then(|v| v.as_str()) == Some("emit-changed") =>
        {
            Action::NotifyThenReply {
                notifications: vec![
                    serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/list_changed", "params": {} }),
                ],
                reply: result_reply(
                    id,
                    serde_json::json!({
                        "resources": [
                            {
                                "uri": "file:///test/resource",
                                "name": "Test Resource",
                                "mimeType": "text/plain",
                                "description": "A test resource"
                            }
                        ],
                        "nextCursor": null
                    }),
                ),
            }
        }
        "resources/list" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "resources": [
                    {
                        "uri": "file:///test/resource",
                        "name": "Test Resource",
                        "mimeType": "text/plain",
                        "description": "A test resource"
                    }
                ],
                "nextCursor": null
            }),
        )),
        "prompts/list" if mode == "paged" => paged_list_reply("prompts", id, params),
        "prompts/list"
            if mode == "list-changed"
                && params.get("cursor").and_then(|v| v.as_str()) == Some("emit-changed") =>
        {
            Action::NotifyThenReply {
                notifications: vec![
                    serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/prompts/list_changed", "params": {} }),
                ],
                reply: result_reply(
                    id,
                    serde_json::json!({
                        "prompts": [
                            {
                                "name": "test_prompt",
                                "description": "A test prompt",
                                "arguments": []
                            }
                        ],
                        "nextCursor": null
                    }),
                ),
            }
        }
        "prompts/list" => {
            // die-on-call answers prompts/list normally, only dies on prompts/get
            // All modes answer prompts/list normally
            Action::Reply(result_reply(
                id,
                serde_json::json!({
                    "prompts": [
                        {
                            "name": "test_prompt",
                            "description": "A test prompt",
                            "arguments": []
                        }
                    ],
                    "nextCursor": null
                }),
            ))
        }
        "tools/call" => match mode {
            "die-on-call" => Action::Exit,
            "silent-after-init" => Action::Nothing,
            "broken-reply" => Action::Reply(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
            })),
            "input-required" => {
                // `arguments.frames` (any tool name) ride out before the reply,
                // exactly as in `progress` mode: this is what lets a progress
                // token be observed across both MRTR rounds.
                let frames = params
                    .get("arguments")
                    .and_then(|args| args.get("frames"))
                    .and_then(|frames| frames.as_array())
                    .cloned()
                    .unwrap_or_default();
                let notify = |reply: serde_json::Value| {
                    if frames.is_empty() {
                        Action::Reply(reply)
                    } else {
                        Action::NotifyThenReply {
                            notifications: frames
                                .iter()
                                .map(|frame| {
                                    serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "method": "notifications/progress",
                                        "params": frame,
                                    })
                                })
                                .collect(),
                            reply,
                        }
                    }
                };
                if is_sampling_retry(params) {
                    if let Err(err_action) =
                        validate_sampling_retry(id.clone(), params, "state-1", &["s1"])
                    {
                        return err_action;
                    }
                    sampling.done = true;
                    notify(sampling_complete_reply(id, None))
                } else if sampling.done {
                    notify(sampling_complete_reply(id, None))
                } else {
                    notify(input_required_reply(id, false, "state-1"))
                }
            }
            "input-required-nested" => {
                if is_sampling_retry(params) {
                    if let Err(err_action) =
                        validate_sampling_retry(id.clone(), params, "state-1", &["s1"])
                    {
                        return err_action;
                    }
                    Action::Reply(input_required_reply(id, false, "state-2"))
                } else {
                    Action::Reply(input_required_reply(id, false, "state-1"))
                }
            }
            "input-required-multi" => {
                if is_sampling_retry(params) {
                    if let Err(err_action) =
                        validate_sampling_retry(id.clone(), params, "state-multi", &["s1", "s2"])
                    {
                        return err_action;
                    }
                    sampling.done = true;
                    let count = params
                        .get("inputResponses")
                        .and_then(|v| v.as_object())
                        .map(|m| m.len())
                        .unwrap_or(0);
                    Action::Reply(sampling_complete_reply(id, Some(count)))
                } else if sampling.done {
                    Action::Reply(sampling_complete_reply(id, Some(0)))
                } else {
                    Action::Reply(input_required_reply(id, true, "state-multi"))
                }
            }
            "fail-on-retry" => {
                if is_sampling_retry(params) {
                    Action::Exit
                } else {
                    Action::Reply(input_required_reply(id, false, "state-1"))
                }
            }
            "elicitation-success-accept"
            | "elicitation-success-decline"
            | "elicitation-success-cancel" => {
                let expected_state = if sampling.elicit_variant == "absent-requeststate" {
                    None
                } else {
                    Some("elicit-state-1")
                };
                if is_sampling_retry(params) {
                    if let Err(err_action) =
                        validate_elicitation_retry(id.clone(), params, expected_state, &["e1"])
                    {
                        return err_action;
                    }
                    sampling.done = true;
                    let count = params
                        .get("inputResponses")
                        .and_then(|v| v.as_object())
                        .map(|m| m.len())
                        .unwrap_or(0);
                    Action::Reply(sampling_complete_reply(id, Some(count)))
                } else if sampling.done {
                    Action::Reply(sampling_complete_reply(id, Some(0)))
                } else {
                    Action::Reply(elicitation_input_required_reply(id, expected_state))
                }
            }
            "elicitation-timeout" => {
                if is_sampling_retry(params) {
                    Action::Nothing
                } else {
                    Action::Reply(elicitation_input_required_reply(id, Some("elicit-state-1")))
                }
            }
            "elicitation-url" => {
                if is_sampling_retry(params) {
                    Action::Reply(error_reply(
                        id,
                        -32602,
                        "elicitation-url does not accept retry",
                        None,
                    ))
                } else {
                    Action::Reply(elicitation_url_reply(id, "elicit-url-1"))
                }
            }
            "elicitation-mixed" => {
                if is_sampling_retry(params) {
                    Action::Reply(error_reply(
                        id,
                        -32602,
                        "elicitation-mixed does not accept retry",
                        None,
                    ))
                } else {
                    Action::Reply(elicitation_mixed_reply(id, "elicit-mixed-1"))
                }
            }
            "logging-notification-on-call"
                if params.get("name").and_then(|v| v.as_str()) == Some("emit") =>
            {
                let notifications = params
                    .get("arguments")
                    .and_then(|a| a.get("levels"))
                    .and_then(|l| l.as_array())
                    .map(|levels| {
                        levels
                            .iter()
                            .filter_map(|lvl| lvl.as_str())
                            .map(|lvl| {
                                serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "method": "notifications/message",
                                    "params": {
                                        "level": lvl,
                                        "logger": "mcp-fixture",
                                        "data": format!("emitted:{lvl}"),
                                    }
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let reply = result_reply(
                    id,
                    serde_json::json!({
                        "content": [ { "type": "text", "text": "emitted" } ],
                        "isError": false,
                    }),
                );
                Action::NotifyThenReply {
                    notifications,
                    reply,
                }
            }
            "list-changed"
                if params.get("name").and_then(|v| v.as_str()) == Some("emit_list_changed") =>
            {
                let notifications = params
                    .get("arguments")
                    .and_then(|a| a.get("methods"))
                    .and_then(|m| m.as_array())
                    .map(|methods| {
                        methods
                            .iter()
                            .filter_map(|entry| entry.as_str())
                            .map(|method| {
                                serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "method": method,
                                    "params": {},
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let reply = result_reply(
                    id,
                    serde_json::json!({
                        "content": [ { "type": "text", "text": "list-changed-emitted" } ],
                        "isError": false,
                    }),
                );
                Action::NotifyThenReply {
                    notifications,
                    reply,
                }
            }
            "subscriptions"
                if params.get("name").and_then(|v| v.as_str()) == Some("emit_resource_updated") =>
            {
                let mut notifications: Vec<serde_json::Value> = params
                    .get("arguments")
                    .and_then(|a| a.get("uris"))
                    .and_then(|u| u.as_array())
                    .map(|uris| {
                        uris.iter()
                            .filter_map(|entry| entry.as_str())
                            .map(|uri| {
                                serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "method": "notifications/resources/updated",
                                    "params": { "uri": uri },
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if params
                    .get("arguments")
                    .and_then(|a| a.get("includeMalformed"))
                    .and_then(|v| v.as_bool())
                    == Some(true)
                {
                    notifications.push(serde_json::json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/resources/updated",
                        "params": { "uri": "" },
                    }));
                    notifications.push(serde_json::json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/resources/updated",
                        "params": {},
                    }));
                }
                let reply = result_reply(
                    id,
                    serde_json::json!({
                        "content": [ { "type": "text", "text": "resource-updated-emitted" } ],
                        "isError": false,
                    }),
                );
                Action::NotifyThenReply {
                    notifications,
                    reply,
                }
            }
            _ => tool_call(id, params),
        },
        "resources/read" => match mode {
            "die-on-call" => Action::Exit,
            "silent-after-init" => Action::Nothing,
            "broken-reply" => Action::Reply(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
            })),
            _ => resource_read(id, params),
        },
        "resources/subscribe" => match mode {
            "die-on-call" => Action::Exit,
            "subscriptions" => {
                let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                if uri == "file:///unsupported" {
                    Action::Reply(error_reply(id, -32602, "subscription unsupported", None))
                } else if uri.ends_with("emit") {
                    Action::NotifyThenReply {
                        notifications: vec![serde_json::json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/resources/updated",
                            "params": { "uri": uri },
                        })],
                        reply: result_reply(id, serde_json::json!({})),
                    }
                } else {
                    Action::Reply(result_reply(id, serde_json::json!({})))
                }
            }
            _ => Action::Reply(error_reply(id, -32601, "Method not found", None)),
        },
        "resources/unsubscribe" => match mode {
            "die-on-call" => Action::Exit,
            "subscriptions" => Action::Reply(result_reply(id, serde_json::json!({}))),
            _ => Action::Reply(error_reply(id, -32601, "Method not found", None)),
        },
        "prompts/get" => {
            // Modern meta validation for prompts/get
            if is_prompts_method {
                if let Some(meta) = params.get("_meta") {
                    if meta.get("protocolVersion").is_some() {
                        return Action::Reply(error_reply(
                            id,
                            -32602,
                            "protocolVersion must be namespaced under _meta",
                            None,
                        ));
                    }
                }
            }
            match mode {
                "die-on-call" => Action::Exit,
                "silent-after-init" => Action::Nothing,
                "broken-reply" => Action::Reply(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                })),
                _ => prompt_get(id, params),
            }
        }
        "roots/list" => match mode {
            "die-on-call" => Action::Exit,
            "roots" | "roots-changed" => {
                if mode == "roots-changed" {
                    roots_changed.answered_roots_list = true;
                }
                Action::Reply(result_reply(
                    id,
                    serde_json::json!({
                        "roots": [
                            { "uri": "file:///workspace/project-a", "name": "Project A" },
                            { "uri": "file:///workspace/project-b", "name": "Project B" }
                        ]
                    }),
                ))
            }
            _ => Action::Reply(error_reply(id, -32601, "method not found", None)),
        },
        "notifications/roots/list_changed" => Action::Nothing,
        "logging/setLevel" => match mode {
            "die-on-call" => Action::Exit,
            "silent-after-init" => Action::Nothing,
            "broken-reply" => Action::Reply(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
            })),
            "logging-set-level-success" | "logging-notification-on-call" => {
                let valid = params
                    .get("level")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| {
                        matches!(
                            s,
                            "debug"
                                | "info"
                                | "notice"
                                | "warning"
                                | "error"
                                | "critical"
                                | "alert"
                                | "emergency"
                        )
                    });
                if valid {
                    Action::Reply(result_reply(id, serde_json::json!({})))
                } else {
                    Action::Reply(error_reply(id, -32602, "invalid logging level", None))
                }
            }
            _ => Action::Reply(error_reply(id, -32601, "method not found", None)),
        },
        _ => Action::Reply(error_reply(id, -32601, "method not found", None)),
    }
}

/// Emit the given progress `params` frames, then reply with `reply`.
///
/// Every frame is written verbatim: the peer under test does not pre-filter, so
/// a malformed frame, an unknown token, or an out-of-order `progress` value
/// reaches the caller exactly as the fixture was told to send it.
fn progress_then_reply(params: &serde_json::Value, reply: serde_json::Value) -> Action {
    let frames = params
        .get("arguments")
        .and_then(|args| args.get("frames"))
        .and_then(|frames| frames.as_array())
        .cloned()
        .unwrap_or_default();
    let notifications = frames
        .into_iter()
        .map(|frame| {
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": frame,
            })
        })
        .collect();
    Action::NotifyThenReply {
        notifications,
        reply,
    }
}

/// The fixed result the `progress` tool answers with.
fn progress_ok_reply(id: Option<serde_json::Value>) -> serde_json::Value {
    result_reply(
        id,
        serde_json::json!({
            "content": [ { "type": "text", "text": "progressed" } ],
            "isError": false,
        }),
    )
}

/// Dispatch one `tools/call` on its tool name.
fn tool_call(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let name = params
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    // The progress tools need the frames-before-reply shape, which the plain
    // `reply` value below cannot express, so they answer on their own first.
    if name == "progress" || name == "progress-input-required" {
        // `arguments.failResult: true` answers an ordinary `isError: true`
        // result instead: the same frames, the other reply shape. That is the
        // control case for "a protocol error drops progress, but a tool that
        // reports its own failure does not".
        let fail_result = params
            .get("arguments")
            .and_then(|args| args.get("failResult"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let is_retry =
            params.get("inputResponses").is_some() || params.get("requestState").is_some();
        let reply = if name == "progress-input-required" && !fail_result && !is_retry {
            // The same shape as `input_required_reply`: the keyed request is
            // `s1`, which is what a sampling retry answers. A retry completes
            // instead, so this tool answers a whole round trip in any mode.
            input_required_reply(id, false, "state-1")
        } else if name == "progress-input-required" && !fail_result {
            sampling_complete_reply(id, None)
        } else if fail_result {
            result_reply(
                id,
                serde_json::json!({
                    "content": [ { "type": "text", "text": "progressed" } ],
                    "isError": true,
                }),
            )
        } else {
            progress_ok_reply(id)
        };
        return progress_then_reply(params, reply);
    }
    if name == "slow" || name == "slow-quiet" || name == "slow-error" {
        let frames = params
            .get("arguments")
            .and_then(|args| args.get("frames"))
            .and_then(|frames| frames.as_array())
            .cloned()
            .unwrap_or_default();
        let reply = if name == "slow-error" {
            error_reply(id.clone(), -32603, "late peer protocol error", None)
        } else {
            progress_ok_reply(id.clone())
        };
        return Action::Hold {
            frames,
            reply,
            tool: name.to_string(),
            request_id: id.clone(),
            send_late: name == "slow" || name == "slow-error",
        };
    }
    if name == "slow-noreply" {
        return Action::Nothing;
    }
    if name == "progress-malformed" {
        // The caller passes no frames here: the fixture emits its own fixed
        // set (a frame with no token, one for somebody else's token, one with a
        // non-numeric progress, one with a non-numeric total, and one good one)
        // so the malformed case is pinned in one place.
        let malformed_frames = serde_json::json!([
            { "progress": 10 },
            { "progressToken": "other", "progress": 30 },
            { "progressToken": "t1", "progress": "half" },
            { "progressToken": "t1", "progress": 40, "total": true },
            { "progressToken": "t1", "progress": 50 }
        ]);
        let mut with_frames = params.clone();
        if let Some(args) = with_frames.get_mut("arguments") {
            if let Some(obj) = args.as_object_mut() {
                obj.insert("frames".to_string(), malformed_frames);
            }
        }
        return progress_then_reply(&with_frames, progress_ok_reply(id));
    }
    if name == "progress-error" {
        return progress_then_reply(params, error_reply(id, -32602, "progress refused", None));
    }
    let reply = match name {
        "echo" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "echo" } ],
                "isError": false,
            }),
        ),
        "fail" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "boom" } ],
                "isError": true,
            }),
        ),
        "structured" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "structured" } ],
                "structuredContent": { "answer": 42, "items": [1, 2, 3] },
                "isError": false,
            }),
        ),
        "input_required" => result_reply(
            id,
            serde_json::json!({
                "resultType": "input_required",
                "content": [ { "type": "text", "text": "need more input" } ],
            }),
        ),
        other => error_reply(id, -32602, &format!("unknown tool: {other}"), None),
    };
    Action::Reply(reply)
}

/// Dispatch one `resources/read` on its URI.
fn resource_read(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let uri = params
        .get("uri")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reply = match uri {
        "file:///test/resource" => result_reply(
            id,
            serde_json::json!({
                "contents": [
                    {
                        "uri": "file:///test/resource",
                        "mimeType": "text/plain",
                        "text": "test resource content"
                    }
                ]
            }),
        ),
        "error://resource" => result_reply(
            id,
            serde_json::json!({
                "contents": [
                    {
                        "type": "text",
                        "text": "resource read error"
                    }
                ],
                "isError": true
            }),
        ),
        other => error_reply(id, -32601, &format!("unknown resource: {other}"), None),
    };
    Action::Reply(reply)
}

/// Dispatch one `prompts/get` on its name and arguments.
fn prompt_get(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let name = params
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reply = match name {
        "test_prompt" => result_reply(
            id,
            serde_json::json!({
                "description": "A test prompt",
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": "Test prompt content"
                        }
                    }
                ]
            }),
        ),
        "error://prompt" => result_reply(
            id,
            serde_json::json!({
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": "prompt get error"
                        }
                    }
                ],
                "isError": true
            }),
        ),
        other => error_reply(id, -32601, &format!("unknown prompt: {other}"), None),
    };
    Action::Reply(reply)
}

fn is_sampling_retry(params: &serde_json::Value) -> bool {
    params.get("inputResponses").is_some() || params.get("requestState").is_some()
}

fn validate_sampling_retry(
    id: Option<serde_json::Value>,
    params: &serde_json::Value,
    expected_state: &str,
    expected_keys: &[&str],
) -> Result<(), Action> {
    let state_ok = params.get("requestState").and_then(|v| v.as_str()) == Some(expected_state);
    let responses_ok = params
        .get("inputResponses")
        .and_then(|v| v.as_object())
        .is_some_and(|map| expected_keys.iter().all(|k| map.contains_key(*k)));
    if !state_ok || !responses_ok {
        return Err(Action::Reply(error_reply(
            id,
            -32602,
            "invalid requestState or inputResponses",
            None,
        )));
    }
    Ok(())
}

/// Build an InputRequiredResult in MCP 2026-07-28 MRTR keyed-map format.
fn input_required_reply(
    id: Option<serde_json::Value>,
    multi: bool,
    request_state: &str,
) -> serde_json::Value {
    let mut requests = serde_json::Map::new();
    requests.insert(
        "s1".to_string(),
        serde_json::json!({
            "method": "sampling/createMessage",
            "params": {
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": "Say hello from sampling"
                        }
                    }
                ],
                "maxTokens": 100,
                "modelPreferences": {
                    "hints": [{"name": "test-model"}],
                    "costPriority": 0.5,
                    "intelligencePriority": 0.5,
                    "speedPriority": 0.5
                },
                "systemPrompt": "You are a test assistant",
                "includeContext": "none",
                "temperature": 0.7
            }
        }),
    );
    if multi {
        requests.insert(
            "s2".to_string(),
            serde_json::json!({
                "method": "sampling/createMessage",
                "params": {
                    "messages": [
                        {
                            "role": "user",
                            "content": {
                                "type": "text",
                                "text": "Second sampling request"
                            }
                        }
                    ],
                    "maxTokens": 50,
                    "modelPreferences": {
                        "hints": [{"name": "test-model-2"}],
                        "costPriority": 0.3,
                        "intelligencePriority": 0.7,
                        "speedPriority": 0.5
                    },
                    "systemPrompt": "You are a second test assistant",
                    "includeContext": "none",
                    "temperature": 0.5
                }
            }),
        );
    }
    result_reply(
        id,
        serde_json::json!({
            "resultType": "input_required",
            "inputRequests": serde_json::Value::Object(requests),
            "requestState": request_state,
        }),
    )
}

fn validate_elicitation_retry(
    id: Option<serde_json::Value>,
    params: &serde_json::Value,
    expected_state: Option<&str>,
    expected_keys: &[&str],
) -> Result<(), Action> {
    let state_ok = match expected_state {
        Some(expected) => params.get("requestState").and_then(|v| v.as_str()) == Some(expected),
        None => params.get("requestState").is_none(),
    };
    let responses_ok = params
        .get("inputResponses")
        .and_then(|v| v.as_object())
        .is_some_and(|map| {
            expected_keys.iter().all(|k| {
                map.get(*k)
                    .and_then(|entry| entry.get("action"))
                    .and_then(|a| a.as_str())
                    == Some("accept")
            })
        });
    if !state_ok || !responses_ok {
        return Err(Action::Reply(error_reply(
            id,
            -32602,
            "invalid requestState or inputResponses",
            None,
        )));
    }
    Ok(())
}

fn elicitation_form_entry() -> serde_json::Value {
    serde_json::json!({
        "method": "elicitation/create",
        "params": {
            "mode": "form",
            "message": "Confirm deployment?",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "confirmed": { "type": "boolean" }
                },
                "required": ["confirmed"]
            }
        }
    })
}

fn elicitation_input_required_reply(
    id: Option<serde_json::Value>,
    request_state: Option<&str>,
) -> serde_json::Value {
    let mut result = serde_json::json!({
        "resultType": "input_required",
        "inputRequests": {
            "e1": elicitation_form_entry(),
        },
    });
    if let Some(state) = request_state {
        result["requestState"] = serde_json::Value::String(state.to_string());
    }
    result_reply(id, result)
}

fn elicitation_url_reply(id: Option<serde_json::Value>, request_state: &str) -> serde_json::Value {
    result_reply(
        id,
        serde_json::json!({
            "resultType": "input_required",
            "inputRequests": {
                "e1": {
                    "method": "elicitation/create",
                    "params": {
                        "mode": "url",
                        "message": "Complete authorization in browser",
                        "url": "https://example.com/oauth/authorize"
                    }
                }
            },
            "requestState": request_state,
        }),
    )
}

fn elicitation_mixed_reply(
    id: Option<serde_json::Value>,
    request_state: &str,
) -> serde_json::Value {
    result_reply(
        id,
        serde_json::json!({
            "resultType": "input_required",
            "inputRequests": {
                "s1": {
                    "method": "sampling/createMessage",
                    "params": {
                        "messages": [
                            {
                                "role": "user",
                                "content": {
                                    "type": "text",
                                    "text": "Say hello from sampling"
                                }
                            }
                        ],
                        "maxTokens": 100
                    }
                },
                "e1": elicitation_form_entry(),
            },
            "requestState": request_state,
        }),
    )
}

/// Build the final tool result after successful sampling/elicitation retry.
fn sampling_complete_reply(
    id: Option<serde_json::Value>,
    responses_count: Option<usize>,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "resultType": "complete",
        "ok": true,
    });
    if let Some(n) = responses_count {
        body["responses"] = serde_json::json!(n);
    }
    result_reply(id, body)
}

/// Read lines until the held call is released by a matching cancel or a
/// `test/release` control frame. Returns `true` when released.
///
/// Other lines read during the hold are logged (they are real input lines)
/// and otherwise ignored: the hold is a blocked read, so the next frame the
/// caller sends is the one that decides. EOF also releases, as a hold with
/// nobody left to answer.
fn hold_until_released(
    lines: &mut impl Iterator<Item = std::io::Result<String>>,
    request_id: &Option<serde_json::Value>,
    log: &Option<std::ffi::OsString>,
    seq: &mut u64,
) -> bool {
    for line in lines.by_ref() {
        let Ok(line) = line else { return true };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        *seq += 1;
        if let Some(path) = log {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let _ = writeln!(
                    file,
                    "{}",
                    serde_json::json!({
                        "seq": *seq,
                        "id": value.get("id").cloned().unwrap_or(serde_json::Value::Null),
                        "method": value.get("method").cloned().unwrap_or(serde_json::Value::Null),
                        "params": value.get("params").cloned().unwrap_or(serde_json::Value::Null),
                        "held": true,
                    })
                );
            }
        }
        let method = value.get("method").and_then(|m| m.as_str()).unwrap_or("");
        if method == "notifications/cancelled" {
            let wanted = value
                .get("params")
                .and_then(|p| p.get("requestId"))
                .cloned();
            if wanted == *request_id
                || wanted
                    .as_ref()
                    .and_then(|w| w.as_u64())
                    .is_some_and(|w| request_id.as_ref().and_then(|r| r.as_u64()) == Some(w))
            {
                return true;
            }
        } else if method == "test/release" {
            let wanted = value
                .get("params")
                .and_then(|p| p.get("requestId"))
                .cloned();
            if wanted == *request_id
                || wanted
                    .as_ref()
                    .and_then(|w| w.as_u64())
                    .is_some_and(|w| request_id.as_ref().and_then(|r| r.as_u64()) == Some(w))
            {
                return true;
            }
        }
    }
    true
}

fn write_json_line(stdout: &mut impl Write, frame: &serde_json::Value) -> std::io::Result<()> {
    writeln!(stdout, "{frame}")?;
    stdout.flush()
}

/// The cursors `paged` mode hands out, in page order: `c-p1` resumes on the
/// second page and `c-p2` on the third.
const PAGED_CURSORS: [&str; 2] = ["c-p1", "c-p2"];

/// Answer one listing in `paged` mode.
///
/// `tools/list` and `resources/list` declare three pages, `prompts/list` four.
/// The extra page is deliberate: the third `prompts/list` page hands out an
/// empty cursor, and MCP `2026-07-28` says an empty string is a legal cursor
/// rather than the end of the results, so a client that reads it the other way
/// stops one page short. The end-of-list spellings are spread on purpose too —
/// no `nextCursor` key for `tools/list`, a `null` for `resources/list`, and
/// neither for `prompts/list` — so all three shapes go through a real peer.
fn paged_list_reply(
    kind: &str,
    id: Option<serde_json::Value>,
    params: &serde_json::Value,
) -> Action {
    let cursor = match params.get("cursor") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(text)) => Some(text.as_str()),
        Some(other) => {
            return Action::Reply(error_reply(
                id,
                -32602,
                &format!("cursor must be a string, got {other}"),
                None,
            ))
        }
    };
    let page = match cursor {
        None => 1,
        // An empty cursor is a cursor like any other, never "no cursor".
        Some("") if kind == "prompts" => 4,
        Some("") => 2,
        Some(text) => match PAGED_CURSORS.iter().position(|known| *known == text) {
            Some(index) => index + 2,
            None => {
                return Action::Reply(error_reply(id, -32602, "unknown cursor", None));
            }
        },
    };
    let last_page = if kind == "prompts" { 4 } else { 3 };
    let items: Vec<serde_json::Value> = (1..=2)
        .map(|slot| match kind {
            "tools" => serde_json::json!({
                "name": format!("echo-p{page}-{slot}"),
                "description": "paged echo",
            }),
            "resources" => serde_json::json!({
                "uri": format!("file:///test/paged/p{page}/{slot}"),
                "name": format!("Paged Resource p{page}-{slot}"),
                "mimeType": "text/plain",
            }),
            _ => serde_json::json!({
                "name": format!("paged_prompt_p{page}_{slot}"),
                "description": "A paged prompt",
                "arguments": [],
            }),
        })
        .collect();
    let mut result = match kind {
        "tools" => serde_json::json!({ "tools": items }),
        "resources" => serde_json::json!({ "resources": items }),
        _ => serde_json::json!({ "prompts": items }),
    };
    if page < last_page {
        // The third prompts page points on with an empty cursor, which is legal.
        let next = if kind == "prompts" && page == 3 {
            String::new()
        } else {
            PAGED_CURSORS[page - 1].to_string()
        };
        result["nextCursor"] = serde_json::Value::String(next);
    } else if kind == "resources" {
        result["nextCursor"] = serde_json::Value::Null;
    }
    Action::Reply(result_reply(id, result))
}

fn result_reply(id: Option<serde_json::Value>, result: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error_reply(
    id: Option<serde_json::Value>,
    code: i64,
    message: &str,
    data: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut error = serde_json::json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    serde_json::json!({ "jsonrpc": "2.0", "id": id, "error": error })
}
