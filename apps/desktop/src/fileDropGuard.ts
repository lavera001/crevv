/**
 * Global window-level guard that prevents the WebView from navigating away
 * when a user drops a local file outside an explicit drop zone.
 *
 * Non-file drags (e.g. Calendar event drags using `text/plain`) are left
 * untouched so existing in-app drag-and-drop interactions keep working.
 */

export type DragEventLike = {
  dataTransfer?: {
    types?: ArrayLike<string> | null;
    files?: ArrayLike<unknown> | null;
  } | null;
  preventDefault: () => void;
};

/** Returns true when a drag event carries local files. */
export function isFileDrag(event: Pick<DragEventLike, "dataTransfer">): boolean {
  const types = event.dataTransfer?.types;
  if (types) {
    for (let i = 0; i < types.length; i += 1) {
      if (types[i] === "Files") return true;
    }
  }
  return false;
}

/**
 * Installs bubble-phase `dragover` and `drop` listeners on `target` (defaults
 * to `window`) that call `preventDefault()` whenever files are dragged.
 * Returns a cleanup function that removes the listeners.
 */
export function installFileDropGuard(
  target: Pick<Window, "addEventListener" | "removeEventListener"> | null =
    typeof window !== "undefined" ? window : null,
): () => void {
  if (!target) return () => {};

  const handleDrag = (event: Event) => {
    const dragEvent = event as unknown as DragEventLike;
    if (isFileDrag(dragEvent)) {
      dragEvent.preventDefault();
    }
  };

  target.addEventListener("dragover", handleDrag);
  target.addEventListener("drop", handleDrag);
  return () => {
    target.removeEventListener("dragover", handleDrag);
    target.removeEventListener("drop", handleDrag);
  };
}
