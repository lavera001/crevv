import { useState } from "react";
import type { PageId } from "./nav";
import { colors, fonts } from "./tokens";
import { Sidebar } from "./components/Sidebar";
import { PAGE_RENDERERS } from "./components/pageRegistry";

export function App() {
  const [active, setActive] = useState<PageId>("home");

  return (
    <div
      style={{
        display: "flex",
        height: "100vh",
        overflow: "hidden",
        background: colors.bg,
        color: colors.textPrimary,
        fontFamily: fonts.ui,
      }}
      data-testid="app"
    >
      <Sidebar active={active} onNavigate={setActive} />
      <main style={{ display: "block", flex: 1, minWidth: 0, minHeight: 0, height: "100%", overflowY: "auto" }}>
        {PAGE_RENDERERS[active]()}
      </main>
    </div>
  );
}
