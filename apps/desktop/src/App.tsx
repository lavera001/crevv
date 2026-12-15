import { useState } from "react";
import { findNavItem, type PageId } from "./nav";
import { colors, fonts } from "./tokens";
import { Sidebar } from "./components/Sidebar";
import { ComingSoonPage, HomePage } from "./components/pages";

export function App() {
  const [active, setActive] = useState<PageId>("home");
  const item = findNavItem(active);
  const implemented = item?.implemented ?? false;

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
        {implemented ? (
          active === "home" ? (
            <HomePage />
          ) : (
            <ComingSoonPage page={active} />
          )
        ) : (
          <ComingSoonPage page={active} />
        )}
      </main>
    </div>
  );
}
