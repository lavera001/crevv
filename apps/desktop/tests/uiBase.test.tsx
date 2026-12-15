// Shared UI base (batch1): three-state exclusivity + skeleton delay + modal
// close paths. Rendered with react-dom/client into jsdom, no extra deps.
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { PageStates, SKELETON_DELAY_MS } from "../src/components/ui/PageStates";
import { Modal } from "../src/components/ui/Modal";

afterEach(() => {
  cleanup();
});

describe("PageStates (§0/§2)", () => {
  it("error wins over loading, empty and populated", () => {
    const { getByTestId } = render(
      <PageStates error="会话加载失败：核心不可达" loading empty>
        populated content
      </PageStates>,
    );
    expect(getByTestId("state-error").textContent).toContain("会话加载失败");
    expect(() => getByTestId("state-skeleton")).toThrow();
    expect(() => getByTestId("state-empty")).toThrow();
    expect(getByTestId("state-error").textContent).not.toContain("populated content");
  });

  it("does not flash a skeleton before 150ms and shows it afterwards", async () => {
    const { getByTestId } = render(<PageStates loading>populated content</PageStates>);
    expect(() => getByTestId("state-skeleton")).toThrow();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, SKELETON_DELAY_MS + 50));
    });
    expect(getByTestId("state-skeleton")).toBeTruthy();
    expect(() => getByTestId("state-empty")).toThrow();
  });

  it("loading outranks empty while waiting", async () => {
    const { getByTestId } = render(
      <PageStates loading empty emptyTitle="暂无数据">
        populated content
      </PageStates>,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, SKELETON_DELAY_MS + 50));
    });
    expect(getByTestId("state-skeleton")).toBeTruthy();
    expect(() => getByTestId("state-empty")).toThrow();
  });

  it("renders empty then populated states mutually exclusively", () => {
    const first = render(<PageStates empty emptyTitle="还没有对话">content</PageStates>);
    expect(first.getByTestId("state-empty").textContent).toContain("还没有对话");
    expect(() => first.getByTestId("state-populated")).toThrow();
    cleanup();
    const second = render(<PageStates>content</PageStates>);
    expect(second.getByTestId("state-populated").textContent).toBe("content");
    expect(() => second.getByTestId("state-empty")).toThrow();
  });

  it("exposes a retry button only when a handler is supplied", async () => {
    let retries = 0;
    const { getByTestId } = render(
      <PageStates error="失败" onRetry={() => { retries += 1; }}>
        content
      </PageStates>,
    );
    await click(getByTestId("state-retry"));
    expect(retries).toBe(1);
  });
});

describe("Modal (§0.5)", () => {
  it("renders the shared head/title/close/body structure and wide class", () => {
    const { getByTestId } = render(
      <Modal id="cmdkDialog" title="Command Palette" wide onClose={() => {}}>
        dialog body
      </Modal>,
    );
    expect(getByTestId("dialog-cmdkDialog").className).toContain("modal-wide");
    expect(getByTestId("modal-title").textContent).toBe("Command Palette");
    expect(getByTestId("modal-head")).toBeTruthy();
    expect(getByTestId("modal-body").textContent).toBe("dialog body");
    expect(getByTestId("modal-close").getAttribute("data-close-dialog")).toBe("");
  });

  it("closes via the × button", async () => {
    let closed = 0;
    const { getByTestId } = render(
      <Modal id="accountDialog" title="Account" onClose={() => { closed += 1; }} />,
    );
    await click(getByTestId("modal-close"));
    expect(closed).toBe(1);
  });

  it("closes via the backdrop", async () => {
    let closed = 0;
    const { getByTestId } = render(
      <Modal id="notifyDialog" title="Notifications" onClose={() => { closed += 1; }} />,
    );
    await click(getByTestId("dialog-notifyDialog"));
    expect(closed).toBe(1);
  });

  it("closes via Escape", async () => {
    let closed = 0;
    render(<Modal id="inviteDialog" title="Invite" onClose={() => { closed += 1; }} />);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(closed).toBe(1);
  });

  it("closes via the native cancel event used by real modal dialogs", async () => {
    let closed = 0;
    const { getByTestId } = render(
      <Modal id="assetDialog" title="New Creative Asset" onClose={() => { closed += 1; }} />,
    );
    await act(async () => {
      getByTestId("dialog-assetDialog").dispatchEvent(
        new Event("cancel", { bubbles: true, cancelable: true }),
      );
    });
    expect(closed).toBe(1);
  });
});
