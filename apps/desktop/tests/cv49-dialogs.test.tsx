// CV-49 — 其余弹窗打开后的下一步（D02–D29）。
// 每条断言「打开之后的行为」写回 store，而非只断言弹窗能打开。离线 jsdom，无网。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, click, render } from "./render-utils";
import { WorkbenchProvider, useWorkbenchDispatch, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import type { WorkbenchStore } from "../src/components/state/types";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { DialogHost, useOpenDialog } from "../src/components/dialogs/DialogHost";
import { WorkbenchToast } from "../src/components/workbenchToast";
import type { DialogId } from "../src/components/dialogs/ids";
import { sanitizeTimeHHMM } from "../src/components/dialogs/calendarDialog";

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); });

type GetByTestId = (id: string) => HTMLElement;
/** 在同一个 Provider/store 内重新打开弹窗（带 payload），供链式断言复用。 */
async function reopen(g: GetByTestId, id: DialogId, payload?: Record<string, unknown>) {
  await act(async () => {
    document.dispatchEvent(new CustomEvent("cv49-test-reopen", { detail: { id, payload } }));
  });
  expect(g(`dialog-${id}`)).toBeTruthy();
}
function DispatchProbe() {
  const dispatch = useWorkbenchDispatch();
  useEffect(() => {
    (window as unknown as { __cv49Dispatch: typeof dispatch }).__cv49Dispatch = dispatch;
    return () => {
      delete (window as unknown as { __cv49Dispatch?: typeof dispatch }).__cv49Dispatch;
    };
  }, [dispatch]);
  return null;
}
function ReopenListener() {
  const dispatch = useWorkbenchDispatch();
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as { id: DialogId; payload?: Record<string, unknown> };
      dispatch({ type: "ui/openDialog", id: detail.id, payload: detail.payload });
    };
    document.addEventListener("cv49-test-reopen", handler);
    return () => document.removeEventListener("cv49-test-reopen", handler);
  }, [dispatch]);
  return null;
}

/** 把 store 暴露给断言：渲染在 Provider 内，每次 render 都刷新引用。 */
let storeRef: { current: WorkbenchStore } | null = null;
function StoreProbe() {
  const store = useWorkbenchStore();
  // 每次 commit 都刷新引用（render 阶段赋值，React 允许 ref 写入）。
  if (!storeRef) storeRef = { current: store };
  else storeRef.current = store;
  return <span data-testid="store-probe" data-dialog={store.ui.openDialog ?? "none"} />;
}
/**
 * 在 effect 里 hydrate 一次（React 不允许 render 阶段 dispatch），
 * 之后 children 才挂载，保证 dialog 读到的是已预置数据且不被重复 seed 覆盖。
 */
