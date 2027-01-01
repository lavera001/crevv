/**
 * Platform signal strategy card (CV-139): shows, per selected destination,
 * how that platform distributes content and which signals Crevv designs for.
 * Data comes from the core registry descriptor; strategy text is UI-only and
 * never inserted into draft copy.
 */
import type { PlatformDescriptorWire } from "../bridge";

const MODEL_LABEL: Record<string, string> = {
  recommendation: "Recommendation feed",
  chronological: "Chronological — no recommendation feed",
  search: "Search-driven",
  community: "Community-ranked",
  subscription: "Subscription / inbox",
  messaging: "Direct channel — no public algorithm",
};

export function PlatformSignalCards({ descriptors }: { descriptors: PlatformDescriptorWire[] }) {
  const withSignals = descriptors.filter((d) => (d.strategy.primary_signals ?? []).length > 0);
  if (!withSignals.length) return null;
  return (
    <div className="od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties} data-testid="studioSignalCards">
      <div className="field-label" style={{ margin: 0 }}>How each platform decides</div>
      {withSignals.map((d) => (
        <div key={d.id} className="card-subtle od-stack" style={{ "--od-gap": "4px", padding: "8px 10px" } as React.CSSProperties} data-testid={`signalCard-${d.id}`}>
          <div className="od-row" style={{ justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
            <strong style={{ fontSize: "12.5px" }}>{d.display_name}</strong>
            <span className="badge-pill badge-neutral">{MODEL_LABEL[d.strategy.distribution_model ?? ""] ?? d.strategy.distribution_model}</span>
          </div>
          <div style={{ fontSize: "12px" }}>
            Rewards: {(d.strategy.primary_signals ?? []).join(" · ")}
          </div>
          {d.strategy.signal_guide ? (
            <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{d.strategy.signal_guide}</div>
          ) : null}
          {d.strategy.evolve_focus ? (
            <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Evolve: {d.strategy.evolve_focus}</div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
