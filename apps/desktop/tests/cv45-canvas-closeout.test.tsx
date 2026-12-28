// Spatial board local interaction tests covering board management, layout,
// node creation, empty-state scaffolding, frames, inspector editing, locks,
// composer tools, context menu, drag-and-drop import, shortcuts, and wires.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import { workbenchReducer } from "../src/components/state/reducer";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { CanvasView } from "../src/components/views/canvas";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import type { CanvasNodeWithDraft, WorkbenchData, WorkbenchStore } from "../src/components/state/types";
import tauriConfig from "../src-tauri/host/tauri.conf.json";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Patch = (d: WorkbenchData) => void;

let latestStore: WorkbenchStore | null = null;
let latestDispatch: ReturnType<typeof useWorkbenchDispatch> | null = null;

function Probe() {
  useWorkbenchData();
  latestStore = useWorkbenchStore();
  latestDispatch = useWorkbenchDispatch();
  return null;
}

function Seed({ patch, hydrate, nav = "canvas", children }: {
  patch?: Patch;
  hydrate?: WorkbenchData;
  nav?: WorkbenchData["activeNav"];
  children: React.ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = structuredClone(hydrate ?? createInitialWorkbenchData());
    data.activeNav = nav;
    patch?.(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, patch, ready, hydrate, nav]);
  return ready ? <>{children}</> : null;
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];

interface Mounted {
  container: HTMLElement;
  get: (testid: string) => HTMLElement;
  q: (testid: string) => HTMLElement | null;
  store: () => WorkbenchStore;
  data: () => WorkbenchData;
  dispatch: (a: Parameters<ReturnType<typeof useWorkbenchDispatch>>[0]) => Promise<void>;
}

