import { NAV_BOTTOM, NAV_GROUPS, type PageId } from "../nav";
import { colors, fonts, layout } from "../tokens";
import { Logo, Mascot } from "./Logo";
import { DialogTrigger } from "./dialogs/Trigger";
import { useOpenDialog } from "./dialogs/DialogHost";

type Props = {
  active: PageId;
  onNavigate: (id: PageId) => void;
};

export function Sidebar({ active, onNavigate }: Props) {
  const open = useOpenDialog();
  return (
    <aside
      data-testid="sidebar"
      style={{
        width: layout.sidebarWidth,
        minWidth: layout.sidebarWidth,
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 12,
        padding: "14px 6px",
        background: colors.glass,
        borderRight: `1px solid ${colors.glassBorder}`,
        backdropFilter: "blur(12px)",
        boxSizing: "border-box",
        fontFamily: fonts.ui,
      }}
    >
      <Logo />
      <nav style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%" }}>
        {NAV_GROUPS.map((group) => (
          <div key={group.id} data-testid={`nav-group-${group.id}`}>
            <div
              style={{
                fontSize: 8,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: colors.textFaint,
                textAlign: "center",
                marginBottom: 4,
              }}
            >
              {group.label}
            </div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`nav-${item.id}`}
                onClick={() => onNavigate(item.id)}
                style={{
                  display: "block",
                  width: "100%",
                  padding: "5px 4px",
                  marginBottom: 2,
                  border: "none",
                  borderRadius: 6,
                  cursor: "pointer",
                  fontSize: 11,
                  textAlign: "center",
                  background: item.id === active ? colors.accent : "transparent",
                  color: item.id === active ? "#050505" : colors.textSecondary,
                  fontFamily: fonts.ui,
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div style={{ marginTop: "auto", textAlign: "center", width: "100%" }}>
        <button
          type="button"
          id="sidebarSpaceBtn"
          data-testid="nav-projects"
          onClick={() => open("workspaceDialog")}
          style={bottomButtonStyle()}
        >
          {NAV_BOTTOM.projects}
        </button>
        <button
          type="button"
          id="sidebarInviteBtn"
          data-testid="nav-workspace"
          onClick={() => open("inviteDialog")}
          style={bottomButtonStyle()}
        >
          {NAV_BOTTOM.workspace}
        </button>
        <DialogTrigger id="accountDialog" testid="flyoutProfileBtn" htmlId="flyoutProfileBtn" style={bottomButtonStyle()}>
          账号
        </DialogTrigger>
        <DialogTrigger id="notifyDialog" testid="notifyBtn" htmlId="notifyBtn" style={bottomButtonStyle()}>
          通知
        </DialogTrigger>
        <Mascot />
      </div>
    </aside>
  );
}

function bottomButtonStyle(): React.CSSProperties {
  return {
    display: "block",
    width: "100%",
    padding: "4px 2px",
    marginBottom: 2,
    border: "none",
    background: "transparent",
    color: colors.textSecondary,
    fontSize: 9,
    cursor: "pointer",
    fontFamily: fonts.ui,
  };
}
