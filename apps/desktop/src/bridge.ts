// UDS invoke wrapper (AC-DSK-5 frontend side).
//
// The only way the UI touches the core. In the packaged app this calls the
// Tauri command surface (thin forwards into the Rust bridge over the local
// Unix domain socket); in tests it is replaced by mocks. Error codes map to
// readable Chinese hints; the bridge's own -32000/-32004 transport families
// are covered too.

export type BridgeResult = {
  ok: boolean;
  result?: unknown;
  code?: number;
  message?: string;
  data?: unknown;
};

export type BridgeInvoke = (command: string, args?: Record<string, unknown>) => Promise<BridgeResult>;

let invoke: BridgeInvoke = async () => {
  throw new Error("bridge 未接入：桌面宿主未注入 invoke");
};

/// Install the real bridge (the Tauri host injects it at startup).
export function setInvoke(fn: BridgeInvoke): void {
  invoke = fn;
}

/// Current invoke implementation (tests use this to restore state).
export function currentInvoke(): BridgeInvoke {
  return invoke;
}

/// Readable Chinese hint for a JSON-RPC error code. Mirrors the Rust
/// `error_hint` mapping; unknown codes fall back to the raw message.
export function errorHint(code: number | undefined, message?: string): string {
  switch (code) {
    case -32602:
      return "参数无效：请检查请求参数";
    case -32002:
      return "MCP 会话未就绪：请先在工具页完成接入";
    case -32003:
      return "MCP 对端协议错误：请查看对端返回详情";
    case -32000:
      return "核心请求失败：请重试或重启核心";
    case -32004:
      return "核心不可达：请确认 crevv-core 正在运行";
    default:
      return message ?? "核心请求失败：未知错误";
  }
}

/// Call one bridge command. Throws an Error whose message is the readable
/// Chinese hint when the bridge answers not-ok.
export async function callBridge(command: string, args?: Record<string, unknown>): Promise<unknown> {
  const response = await invoke(command, args);
  if (!response.ok) {
    throw new Error(errorHint(response.code, response.message));
  }
  return response.result;
}
