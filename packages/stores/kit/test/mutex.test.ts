import { describe, expect, it } from "vitest";
import { isWorkspaceLockBusy } from "@draftmesh/engine/version/backend";
import { StoreBusyError, StoreOpenError } from "../src/adapter.js";
import { createKeyedMutex, processWriteMutex } from "../src/mutex.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const settle = () => sleep(0);

describe("createKeyedMutex", () => {
  it("runs the same key FIFO even when later fns would finish first", async () => {
    const m = createKeyedMutex();
    const order: string[] = [];
    const starts: string[] = [];
    const mk = (id: string, ms: number) => () => {
      starts.push(id);
      return sleep(ms).then(() => {
        order.push(id);
        return id;
      });
    };
    const results = await Promise.all([m.run("k", mk("a", 30)), m.run("k", mk("b", 15)), m.run("k", mk("c", 1))]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(order).toEqual(["a", "b", "c"]);
    expect(starts).toEqual(["a", "b", "c"]);
  });

  it("does not serialise different keys", async () => {
    const m = createKeyedMutex();
    const done: string[] = [];
    let releaseA!: () => void;
    const a = m.run("A", () => new Promise<void>((r) => (releaseA = r)).then(() => done.push("A")));
    await m.run("B", async () => {
      done.push("B");
    });
    expect(done).toEqual(["B"]);
    releaseA();
    await a;
    expect(done).toEqual(["B", "A"]);
  });

  it("propagates a rejection and still runs the next waiter", async () => {
    const m = createKeyedMutex();
    const p1 = m.run("k", async () => {
      throw new Error("boom");
    });
    const p2 = m.run("k", async () => "next");
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).resolves.toBe("next");
  });

  it("treats a synchronous throw as a rejection", async () => {
    const m = createKeyedMutex();
    const p1 = m.run("k", (() => {
      throw new Error("sync");
    }) as () => Promise<never>);
    const p2 = m.run("k", async () => 2);
    await expect(p1).rejects.toThrow("sync");
    await expect(p2).resolves.toBe(2);
  });

  it("holds the key while a run is pending and frees every key after settling", async () => {
    const m = createKeyedMutex();
    let release!: () => void;
    const held = m.run("x", () => new Promise<void>((r) => (release = r)));
    const bad = m.run("y", async () => {
      throw new Error("no");
    });
    const queued = m.run("x", async () => 1);
    expect(m.size()).toBe(2);
    await expect(bad).rejects.toThrow("no");
    release();
    await held;
    await queued;
    await settle();
    expect(m.size()).toBe(0);
  });

  it("exports one process-wide instance", async () => {
    expect(await processWriteMutex.run("p", async () => 7)).toBe(7);
    await settle();
    expect(processWriteMutex.size()).toBe(0);
  });
});

describe("store errors", () => {
  it("StoreOpenError carries the store_unavailable code and its reason", () => {
    const e = new StoreOpenError("cannot reach", "unreachable");
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe("store_unavailable");
    expect(e.reason).toBe("unreachable");
    expect(e.name).toBe("StoreOpenError");
    expect(e.message).toBe("cannot reach");
  });

  it("StoreBusyError is recognised as a workspace lock busy error", () => {
    const e = new StoreBusyError();
    expect(e.code).toBe("workspace_lock_busy");
    expect(e.name).toBe("StoreBusyError");
    expect(isWorkspaceLockBusy(e)).toBe(true);
    expect(isWorkspaceLockBusy(new StoreOpenError("x", "unsupported"))).toBe(false);
  });
});
