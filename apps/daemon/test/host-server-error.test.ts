import * as http from "node:http";
import { describe, it, expect, afterEach, vi } from "vitest";
import { startDaemonHost } from "../src/host/host.js";

const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.();
});

function stubInner(): http.RequestListener {
  return (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  };
}

async function startHost(): Promise<{ server: http.Server }> {
  const host = await startDaemonHost({
    inner: stubInner(),
    token: "test-token",
  });
  open.push(host.close);
  return { server: host.server };
}

describe("daemon server error handling", () => {
  it("keeps an 'error' listener attached once listening", async () => {
    const { server } = await startHost();

    // With none attached, Node turns a post-listen server error (an accept()
    // failure under fd exhaustion) into an uncaughtException that kills the
    // daemon — and every client's only discovery target with it.
    expect(server.listenerCount("error")).toBeGreaterThan(0);
  });

  it("logs an accept-time error instead of letting it become uncaught", async () => {
    const { server } = await startHost();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const err: NodeJS.ErrnoException = new Error("accept EMFILE");
    err.code = "EMFILE";
    // Emitting 'error' with no listener is what throws; this must not.
    expect(() => server.emit("error", err)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EMFILE"));

    warn.mockRestore();
  });
});
