// The folder watcher: real fs.watch on a temp folder, plus an injected
// failing fs.watch for the polling fallback.
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { watch as fsWatch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isDirtyEvent, watchTree } from "../src/watch.js";
import { createWorkingTreeScanner } from "../src/scan.js";

const dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), "dm-fs-watch-")));
  dirs.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Start watching after the setup writes have settled (FSEvents can deliver events from just before the start). */
async function watching(root: string): Promise<{ count: () => number; reset: () => void; stop: () => void }> {
  let n = 0;
  const stop = createWorkingTreeScanner().watch!(root, () => n++);
  stops.push(stop);
  await sleep(500);
  n = 0;
  return { count: () => n, reset: () => (n = 0), stop };
}

describe("watchTree — real fs.watch", () => {
  it("an edit fires onDirty within 2 s", async () => {
    const root = await tmp();
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/a.md"), "one\n");
    const w = await watching(root);
    await writeFile(join(root, "docs/a.md"), "two\n");
    await vi.waitFor(() => expect(w.count()).toBeGreaterThan(0), { timeout: 2000, interval: 25 });
  });

  it("edits under .draftmesh/ (and node_modules/) do not fire", async () => {
    const root = await tmp();
    await mkdir(join(root, ".draftmesh/versions"), { recursive: true });
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, ".draftmesh/versions/log.jsonl"), "");
    const w = await watching(root);
    await writeFile(join(root, ".draftmesh/versions/log.jsonl"), "{}\n");
    await writeFile(join(root, ".draftmesh/versions/pending.json"), "{}");
    await writeFile(join(root, "node_modules/pkg/readme.md"), "vendored\n");
    await sleep(800);
    expect(w.count()).toBe(0);
  });

  it("stop() stops, and is idempotent", async () => {
    const root = await tmp();
    await writeFile(join(root, "a.md"), "one\n");
    const w = await watching(root);
    w.stop();
    w.stop();
    await writeFile(join(root, "a.md"), "two\n");
    await writeFile(join(root, "b.md"), "new\n");
    await sleep(800);
    expect(w.count()).toBe(0);
  });
});

describe("watchTree — polling fallback", () => {
  it("recursive watch unsupported (throws at start) → logs once and polls", async () => {
    const warn = vi.fn();
    let n = 0;
    const failing = (() => {
      throw Object.assign(new Error("recursive watch unavailable"), { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" });
    }) as unknown as typeof fsWatch;
    const stop = watchTree("/nowhere", () => n++, { watchImpl: failing, pollMs: 30, warn });
    stops.push(stop);
    await vi.waitFor(() => expect(n).toBeGreaterThanOrEqual(3), { timeout: 2000, interval: 10 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
    stop();
    const at = n;
    await sleep(120);
    expect(n).toBe(at);
  });

  it("a watcher error later (e.g. ENOSPC) closes the watcher, logs once, and polls", async () => {
    const warn = vi.fn();
    let n = 0;
    const fake = Object.assign(new EventEmitter(), { close: vi.fn() });
    const cap: { listener?: (e: string, f: string | null) => void } = {};
    const impl = ((_root: string, _opts: unknown, cb: (e: string, f: string | null) => void) => {
      cap.listener = cb;
      return fake;
    }) as unknown as typeof fsWatch;
    const stop = watchTree("/somewhere", () => n++, { watchImpl: impl, pollMs: 30, warn });
    stops.push(stop);
    cap.listener!("change", "a.md");
    expect(n).toBe(1);
    cap.listener!("change", ".draftmesh/versions/log.jsonl");
    expect(n).toBe(1);
    fake.emit("error", Object.assign(new Error("no space"), { code: "ENOSPC" }));
    fake.emit("error", Object.assign(new Error("no space"), { code: "ENOSPC" }));
    expect(fake.close).toHaveBeenCalled();
    await vi.waitFor(() => expect(n).toBeGreaterThanOrEqual(4), { timeout: 2000, interval: 10 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("ENOSPC");
    stop();
    const at = n;
    await sleep(120);
    expect(n).toBe(at);
  });
});

describe("isDirtyEvent", () => {
  it("dot segments and node_modules are ignored; a missing filename is dirty", () => {
    expect(isDirtyEvent(null)).toBe(true);
    expect(isDirtyEvent(undefined)).toBe(true);
    expect(isDirtyEvent("")).toBe(true);
    expect(isDirtyEvent("docs/a.md")).toBe(true);
    expect(isDirtyEvent(Buffer.from("docs/a.md"))).toBe(true);
    expect(isDirtyEvent(".draftmesh/versions/log.jsonl")).toBe(false);
    expect(isDirtyEvent("docs/.dm-tmp-abc")).toBe(false);
    expect(isDirtyEvent(".a.md.swp")).toBe(false);
    expect(isDirtyEvent("docs\\.git\\HEAD")).toBe(false);
    expect(isDirtyEvent("node_modules/x/readme.md")).toBe(false);
  });
});
