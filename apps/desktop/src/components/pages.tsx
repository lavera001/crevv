import { HOME_STEPS } from "../nav";
import { colors, fonts, glass } from "../tokens";
import { useEffect, useState } from "react";
import { BridgeCallError, callBridge } from "../bridge";

/// Home: the four-step workbench (AC-DSK-3) plus live core status strip
/// (AC-DSK-5): ping + adapter status + MCP tools/list_changed, each with a
/// readable Chinese status line.
export function HomePage() {
  const [statusLine, setStatusLine] = useState("Connecting to local core...");
  const [toolsCount, setToolsCount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // The host ensures the core on a background thread at startup;
        // first launch may need a few seconds for the spawn to answer.
        for (let attempt = 0; ; attempt++) {
          try {
            await callBridge("bridge_ping");
            break;
          } catch (error) {
            const unreachable =
              (error instanceof BridgeCallError && error.code === -32004) ||
              (error instanceof Error && error.message.includes("Crevv engine is restarting"));
            if (!unreachable || attempt >= 20 || cancelled) throw error;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        if (cancelled) return;
        setStatusLine("Local core connected");
        // F2 wiring (AC-DSK-5): warm the MCP session, then read status,
        // tools, and pending list_changed notifications. ensure failing
        // (no adapter configured yet) must not hide the connected core.
        try {
          await callBridge("bridge_adapter_mcp_ensure");
        } catch {
          // Cold MCP session: status line below still reports the core.
        }
        if (cancelled) return;
        const status = (await callBridge("bridge_adapter_status")) as
          | { cli?: { warm?: boolean }; mcp?: { warm?: boolean } }
          | undefined;
        if (cancelled) return;
        if (status?.mcp?.warm) {
          const tools = (await callBridge("bridge_adapter_mcp_tools", {})) as
            | { output?: unknown }
            | undefined;
          if (cancelled) return;
          setToolsCount(Array.isArray(tools?.output) ? tools.output.length : null);
          try {
            await callBridge("bridge_adapter_mcp_list_changed");
          } catch {
            // A cold MCP session must not overwrite the connected status.
          }
        }
      } catch (error) {
        if (!cancelled) setStatusLine(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div data-testid="page-home" style={pageStyle()}>
      <h1 style={{ ...headingStyle() }}>Home</h1>
      <div
        data-testid="home-status"
        style={{ color: colors.textSecondary, fontSize: 12, marginBottom: 16 }}
      >
        {statusLine}
        {toolsCount !== null ? ` · ${toolsCount} MCP tools` : ""}
      </div>
      <ol style={{ listStyle: "none", padding: 0, display: "grid", gap: 12, gridTemplateColumns: "repeat(4, 1fr)" }}>
        {HOME_STEPS.map((step, index) => (
          <li key={step.id} data-testid={`home-step-${step.id}`} style={{ ...glass, borderRadius: 10, padding: 16 }}>
            <div style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: 12 }}>
              {index + 1}
            </div>
            <div style={{ color: colors.textPrimary, fontSize: 14, margin: "6px 0 4px" }}>
              {step.label}
            </div>
            <div style={{ color: colors.textSecondary, fontSize: 11 }}>{step.detail}</div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/// Placeholder for every not-yet-implemented page (AC-DSK-3 "Coming soon").
export function ComingSoonPage({ page }: { page: string }) {
  return (
    <div data-testid={`page-${page}`} style={pageStyle()}>
      <h1 style={headingStyle()}>{page}</h1>
      <div data-testid="coming-soon" style={{ color: colors.textSecondary, fontSize: 13 }}>
        Coming soon
      </div>
    </div>
  );
}

function pageStyle(): React.CSSProperties {
  return {
    flex: 1,
    padding: "28px 32px",
    fontFamily: fonts.ui,
    color: colors.textPrimary,
  };
}

function headingStyle(): React.CSSProperties {
  return { fontSize: 20, fontWeight: 600, margin: "0 0 8px" };
}
