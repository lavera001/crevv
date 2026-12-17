// CV-48 — 侧栏底部四块与登录角色账户浮层（F01–F28，对照 cv46 盘点报告 §2）。
// 每条测试名标注 F 编号；离线 jsdom，无 bridge、无网络。
// 弹层互斥（修重叠）在 F12 组：点外关闭 + Esc capture 优先 + 开弹窗先关浮层。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { STORAGE_KEY } from "../src/components/AuthGate";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  document.body.className = "";
});

function storedUser(): { name: string; email: string; initial: string } {
  const raw = localStorage.getItem(STORAGE_KEY);
  return (JSON.parse(raw ?? "{}") as { auth?: { user?: { name: string; email: string; initial: string } } }).auth!.user!;
}

function storedSignedIn(): boolean | undefined {
  const raw = localStorage.getItem(STORAGE_KEY);
  return (JSON.parse(raw ?? "{}") as { auth?: { signedIn?: boolean } }).auth?.signedIn;
}

async function renderShell() {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@crevv.studio", initial: "M" } } }),
  );
  return render(<AppWithAuth />);
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function setSelectValue(select: HTMLSelectElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

/// F03：点登录角色开浮层（先决步骤：浮层打开且不在弹窗里）。
async function openFlyout(getByTestId: (id: string) => HTMLElement) {
  await click(getByTestId("personalAccountBtn"));
  expect(getByTestId("accountFlyout")).toBeTruthy();
}

describe("CV-48 side-bottom four entries (F01–F04)", () => {
  it("F01 sidebarSpaceBtn opens Spaces & Projects", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
  });

  it("F02 sidebarInviteBtn opens Invite Collaborators with the readonly link", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarInviteBtn"));
    expect(getByTestId("dialog-inviteDialog")).toBeTruthy();
    const link = getByTestId("invite-link") as HTMLInputElement;
    expect(link.readOnly).toBe(true);
    expect(link.value).toBe("crevv.studio/invite/maya-84k");
  });

  it("F03 personalAccountBtn opens the account flyout, not the account dialog", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("personalAccountBtn"));
    expect(getByTestId("accountFlyout")).toBeTruthy();
    expect(() => getByTestId("dialog-accountDialog")).toThrow();
    expect(getByTestId("personalAccountBtn").getAttribute("aria-expanded")).toBe("true");
  });

  it("F04 notifyBtn opens Notifications", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("notifyBtn"));
    expect(getByTestId("dialog-notifyDialog")).toBeTruthy();
  });
});

describe("CV-48 account flyout preferences (F05–F08)", () => {
  it("F05 Layout Density Compact switches the global body class, Standard switches back", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("flyoutDensityCompact"));
    expect(document.body.classList.contains("density-compact")).toBe(true);
    await click(getByTestId("flyoutDensityStandard"));
    expect(document.body.classList.contains("density-compact")).toBe(false);
  });

  it("F06 Auto-save locally toggles On/Off", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    expect(getByTestId("flyoutToggleAutoSave").textContent).toBe("On");
    await click(getByTestId("flyoutToggleAutoSave"));
    expect(getByTestId("flyoutToggleAutoSave").textContent).toBe("Off");
  });

  it("F07 Persona select switches the active persona", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    const select = getByTestId("flyoutPersonaSelect") as HTMLSelectElement;
    expect(select.value).toBe("per-maya");
    await setSelectValue(select, "per-noir");
    expect((getByTestId("flyoutPersonaSelect") as HTMLSelectElement).value).toBe("per-noir");
  });

  it("F08 Switch user Maya->Alex persists auth, closes the flyout and toasts", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    expect(getByTestId("flyoutSwitchUserBtn").textContent).toContain("Switch to Alex Chen (Editor)");
    await click(getByTestId("flyoutSwitchUserBtn"));
    expect(storedUser().name).toBe("Alex Chen");
    expect(storedUser().email).toBe("alex@crevv.studio");
    expect(storedUser().initial).toBe("A");
    expect(() => getByTestId("accountFlyout")).toThrow();
    expect(getByTestId("workbench-toast").textContent).toBe("Switched account to Alex Chen");
    expect(getByTestId("personalAccountBtn").querySelector(".user-avatar-badge")?.textContent).toBe("A");
  });
});

