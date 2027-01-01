// Batch 3: 15 dialogs — each opens from its registered trigger and shows the
// prototype id/title. Offline mocks only; no bridge, no network.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { createSampleWorkbenchData, SampleWorkbenchProvider } from "./sample-fixture";
import { DialogHost, useOpenDialog } from "../src/components/dialogs/DialogHost";
import { Sidebar } from "../src/components/Sidebar";
import type { DialogId } from "../src/components/dialogs/ids";
import { PickerDialog } from "../src/components/dialogs/pickerDialog";
import { CmdkDialog } from "../src/components/dialogs/cmdkDialog";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

function Trigger({ id }: { id: DialogId }) {
  const open = useOpenDialog();
  return <button type="button" data-testid={`trigger-${id}`} onClick={() => open(id)}>open</button>;
}

async function openAndAssert(id: DialogId, title: string) {
  const { getByTestId } = render(
    // CV-48: the four rewritten dialogs read the workbench store.
    <SampleWorkbenchProvider>
      <DialogHost><Trigger id={id} /></DialogHost>
    </SampleWorkbenchProvider>,
  );
  await click(getByTestId(`trigger-${id}`));
  expect(getByTestId(`dialog-${id}`)).toBeTruthy();
  expect(getByTestId("modal-title").textContent).toBe(title);
  return getByTestId;
}

const CASES: Array<[DialogId, string]> = [
  ["cmdkDialog", "Command Palette"],
  ["workspaceDialog", "Persona & Projects"],
  ["inviteDialog", "Invite Collaborators"],
  ["accountDialog", "Account, Plan & Quotas"],
  ["notifyDialog", "Notifications"],
  ["assetDialog", "New Creative Asset"],
  ["assetDetailDialog", "Asset Inspector"],
  ["calendarDialog", "Schedule & Publish"],
  ["communityDialog", "Workflow details"],
  ["personaDialog", "Persona Editor"],
  ["pluginConfigDialog", "Configure Plugin"],
  ["promoteWorkflowDialog", "Freeze & Promote Canvas to Closed-Loop Workflow"],
  ["socialAuthDialog", "Connect Social Account"],
  ["workflowDialog", "Create Closed-Loop Workflow"],
  ["pickerDialog", "Select Asset from Library"],
];

describe("15 dialogs open from triggers with prototype id and title", () => {
  for (const [id, title] of CASES) {
    it(`${id}`, async () => {
      await openAndAssert(id, title);
    });
  }
});

describe("dialog internals and global shortcuts", () => {
  // CV-48: the prototype workspace dialog has no invite jump button — the
  // invite dialog opens from the sidebar trigger; workspace internals are
  // covered by cv48-interaction.test.tsx.
  it("Cmd/Ctrl+K opens the command palette", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><DialogHost><Trigger id="notifyDialog" /></DialogHost></SampleWorkbenchProvider>,
    );
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    });
    expect(getByTestId("dialog-cmdkDialog")).toBeTruthy();
  });

  // CV-49：dialog 现在从 store 读候选，独立渲染需包 Provider（断言不变）。
  it("picker shows the empty-library note", () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><PickerDialog onClose={() => {}} empty /></SampleWorkbenchProvider>,
    );
    expect(getByTestId("picker-empty").textContent).toContain("Your library is empty");
  });

  it("cmdk shows the no-match note", () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><CmdkDialog onClose={() => {}} empty /></SampleWorkbenchProvider>,
    );
    expect(getByTestId("cmdk-empty").textContent).toBe("No matching commands.");
  });

  // CV-48: the workspace dialog lists projects straight from the store (the
  // prototype has no Chinese empty-projects note); internals live in
  // cv48-interaction.test.tsx.

  it("a wired view trigger opens its dialog inside the signed-in shell", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@crevv.studio", initial: "M" } } }),
    );
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await click(getByTestId("openCmdkBtn"));
    expect(getByTestId("dialog-cmdkDialog")).toBeTruthy();
  });

  it("the sidebar Space button opens the workspace dialog (O-1=A)", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider>
        <DialogHost><Sidebar active="home" onNavigate={() => {}} /></DialogHost>
      </SampleWorkbenchProvider>,
    );
    await click(getByTestId("sidebarSpaceBtn"));
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
  });

  it("nav-projects only toggles recent expansion, never opens the workspace dialog (O-1=A)", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider>
        <DialogHost><Sidebar active="home" onNavigate={() => {}} /></DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(getByTestId("nav-projects").getAttribute("aria-expanded")).toBe("true");
    await click(getByTestId("nav-projects"));
    expect(() => getByTestId("dialog-workspaceDialog")).toThrow();
    expect(getByTestId("nav-projects").getAttribute("aria-expanded")).toBe("false");
  });
});
