import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { shellCss } from "../src/components/shell.css";
import { Modal } from "../src/components/ui/Modal";
import { useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { buildEnvelope, loadWorkbench, resetLocalSaveForTests, stringifyEnvelope } from "../src/components/state/localSave";
import { HomeView } from "../src/components/views/home";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { PersonaView } from "../src/components/views/persona";
import { WorkspaceDialog } from "../src/components/dialogs/workspaceDialog";
import { InviteDialog } from "../src/components/dialogs/inviteDialog";
import { NotifyDialog } from "../src/components/dialogs/notifyDialog";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { setInvoke } from "../src/bridge";

async function setInput(el: Element, value: string): Promise<void> {
  const input = el as HTMLInputElement | HTMLTextAreaElement;
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function StoreProbe({ onStore }: { onStore: (store: ReturnType<typeof useWorkbenchStore>) => void }) {
  onStore(useWorkbenchStore());
  return null;
}

beforeEach(() => {
  localStorage.clear();
  resetLocalSaveForTests();
  setInvoke(async () => ({ ok: true, result: { main: null, backup: null } }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("CV-83 shared modal shell styles and structure", () => {
  it("shellCss restores centered opaque dark modal and blurred backdrop rules", () => {
    expect(shellCss).toMatch(/dialog\.modal\s*\{[^}]*margin:\s*auto;/);
    expect(shellCss).toMatch(/dialog\.modal\s*\{[^}]*background:\s*#1a1a1c;/);
    expect(shellCss).toMatch(/dialog\.modal\s*\{[^}]*max-height:\s*calc\(100vh - 36px\);/);
    expect(shellCss).toMatch(/dialog\.modal\s*\{[^}]*overflow:\s*hidden;/);
    expect(shellCss).toMatch(/dialog\.modal\[open\]\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*\}/);
    expect(shellCss).toMatch(/dialog\.modal\.modal-wide\s*\{\s*width:\s*min\(780px,\s*calc\(100vw - 24px\)\);\s*\}/);
    expect(shellCss).toMatch(/dialog\.modal::backdrop\s*\{[^}]*backdrop-filter:\s*blur\(3px\);/);
    expect(shellCss).toMatch(/\.modal-body\s*\{[^}]*overflow-y:\s*auto;/);
  });

  it("Modal renders modal / modal-wide classes, backdrop blur style, head, close button and body", () => {
    const { getByTestId } = render(
      <Modal id="personaDialog" title="Persona Editor" wide onClose={() => {}}>
        <div>body content</div>
      </Modal>,
    );
    const dlg = getByTestId("dialog-personaDialog");
    expect(dlg.className).toBe("modal modal-wide");
    expect(dlg.querySelector("style")?.textContent).toContain("backdrop-filter: blur(3px)");
    expect(getByTestId("modal-head").className).toBe("modal-head");
    expect(getByTestId("modal-close").className).toBe("close-x");
    expect(getByTestId("modal-body").className).toBe("modal-body");
  });
});

describe("CV-83 Home hint messages hide extra reply buttons", () => {
  it("Harbor Noir Ch.4 Copilot ready and Workbench ready render no reply action buttons", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <HomeView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(document.querySelector('[data-testid^="reply-to-project-"]')).toBeNull();
    expect(document.querySelector('[data-testid^="reply-to-studio-"]')).toBeNull();
    expect(document.querySelector('[data-testid^="reply-to-canvas-"]')).toBeNull();

    // CV-113 D1: project-linked threads (like Harbor Noir Ch.4) are hidden from Home thread strip.
    const harborChip = Array.from(document.querySelectorAll<HTMLButtonElement>(".thread-chip"))
      .find((el) => el.textContent?.includes("Harbor Noir Ch.4"));
    expect(harborChip).toBeUndefined();
    expect(view.getByTestId("chat-stream").textContent).toContain("Workbench ready");
    expect(document.querySelector('[data-testid^="reply-to-project-"]')).toBeNull();
    expect(document.querySelector('[data-testid^="reply-to-studio-"]')).toBeNull();
    expect(document.querySelector('[data-testid^="reply-to-canvas-"]')).toBeNull();

    // Composer intent tab remains intact
    expect(view.getByTestId("homeIntentProject").textContent).toContain("Start New Project");
  });
});

describe("CV-83 Library opens Asset Inspector with full fields and actions", () => {
  it("clicking Inspect opens assetDetailDialog with reference fields and footer actions", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <LibraryView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    await click(view.getByTestId("libInspect-lib-1"));
    const dlg = view.getByTestId("dialog-assetDetailDialog");
    expect(dlg.className).toContain("modal-wide");
    expect(view.getByTestId("modal-title").textContent).toBe("Asset Inspector");
    expect(dlg.textContent).toContain("Replace Image");
    expect(dlg.textContent).toContain("Title");
    expect(dlg.textContent).toContain("Linked Project");
    expect(dlg.textContent).toContain("Content / Notes");
    expect(dlg.textContent).toContain("Tags (comma separated)");
    expect(view.getByTestId("asset-detail-delete").textContent).toBe("Delete Asset");
    expect(view.getByTestId("asset-detail-duplicate").textContent).toBe("Duplicate");
    expect(view.getByTestId("asset-detail-schedule").textContent).toBe("Schedule");
    expect(view.getByTestId("asset-detail-drop-canvas").textContent).toBe("Drop on Canvas");
    expect(view.getByTestId("asset-detail-open-studio").textContent).toBe("Open in Studio");
    expect(view.getByTestId("asset-detail-save").textContent).toBe("Save Changes");
  });
});

describe("CV-83 Calendar syncs to local system date and aligns Schedule & Publish dialog", () => {
  it("createInitialWorkbenchData uses system local year/month/todayIso", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 2, 14, 9, 0, 0));
    const data = createInitialWorkbenchData();
    expect(data.calendar.year).toBe(2027);
    expect(data.calendar.month).toBe(2);
    expect(data.calendar.todayIso).toBe("2027-03-14");
    expect(data.calendar.focusedDate).toBe("2027-03-14");
  });

  it("loadWorkbench refreshes stale persisted calendar month to current local month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 4, 2, 10, 0, 0));
    const stale = createInitialWorkbenchData();
    stale.calendar = { ...stale.calendar, year: 2026, month: 11, todayIso: "2026-12-16", focusedDate: "2026-12-16" };
    const env = buildEnvelope({ data: stale, ui: { openDialog: null, dialogPayload: null, accountFlyoutOpen: false, homePopover: null, canvasSkillOpen: false, selectedWireId: "", toast: null, pendingConfirms: {}, pluginsFilter: "all", pluginsSearch: "", workflowMoreOpen: false }, past: [], future: [], dirty: false, hydrated: true });
    setInvoke(async () => ({ ok: true, result: { main: stringifyEnvelope(env), backup: null } }));
    const loaded = await loadWorkbench();
    expect(loaded.data.calendar.year).toBe(2027);
    expect(loaded.data.calendar.month).toBe(4);
    expect(loaded.data.calendar.todayIso).toBe("2027-05-02");
  });

  it("clicking any day opens Schedule & Publish prefilled with that date; existing event exposes full footer actions", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 2, 14, 9, 0, 0));
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <CalendarView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(view.getByTestId("cal-month-label").textContent).toBe("March 2027");
    await click(view.getByTestId("calDate-2027-03-20"));
    expect(view.getByTestId("dialog-calendarDialog")).toBeTruthy();
    expect((view.getByTestId("calendar-date") as HTMLInputElement).value).toBe("2027-03-20");
    expect(view.getByTestId("calendar-import-studio").textContent).toContain("Import Active Studio");
    expect(view.getByTestId("calendar-no-channels")).toBeTruthy();
    await click(view.getByTestId("modal-close"));

    const existing = render(
      <SampleWorkbenchProvider>
        <CalendarDialog onClose={() => {}} payload={{ editingId: "ev-1" }} />
      </SampleWorkbenchProvider>,
    );
    expect(existing.getByTestId("calendar-delete").textContent).toBe("Delete");
    expect(existing.getByTestId("calendar-duplicate").textContent).toBe("Duplicate (+1d)");
    expect(existing.getByTestId("calendar-open-studio").textContent).toBe("Open in Studio");
    expect(existing.getByTestId("calendar-publish-now").textContent).toBe("Publish Now");
    expect(existing.getByTestId("calendar-schedule").textContent).toBe("Save Schedule");
  });
});

