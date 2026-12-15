// Batch 3: 15 dialogs — each opens from its registered trigger and shows the
// prototype id/title. Offline mocks only; no bridge, no network.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { DialogHost, useOpenDialog } from "../src/components/dialogs/DialogHost";
import type { DialogId } from "../src/components/dialogs/ids";
import { PickerDialog } from "../src/components/dialogs/pickerDialog";
import { CmdkDialog } from "../src/components/dialogs/cmdkDialog";
import { WorkspaceDialog } from "../src/components/dialogs/workspaceDialog";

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
    <DialogHost><Trigger id={id} /></DialogHost>,
  );
  await click(getByTestId(`trigger-${id}`));
  expect(getByTestId(`dialog-${id}`)).toBeTruthy();
  expect(getByTestId("modal-title").textContent).toBe(title);
  return getByTestId;
}

const CASES: Array<[DialogId, string]> = [
  ["cmdkDialog", "Command Palette"],
  ["workspaceDialog", "Spaces & Projects"],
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
  it("workspace dialog jumps to invite dialog", async () => {
    const getByTestId = await openAndAssert("workspaceDialog", "Spaces & Projects");
    await click(getByTestId("workspace-invite-btn"));
    expect(getByTestId("dialog-inviteDialog")).toBeTruthy();
  });

  it("Cmd/Ctrl+K opens the command palette", async () => {
    const { getByTestId } = render(<DialogHost><Trigger id="notifyDialog" /></DialogHost>);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    });
    expect(getByTestId("dialog-cmdkDialog")).toBeTruthy();
  });

  it("picker shows the empty-library note", () => {
    const { getByTestId } = render(<PickerDialog onClose={() => {}} empty />);
    expect(getByTestId("picker-empty").textContent).toContain("素材库为空，请先新建素材");
  });

  it("cmdk shows the no-match note", () => {
    const { getByTestId } = render(<CmdkDialog onClose={() => {}} empty />);
    expect(getByTestId("cmdk-empty").textContent).toBe("No matching commands.");
  });

  it("workspace shows the empty-projects note", () => {
    const { getByTestId } = render(<WorkspaceDialog onClose={() => {}} empty />);
    expect(getByTestId("workspace-empty-projects").textContent).toContain("该空间还没有项目");
  });

  it("a wired view trigger opens its dialog inside the signed-in shell", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@crevv.studio", initial: "M" } } }),
    );
    const { getByTestId } = render(<AppWithAuth />);
    await click(getByTestId("openCmdkBtn"));
    expect(getByTestId("dialog-cmdkDialog")).toBeTruthy();
  });

  it("the sidebar trigger opens the workspace dialog", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@crevv.studio", initial: "M" } } }),
    );
    const { getByTestId } = render(<AppWithAuth />);
    await click(getByTestId("nav-projects"));
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
  });
});
