// Lightweight change signal so views displaying publish history refresh after
// backup import/reset modifies publish/history.json.

type Listener = () => void;

const listeners = new Set<Listener>();

export function notifyPublishHistoryChanged(): void {
  listeners.forEach((fn) => fn());
}

export function subscribePublishHistoryChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