describe("CV-83 Persona, Social, Spaces, Invite, and Notifications dialogs", () => {
  it("New Persona opens Persona Editor with all reference fields and saves into the persona list", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <PersonaView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    await click(view.getByTestId("personaNewBtn"));
    const dlg = view.getByTestId("dialog-personaDialog");
    expect(dlg.textContent).toContain("Persona Name");
    expect(dlg.textContent).toContain("Tagline");
    expect(dlg.textContent).toContain("Voice & Tone");
    expect(dlg.textContent).toContain("Target Audience");
    expect(dlg.textContent).toContain("Default claim-check profile");
    expect(dlg.textContent).toContain("Drift Guard Topics (comma separated)");
    expect(view.getByTestId("persona-save").textContent).toBe("Save Persona");

    await setInput(view.getByTestId("persona-name"), "Studio Essayist");
    await setInput(view.getByTestId("persona-voice"), "Measured and crisp");
    await click(view.getByTestId("persona-save"));
    expect(view.getByTestId("persona-chips").textContent).toContain("Studio Essayist");
    expect(view.getByTestId("persona-info-blocks").textContent).toContain("Measured and crisp");
  });

  it("WhatsApp/Apple connectable; only Chinese platforms Coming soon", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <PersonaView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(document.querySelector('[data-testid="personaNote-instagram"]')).toBeNull();
    expect(document.querySelector('[data-testid="persona-group-2"]')).toBeNull();
    expect(view.getByTestId("personaConnect-whatsapp_business")).toBeTruthy();
    expect(view.getByTestId("personaConnect-apple_podcasts")).toBeTruthy();
    expect(view.getByTestId("persona-group-3").textContent).toContain("Coming soon");
    expect(view.getByTestId("persona-group-3").textContent).not.toContain("Add note");
    expect(view.getByTestId("persona-group-3").textContent).not.toContain("Local note only");
  });

  it("Persona & Projects highlights active persona and updates project list on creating a new persona", async () => {
    let latest: ReturnType<typeof useWorkbenchStore> | null = null;
    const view = render(
      <SampleWorkbenchProvider>
        <StoreProbe onStore={(s) => { latest = s; }} />
        <WorkspaceDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(view.getByTestId("workspace-switch-ws-personal").className).toContain("active");
    expect(view.getByTestId("workspace-switch-ws-personal").getAttribute("aria-pressed")).toBe("true");
    await setInput(view.getByTestId("newWsNameInput"), "Docs Team");
    await click(view.getByTestId("createWorkspaceBtn"));
    expect(view.getByTestId("dialog-workspaceDialog").textContent).toContain("Projects in Docs Team (0)");
    expect(view.getByTestId("workspace-projects-empty")).toBeTruthy();
    const createdId = latest!.data.activeWorkspaceId;
    expect(view.getByTestId(`workspace-switch-${createdId}`).className).toContain("active");
  });

  it("Invite Collaborators and Notifications render reference controls", () => {
    const invite = render(
      <SampleWorkbenchProvider>
        <InviteDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(invite.getByTestId("dialog-inviteDialog").textContent).toContain("Invite Link");
    expect(invite.getByTestId("copyInviteLinkBtn").textContent).toBe("Copy");
    expect((invite.getByTestId("inviteEmailInput") as HTMLInputElement).placeholder).toBe("collaborator@studio.co");
    expect(invite.getByTestId("sendInviteEmailBtn").textContent).toBe("Invite");
    expect(invite.getByTestId("dialog-inviteDialog").textContent).toContain("Members (");
    cleanup();

    const notify = render(
      <SampleWorkbenchProvider>
        <NotifyDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(notify.getByTestId("markAllNotifyReadBtn").textContent).toBe("Mark all read");
    expect(notify.getByTestId("dialog-notifyDialog").querySelectorAll(".dot-amber").length).toBeGreaterThan(0);
  });
});
