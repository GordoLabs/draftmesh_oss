export interface KeyedMutex {
  /** Runs fn after every earlier run() on `key` settled (FIFO). A throwing/rejecting fn releases the key. */
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Keys currently held or waited on (tests: 0 after everything settles — no leak). */
  size(): number;
}

export function createKeyedMutex(): KeyedMutex {
  // key -> tail of the chain: a promise that settles (never rejects) when the last queued run settles.
  const tails = new Map<string, Promise<void>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const result = prev.then(() => fn());
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    size(): number {
      return tails.size;
    },
  };
}

/** The per-process write mutex every single-process store uses by default (key = location identity). */
export const processWriteMutex: KeyedMutex = createKeyedMutex();
