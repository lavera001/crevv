import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { installFileDropGuard, isFileDrag } from "../src/fileDropGuard";
import { LibraryView } from "../src/components/views/library";
import { WorkbenchProvider, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import type { WorkbenchStore } from "../src/components/state/types";

function makeDragEvent(
  type: "dragenter" | "dragover" | "dragleave" | "drop",
  opts: { types?: string[]; files?: File[]; relatedTarget?: EventTarget | null } = {},
) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", {
    value: {
      types: opts.types ?? [],
      files: opts.files ?? [],
    },
  });
  if ("relatedTarget" in opts) {
    Object.defineProperty(ev, "relatedTarget", { value: opts.relatedTarget });
  }
  return ev;
}

function fakeFile(name: string, type: string, size = 128): File {
  return new File([new Uint8Array(size)], name, { type });
}

class MockFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  readAsDataURL(file: File) {
    this.result = `data:${file.type || "image/png"};base64,iVBORw0KGgo=`;
    this.onload?.();
  }
  readAsText() {
    this.result = "Sample imported text";
    this.onload?.();
  }
}

describe("global file drop guard", () => {
  let uninstall: (() => void) | null = null;

  afterEach(() => {
    uninstall?.();
    uninstall = null;
  });

  it("identifies file drags accurately", () => {
    expect(isFileDrag({ dataTransfer: { types: ["Files"] } })).toBe(true);
    expect(isFileDrag({ dataTransfer: { types: ["text/plain", "Files"] } })).toBe(true);
    expect(isFileDrag({ dataTransfer: { types: ["text/plain"] } })).toBe(false);
    expect(isFileDrag({ dataTransfer: null })).toBe(false);
  });

  it("prevents default on file dragover and drop", () => {
    uninstall = installFileDropGuard(window);

    const dragOver = makeDragEvent("dragover", { types: ["Files"] });
    window.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(true);

    const drop = makeDragEvent("drop", { types: ["Files"], files: [fakeFile("a.png", "image/png")] });
    window.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
  });

  it("does not intercept non-file internal drags", () => {
    uninstall = installFileDropGuard(window);

    const dragOver = makeDragEvent("dragover", { types: ["text/plain"] });
    window.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(false);

    const drop = makeDragEvent("drop", { types: ["text/plain"] });
    window.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(false);
  });
});

describe("Library full-window file drop and image import", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latestStore: WorkbenchStore | null = null;
  let uninstallGuard: (() => void) | null = null;
  const originalFileReader = globalThis.FileReader;

  function Observer() {
    latestStore = useWorkbenchStore();
    return null;
  }

  function mount(showLibrary: boolean) {
    act(() => {
      root.render(
        <WorkbenchProvider initialData={createInitialWorkbenchData()}>
          <Observer />
          {showLibrary ? <LibraryView /> : <div data-testid="page-home">Home</div>}
        </WorkbenchProvider>,
      );
    });
  }

  beforeEach(() => {
    latestStore = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    uninstallGuard = installFileDropGuard(window);
    (globalThis as unknown as { FileReader: unknown }).FileReader = MockFileReader;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    uninstallGuard?.();
    uninstallGuard = null;
    (globalThis as unknown as { FileReader: unknown }).FileReader = originalFileReader;
    vi.restoreAllMocks();
  });

  it("shows English drop prompt when dragging files over Library and hides it on leave/drop", () => {
    mount(true);

    expect(container.querySelector('[data-testid="library-drop-overlay"]')).toBeNull();

    act(() => {
      window.dispatchEvent(makeDragEvent("dragenter", { types: ["Files"] }));
    });
    const overlay = container.querySelector('[data-testid="library-drop-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.textContent).toContain("Drop files to import into Library");

    act(() => {
      window.dispatchEvent(makeDragEvent("dragleave", { types: ["Files"], relatedTarget: null }));
    });
    expect(container.querySelector('[data-testid="library-drop-overlay"]')).toBeNull();

    act(() => {
      window.dispatchEvent(makeDragEvent("dragenter", { types: ["Files"] }));
    });
    expect(container.querySelector('[data-testid="library-drop-overlay"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(makeDragEvent("drop", { types: ["Files"], files: [] }));
    });
    expect(container.querySelector('[data-testid="library-drop-overlay"]')).toBeNull();
  });

  it("imports an image dropped anywhere in the window on Library with data URL imageSrc", () => {
    mount(true);
    const beforeCount = latestStore!.data.library.length;
    const imgFile = fakeFile("cover.png", "image/png", 512);

    const drop = makeDragEvent("drop", { types: ["Files"], files: [imgFile] });
    act(() => {
      window.dispatchEvent(drop);
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(latestStore!.data.library.length).toBe(beforeCount + 1);
    const created = latestStore!.data.library.find((a) => a.title === "cover");
    expect(created).toBeDefined();
    expect(created?.type).toBe("picture");
    expect(created?.imageSrc).toMatch(/^data:image\/png;base64,/);
    expect(created?.w).toBeGreaterThan(0);
    expect(created?.h).toBeGreaterThan(0);
  });

  it("does not duplicate import when dropping directly on lib-hint-row", () => {
    mount(true);
    const beforeCount = latestStore!.data.library.length;
    const row = container.querySelector('[data-testid="lib-hint-row"]')!;
    const imgFile = fakeFile("banner.jpg", "image/jpeg", 256);

    const drop = makeDragEvent("drop", { types: ["Files"], files: [imgFile] });
    act(() => {
      row.dispatchEvent(drop);
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(latestStore!.data.library.length).toBe(beforeCount + 1);
    const created = latestStore!.data.library.filter((a) => a.title === "banner");
    expect(created.length).toBe(1);
    expect(created[0].imageSrc).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("prevents navigation without importing when not on Library page", () => {
    mount(false);
    const beforeCount = latestStore!.data.library.length;
    const imgFile = fakeFile("outside.png", "image/png", 128);

    const drop = makeDragEvent("drop", { types: ["Files"], files: [imgFile] });
    act(() => {
      window.dispatchEvent(drop);
    });

    expect(drop.defaultPrevented).toBe(true);
    expect(latestStore!.data.library.length).toBe(beforeCount);
    expect(latestStore!.data.library.find((a) => a.title === "outside")).toBeUndefined();
  });

  it("preserves imported imageSrc across serialize and hydrate round-trip", () => {
    mount(true);
    const imgFile = fakeFile("persisted.png", "image/png", 256);

    act(() => {
      window.dispatchEvent(makeDragEvent("drop", { types: ["Files"], files: [imgFile] }));
    });

    const envelope = serializeWorkbench(latestStore!);
    const raw = JSON.parse(JSON.stringify(envelope));
    const hydrated = hydrateWorkbench(raw);

    expect(hydrated).not.toBeNull();
    const restored = hydrated!.data.library.find((a) => a.title === "persisted");
    expect(restored?.imageSrc).toMatch(/^data:image\/png;base64,/);
    expect(restored?.w).toBeGreaterThan(0);
    expect(restored?.h).toBeGreaterThan(0);
  });

  it("also stores imageSrc when importing via the Upload file input", () => {
    mount(true);
    const input = container.querySelector('[data-testid="libLocalFileInput"]') as HTMLInputElement;
    const imgFile = fakeFile("picked.png", "image/png", 256);

    act(() => {
      Object.defineProperty(input, "files", { value: [imgFile], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const created = latestStore!.data.library.find((a) => a.title === "picked");
    expect(created).toBeDefined();
    expect(created?.imageSrc).toMatch(/^data:image\/png;base64,/);
  });
});