function Seed({ patch, children }: {
  patch?: (d: ReturnType<typeof createInitialWorkbenchData>) => void;
  children: React.ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(!patch);
  useEffect(() => {
    if (!patch || ready) return;
    const data = createInitialWorkbenchData();
    patch(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [patch, dispatch, ready]);
  return ready ? <>{children}</> : null;
}
function Trigger({ id, payload }: { id: DialogId; payload?: Record<string, unknown> }) {
  const open = useOpenDialog();
  const dispatch = useWorkbenchDispatch();
  return (
    <button
      type="button"
      data-testid={`trigger-${id}`}
      onClick={() => (payload ? dispatch({ type: "ui/openDialog", id, payload }) : open(id))}
    >
      open
    </button>
  );
}
async function openDialog(
  id: DialogId,
  opts: { payload?: Record<string, unknown>; patch?: (d: ReturnType<typeof createInitialWorkbenchData>) => void } = {},
): Promise<{ getByTestId: GetByTestId }> {
  storeRef = null;
  const { getByTestId } = render(
    <WorkbenchProvider>
      <StoreProbe />
      <DispatchProbe />
      <ReopenListener />
      <Seed patch={opts.patch}>
        <DialogHost>
          <Trigger id={id} payload={opts.payload} />
        </DialogHost>
        <WorkbenchToast />
      </Seed>
    </WorkbenchProvider>,
  );
  if (opts.patch) await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
  await click(getByTestId(`trigger-${id}`));
  expect(getByTestId(`dialog-${id}`)).toBeTruthy();
  return { getByTestId };
}
async function setInput(input: HTMLElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function setSelect(select: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const data = () => storeRef!.current.data;

// ---------------------------------------------------------------------------
describe("CV-49 D02 · cmdk 五类动作", () => {
  it("候选来源与顺序：10 页 → 项目 → 素材 → canvas 节点 → 人设，取前 14", async () => {
    const g = await openDialog("cmdkDialog");
    const actions = Array.from(document.querySelectorAll<HTMLElement>("[data-cmdk-action]")).map((el) => el.dataset.cmdkAction!);
    expect(actions.length).toBe(14);
    expect(actions[0]).toBe("nav:home");
    // 12 个页面导航（nav.ts 三组：4 + 4 + 4），其后是项目/素材/节点/人设。
    expect(actions.slice(0, 12).every((a) => a.startsWith("nav:"))).toBe(true);
    expect(actions[11]).toBe("nav:settings");
    expect(actions.slice(12).every((a) => !a.startsWith("nav:"))).toBe(true);
    // 过滤仍可用
    await setInput(g.getByTestId("cmdk-query"), "noir");
    const filtered = Array.from(document.querySelectorAll<HTMLElement>("[data-cmdk-action]")).map((el) => el.dataset.cmdkAction!);
    expect(filtered.length).toBeGreaterThan(0);
    // 过滤匹配 kind/title/sub（与原型一致），action id 不一定含关键词。
    expect(filtered.some((a) => a === "persona:per-noir" || a.startsWith("project:"))).toBe(true);
  });

  it("点 nav 结果：关弹窗并跳页", async () => {
    const g = await openDialog("cmdkDialog");
    await click(document.querySelector<HTMLElement>('[data-cmdk-action="nav:library"]')!);
    expect(data().activeNav).toBe("library");
    expect(() => g.getByTestId("dialog-cmdkDialog")).toThrow();
  });

  it("点 project 结果：切项目并进 Project 页", async () => {
    const g = await openDialog("cmdkDialog");
    await click(document.querySelector<HTMLElement>('[data-cmdk-action="project:prj-2"]')!);
    expect(data().activeProjectId).toBe("prj-2");
    expect(data().activeNav).toBe("project");
    expect(() => g.getByTestId("dialog-cmdkDialog")).toThrow();
  });

  it("点 persona 结果：切 activePersonaId", async () => {
    const g = await openDialog("cmdkDialog");
    await setInput(g.getByTestId("cmdk-query"), "Harbor");
    await click(document.querySelector<HTMLElement>('[data-cmdk-action="persona:per-noir"]')!);
    expect(data().activePersonaId).toBe("per-noir");
    expect(() => g.getByTestId("dialog-cmdkDialog")).toThrow();
  });

  it("点 studio 结果：写 title/body + mode，不写媒体槽位（F1 返修）", async () => {
    const g = await openDialog("cmdkDialog");
    await setInput(g.getByTestId("cmdk-query"), "Color Grading");
    await click(document.querySelector<HTMLElement>('[data-cmdk-action="studio:lib-3"]')!);
    const asset = data().library.find((a) => a.id === "lib-3")!;
    expect(data().studio.title).toBe(asset.title);
    expect(data().studio.body).toBe(asset.body);
    expect(data().studio.mode).toBe("video");
    expect(data().studio.videoId).toBeFalsy();
    expect(data().activeNav).toBe("studio");
    expect(() => g.getByTestId("dialog-cmdkDialog")).toThrow();
  });

  it("点 studio 结果：write 草稿写 title/body，不改动任何媒体槽位（F1 返修）", async () => {
    const g = await openDialog("cmdkDialog");
    await setInput(g.getByTestId("cmdk-query"), "One-Lens");
    // 点击前快照：媒体槽位是 studio 默认态的合法预设值，不应被 write 素材改写。
    const before = {
      musicId: data().studio.musicId,
      musicPrompt: data().studio.musicPrompt,
      videoId: data().studio.videoId,
      audioId: data().studio.audioId,
    };
    await click(document.querySelector<HTMLElement>('[data-cmdk-action="studio:lib-6"]')!);
    const asset = data().library.find((a) => a.id === "lib-6")!;
    expect(data().studio.title).toBe(asset.title);
    expect(data().studio.body).toBe(asset.body);
    expect(data().studio.mode).toBe("write");
    expect(data().studio.musicId).toBe(before.musicId);
    expect(data().studio.musicPrompt).toBe(before.musicPrompt);
    expect(data().studio.videoId).toBe(before.videoId);
    expect(data().studio.audioId).toBe(before.audioId);
  });

  it("点 canvas-node 结果：选中节点并跳 Canvas", async () => {
    const g = await openDialog("cmdkDialog");
    const nodeTitle = data().canvas.boards.find((b) => b.id === data().canvas.activeBoardId)?.nodes?.[0]?.title ?? "";
    await setInput(g.getByTestId("cmdk-query"), nodeTitle);
    await click(document.querySelector<HTMLElement>('[data-cmdk-action^="canvas-node:"]')!);
    expect(data().activeNav).toBe("canvas");
    expect(data().canvas.boards.some((b) => (b.selectedNodeIds ?? []).length > 0)).toBe(true);
    expect(() => g.getByTestId("dialog-cmdkDialog")).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D04–D06 · 人设编辑", () => {
  it("D04 编辑已有 persona 回填六字段", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "per-maya" } });
    expect((g.getByTestId("persona-name") as HTMLInputElement).value).toBe("Maya Creates");
    expect((g.getByTestId("persona-voice") as HTMLInputElement).value).toBe("Warm observational minimalism");
    expect((g.getByTestId("persona-rules") as HTMLInputElement).value).toContain("crypto");
  });

  it("D05 Save 空名拒绝并 toast，store 不变", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "per-maya" } });
    await setInput(g.getByTestId("persona-name"), "   ");
    await click(g.getByTestId("persona-save"));
    expect(data().personas.length).toBe(2);
    expect(g.getByTestId("workbench-toast").textContent).toBe("Enter a Persona name");
  });

  it("D05 Save 编辑合并 patch、关弹窗、toast", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "per-maya" } });
    await setInput(g.getByTestId("persona-name"), "Maya Reborn");
    await setInput(g.getByTestId("persona-voice"), "Calm documentary");
    await click(g.getByTestId("persona-save"));
    const per = data().personas.find((p) => p.id === "per-maya")!;
    expect(per.name).toBe("Maya Reborn");
    expect(per.voice).toBe("Calm documentary");
    expect(() => g.getByTestId("dialog-personaDialog")).toThrow();
    expect(g.getByTestId("workbench-toast").textContent).toBe("Saved persona");
  });

  it("D05 Save 新建生成 id、默认 accounts 并设为 active", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "__new__" } });
    await setInput(g.getByTestId("persona-name"), "Nova Writes");
    await click(g.getByTestId("persona-save"));
    expect(data().personas.length).toBe(3);
    const created = data().personas.find((p) => p.name === "Nova Writes")!;
    expect(created.id).toMatch(/^per-/);
    expect(created.accounts?.instagram?.connected).toBe(false);
    expect(created.accounts?.tiktok?.connected).toBe(false);
    expect(data().activePersonaId).toBe(created.id);
  });

  it("D06 Delete 仅 >1 显示、一次点击直接删除并回落 active（无二次确认）", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "per-maya" } });
    expect(g.getByTestId("persona-delete")).toBeTruthy();
    await click(g.getByTestId("persona-delete"));
    expect(data().personas.some((p) => p.id === "per-maya")).toBe(false);
    expect(data().activePersonaId).toBe("per-noir");
    expect(() => g.getByTestId("dialog-personaDialog")).toThrow();
  });

  it("D06 只剩一个 persona 时不显示 Delete，且 reducer 拒绝删除", async () => {
    const g = await openDialog("personaDialog", {
      payload: { editingId: "per-maya" },
      patch: (d) => { d.personas = [d.personas[0]]; },
    });
    expect(() => g.getByTestId("persona-delete")).toThrow();
    // reducer 层守卫：绕过 UI 直接 dispatch 也不得删到 0 个。
    await act(async () => {
      (window as unknown as { __cv49Dispatch?: (a: unknown) => void }).__cv49Dispatch?.({
        type: "persona/delete", personaId: "per-maya", fallbackId: "",
      });
    });
    expect(data().personas.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D08–D12 · 排期与发布", () => {
  it("D08 字段回填 + Time 校验 + Import Active Studio", async () => {
    const g = await openDialog("calendarDialog", { payload: { editingId: "ev-1" } });
    expect((g.getByTestId("calendar-title") as HTMLInputElement).value).toBe("One-Lens 35mm Morning Carousel");
    // sanitizeTimeHHMM 等价原型：HH/MM 夹逼，非法回落 fallback。
    expect(sanitizeTimeHHMM("99:99")).toBe("23:59");
    expect(sanitizeTimeHHMM("not-a-time", "12:00")).toBe("12:00");
    await setInput(g.getByTestId("calendar-title"), "Bad time test");
    await click(g.getByTestId("calendar-schedule"));
    expect(data().calendar.events.find((e) => e.title === "Bad time test")!.time).toBe("09:30");
    await reopen(g.getByTestId, "calendarDialog");
    await click(g.getByTestId("calendar-import-studio"));
    expect((g.getByTestId("calendar-title") as HTMLInputElement).value).toBe(data().studio.title);
  });

  it("D09 切换 Persona 后无伪造已连接平台（仅 Bluesky 实时连接可选）", async () => {
    const g = await openDialog("calendarDialog");
    await setSelect(g.getByTestId("calendar-persona"), "per-noir");
    const channels = Array.from(document.querySelectorAll<HTMLElement>("[data-cal-modal-plat]")).map((el) => el.dataset.calModalPlat!);
    expect(channels).toEqual([]);
  });

  it("D10 非 Bluesky 本地记录仅展示中性徽章，不作为已连接渠道开关", async () => {
    const g = await openDialog("calendarDialog", {
      payload: { editingId: "ev-1" },
      patch: (d) => {
        const per = d.personas.find((p) => p.id === d.activePersonaId)!;
        per.accounts = {
          ...(per.accounts ?? {}),
          instagram: { connected: false, handle: "@ig_note", followers: "", isDefault: false },
        };
      },
    });
    expect(g.getByTestId("calendar-local-note-instagram").textContent).toContain("Local note only · unverified");
  });

  it("D11 Save 空标题拒绝；hashtag 归一；新建回填 Library asset", async () => {
    const g = await openDialog("calendarDialog");
    await setInput(g.getByTestId("calendar-title"), "");
    await click(g.getByTestId("calendar-schedule"));
    expect(g.getByTestId("workbench-toast").textContent).toBe("Enter a post title");
    await setInput(g.getByTestId("calendar-title"), "New slot");
    await setInput(g.getByTestId("calendar-tags"), "alpha beta #gamma");
    const beforeLib = data().library.length;
    await click(g.getByTestId("calendar-schedule"));
    const ev = data().calendar.events.find((e) => e.title === "New slot")!;
    expect(ev.hashtags).toEqual(["#alpha", "#beta", "#gamma"]);
    expect(data().library.length).toBe(beforeLib + 1);
    expect(ev.assetIds.length).toBe(1);
    expect(data().library[0].id).toBe(ev.assetIds[0]);
  });

  it("D11 编辑同步其 write 素材，且不污染其它事件（F2 返修）", async () => {
    // 在 ev-1 之前插入一个事件，令 ev-1 不在索引 0 —— 咬住旧实现 events[0] 错位。
    const g = await openDialog("calendarDialog", {
      payload: { editingId: "ev-1" },
      patch: (d) => {
        d.calendar.events = [
          { ...d.calendar.events[0], id: "ev-other", title: "Untouched slot" },
          ...d.calendar.events,
        ];
      },
    });
    const linkedBefore = data().library.find((a) => a.id === "lib-6")!;
    expect(linkedBefore.title).toBe("One-Lens Creator Manifesto");
    await setInput(g.getByTestId("calendar-title"), "Edited manifesto slot");
    await setInput(g.getByTestId("calendar-tags"), "fresh angle");
    await click(g.getByTestId("calendar-schedule"));
    expect(data().library.find((a) => a.id === "lib-6")!.title).toBe("Edited manifesto slot");
    expect(data().library.find((a) => a.id === "lib-6")!.tags).toEqual(["fresh", "angle"]);
    // 索引 0 的其它事件 assetIds 不得被改写/污染。
    expect(data().calendar.events.find((e) => e.id === "ev-other")!.assetIds).toEqual(
      ["lib-6", "lib-2", "lib-1"],
    );
  });

  it("D11 published 走二次确认闸门：第一次只变确认态，第二次才写回", async () => {
    const g = await openDialog("calendarDialog");
    await setInput(g.getByTestId("calendar-title"), "Go live");
    await setSelect(g.getByTestId("calendar-status"), "published");
    await click(g.getByTestId("calendar-schedule"));
    expect(g.getByTestId("calendar-schedule").dataset.armed).toBe("true");
    expect(g.getByTestId("calendar-schedule").textContent).toBe("Confirm: go live?");
    expect(data().calendar.events.some((e) => e.title === "Go live")).toBe(false);
    expect(() => g.getByTestId("dialog-calendarDialog")).not.toThrow();
    await click(g.getByTestId("calendar-schedule"));
    expect(data().calendar.events.find((e) => e.title === "Go live")!.status).toBe("published");
    expect(() => g.getByTestId("dialog-calendarDialog")).toThrow();
  });

  it("D12 Delete 一次点击直接删除（无二次确认）", async () => {
    const g = await openDialog("calendarDialog", { payload: { editingId: "ev-1" } });
    await click(g.getByTestId("calendar-delete"));
    expect(data().calendar.events.some((e) => e.id === "ev-1")).toBe(false);
    expect(() => g.getByTestId("dialog-calendarDialog")).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D13–D14 · 素材选择", () => {
  it("D13 按 pickerTarget 过滤 studio-pic 模式", async () => {
    await openDialog("pickerDialog", { payload: { pickerTarget: "studio-pic" } });
    const picks = Array.from(document.querySelectorAll<HTMLElement>("[data-pick-lib-item]")).map((el) => el.dataset.pickLibItem!);
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.every((id) => data().library.find((a) => a.id === id)?.type === "picture")).toBe(true);
    expect(picks.every((id) => data().library.find((a) => a.id === id)?.type !== "video")).toBe(true);
  });

  it("D14 home 写回 chatAttachedIds 且去重", async () => {
    const g = await openDialog("pickerDialog", { payload: { pickerTarget: "home" } });
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-1"]')!);
    expect(data().chatAttachedIds).toContain("lib-1");
    expect(() => g.getByTestId("dialog-pickerDialog")).toThrow();
    await reopen(g.getByTestId, "pickerDialog", { pickerTarget: "home" });
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-1"]')!);
    expect(data().chatAttachedIds.filter((id) => id === "lib-1").length).toBe(1);
  });

  it("D14 canvas 建节点、studio-vid 写 videoId", async () => {
    const g = await openDialog("pickerDialog", { payload: { pickerTarget: "canvas" } });
    const boardId = data().canvas.activeBoardId;
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-1"]')!);
    const board = data().canvas.boards.find((b) => b.id === boardId)!;
    expect(board.nodes!.some((n) => n.assetId === "lib-1")).toBe(true);
    expect(() => g.getByTestId("dialog-pickerDialog")).toThrow();
    await reopen(g.getByTestId, "pickerDialog", { pickerTarget: "studio-vid" });
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-3"]')!);
    expect(data().studio.videoId).toBe("lib-3");
  });

  it("D14 studio-aud / studio-mus 写媒体 id + transcript/prompt", async () => {
    const g = await openDialog("pickerDialog", { payload: { pickerTarget: "studio-aud" } });
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-7"]')!);
    expect(data().studio.audioId).toBe("lib-7");
    expect(data().studio.audioTranscript).toContain("water hitting ground coffee");
    await reopen(g.getByTestId, "pickerDialog", { pickerTarget: "studio-mus" });
    await click(document.querySelector<HTMLElement>('[data-pick-lib-item="lib-8"]')!);
    expect(data().studio.musicId).toBe("lib-8");
    expect(data().studio.musicPrompt).toContain("Felt piano");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D16–D17 · 新建素材", () => {
  it("D16 本地文件选择仅更新状态文字，不出网", async () => {
    const g = await openDialog("assetDialog");
    const file = g.getByTestId("asset-file") as HTMLInputElement;
    Object.defineProperty(file, "files", { value: [{ name: "note.md" }], configurable: true });
    await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(g.getByTestId("asset-file-status").textContent).toContain("note.md");
  });

  it("D17 空标题拒绝；Create 生成 id、tag 回落、新素材置顶", async () => {
    const g = await openDialog("assetDialog");
    await click(g.getByTestId("asset-create"));
    expect(g.getByTestId("workbench-toast").textContent).toBe("Enter an asset title");
    await setInput(g.getByTestId("asset-title-input"), "Fresh Study");
    await click(g.getByTestId("asset-create"));
    const created = data().library[0];
    expect(created.title).toBe("Fresh Study");
    expect(created.id).toMatch(/^lib-/);
    expect(created.tags).toEqual(["Picture"]);
    expect(() => g.getByTestId("dialog-assetDialog")).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D18–D19 · 素材详情", () => {
  it("D18 Inspect 按 payload.assetId 打开对应素材", async () => {
    const g = await openDialog("assetDetailDialog", { payload: { assetId: "lib-2" } });
    expect((g.getByTestId("asset-detail-title") as HTMLInputElement).value).toBe("Pour-Over Morning Ritual");
  });

  it("D19 Save Changes 写回字段", async () => {
    const g = await openDialog("assetDetailDialog", { payload: { assetId: "lib-1" } });
    await setInput(g.getByTestId("asset-detail-title"), "Renamed Asset");
    await click(g.getByTestId("asset-detail-save"));
    expect(data().library.find((a) => a.id === "lib-1")!.title).toBe("Renamed Asset");
    expect(() => g.getByTestId("dialog-assetDetailDialog")).toThrow();
  });

  it("D19 Duplicate 深拷贝置顶；Delete armed 两步且入撤销栈", async () => {
    const g = await openDialog("assetDetailDialog", { payload: { assetId: "lib-1" } });
    await click(g.getByTestId("asset-detail-duplicate"));
    expect(data().library[0].title).toBe("Fujifilm X-T100 Product Study (Copy)");
    expect(data().library[0].id).not.toBe("lib-1");
    await reopen(g.getByTestId, "assetDetailDialog", { assetId: "lib-1" });
    const pastBefore = storeRef!.current.past.length;
    await click(g.getByTestId("asset-detail-delete"));
    expect(g.getByTestId("asset-detail-delete").textContent).toBe("Confirm?");
    expect(data().library.some((a) => a.id === "lib-1")).toBe(true);
    await click(g.getByTestId("asset-detail-delete"));
    expect(data().library.some((a) => a.id === "lib-1")).toBe(false);
    expect(storeRef!.current.past.length).toBe(pastBefore + 1);
  });

  it("D19 Drop on Canvas 建节点 / Open in Studio 写媒体 id", async () => {
    const g = await openDialog("assetDetailDialog", { payload: { assetId: "lib-1" } });
    await click(g.getByTestId("asset-detail-drop-canvas"));
    const board = data().canvas.boards.find((b) => b.id === data().canvas.activeBoardId)!;
    expect(board.nodes!.some((n) => n.assetId === "lib-1")).toBe(true);
    await reopen(g.getByTestId, "assetDetailDialog", { assetId: "lib-3" });
    await click(g.getByTestId("asset-detail-open-studio"));
    expect(data().studio.videoId).toBe("lib-3");
    expect(data().activeNav).toBe("studio");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D21 · 提升工作流", () => {
  it("三层预览 + 整板 promote 入列置顶、跳 Workflows、toast", async () => {
    const g = await openDialog("promoteWorkflowDialog");
    expect(g.getByTestId("promote-rules")).toBeTruthy();
    expect(g.getByTestId("promote-steps")).toBeTruthy();
    expect(g.getByTestId("promote-auto-gate").textContent).toContain("approval");
    const before = data().workflows.length;
    await click(g.getByTestId("promote-submit"));
    expect(data().workflows.length).toBe(before + 1);
    expect(data().activeWorkflowId).toBe(data().workflows[0].id);
    expect(data().activeNav).toBe("workflows");
    expect(g.getByTestId("workbench-toast").textContent).toContain("Promoted");
  });

  it("有选区时多 Promote Selection；空板拒绝并 toast", async () => {
    const patch = (d: ReturnType<typeof createInitialWorkbenchData>) => {
      d.canvas.boards = d.canvas.boards.map((b, i) => (i === 0 ? { ...b, selectedNodeIds: [b.nodes![0].id] } : b));
    };
    const g = await openDialog("promoteWorkflowDialog", { patch });
    expect(g.getByTestId("promote-selection")).toBeTruthy();
    await click(g.getByTestId("promote-selection"));
    expect(data().workflows[0].sourceBoardId).toBe(data().canvas.boards[0].id);
    const g2 = await openDialog("promoteWorkflowDialog", {
      patch: (d) => { d.canvas.boards = d.canvas.boards.map((b) => ({ ...b, nodes: [], selectedNodeIds: [] })); },
    });
    const before = data().workflows.length;
    await click(g2.getByTestId("promote-submit"));
    expect(data().workflows.length).toBe(before);
    expect(g2.getByTestId("workbench-toast").textContent).toBe("Add at least one node before promoting");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D22–D23 · 社区详情", () => {
  it("D23 Remix remixes+1、写 studio、跳 Studio", async () => {
    const g = await openDialog("communityDialog", { payload: { communityId: "com-1" } });
    const before = data().community.find((c) => c.id === "com-1")!.remixes;
    const galleryBefore = data().studio.pictureGallery.length;
    await click(g.getByTestId("community-remix"));
    expect(data().community.find((c) => c.id === "com-1")!.remixes).toBe(before + 1);
    expect(data().activeNav).toBe("studio");
    expect(data().studio.mode).toBe("write");
    // F3 返修：Remix 同步图库（原型 L9381）。
    expect(data().studio.pictureGallery.length).toBe(galleryBefore + 1);
    expect(data().studio.pictureGallery[0].id).toBe("pg-com-1");
    expect(() => g.getByTestId("dialog-communityDialog")).toThrow();
  });

  it("D23 Fork 生成 workflow 入列置顶、跳 Workflows", async () => {
    const g = await openDialog("communityDialog", { payload: { communityId: "com-1" } });
    const before = data().workflows.length;
    await click(g.getByTestId("community-fork"));
    expect(data().workflows.length).toBe(before + 1);
    expect(data().workflows[0].name).toBe(data().community.find((c) => c.id === "com-1")!.title);
    expect(data().activeNav).toBe("workflows");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D24–D25 · 插件配置", () => {
  it("Ping 本地反馈；Save 写回 keyId/modeRule", async () => {
    const g = await openDialog("pluginConfigDialog", { payload: { pluginId: "plg-xhs" } });
    await click(g.getByTestId("plugin-ping"));
    expect(g.getByTestId("plugin-config-ping-result").textContent).toContain("OK");
    await setSelect(g.getByTestId("plugin-config-mode"), "Strict Claim Checks");
    await click(g.getByTestId("plugin-save"));
    expect(data().plugins.find((p) => p.id === "plg-xhs")!.modeRule).toBe("Strict Claim Checks");
  });

  it("D25 Uninstall 一次点击直接置 installed/enabled=false（无二次确认）", async () => {
    const g = await openDialog("pluginConfigDialog", { payload: { pluginId: "plg-xhs" } });
    await click(g.getByTestId("plugin-uninstall"));
    const plugin = data().plugins.find((p) => p.id === "plg-xhs")!;
    expect(plugin.installed).toBe(false);
    expect(plugin.enabled).toBe(false);
    expect(() => g.getByTestId("dialog-pluginConfigDialog")).toThrow();
  });

  it("缺权限时显示 Add a key 引导并跳 Settings", async () => {
    const g = await openDialog("pluginConfigDialog", {
      payload: { pluginId: "plg-xhs" },
      patch: (d) => { d.plugins = d.plugins.map((p) => p.id === "plg-xhs" ? { ...p, keyId: "" } : p); },
    });
    expect(g.getByTestId("plugin-config-permission").textContent).toContain("Add a key with");
    await click(g.getByTestId("plugin-config-goto-keys"));
    expect(data().activeNav).toBe("settings");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D26–D27 · 社媒连接", () => {
  it("D27 普通平台仅保存本地记录（connected 保持 false）", async () => {
    const g = await openDialog("socialAuthDialog", {
      payload: { platformId: "tiktok" },
      patch: (d) => { d.studio.selectedPlatforms = ["instagram", "tiktok"]; },
    });
    await setInput(g.getByTestId("social-handle"), "@novatok");
    await click(g.getByTestId("social-connect"));
    const per = data().personas.find((p) => p.id === data().activePersonaId)!;
    expect(per.accounts!.tiktok.connected).toBe(false);
    expect(per.accounts!.tiktok.handle).toBe("@novatok");
    expect(g.getByTestId("workbench-toast").textContent).toContain("unverified");
  });

  it("D27 BYO 平台 Endpoint 保存为本地记录、不存明文 token、connected 为 false", async () => {
    const g = await openDialog("socialAuthDialog", { payload: { platformId: "telegram" } });
    await setInput(g.getByTestId("social-endpoint"), "local-webhook");
    await setInput(g.getByTestId("social-token"), "demo-token");
    await click(g.getByTestId("social-connect"));
    const acc = data().personas.find((p) => p.id === data().activePersonaId)!.accounts!.telegram as Record<string, unknown>;
    expect(acc.byo).toBe(true);
    expect(acc.connected).toBe(false);
    expect(acc.endpoint).toBe("local-webhook");
    expect(acc.channel).toBeUndefined();
    expect(g.getByTestId("workbench-toast").textContent).toContain("unverified");
  });

  it("D27 BYO Endpoint 空拒绝；Remove note 清除本地记录", async () => {
    const g = await openDialog("socialAuthDialog", { payload: { platformId: "telegram" } });
    await click(g.getByTestId("social-connect"));
    expect(g.getByTestId("workbench-toast").textContent).toContain("Paste the endpoint first");
    await reopen(g.getByTestId, "socialAuthDialog", {
      platformId: "instagram",
      patch: (d: import("../src/components/state/types").WorkbenchData) => {
        const per = d.personas.find((p) => p.id === d.activePersonaId)!;
        per.accounts = { instagram: { connected: false, handle: "@ig_note", followers: "", isDefault: false } };
      },
    });
    // Ensure a local note exists via saving first.
    await setInput(g.getByTestId("social-handle"), "@ig_note");
    await click(g.getByTestId("social-connect"));
    await reopen(g.getByTestId, "socialAuthDialog", { platformId: "instagram" });
    await click(g.getByTestId("social-disconnect"));
    const acc = data().personas.find((p) => p.id === data().activePersonaId)!.accounts!.instagram;
    expect(acc.connected).toBe(false);
    expect(acc.handle).toBe("");
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 D29 · 新建闭环工作流", () => {
  it("Create name 空回落默认名，五步模板入列置顶、设 active", async () => {
    const g = await openDialog("workflowDialog");
    await click(g.getByTestId("workflow-create"));
    const wf = data().workflows[0];
    expect(wf.name).toBe("Custom Creator Loop");
    expect(wf.steps.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(data().activeWorkflowId).toBe(wf.id);
    expect(() => g.getByTestId("dialog-workflowDialog")).toThrow();
  });

  it("Create 使用自定义 name/schedule，平台默认 instagram+x", async () => {
    const g = await openDialog("workflowDialog");
    await setInput(g.getByTestId("workflow-new-name"), "Weekly Essay");
    await setInput(g.getByTestId("workflow-new-schedule"), "Daily 09:00");
    await click(g.getByTestId("workflow-create"));
    const wf = data().workflows[0];
    expect(wf.name).toBe("Weekly Essay");
    expect(wf.schedule).toBe("Daily 09:00");
    expect(wf.platforms).toEqual(["instagram", "x"]);
  });
});

// ---------------------------------------------------------------------------
describe("CV-49 DialogHost payload 与互斥不回归", () => {
  it("同一 dialog 带不同 payload 得到不同上下文", async () => {
    const g = await openDialog("personaDialog", { payload: { editingId: "per-noir" } });
    expect((g.getByTestId("persona-name") as HTMLInputElement).value).toBe(
      data().personas.find((p) => p.id === "per-noir")!.name,
    );
    await reopen(g.getByTestId, "personaDialog", { editingId: "per-maya" });
    expect((g.getByTestId("persona-name") as HTMLInputElement).value).toBe("Maya Creates");
  });

  it("store ui.openDialog 打开的弹窗由 DialogHost 渲染并携带 payload", async () => {
    storeRef = null;
    function Opener() {
      const dispatch = useWorkbenchDispatch();
      return <button type="button" data-testid="store-open" onClick={() => dispatch({ type: "ui/openDialog", id: "pickerDialog", payload: { pickerTarget: "studio-mus" } })}>open</button>;
    }
    const { getByTestId } = render(
      <WorkbenchProvider>
        <StoreProbe />
        <DialogHost><Opener /></DialogHost>
      </WorkbenchProvider>,
    );
    await click(getByTestId("store-open"));
    expect(getByTestId("dialog-pickerDialog")).toBeTruthy();
    const picks = Array.from(document.querySelectorAll<HTMLElement>("[data-pick-lib-item]")).map((el) => el.dataset.pickLibItem!);
    expect(picks.every((id) => data().library.find((a) => a.id === id)?.type === "music")).toBe(true);
  });
});