describe("CV-48 account flyout actions (F09–F12)", () => {
  it("F09 Profile & Plan Details closes the flyout and opens Account, Plan & Quotas", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("flyoutProfileBtn"));
    expect(() => getByTestId("accountFlyout")).toThrow();
    expect(getByTestId("dialog-accountDialog")).toBeTruthy();
  });

  it("F10 Settings closes the flyout and navigates to the settings page", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("flyoutSettingsBtn"));
    expect(() => getByTestId("accountFlyout")).toThrow();
    expect(getByTestId("page-settings")).toBeTruthy();
  });

  it("F11 Sign Out exits to the gate and persists signedIn:false", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("flyoutSignOutBtn"));
    expect(getByTestId("auth-gate")).toBeTruthy();
    expect(storedSignedIn()).toBe(false);
  });

  it("F12a clicking outside closes the flyout", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("page-title"));
    expect(() => getByTestId("accountFlyout")).toThrow();
  });

  it("F12b Escape closes the flyout (capture stage, before any modal handler)", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await pressEscape();
    expect(() => getByTestId("accountFlyout")).toThrow();
  });

  it("F12c overlap fix: opening a dialog from the sidebar closes the flyout first", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("sidebarSpaceBtn"));
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(() => getByTestId("accountFlyout")).toThrow();
  });
});

describe("CV-48 Spaces & Projects dialog (F13–F18)", () => {
  it("F13 switching Space moves the active workspace and its first project", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await click(getByTestId("workspace-switch-ws-editorial"));
    expect(() => getByTestId("dialog-workspaceDialog")).toThrow();
    expect(getByTestId("sidebarSpaceBtn").textContent).toContain("Editorial Lab");
    expect(getByTestId("nav-project").textContent).toContain("Q4 Creator Audio Series");
  });

  it("F14 Create New Space adds the space, activates it and toasts", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await setInputValue(getByTestId("newWsNameInput") as HTMLInputElement, "Film Production Team");
    await click(getByTestId("createWorkspaceBtn"));
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(getByTestId("workbench-toast").textContent).toBe('Created space "Film Production Team"');
    expect(getByTestId("sidebarSpaceBtn").textContent).toContain("Film Production Team");
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-switch-workspace]"));
    const created = rows.find((r) => r.textContent?.includes("Film Production Team"))!;
    expect(created.textContent).toContain("Active");
  });

  it("F15 Open project closes the dialog, enters Project page and marks it active", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await click(getByTestId("workspace-open-prj-2"));
    expect(() => getByTestId("dialog-workspaceDialog")).toThrow();
    expect(getByTestId("page-project")).toBeTruthy();
    // nav-project 恒为列表第一项（契约钩子）；active 类落在被打开的项目行上。
    expect(getByTestId("recent-project-prj-2").textContent).toContain("Harbor Noir Ch.4");
    expect(getByTestId("recent-project-prj-2").className).toContain("active");
    expect(getByTestId("nav-project").className).not.toContain("active");
  });

  it("F16 renaming a project writes back and syncs the sidebar row", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await setInputValue(getByTestId("workspace-rename-prj-2") as HTMLInputElement, "Harbor Noir Ch.5");
    expect(getByTestId("recent-project-prj-2").textContent).toContain("Harbor Noir Ch.5");
  });

  it("F17 Delete removes the project from dialog and sidebar (more than one project)", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await click(getByTestId("workspace-delete-prj-2"));
    expect(() => getByTestId("workspace-project-prj-2")).toThrow();
    expect(() => getByTestId("recent-project-prj-2")).toThrow();
  });

  it("F18 Create New Project opens the project and toasts", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarSpaceBtn"));
    await setInputValue(getByTestId("newProjectNameInput") as HTMLInputElement, "Autumn Film Essay");
    await click(getByTestId("createProjectBtn"));
    expect(() => getByTestId("dialog-workspaceDialog")).toThrow();
    expect(getByTestId("page-project")).toBeTruthy();
    expect(getByTestId("workbench-toast").textContent).toBe('Created & opened project: "Autumn Film Essay"');
    expect(getByTestId("nav-project").textContent).toContain("Autumn Film Essay");
  });
});

