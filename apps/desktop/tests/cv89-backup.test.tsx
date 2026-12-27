/**
 * Settings backup Export / Import / Reset UI, reload guard, and About stats tests.
 * All bridge calls are mocked — zero real filesystem, HOME, or network access.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import {
  setInvoke,
  type BridgeInvoke,
  type BridgeResult,
} from "../src/bridge";
import {
  WorkbenchProvider,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import { SettingsView } from "../src/components/views/settings";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import {
  flushOnClose,
  resetLocalSaveForTests,
  setPersistenceSuspended,
  stringifyEnvelope,
} from "../src/components/state/localSave";
import { WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import type { SettingsStateExtra, WorkbenchData } from "../src/components/state/types";
import { MARKETING_CALENDAR_STORAGE_KEY } from "../src/bridge-contract.draft";
import {
  getSyncedDraft,
  readSyncedDraft,
  resetDraftSyncForTests,
} from "../src/lib/draftSync";
import {
  notifyPublishHistoryChanged,
  subscribePublishHistoryChanged,
} from "../src/lib/publishHistory";

function makeEnvelope(patch?: (d: WorkbenchData) => void) {
  const data = createInitialWorkbenchData();
  patch?.(data);
  return {
    schemaVersion: 1,
    savedAt: "2026-12-27T00:00:00.000Z",
    data,
  };
}

function Seed({
  patch,
  children,
}: {
  patch?: (d: WorkbenchData) => void;
  children: React.ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createInitialWorkbenchData();
    patch?.(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready, patch]);
  return ready ? <>{children}</> : null;
}

function renderSettings(patch?: (d: WorkbenchData) => void) {
  return render(
    <WorkbenchProvider>
      <Seed
        patch={(d) => {
          (d.settings as SettingsStateExtra).section = "privacy";
          patch?.(d);
        }}
      >
        <SettingsView />
      </Seed>
    </WorkbenchProvider>,
  );
}

function setFileOnInput(input: HTMLInputElement, name: string, content: string): void {
  const file = {
    name,
    type: "application/json",
    text: async () => content,
  } as unknown as File;
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [file],
  });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function toggleCheckbox(el: HTMLInputElement, checked: boolean): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.set;
  setter?.call(el, checked);
  el.dispatchEvent(new Event("click", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

afterEach(() => {
  cleanup();
  resetLocalSaveForTests();
  resetDraftSyncForTests();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Settings Privacy & Backup", () => {
  it("exports via confirm dialog with unchecked publish history option and no internal IDs", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const createObjectUrl = vi.fn(() => "blob:mock-backup");
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const mockInvoke: BridgeInvoke = async (command, args): Promise<BridgeResult> => {
      calls.push({ command, args });
      if (command === "bridge_backup_export") {
        return {
          ok: true,
          result: {
            backup: { format: "crevv-backup", backupVersion: 1, workbench: makeEnvelope(), drafts: [] },
            warnings: [],
          },
        };
      }
      return { ok: true, result: { engines: [] } };
    };
    setInvoke(mockInvoke);

    renderSettings();
    await flushEffects();
    const container = document.body;

    // No internal ticket IDs anywhere in rendered Privacy section text.
    expect(container.textContent).not.toMatch(/CV-\d+/);
    expect(container.querySelector('[data-testid="backupResetBtn"]')?.textContent).toBe("Reset Workspace Data");

    // Open Export modal -> checkbox unchecked -> check -> shows impact -> close -> reopen resets to unchecked.
    await click(container.querySelector('[data-testid="backupExportBtn"]')!);
    const checkbox1 = container.querySelector('[data-testid="exportIncludeHistoryCheckbox"]') as HTMLInputElement;
    expect(checkbox1.checked).toBe(false);
    expect(container.querySelector('[data-testid="exportHistoryImpact"]')).toBeNull();
    await act(async () => {
      toggleCheckbox(checkbox1, true);
    });
    expect(container.querySelector('[data-testid="exportHistoryImpact"]')?.textContent).toContain("duplicate-publish");

    // Escape closes and resets checkbox on reopen.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await click(container.querySelector('[data-testid="backupExportBtn"]')!);
    const checkbox2 = container.querySelector('[data-testid="exportIncludeHistoryCheckbox"]') as HTMLInputElement;
    expect(checkbox2.checked).toBe(false);

    // Confirm export with default (false).
    await click(container.querySelector('[data-testid="exportConfirmBtn"]')!);
    await flushEffects();

    const exportCall = calls.find((c) => c.command === "bridge_backup_export");
    expect(exportCall?.args).toEqual({ params: { includePublishHistory: false } });
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const status = container.querySelector('[data-testid="backupStatusMessage"]')?.textContent ?? "";
    expect(status.toLowerCase()).not.toContain("cancel");
  });

  it("validates import on frontend, hides/shows history option, reloads store, syncs marketingRegions, clears draft cache, and updates About stats", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const importedEnvelope = makeEnvelope((d) => {
      d.projects = [d.projects[0]];
      d.canvas = { ...d.canvas, boards: [d.canvas.boards[0]] };
      d.calendar = { ...d.calendar, events: [] };
      d.plugins = [];
      (d.settings as SettingsStateExtra).section = "privacy";
      (d.settings as SettingsStateExtra).marketingRegions = {
        defaultRegion: "UK",
        manualRegions: ["CA"],
      };
    });
    const backupWithEmptyHistory = JSON.stringify({
      format: "crevv-backup",
      backupVersion: 1,
      dataProfile: "crevv-dev",
      workbench: importedEnvelope,
      drafts: [],
      publishHistory: [],
    });

    let historyEvents = 0;
    const unsub = subscribePublishHistoryChanged(() => {
      historyEvents += 1;
    });

    let diskMain = stringifyEnvelope(makeEnvelope());
    setInvoke(async (command, args): Promise<BridgeResult> => {
      calls.push({ command, args });
      if (command === "bridge_backup_import") {
        const p = (args?.params ?? {}) as { dryRun?: boolean; importPublishHistory?: boolean };
        if (p.dryRun) {
          return {
            ok: true,
            result: {
              valid: true,
              summary: {
                drafts: 0,
                dataProfile: "crevv-dev",
                currentProfile: "crevv",
                enginesRequiringUnlock: ["byok-openai"],
                hasPublishHistory: true,
                publishHistory: 0,
                warnings: [],
              },
            },
          };
        }
        diskMain = stringifyEnvelope(importedEnvelope);
        return { ok: true, result: { imported: true } };
      }
      if (command === "bridge_workbench_read") {
        return { ok: true, result: { main: diskMain, backup: diskMain } };
      }
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d-cached",
            one_liner: "",
            engine: "manual",
            engine_id: "manual",
            status: "succeeded",
            text: "cached",
            created_at: "2026-12-27T00:00:00Z",
            updated_at: "2026-12-27T00:00:00Z",
          },
        };
      }
      return { ok: true, result: { engines: [] } };
    });

    // Seed draft sync cache so we can verify import clears it.
    await readSyncedDraft("d-cached");
    expect(getSyncedDraft("d-cached")).toBeTruthy();

    renderSettings();
    await flushEffects();
    const container = document.body;
    const fileInput = container.querySelector("#importWorkspaceFileInput") as HTMLInputElement;

    // Bad JSON rejected on frontend before calling bridge_backup_import.
    await act(async () => {
      setFileOnInput(fileInput, "bad.json", "{not-json");
    });
    await flushEffects();
    expect(calls.some((c) => c.command === "bridge_backup_import")).toBe(false);
    expect(container.querySelector('[data-testid="backupStatusMessage"]')?.textContent).toContain("valid JSON");

    // Valid backup with empty publishHistory[] still shows option + cross-profile + unlock notices.
    await act(async () => {
      setFileOnInput(fileInput, "backup.json", backupWithEmptyHistory);
    });
    await flushEffects();
    expect(container.querySelector('[data-testid="importProfileNotice"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="importUnlockNotice"]')?.textContent).toContain("byok-openai");
    const importCb = container.querySelector('[data-testid="importIncludeHistoryCheckbox"]') as HTMLInputElement;
    expect(importCb.checked).toBe(false);
    await act(async () => {
      toggleCheckbox(importCb, true);
    });
    expect(container.querySelector('[data-testid="importHistoryImpact"]')?.textContent).toContain("duplicate-publish");

    await click(container.querySelector('[data-testid="importConfirmBtn"]')!);
    await flushEffects();

    const writeCall = calls.find(
      (c) => c.command === "bridge_backup_import" && (c.args?.params as { dryRun?: boolean })?.dryRun === false,
    );
    expect((writeCall?.args?.params as { importPublishHistory?: boolean })?.importPublishHistory).toBe(true);
    expect(getSyncedDraft("d-cached")).toBeUndefined();
    expect(localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)).toBe("default=UK|manual=CA");
    expect(historyEvents).toBe(1);

    // Switch to About -> reads real imported store counts (1 project, 1 board, 0/0 plugins, 0 events).
    await click(container.querySelector('[data-testid="settings-nav-about"]')!);
    const aboutText = container.querySelector('[data-testid="settings-content-card"]')?.textContent ?? "";
    expect(aboutText).toContain("1 projects · 1 boards");
    expect(aboutText).toContain("0/0 · 0 events");

    unsub();
  });

  it("resets workspace while preserving localStorage marketing regions and notifies publish history only when opted in", async () => {
    localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, "default=AU|manual=US");
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let historyEvents = 0;
    const unsub = subscribePublishHistoryChanged(() => {
      historyEvents += 1;
    });

    setInvoke(async (command, args): Promise<BridgeResult> => {
      calls.push({ command, args });
      if (command === "bridge_backup_reset") {
        const p = (args?.params ?? {}) as { workbenchPayload?: string };
        return { ok: true, result: { reset: true, echo: p.workbenchPayload } };
      }
      if (command === "bridge_workbench_read") {
        const resetCall = calls.find((c) => c.command === "bridge_backup_reset");
        const wb = (resetCall?.args?.params as { workbenchPayload?: string })?.workbenchPayload ?? null;
        return { ok: true, result: { main: wb, backup: null } };
      }
      return { ok: true, result: { engines: [] } };
    });

    renderSettings();
    await flushEffects();
    const container = document.body;

    await click(container.querySelector('[data-testid="backupResetBtn"]')!);
    const dialogText = container.querySelector('[data-testid="dialog-backupResetDialog"]')?.textContent ?? "";
    expect(dialogText).toContain("Will be cleared:");
    expect(dialogText).toContain("Will be kept:");
    expect(dialogText).toContain("Models & providers will still list saved engines");

    const resetCb = container.querySelector('[data-testid="resetClearHistoryCheckbox"]') as HTMLInputElement;
    expect(resetCb.checked).toBe(false);
    await click(container.querySelector('[data-testid="resetConfirmBtn"]')!);
    await flushEffects();

    const firstReset = calls.find((c) => c.command === "bridge_backup_reset");
    expect((firstReset?.args?.params as { confirm?: boolean; clearPublishHistory?: boolean })?.confirm).toBe(true);
    expect((firstReset?.args?.params as { clearPublishHistory?: boolean })?.clearPublishHistory).toBe(false);
    const payload = JSON.parse((firstReset?.args?.params as { workbenchPayload: string }).workbenchPayload);
    expect(payload.data.settings.marketingRegions).toEqual({
      defaultRegion: "AU",
      manualRegions: ["US"],
    });
    expect(localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)).toBe("default=AU|manual=US");
    expect(historyEvents).toBe(0);

    // Second reset with clearPublishHistory checked fires publish history refresh.
    // First reset hydrated back to initial section ("models"), so navigate back to Privacy.
    await click(container.querySelector('[data-testid="settings-nav-privacy"]')!);
    await click(container.querySelector('[data-testid="backupResetBtn"]')!);
    const resetCb2 = container.querySelector('[data-testid="resetClearHistoryCheckbox"]') as HTMLInputElement;
    expect(resetCb2.checked).toBe(false);
    await act(async () => {
      toggleCheckbox(resetCb2, true);
    });
    expect(container.querySelector('[data-testid="resetHistoryImpact"]')?.textContent).toContain("duplicate-publish");
    await click(container.querySelector('[data-testid="resetConfirmBtn"]')!);
    await flushEffects();
    expect(historyEvents).toBe(1);

    unsub();
  });

  it("suspends autosave, toggle-off immediate save, and close flush during reload", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    setInvoke(async (command, args): Promise<BridgeResult> => {
      if (command === "bridge_workbench_read") {
        return { ok: true, result: { main: stringifyEnvelope(makeEnvelope()), backup: null } };
      }
      if (command === "bridge_workbench_write") {
        writes.push(String((args?.params as { payload?: string })?.payload ?? ""));
        return { ok: true, result: { saved: true } };
      }
      return { ok: true, result: {} };
    });

    let dispatchRef: ReturnType<typeof useWorkbenchDispatch> | null = null;
    function Probe() {
      dispatchRef = useWorkbenchDispatch();
      return null;
    }

    render(
      <WorkbenchProvider>
        <WorkbenchLocalSave />
        <Probe />
      </WorkbenchProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writes.length).toBe(0);

    // Suspend persistence -> neither autoSave toggle-off nor flushOnClose writes.
    setPersistenceSuspended(true);
    await act(async () => {
      dispatchRef!({ type: "settings/toggleAutoSave" });
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(await flushOnClose()).toBeNull();
    expect(writes.length).toBe(0);

    // Sanity check publish history notification helper.
    const seen = vi.fn();
    const unsub = subscribePublishHistoryChanged(seen);
    notifyPublishHistoryChanged();
    expect(seen).toHaveBeenCalledTimes(1);
    unsub();

    setPersistenceSuspended(false);
    vi.useRealTimers();
  });
});
