import type { DocSaveStore, SaveTrigger } from "../workspaces/doc-save-store";

export interface SaveScheduler {
  onEdit(buffer: string): void;
  flush(trigger?: SaveTrigger): void;
  dispose(): void;
}

/** W6 auto-save: debounce with a max-wait ceiling; flush on lifecycle edges. */
export function createSaveScheduler(opts: {
  store: DocSaveStore;
  ws: string;
  path: string;
  baseVersionId: () => string;
  debounceMs?: number;
  maxWaitMs?: number;
}): SaveScheduler {
  const debounceMs = opts.debounceMs ?? 800;
  const maxWaitMs = opts.maxWaitMs ?? 5000;
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimers(): void {
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    timer = null;
    maxTimer = null;
  }
  function fire(trigger: SaveTrigger): void {
    if (pending === null) return;
    const buffer = pending;
    pending = null;
    clearTimers();
    void opts.store.save(opts.ws, opts.path, buffer, opts.baseVersionId(), trigger);
  }
  return {
    onEdit(buffer: string): void {
      pending = buffer;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fire("auto"), debounceMs);
      if (!maxTimer) maxTimer = setTimeout(() => fire("auto"), maxWaitMs);
    },
    flush(trigger: SaveTrigger = "manual"): void {
      fire(trigger);
    },
    dispose(): void {
      clearTimers();
      pending = null;
    },
  };
}
