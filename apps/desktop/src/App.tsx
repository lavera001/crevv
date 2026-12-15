import { useState } from "react";
import type { PageId } from "./nav";
import { colors, fonts } from "./tokens";
import { Sidebar } from "./components/Sidebar";
import { HomePage } from "./components/pages";

// T0 route table (AC-DSK-3): one stable branch per view. `Record<PageId, ...>`
// makes the compiler reject a missing branch if nav.ts ever gains an item.
//
// Freeze note: nav.ts and App.tsx are frozen after T0. Later visual ports add
// files under components/ only and swap the placeholder entry for the real
// page component; do not add ad-hoc conditionals to this table.
const PAGE_RENDERERS: Record<PageId, () => React.ReactElement> = {
  home: () => <HomePage />,
  project: () => <EmptyPage page="project" />,
  canvas: () => <EmptyPage page="canvas" />,
  studio: () => <EmptyPage page="studio" />,
  library: () => <EmptyPage page="library" />,
  calendar: () => <EmptyPage page="calendar" />,
  campaigns: () => <EmptyPage page="campaigns" />,
  persona: () => <EmptyPage page="persona" />,
  workflows: () => <EmptyPage page="workflows" />,
  community: () => <EmptyPage page="community" />,
  plugins: () => <EmptyPage page="plugins" />,
  settings: () => <EmptyPage page="settings" />,
};

/// Port-pending page body. Every view is `implemented: true` after T0, so
/// this is an intentionally empty container — not a "Coming soon" gate.
/// The `page-placeholder` node gives UI tests a stable hook to assert that a
/// route was reached without asserting on any visual content.
function EmptyPage({ page }: { page: PageId }) {
  return (
    <div
      data-testid={`page-${page}`}
      style={{
        flex: 1,
        padding: "28px 32px",
        fontFamily: fonts.ui,
        color: colors.textPrimary,
      }}
    >
      <div data-testid="page-placeholder" data-pageid={page} />
    </div>
  );
}

export function App() {
  const [active, setActive] = useState<PageId>("home");

  return (
    <div
      style={{
        display: "flex",
        height: "100vh",
        background: colors.bg,
        color: colors.textPrimary,
        fontFamily: fonts.ui,
      }}
      data-testid="app"
    >
      <Sidebar active={active} onNavigate={setActive} />
      <main style={{ display: "flex", flex: 1, minWidth: 0 }}>
        {PAGE_RENDERERS[active]()}
      </main>
    </div>
  );
}
