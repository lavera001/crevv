// Minimal react-dom render helpers for jsdom: render, cleanup, and a way to
// await useEffect-driven async state updates.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const roots: Root[] = [];
const containers: HTMLElement[] = [];

export function render(node: React.ReactNode): { getByTestId: (id: string) => HTMLElement } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(node);
  });
  return {
    getByTestId(id: string): HTMLElement {
      const el = container.querySelector(`[data-testid="${id}"]`);
      if (!el) throw new Error(`no element with data-testid="${id}"`);
      return el as HTMLElement;
    },
  };
}

/// Drain the microtask queue so async effects resolve, inside act().
export async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

/// Dispatch a click and flush the resulting state update, inside act().
export async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

export function cleanup(): void {
  for (const root of roots) root.unmount();
  for (const container of containers) container.remove();
  roots.length = 0;
  containers.length = 0;
}