describe("CV-48 Invite dialog (F20–F23)", () => {
  it("F20 Copy invite link toasts without throwing when clipboard is unavailable", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarInviteBtn"));
    await click(getByTestId("copyInviteLinkBtn"));
    expect(getByTestId("workbench-toast").textContent).toBe("Copied invite link");
  });

  it("F21+F22 email input takes text and Invite appends an Editor member", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarInviteBtn"));
    const email = getByTestId("inviteEmailInput") as HTMLInputElement;
    await setInputValue(email, "nova@crevv.studio");
    await click(getByTestId("sendInviteEmailBtn"));
    expect((getByTestId("inviteEmailInput") as HTMLInputElement).value).toBe("");
    expect(document.querySelector('[data-testid="dialog-inviteDialog"]')?.textContent).toContain("Members (2)");
    const member = getByTestId("invite-member-1").textContent ?? "";
    expect(member).toContain("nova (nova@crevv.studio)");
    expect(member).toContain("Editor");
  });

  it("F23 Members list renders the seeded owner", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("sidebarInviteBtn"));
    expect(getByTestId("invite-member-0").textContent).toContain("Maya Lin (maya@example.invalid)");
    expect(getByTestId("invite-member-0").textContent).toContain("Owner");
  });
});

describe("CV-48 Notifications (F24–F25)", () => {
  it("F24 Mark all read clears every unread row, closes and drops the bell dot", async () => {
    const { getByTestId } = await renderShell();
    expect(getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    await click(getByTestId("notifyBtn"));
    await click(getByTestId("markAllNotifyReadBtn"));
    expect(() => getByTestId("dialog-notifyDialog")).toThrow();
    expect(getByTestId("notifyBtn").querySelector(".bell-dot")).toBeNull();
  });

  it("F25 clicking a notification marks it read, switches studio mode and navigates", async () => {
    const { getByTestId } = await renderShell();
    await click(getByTestId("notifyBtn"));
    expect(getByTestId("notify-item-nt-1").querySelector(".dot-amber")).toBeTruthy();
    await click(getByTestId("notify-item-nt-1"));
    expect(() => getByTestId("dialog-notifyDialog")).toThrow();
    expect(getByTestId("page-studio")).toBeTruthy();
    // studio/setMode("video") 同步侧栏 pill（TYPE_LABELS.video = "Video"）。
    expect(getByTestId("nav-studio").querySelector(".nav-pill-count")?.textContent).toBe("Video");
    // nt-2 仍未读：铃铛红点保留；nt-1 的 amber 点消失。
    expect(getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    await click(getByTestId("notifyBtn"));
    expect(getByTestId("notify-item-nt-1").querySelector(".dot-amber")).toBeNull();
  });
});

describe("CV-48 Account, Plan & Quotas dialog (F26–F27, F28 via authGate.test)", () => {
  it("F26+F27 display name and email are editable and Save persists to auth", async () => {
    const { getByTestId } = await renderShell();
    await openFlyout(getByTestId);
    await click(getByTestId("flyoutProfileBtn"));
    await setInputValue(getByTestId("accNameInput") as HTMLInputElement, "Nova Lin");
    await setInputValue(getByTestId("accEmailInput") as HTMLInputElement, "nova@crevv.studio");
    await click(getByTestId("accSaveBtn"));
    expect(() => getByTestId("dialog-accountDialog")).toThrow();
    expect(storedUser().name).toBe("Nova Lin");
    expect(storedUser().email).toBe("nova@crevv.studio");
    expect(storedUser().initial).toBe("N");
    expect(getByTestId("personalAccountBtn").querySelector(".user-avatar-badge")?.textContent).toBe("N");
  });
});
