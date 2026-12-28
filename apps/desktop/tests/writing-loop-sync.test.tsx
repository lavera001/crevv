import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult, type DraftRecordWire, type EngineListRow } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import homeSource from "../src/components/views/home.tsx?raw";
import studioSource from "../src/components/views/studio.tsx?raw";
import projectSource from "../src/components/views/project.tsx?raw";
import canvasSource from "../src/components/views/canvas.tsx?raw";
import { HomeView } from "../src/components/views/home";
import { StudioView } from "../src/components/views/studio";
import { ProjectView } from "../src/components/views/project";
import { CanvasView } from "../src/components/views/canvas";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetDraftSyncForTests();
  setInvoke(async () => {
    throw new Error("bridge 未接入");
  });
});

function Seed({
  patch,
  children,
}: {
  patch?: (d: ReturnType<typeof createInitialWorkbenchData>) => void;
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

function Probe() {
  const data = useWorkbenchData();
  return (
    <pre data-testid="sync-probe">
      {JSON.stringify({
        activeNav: data.activeNav,
        studioDraftId: data.studio.draftId ?? null,
        studioTitle: data.studio.title,
        studioBody: data.studio.body,
        calendarCount: data.calendar.events.length,
        libraryCount: data.library.length,
        canvasNodes: (data.canvas.boards[0]?.nodes ?? []).map((n) => ({
          id: n.id,
          draftId: (n as { draftId?: string }).draftId ?? null,
          body: n.body,
        })),
      })}
    </pre>
  );
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeFakeCore(initialEngines: EngineListRow[] = [], initialDrafts: DraftRecordWire[] = []) {
  const drafts = new Map<string, DraftRecordWire>(initialDrafts.map((d) => [d.draft_id, { ...d }]));
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let unlocked = false;
  let seq = 0;

  setInvoke(async (command, args) => {
    calls.push({ command, args });
    const params = (args as { params?: Record<string, unknown> } | undefined)?.params ?? {};
    if (command === "bridge_engine_list") {
      return { ok: true, result: { engines: initialEngines } } satisfies BridgeResult;
    }
    if (command === "bridge_engine_secret_unlock") {
      if (params.passphrase === "good-pass") {
        unlocked = true;
        return { ok: true, result: { unlocked: true } } satisfies BridgeResult;
      }
      return {
        ok: false,
        code: -32000,
        message: "本地口令不正确或密钥文件已损坏，请重试",
        data: { kind: "wrong_passphrase" },
      } satisfies BridgeResult;
    }
    if (command === "bridge_draft_list") {
      return { ok: true, result: { drafts: Array.from(drafts.values()) } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_read") {
      const row = drafts.get(String(params.draft_id ?? ""));
      if (!row) return { ok: false, code: -32001, message: "草稿未找到" } satisfies BridgeResult;
      return { ok: true, result: { ...row } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_create") {
      seq += 1;
      const now = `2026-12-26T10:00:0${seq}Z`;
      const row: DraftRecordWire = {
        draft_id: `d-manual-${seq}`,
        one_liner: String(params.one_liner ?? ""),
        engine: "manual",
        engine_id: "manual",
        persona: typeof params.persona === "string" ? params.persona : undefined,
        status: "succeeded",
        text: String(params.text ?? ""),
        created_at: now,
        updated_at: now,
      };
      drafts.set(row.draft_id, row);
      return { ok: true, result: { ...row } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_save") {
      const row = drafts.get(String(params.draft_id ?? ""));
      if (!row) return { ok: false, code: -32001, message: "草稿未找到" } satisfies BridgeResult;
      if (params.updated_at && params.updated_at !== row.updated_at) {
        return {
          ok: false,
          code: -32000,
          message: "草稿已被其他修改更新，请刷新后重试（updatedAt 不匹配）",
          data: { kind: "conflict", code: "updated_at_mismatch" },
        } satisfies BridgeResult;
      }
      seq += 1;
      const saved: DraftRecordWire = {
        ...row,
        text: String(params.text ?? ""),
        updated_at: `2026-12-26T11:00:0${seq}Z`,
      };
      drafts.set(saved.draft_id, saved);
      return { ok: true, result: { ...saved } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_delete") {
      const id = String(params.draft_id ?? "");
      drafts.delete(id);
      return { ok: true, result: { deleted: true, draft_id: id } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_generate") {
      if (params.engine === "api" && !unlocked) {
        return {
          ok: false,
          code: -32000,
          message: "引擎密钥已锁定，请输入本地口令解锁",
          data: { kind: "secret_locked", engine_id: params.engine_id },
        } satisfies BridgeResult;
      }
      seq += 1;
      const id = `d-gen-${seq}`;
      const row: DraftRecordWire = {
        draft_id: id,
        one_liner: String(params.one_liner ?? ""),
        engine: String(params.engine ?? "cli"),
        engine_id: String(params.engine_id ?? ""),
        status: "succeeded",
        text: `Generated via ${String(params.engine)}: ${String(params.one_liner ?? "")}`,
        created_at: `2026-12-26T12:00:0${seq}Z`,
        updated_at: `2026-12-26T12:00:0${seq}Z`,
      };
      drafts.set(id, row);
      return { ok: true, result: { request_id: Number(params.request_id), draft_id: id, attempt_id: seq } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_progress") {
      return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_status") {
      const latest = Array.from(drafts.values()).at(-1);
      return {
        ok: true,
        result: {
          request_id: Number(params.request_id),
          attempt_id: 1,
          draft_id: latest?.draft_id ?? "d-gen-1",
          status: "succeeded",
          text: latest?.text ?? "",
          kept_chars: (latest?.text ?? "").length,
          queued_frames: 0,
          done: true,
        },
      } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });

  return { drafts, calls };
}

describe("writing main loop & cross-page sync", () => {
  it("none of the 4 writing views reference MOCK_WORKBENCH.homeEngines or wb.homeEngines", () => {
    for (const [name, src] of [
      ["home.tsx", homeSource],
      ["studio.tsx", studioSource],
      ["project.tsx", projectSource],
      ["canvas.tsx", canvasSource],
    ] as const) {
      expect(src, name).not.toContain("homeEngines");
    }
  });

  it("empty engine list shows Settings guidance and never calls draft.generate", async () => {
    const { calls } = makeFakeCore([]);
    const ui = render(
      <SampleWorkbenchProvider>
        <Seed patch={(d) => { d.homeComposerDraft = "hello world"; }}>
          <HomeView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 10)); });
    await act(async () => { ui.getByTestId("homeSendBtn").click(); });
    expect(ui.getByTestId("homeNoEngineNotice")).toBeTruthy();
    expect(ui.getByTestId("homeGoSettingsBtn")).toBeTruthy();
    expect(calls.filter((c) => c.command === "bridge_draft_generate")).toHaveLength(0);
  });

  it("BYOK locked error triggers passphrase unlock modal, handles wrong passphrase, then retries generation", async () => {
    const { calls } = makeFakeCore([
      { kind: "api", engine_id: "byok-openai", name: "OpenAI API", key_configured: true, model: "gpt-4o" },
    ]);
    const ui = render(
      <SampleWorkbenchProvider>
        <Seed patch={(d) => { d.homeEngineId = "byok-openai"; }}>
          <StudioView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 20)); });
    await act(async () => {
      setInputValue(ui.getByTestId("studioWriteGenPrompt") as HTMLInputElement, "Morning coffee essay");
    });
    await act(async () => {
      ui.getByTestId("studioGenerateDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 30));
    });
    expect(ui.getByTestId("secretUnlockModal")).toBeTruthy();

    // Wrong passphrase shows error and stays in dialog.
    await act(async () => {
      setInputValue(ui.getByTestId("secretUnlockInput") as HTMLInputElement, "bad-pass");
    });
    await act(async () => {
      ui.getByTestId("secretUnlockSubmit").click();
      await new Promise<void>((r) => setTimeout(r, 30));
    });
    expect(ui.getByTestId("secretUnlockError").textContent).toContain("口令不正确");

    // Correct passphrase unlocks and automatically retries draft.generate with engine: "api".
    await act(async () => {
      setInputValue(ui.getByTestId("secretUnlockInput") as HTMLInputElement, "good-pass");
    });
    await act(async () => {
      ui.getByTestId("secretUnlockSubmit").click();
      await new Promise<void>((r) => setTimeout(r, 220));
    });
    const gens = calls.filter((c) => c.command === "bridge_draft_generate");
    expect(gens.length).toBeGreaterThanOrEqual(2);
    expect((gens[gens.length - 1].args as { params?: { engine?: string } })?.params?.engine).toBe("api");
    expect(document.querySelector('[data-testid="secretUnlockModal"]')).toBeNull();
  });

  it("manual Studio edit creates draft via draft.create, handles save conflict, and deletes without touching snapshots", async () => {
    const { drafts, calls } = makeFakeCore([
      { kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true },
    ]);
    const ui = render(
      <SampleWorkbenchProvider>
        <Seed patch={(d) => { d.studio.body = ""; d.studio.title = ""; }}>
          <StudioView />
          <Probe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 20)); });
    const beforeProbe = JSON.parse(ui.getByTestId("sync-probe").textContent ?? "{}");

    // Manual edit & save -> draft.create binds draft_id.
    await act(async () => {
      setInputValue(ui.getByTestId("studioBodyInput") as HTMLTextAreaElement, "First manual draft line");
    });
    await act(async () => {
      ui.getByTestId("studioSaveDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(calls.filter((c) => c.command === "bridge_draft_create")).toHaveLength(1);
    const createdProbe = JSON.parse(ui.getByTestId("sync-probe").textContent ?? "{}");
    const boundId = createdProbe.studioDraftId as string;
    expect(boundId).toBeTruthy();

    // Simulate concurrent edit on core -> save triggers conflict banner.
    const existing = drafts.get(boundId)!;
    drafts.set(boundId, { ...existing, text: "Newer remote content", updated_at: "2099-01-01T00:00:00Z" });
    await act(async () => {
      setInputValue(ui.getByTestId("studioBodyInput") as HTMLTextAreaElement, "My local edit");
    });
    await act(async () => {
      ui.getByTestId("studioSaveDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(ui.getByTestId("studioSaveConflict")).toBeTruthy();

    // Load latest replaces editor content with remote content.
    await act(async () => {
      ui.getByTestId("studioConflictLoadLatest").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect((ui.getByTestId("studioBodyInput") as HTMLTextAreaElement).value).toBe("Newer remote content");

    // Trigger conflict again and choose overwrite.
    drafts.set(boundId, { ...drafts.get(boundId)!, text: "Remote v2", updated_at: "2099-01-02T00:00:00Z" });
    await act(async () => {
      setInputValue(ui.getByTestId("studioBodyInput") as HTMLTextAreaElement, "Force local overwrite");
    });
    await act(async () => {
      ui.getByTestId("studioSaveDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    await act(async () => {
      ui.getByTestId("studioConflictOverwrite").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(drafts.get(boundId)?.text).toBe("Force local overwrite");

    // Delete clears binding while preserving Calendar and Library snapshots.
    await act(async () => {
      ui.getByTestId("studioDeleteDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    const afterDelete = JSON.parse(ui.getByTestId("sync-probe").textContent ?? "{}");
    expect(afterDelete.studioDraftId).toBeNull();
    expect(afterDelete.calendarCount).toBe(beforeProbe.calendarCount);
    expect(afterDelete.libraryCount).toBe(beforeProbe.libraryCount);
  });

  it("interrupted-on-restart draft displays notice with Retry and Delete", async () => {
    makeFakeCore(
      [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }],
      [
        {
          draft_id: "d-int-1",
          one_liner: "interrupted test",
          engine: "api",
          engine_id: "byok-openai",
          status: "failed",
          interrupted: true,
          error: "生成在应用重启时被中断，已保留已有内容",
          text: "partial saved text",
          created_at: "2026-12-26T00:00:00Z",
          updated_at: "2026-12-26T00:01:00Z",
        },
      ],
    );
    const ui = render(
      <SampleWorkbenchProvider>
        <Seed patch={(d) => { d.studio.draftId = "d-int-1"; }}>
          <StudioView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 30)); });
    expect(ui.getByTestId("studioDraftInterrupted")).toBeTruthy();
    expect(ui.getByTestId("studioInterruptedRetryBtn")).toBeTruthy();
    expect(ui.getByTestId("studioInterruptedDeleteBtn")).toBeTruthy();
    expect((ui.getByTestId("studioBodyInput") as HTMLTextAreaElement).value).toBe("partial saved text");
  });

  it("Canvas node generation persists draftId binding into workbench store and Project syncs live draft", async () => {
    const { drafts } = makeFakeCore([
      { kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true },
    ]);
    const ui = render(
      <SampleWorkbenchProvider>
        <Seed>
          <CanvasView />
          <Probe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 20)); });
    await act(async () => {
      ui.getByTestId("canvasNodeGenerate").click();
      await new Promise<void>((r) => setTimeout(r, 220));
    });
    const probe = JSON.parse(ui.getByTestId("sync-probe").textContent ?? "{}");
    const boundNode = probe.canvasNodes.find((n: { draftId: string | null }) => n.draftId);
    expect(boundNode).toBeTruthy();
    const sharedDraftId = boundNode.draftId as string;

    // Project view bound to the same draftId displays its live content.
    cleanup();
    drafts.set(sharedDraftId, {
      ...drafts.get(sharedDraftId)!,
      text: "Shared draft edited across pages with twenty plus words to verify milestone calculation and live draft synchronization across all writing surfaces cleanly",
      updated_at: "2026-12-26T15:00:00Z",
    });
    const projUi = render(
      <SampleWorkbenchProvider>
        <Seed patch={(d) => {
          d.studio.draftId = sharedDraftId;
          d.studioByProject[d.activeProjectId] = { ...d.studio, draftId: sharedDraftId };
        }}>
          <ProjectView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 30)); });
    expect(document.body.textContent).toContain("Shared draft edited across pages");
    expect(projUi.getByTestId("prjMilestone-Draft").className).toContain("pill-sky");
  });
});