function mount(opts: { patch?: Patch; hydrate?: WorkbenchData; nav?: WorkbenchData["activeNav"] } = {}): Mounted {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(
      <SampleWorkbenchProvider>
        <Seed patch={opts.patch} hydrate={opts.hydrate} nav={opts.nav}>
          <DialogHost>
            <CanvasView />
          </DialogHost>
          <Probe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
  });
  return {
    container,
    get: (testid) => {
      const el = container.querySelector(`[data-testid="${testid}"]`);
      if (!el) throw new Error(`missing data-testid="${testid}"`);
      return el as HTMLElement;
    },
    q: (testid) => container.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null,
    store: () => {
      if (!latestStore) throw new Error("store not mounted");
      return latestStore;
    },
    data: () => {
      if (!latestStore) throw new Error("store not mounted");
      return latestStore.data;
    },
    dispatch: async (action) => {
      await act(async () => {
        latestDispatch?.(action);
        await new Promise((r) => setTimeout(r, 0));
      });
    },
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function clickEl(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function setSelectValue(el: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function fireEvent(target: EventTarget, type: string, init: Record<string, unknown> = {}): Promise<void> {
  await act(async () => {
    let ev: Event;
    if (type.startsWith("key")) ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    else if (type.startsWith("pointer")) ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    else if (type === "contextmenu" || type === "mousedown" || type === "wheel") {
      ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    } else ev = new Event(type, { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 0));
  });
}

function roundTrip(store: WorkbenchStore): WorkbenchData {
  const serialized = JSON.parse(JSON.stringify(serializeWorkbench(store)));
  expect(serialized.data).not.toHaveProperty("selectedWireId");
  const hydrated = hydrateWorkbench(serialized);
  if (!hydrated) throw new Error("hydrateWorkbench returned null");
  return hydrated.data;
}

class MockFileReader {
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  readAsDataURL(file: File): void {
    this.result = `data:${file.type || "application/octet-stream"};base64,QUJDRA==`;
    setTimeout(() => this.onload?.(), 0);
  }
}

const origFileReader = globalThis.FileReader;

beforeEach(() => {
  latestStore = null;
  latestDispatch = null;
  resetDraftSyncForTests();
  (globalThis as unknown as { FileReader: typeof FileReader }).FileReader = MockFileReader as unknown as typeof FileReader;
});

afterEach(() => {
  for (const r of roots) act(() => r.unmount());
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
  (globalThis as unknown as { FileReader: typeof FileReader }).FileReader = origFileReader;
  setInvoke(async () => ({ ok: true, result: undefined }));
  vi.restoreAllMocks();
});

describe("Spatial board local interactions", () => {
  it("1. supports creating, renaming, switching, and two-step deleting boards with workspace scoping", async () => {
    const m = mount({
      patch: (d) => {
        d.activeWorkspaceId = "ws-editorial";
        d.projects.push({
          id: "prj-ed",
          workspaceId: "ws-editorial",
          name: "Editorial Project",
          icon: "edit",
          updated: "Now",
          threadId: "th-ed",
          boardId: "bd-ed",
          habit: "",
          brief: "",
          personaId: "per-noir",
        });
        d.activeProjectId = "prj-ed";
        d.canvas.boards.push({
          id: "bd-ed",
          workspaceId: "ws-editorial",
          name: "Editorial Board",
          panX: 40,
          panY: 40,
          zoom: 1,
          tool: "select",
          snapToGrid: true,
          nodes: [],
          wires: [],
          frames: [],
          selectedNodeIds: [],
        });
        d.canvas.activeBoardId = "bd-ed";
      },
    });

    // Badge uses shared store activeProjectId, not mock.
    expect(m.container.textContent).toContain("Editorial Project");
    // Only one board in ws-editorial, so Delete is hidden.
    expect(m.q("canvasDeleteBoardBtn")).toBeNull();

    const pastBefore = m.store().past.length;
    const createBtn = Array.from(m.container.querySelectorAll("button")).find((b) => b.textContent === "+ Board")!;
    await clickEl(createBtn);

    const createdId = m.data().canvas.activeBoardId;
    expect(createdId).not.toBe("bd-ed");
    const createdBoard = m.data().canvas.boards.find((b) => b.id === createdId)!;
    expect(createdBoard.workspaceId).toBe("ws-editorial");
    expect(createdBoard.nodes).toEqual([]);
    expect(m.store().past.length).toBe(pastBefore);
    expect(m.store().dirty).toBe(true);

    // Rename: empty does not change name; Escape cancels; Save trims and caps at 48 chars.
    const renameBtn = Array.from(m.container.querySelectorAll("button")).find((b) => b.textContent === "Rename")!;
    await clickEl(renameBtn);
    const renameInput = m.container.querySelector("#canvasBoardRenameInput") as HTMLInputElement;
    await setInputValue(renameInput, "   ");
    await clickEl(m.container.querySelector("#canvasSaveBoardNameBtn")!);
    expect(m.data().canvas.boards.find((b) => b.id === createdId)!.name).toBe(createdBoard.name);

    await clickEl(renameBtn);
    const renameInput2 = m.container.querySelector("#canvasBoardRenameInput") as HTMLInputElement;
    await setInputValue(renameInput2, "  Abandoned Name  ");
    await fireEvent(renameInput2, "keydown", { key: "Escape" });
    expect(m.container.querySelector("#canvasBoardRenameInput")).toBeNull();
    expect(m.data().canvas.boards.find((b) => b.id === createdId)!.name).toBe(createdBoard.name);

    await clickEl(renameBtn);
    const renameInput3 = m.container.querySelector("#canvasBoardRenameInput") as HTMLInputElement;
    const longName = "  " + "A".repeat(60) + "  ";
    await setInputValue(renameInput3, longName);
    await fireEvent(renameInput3, "keydown", { key: "Enter" });
    expect(m.data().canvas.boards.find((b) => b.id === createdId)!.name).toBe("A".repeat(48));

    // Persist check.
    const rehydrated = roundTrip(m.store());
    expect(rehydrated.canvas.activeBoardId).toBe(createdId);
    expect(rehydrated.canvas.boards.find((b) => b.id === createdId)!.name).toBe("A".repeat(48));

    // Switch back via dropdown.
    const select = m.container.querySelector('select[aria-label="Canvas board"]') as HTMLSelectElement;
    await setSelectValue(select, "bd-ed");
    expect(m.data().canvas.activeBoardId).toBe("bd-ed");

    // Two-step delete with Escape disarm.
    const delBtn = m.get("canvasDeleteBoardBtn");
    await clickEl(delBtn);
    expect(delBtn.textContent).toBe("Del?");
    await fireEvent(window, "keydown", { key: "Escape" });
    expect(delBtn.textContent).toBe("Delete");

    await clickEl(delBtn);
    expect(delBtn.textContent).toBe("Del?");
    await clickEl(delBtn);
    expect(m.data().canvas.boards.some((b) => b.id === "bd-ed")).toBe(false);
    expect(m.data().canvas.activeBoardId).toBe(createdId);

    // Reducer guard: deleting the last remaining board is rejected.
    const singleStore: WorkbenchStore = {
      ...m.store(),
      data: { ...m.data(), canvas: { ...m.data().canvas, boards: [m.data().canvas.boards[0]] } },
    };
    const afterDeleteLast = workbenchReducer(singleStore, {
      type: "canvas/deleteBoard",
      boardId: singleStore.data.canvas.boards[0].id,
      fallbackBoardId: singleStore.data.canvas.boards[0].id,
    });
    expect(afterDeleteLast.data.canvas.boards.length).toBe(1);
  });

  it("2. aligns and tidies nodes including locked nodes with a single undo checkpoint", async () => {
    const m = mount({
      patch: (d) => {
        const b = d.canvas.boards[0];
        b.selectedNodeIds = ["cn-mem", "cn-write"];
        b.nodes = [
          { id: "cn-mem", kind: "memory", title: "M", x: 100, y: 200, w: 260, locked: true, version: "Bible", body: "", locks: [] },
          { id: "cn-write", kind: "write", title: "W", x: 340, y: 80, w: 280, locked: false, version: "v1", body: "", locks: [] },
          { id: "cn-pic", kind: "picture", title: "P", x: 700, y: 500, w: 260, locked: false, version: "v1", body: "", locks: [] },
        ];
      },
    });

    const pastBefore = m.store().past.length;
    const alignBtn = Array.from(m.container.querySelectorAll("button")).find((b) => b.textContent === "Align")!;
    await clickEl(alignBtn);

    const b1 = m.data().canvas.boards[0];
    expect(b1.nodes!.find((n) => n.id === "cn-write")).toMatchObject({ x: 100, y: 80 });
    expect(b1.nodes!.find((n) => n.id === "cn-mem")).toMatchObject({ x: 100, y: 290 }); // locked node aligned too
    expect(b1.nodes!.find((n) => n.id === "cn-pic")).toMatchObject({ x: 700, y: 500 }); // unselected untouched
    expect(m.store().past.length).toBe(pastBefore + 1);

    await m.dispatch({ type: "history/undo" });
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")).toMatchObject({ x: 340, y: 80 });

    // Single selection tidies all nodes.
    await m.dispatch({ type: "canvas/selectNodes", boardId: b1.id, nodeIds: ["cn-write"] });
    const tidyBtn = Array.from(m.container.querySelectorAll("button")).find((b) => b.textContent === "Tidy")!;
    await clickEl(tidyBtn);
    const b2 = m.data().canvas.boards[0];
    expect(b2.nodes!.map((n) => [n.x, n.y])).toEqual([[60, 70], [380, 70], [700, 70]]);
    expect(roundTrip(m.store()).canvas.boards[0].nodes!.map((n) => [n.x, n.y])).toEqual([[60, 70], [380, 70], [700, 70]]);
  });

  it("3. creates frames and all six node kinds from the tool rail", async () => {
    const m = mount({
      patch: (d) => {
        d.canvas.boards[0].nodes = [];
        d.canvas.boards[0].frames = [];
        d.canvas.boards[0].wires = [];
        d.canvas.boards[0].selectedNodeIds = [];
      },
    });

    await clickEl(m.get("canvas-tool-2"));
    expect(m.data().canvas.boards[0].frames!.length).toBe(1);
    expect(m.data().canvas.boards[0].frames![0]).toMatchObject({ title: "Scene Section 1", x: 80, y: 80, w: 600, h: 360, tint: "sky" });
    expect(m.data().canvas.boards[0].selectedFrameId ?? "").toBe("");

    const expectedKinds = ["memory", "write", "picture", "video", "music", "compliance"];
    for (let i = 0; i < expectedKinds.length; i += 1) {
      await clickEl(m.get(`canvas-tool-${i + 3}`));
      const nodes = m.data().canvas.boards[0].nodes!;
      const created = nodes[nodes.length - 1];
      expect(created.kind).toBe(expectedKinds[i]);
      expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([created.id]);
      if (created.kind === "video") {
        expect(created.shots?.length).toBe(3);
      }
      if (created.kind === "memory") {
        expect(created.locked).toBe(true);
        expect(created.version).toBe("Bible");
        expect(created.locks).toEqual(["Character Bible"]);
      }
    }
    expect(roundTrip(m.store()).canvas.boards[0].nodes!.length).toBe(6);
  });

  it("4. shows empty-board starters and scaffolds a 3-node cluster in one undo step", async () => {
    const m = mount({
      patch: (d) => {
        d.canvas.boards[0].nodes = [];
        d.canvas.boards[0].wires = [];
        d.canvas.boards[0].selectedNodeIds = [];
      },
    });

    expect(m.get("canvasEmptyOverlay")).toBeTruthy();
    await clickEl(m.get("canvas-starter-write"));
    expect(m.q("canvasEmptyOverlay")).toBeNull();
    expect(m.data().canvas.boards[0].nodes!.length).toBe(1);
    expect(m.data().canvas.boards[0].nodes![0]).toMatchObject({ kind: "write", x: 160, y: 130 });

    // Undo back to empty, then scaffold with custom goal.
    await m.dispatch({ type: "history/undo" });
    expect(m.get("canvasEmptyOverlay")).toBeTruthy();
    const pastBefore = m.store().past.length;
    const goalInput = m.get("canvasEmptyGoalInput") as HTMLInputElement;
    await setInputValue(goalInput, "Spring Lookbook");
    await fireEvent(goalInput, "keydown", { key: "Enter" });

    const b = m.data().canvas.boards[0];
    expect(b.nodes!.length).toBe(3);
    expect(b.wires!.length).toBe(2);
    expect(b.nodes!.map((n) => n.kind)).toEqual(["memory", "write", "picture"]);
    expect(b.nodes![1].title).toBe("Spring Lookbook · v1");
    expect(b.selectedNodeIds).toEqual([b.nodes![1].id]);
    expect(m.store().past.length).toBe(pastBefore + 1);

    await m.dispatch({ type: "history/undo" });
    expect(m.data().canvas.boards[0].nodes!.length).toBe(0);
    expect(m.data().canvas.boards[0].wires!.length).toBe(0);
  });

  it("5. manages frame selection, tint, title editing, deletion, Wrap Frame, and live resize", async () => {
    const m = mount();
    const board = m.data().canvas.boards[0];
    const frameId = board.frames![0].id;
    const header = m.container.querySelector(`[data-frame-drag="${frameId}"]`) as HTMLElement;

    await fireEvent(header, "pointerdown", { clientX: 100, clientY: 100, button: 0 });
    await fireEvent(window, "pointerup", { clientX: 100, clientY: 100 });
    expect(m.data().canvas.boards[0].selectedFrameId).toBe(frameId);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([]);

    const mintBtn = Array.from(m.container.querySelectorAll(".canvas-frame-header button")).find((b) => b.textContent === "Mint")!;
    await clickEl(mintBtn);
    expect(m.data().canvas.boards[0].frames![0].tint).toBe("mint");

    const titleInput = m.container.querySelector("#canvasFrameTitleInput") as HTMLInputElement;
    await setInputValue(titleInput, "Act I Scenes");
    expect(m.data().canvas.boards[0].frames![0].title).toBe("Act I Scenes");

    // Live resize preview updates DOM during drag in Provider mode.
    const resizeHandle = m.container.querySelector(`[data-frame-resize="${frameId}"]`) as HTMLElement;
    const frameEl = m.container.querySelector(`[data-frame-id="${frameId}"]`) as HTMLElement;
    const origW = m.data().canvas.boards[0].frames![0].w;
    await fireEvent(resizeHandle, "pointerdown", { clientX: 500, clientY: 400, button: 0 });
    await fireEvent(window, "pointermove", { clientX: 600, clientY: 450 });
    expect(parseFloat(frameEl.style.width)).toBeGreaterThan(origW);
    await fireEvent(window, "pointerup", { clientX: 600, clientY: 450 });
    expect(m.data().canvas.boards[0].frames![0].w).toBeGreaterThan(origW);

    // Delete frame preserves nodes inside.
    const nodeCountBefore = m.data().canvas.boards[0].nodes!.length;
    await clickEl(m.get("canvasDeleteFrameBtn"));
    expect(m.data().canvas.boards[0].frames!.length).toBe(0);
    expect(m.data().canvas.boards[0].nodes!.length).toBe(nodeCountBefore);

    // Wrap Frame on multi-selection.
    await m.dispatch({ type: "canvas/selectNodes", boardId: board.id, nodeIds: ["cn-mem", "cn-write"] });
    await clickEl(m.get("canvasWrapFrameBtn"));
    const wrapped = m.data().canvas.boards[0].frames!;
    expect(wrapped.length).toBe(1);
    expect(m.data().canvas.boards[0].selectedFrameId).toBe(wrapped[0].id);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([]);
  });

  it("6. edits inspector title/body with one undo point per session and handles bound draft conflicts", async () => {
    const m = mount();
    const titleInput = m.get("canvas-inspector-title") as HTMLInputElement;
    const bodyInput = m.get("canvas-inspector-body") as HTMLTextAreaElement;
    const origTitle = titleInput.value;
    const pastBefore = m.store().past.length;

    await setInputValue(titleInput, "First edit");
    await setInputValue(titleInput, "Second edit");
    await fireEvent(titleInput, "blur");
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.title).toBe("Second edit");
    expect(m.get("canvas-node-title-cn-write").textContent).toBe("Second edit");
    expect(m.store().past.length).toBe(pastBefore + 1);

    await setInputValue(bodyInput, "Updated body copy");
    expect(roundTrip(m.store()).canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.body).toBe("Updated body copy");

    await m.dispatch({ type: "history/undo" });
    await m.dispatch({ type: "history/undo" });
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.title).toBe(origTitle);

    // Bound draft write node: editable via nodeBodyDraft with conflict resolution.
    let serverText = "Server v1";
    let serverUpdated = "2026-12-27T01:00:00Z";
    setInvoke(async (method, args): Promise<BridgeResult> => {
      if (method === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dr-1", text: serverText, status: "succeeded", updated_at: serverUpdated } };
      }
      if (method === "bridge_draft_save") {
        const params = ((args as { params?: { text: string; updated_at?: string } })?.params) ?? { text: "" };
        if (params.updated_at && params.updated_at !== serverUpdated) {
          return { ok: false, code: -32000, message: "draft conflict", data: { kind: "conflict" } };
        }
        serverText = params.text;
        serverUpdated = "2026-12-27T03:00:00Z";
        return { ok: true, result: { draft_id: "dr-1", text: serverText, status: "succeeded", updated_at: serverUpdated } };
      }
      return { ok: true, result: undefined };
    });

    const m2 = mount({
      patch: (d) => {
        const write = d.canvas.boards[0].nodes!.find((n) => n.id === "cn-write") as CanvasNodeWithDraft;
        write.draftId = "dr-1";
        write.body = "Server v1";
      },
    });
    await flush();
    const inspBody = m2.get("canvas-inspector-body") as HTMLTextAreaElement;
    expect(inspBody.readOnly).toBe(false);
    // Simulate external update creating version conflict.
    serverUpdated = "2026-12-27T02:00:00Z";
    serverText = "External edit";
    await setInputValue(inspBody, "Local edit");
    await clickEl(m2.get("canvasInspSaveDraftBtn"));
    await flush();
    expect(m2.get("canvasInspDraftConflict")).toBeTruthy();
    await clickEl(m2.get("canvasInspConflictOverwrite"));
    await flush();
    expect(serverText).toBe("Local edit");
    expect(m2.q("canvasInspDraftConflict")).toBeNull();
  });

  it("7. adds and removes consistency locks by index without toggling node.locked", async () => {
    const m = mount({
      patch: (d) => {
        const write = d.canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
        write.locked = false;
        write.locks = ["Rule A", "Rule B"];
      },
    });

    const pastBefore = m.store().past.length;
    const lockInput = m.container.querySelector('input[aria-label="Add lock"]') as HTMLInputElement;
    await setInputValue(lockInput, "  Scarf Blue  ");
    await clickEl(m.get("canvasInspectorLock"));

    const n1 = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    expect(n1.locks).toEqual(["Rule A", "Rule B", "Scarf Blue"]);
    expect(n1.locked).toBe(false);
    expect(lockInput.value).toBe("");
    expect(m.store().past.length).toBe(pastBefore);

    // Duplicate lock ignored.
    await setInputValue(lockInput, "Scarf Blue");
    await fireEvent(lockInput, "keydown", { key: "Enter" });
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.locks).toEqual(["Rule A", "Rule B", "Scarf Blue"]);

    // Remove second lock by index.
    const removeBtns = m.container.querySelectorAll('[data-testid="canvas-lock-pill"] button[aria-label="Remove lock"]');
    await clickEl(removeBtns[1]);
    const n2 = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    expect(n2.locks).toEqual(["Rule A", "Scarf Blue"]);
    expect(n2.locked).toBe(false);
    expect(roundTrip(m.store()).canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.locks).toEqual(["Rule A", "Scarf Blue"]);
  });

  it("8. handles @ chip insertion, image upload preview, and pickerTarget='canvas' asset drop", async () => {
    const m = mount();
    // @ chip inserts full node title.
    const firstChip = m.container.querySelector(".composer-ref") as HTMLButtonElement;
    const otherNode = m.data().canvas.boards[0].nodes!.find((n) => n.id !== "cn-write")!;
    await clickEl(firstChip);
    expect((m.get("canvasComposerPrompt") as HTMLTextAreaElement).value).toContain(`@${otherNode.title}`);

    // Upload image updates localPreviewUrl and renders <img>; non-image ignored.
    await m.dispatch({ type: "canvas/selectNodes", boardId: m.data().canvas.boards[0].id, nodeIds: ["cn-pic"] });
    const fileInput = m.get("canvasComposerFileInput") as HTMLInputElement;
    const imgFile = new File(["img"], "shot.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [imgFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
    const picNode = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-pic") as CanvasNodeWithDraft;
    expect(picNode.localPreviewUrl).toMatch(/^data:image\/png;base64,/);
    expect(m.get("canvas-node-preview-cn-pic").getAttribute("src")).toMatch(/^data:image\/png;base64,/);

    // + Lib and HUD + Library both route pickerTarget='canvas'.
    await clickEl(m.get("canvasComposerLibBtn"));
    expect(m.store().ui.openDialog).toBe("pickerDialog");
    expect(m.store().ui.dialogPayload).toEqual({ pickerTarget: "canvas" });
    const nodesBefore = m.data().canvas.boards[0].nodes!.length;
    const assetEl = m.get("picker-asset-0");
    await clickEl(assetEl);
    const bAfter = m.data().canvas.boards[0];
    expect(bAfter.nodes!.length).toBe(nodesBefore + 1);
    const dropped = bAfter.nodes![bAfter.nodes!.length - 1];
    expect(bAfter.selectedNodeIds).toEqual([dropped.id]);
    expect(dropped.w).toBe(dropped.kind === "write" || dropped.kind === "video" ? 280 : 260);

    await clickEl(m.get("canvasDropLibBtn"));
    expect(m.store().ui.dialogPayload).toEqual({ pickerTarget: "canvas" });
  });

  it("9. opens node and blank context menus acting on ctxNodeId and stripping draftId on fork", async () => {
    const m = mount({
      patch: (d) => {
        const mem = d.canvas.boards[0].nodes!.find((n) => n.id === "cn-mem") as CanvasNodeWithDraft;
        mem.draftId = "draft-secret-1";
      },
    });
    const stage = m.get("canvas-stage");
    const memEl = m.get("canvas-node-cn-mem");
    // cn-write is selected, right-click cn-mem instead.
    await fireEvent(memEl, "contextmenu", { clientX: 200, clientY: 160 });
    expect(stage.getAttribute("data-context-node-world")).toMatch(/^-?\d+,-?\d+$/);
    const menu = m.get("canvasContextMenu");
    expect(menu.getAttribute("role")).toBe("menu");

    // Fork Variant acts on cn-mem and strips draftId.
    const forkItem = Array.from(menu.querySelectorAll("button")).find((b) => b.textContent === "Fork Variant")!;
    await clickEl(forkItem);
    expect(m.q("canvasContextMenu")).toBeNull();
    const forked = m.data().canvas.boards[0].nodes!.find((n) => n.title.includes("(fork)")) as CanvasNodeWithDraft;
    expect(forked).toBeTruthy();
    expect(forked.draftId).toBeUndefined();

    // Blank context menu does not trigger marquee, Escape closes only the menu.
    await m.dispatch({ type: "ui/selectWire", wireId: "w-1" });
    await fireEvent(stage, "contextmenu", { clientX: 300, clientY: 260 });
    expect(stage.getAttribute("data-context-blank")).toBe("true");
    await fireEvent(window, "keydown", { key: "Escape" });
    expect(m.q("canvasContextMenu")).toBeNull();
    expect(m.store().ui.selectedWireId).toBe("w-1");

    // Add node from blank menu.
    await fireEvent(stage, "contextmenu", { clientX: 300, clientY: 260 });
    const addVideo = Array.from(m.get("canvasContextMenu").querySelectorAll("button")).find((b) => b.textContent === "+ Video Storyboard")!;
    const before = m.data().canvas.boards[0].nodes!.length;
    await clickEl(addVideo);
    expect(m.data().canvas.boards[0].nodes!.length).toBe(before + 1);
    expect(m.data().canvas.boards[0].nodes![before].kind).toBe("video");
  });

  it("10. imports dropped image/audio/video files without duplicating data URLs and disables native Tauri drop hijack", async () => {
    expect((tauriConfig.app.windows[0] as { dragDropEnabled?: boolean }).dragDropEnabled).toBe(false);

    const m = mount();
    const stage = m.get("canvas-stage");
    await fireEvent(stage, "dragenter");
    expect(stage.className).toContain("drag-over");
    await fireEvent(stage, "dragleave");
    expect(stage.className).not.toContain("drag-over");

    const imgFile = new File(["png"], "hero.png", { type: "image/png" });
    const audioFile = new File(["mp3"], "bgm.mp3", { type: "audio/mpeg" });
    const videoFile = new File(["mp4"], "clip.mp4", { type: "video/mp4" });
    const nodesBefore = m.data().canvas.boards[0].nodes!.length;
    const assetsBefore = m.data().library.length;

    await act(async () => {
      const ev = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: { files: File[] }; clientX: number; clientY: number };
      Object.defineProperty(ev, "dataTransfer", { value: { files: [imgFile, audioFile, videoFile] } });
      Object.defineProperty(ev, "clientX", { value: 320 });
      Object.defineProperty(ev, "clientY", { value: 240 });
      stage.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 30));
    });

    const board = m.data().canvas.boards[0];
    expect(board.nodes!.length).toBe(nodesBefore + 3);
    expect(m.data().library.length).toBe(assetsBefore + 1);

    const imgAsset = m.data().library.find((a) => a.title === "hero")!;
    expect(imgAsset.author).toBe("You");
    expect(imgAsset.tags).toEqual(["Canvas"]);
    expect(imgAsset.imageSrc).toMatch(/^data:image\/png;base64,/);

    const imgNode = board.nodes!.find((n) => n.assetId === imgAsset.id) as CanvasNodeWithDraft;
    expect(imgNode.kind).toBe("picture");
    // Data URL stored once in library asset, not duplicated on the node.
    expect(imgNode.localPreviewUrl).toBeUndefined();
    expect(m.get(`canvas-node-preview-${imgNode.id}`).getAttribute("src")).toBe(imgAsset.imageSrc);

    expect(board.nodes!.find((n) => n.title === "bgm.mp3")!.kind).toBe("audio");
    // Dropped video files create write nodes.
    expect(board.nodes!.find((n) => n.title === "clip.mp4")!.kind).toBe("write");
  });

  it("11. supports Cmd/Ctrl+A, Cmd/Ctrl+D, Delete/Backspace priority with focus, dialog, and nav isolation", async () => {
    const m = mount({
      patch: (d) => {
        const write = d.canvas.boards[0].nodes!.find((n) => n.id === "cn-write") as CanvasNodeWithDraft;
        write.draftId = "dr-dup";
      },
    });
    const b0 = m.data().canvas.boards[0];
    const allCount = b0.nodes!.length;

    // Ignored when typing in input, textarea, select, or contenteditable.
    const search = m.container.querySelector('input[aria-label="Filter nodes"]') as HTMLInputElement;
    await fireEvent(search, "keydown", { key: "a", metaKey: true });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);

    const ce = document.createElement("div");
    ce.setAttribute("contenteditable", "plaintext-only");
    m.container.appendChild(ce);
    await fireEvent(ce, "keydown", { key: "a", metaKey: true });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);

    // Ignored when modal dialog is open.
    await m.dispatch({ type: "ui/openDialog", id: "cmdkDialog" });
    await fireEvent(window, "keydown", { key: "a", metaKey: true });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);
    await m.dispatch({ type: "ui/closeDialog" });

    // Ignored when activeNav !== "canvas".
    await m.dispatch({ type: "nav/set", nav: "home" });
    await fireEvent(window, "keydown", { key: "a", metaKey: true });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);
    await m.dispatch({ type: "nav/set", nav: "canvas" });

    // Cmd+A selects all.
    await fireEvent(window, "keydown", { key: "a", metaKey: true });
    expect(m.data().canvas.boards[0].selectedNodeIds!.length).toBe(allCount);

    // Cmd+D duplicates atomically (1 undo step) and strips draftId.
    const pastBefore = m.store().past.length;
    await m.dispatch({ type: "canvas/selectNodes", boardId: b0.id, nodeIds: ["cn-write"] });
    await fireEvent(window, "keydown", { key: "d", metaKey: true });
    const afterDup = m.data().canvas.boards[0];
    expect(afterDup.nodes!.length).toBe(allCount + 1);
    expect(m.store().past.length).toBe(pastBefore + 1);
    const dupNode = afterDup.nodes![afterDup.nodes!.length - 1] as CanvasNodeWithDraft;
    expect(dupNode.draftId).toBeUndefined();
    expect(dupNode.x).toBe(b0.nodes!.find((n) => n.id === "cn-write")!.x + 36);

    // Delete priority: selected wire > selected nodes > selected frame.
    const wiresBefore = afterDup.wires!.length;
    await m.dispatch({ type: "ui/selectWire", wireId: "w-1" });
    await fireEvent(window, "keydown", { key: "Backspace" });
    expect(m.data().canvas.boards[0].wires!.length).toBe(wiresBefore - 1);
    expect(m.store().ui.selectedWireId).toBe("");

    await fireEvent(window, "keydown", { key: "Delete" });
    expect(m.data().canvas.boards[0].nodes!.length).toBe(allCount);

    const frameId = m.data().canvas.boards[0].frames![0].id;
    await m.dispatch({ type: "canvas/selectFrame", boardId: b0.id, frameId });
    await fireEvent(window, "keydown", { key: "Delete" });
    expect(m.data().canvas.boards[0].frames!.length).toBe(0);
  });

  it("12. renders wire hit layer, midpoint label pill, HUD Duplicate, and Disconnect Wire", async () => {
    const m = mount();
    const svg = m.get("canvas-wires");
    expect(svg.querySelector("marker#wireArrowDark")).toBeTruthy();

    // Wire hit layer precedes wire-line for hover selector.
    const w1Group = m.get("canvas-wire-w-1");
    expect(w1Group.children[0].classList.contains("wire-hit")).toBe(true);
    expect(w1Group.children[1].classList.contains("wire-line")).toBe(true);

    // Click wire to select, check label and Disconnect Wire button.
    const hit = w1Group.querySelector(".wire-hit") as SVGPathElement;
    await fireEvent(hit, "pointerdown", { clientX: 200, clientY: 200, button: 0 });
    expect(m.store().ui.selectedWireId).toBe("w-1");
    expect(m.get("canvas-wire-label-w-1").textContent).toBe("Bible Lock");
    expect(m.get("canvasDisconnectWireBtn")).toBeTruthy();
    expect(w1Group.querySelector(".wire-line")?.getAttribute("marker-end")).toBe("url(#wireArrowDark)");

    // Clicking Disconnect Wire deletes wire and clears selectedWireId.
    const wiresBefore = m.data().canvas.boards[0].wires!.length;
    await clickEl(m.get("canvasDisconnectWireBtn"));
    expect(m.data().canvas.boards[0].wires!.length).toBe(wiresBefore - 1);
    expect(m.store().ui.selectedWireId).toBe("");
    expect(m.q("canvasDisconnectWireBtn")).toBeNull();

    // HUD Duplicate appears when >1 nodes are selected and duplicates atomically.
    const nodesBefore = m.data().canvas.boards[0].nodes!.length;
    await m.dispatch({ type: "canvas/selectNodes", boardId: m.data().canvas.boards[0].id, nodeIds: ["cn-mem", "cn-write"] });
    const pastBefore = m.store().past.length;
    await clickEl(m.get("canvasDuplicateBtn"));
    expect(m.data().canvas.boards[0].nodes!.length).toBe(nodesBefore + 2);
    expect(m.store().past.length).toBe(pastBefore + 1);
  });
});
