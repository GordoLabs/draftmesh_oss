import { describe, expect, it, vi } from "vitest";
import { bootRequest, primeBootReads } from "../src/connection/boot-reads";
import type { DaemonRequest } from "../src/connection/connection-store";

describe("account boot prefetch", () => {
  it("starts only membership-safe fixed reads, then consumes each once", async () => {
    const pending = new Map<string, (response: Response) => void>();
    const request = vi.fn<DaemonRequest>((path) => new Promise((resolve) => pending.set(path, resolve)));
    primeBootReads(request);
    expect([...pending.keys()]).toEqual(["/v1/workspaces", "/v1/identity"]);
    primeBootReads(request);
    expect(request).toHaveBeenCalledTimes(2);
    const response = bootRequest(request)("/v1/identity");
    pending.get("/v1/identity")!(new Response("identity"));
    expect(await (await response).text()).toBe("identity");
    expect(request).toHaveBeenCalledTimes(2);
    for (const [path, resolve] of pending) if (path !== "/v1/identity") resolve(new Response("{}"));
    const next = bootRequest(request)("/v1/identity");
    expect(request).toHaveBeenCalledTimes(3);
    pending.get("/v1/identity")!(new Response("fresh"));
    expect(await (await next).text()).toBe("fresh");
  });

  it("never shares a response across sessions, mutations, or explicit refresh reads", async () => {
    const request = vi.fn<DaemonRequest>(async () => new Response("ok"));
    const other = vi.fn<DaemonRequest>(async () => new Response("other"));
    primeBootReads(request);
    await bootRequest(request)("/v1/identity", { method: "PUT", body: "{}" });
    await bootRequest(request)("/v1/identity", { cache: "no-store" });
    expect(request).toHaveBeenCalledTimes(4);
    expect(bootRequest(other)).toBe(other);
    expect(await (await bootRequest(request)("/v1/identity")).text()).toBe("ok");
    expect(request).toHaveBeenCalledTimes(5);
  });
});
