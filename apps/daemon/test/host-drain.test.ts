// Issue #484 — the host's graceful drain.
//
// Every deploy SIGTERMs the cloud host, and close() destroys every socket at
// once, so a save in flight at that moment was cut off mid-request. drain()
// stops accepting connections and lets in-flight requests finish (up to a
// deadline) before close() runs. These cases pin what it must and must not
// wait for: in-flight HTTP requests yes; idle keep-alive sockets and upgraded
// /v1/events sockets never.
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemonHost } from "../src/host/host.js";

const TOKEN = "drain-token";
const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.().catch(() => {});
});

type Host = Awaited<ReturnType<typeof startDaemonHost>>;

/**
 * Boots a host whose inner handler parks every `/v1/slow` request until the
 * test releases it (or forever), and answers everything else at once.
 * `entered` resolves from INSIDE the handler, so a test can start drain() only
 * once the request is really in flight — not merely accepted and unparsed.
 */
async function bootHost(): Promise<{
  host: Host;
  entered: () => Promise<void>;
  release: () => void;
}> {
  let onEnter: () => void = () => {};
  let enteredP = new Promise<void>((r) => (onEnter = r));
  let releaseSlow: () => void = () => {};
  const inner: http.RequestListener = (req, res) => {
    if (req.url === "/v1/slow") {
      onEnter();
      releaseSlow = () => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("slow-done");
      };
      return;
    }
    if (req.url === "/v1/stream") {
      // Opens an event stream (head + one comment) and never ends it — the
      // shape of an MCP client's standing GET, or of a tool-call POST that
      // answers as a stream and is still running.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
      onEnter();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("fast");
  };
  const host = await startDaemonHost({ inner, token: TOKEN });
  open.push(host.close);
  return {
    host,
    entered: () => enteredP.then(() => { enteredP = new Promise<void>((r) => (onEnter = r)); }),
    release: () => releaseSlow(),
  };
}

function get(
  port: number,
  path: string,
  agent: http.Agent | false,
  opts: { method?: string; accept?: string } = {}
): { done: Promise<{ status: number; body: string; socket: net.Socket }>; req: http.ClientRequest } {
  const req = http.request({
    host: "127.0.0.1",
    port,
    path,
    method: opts.method ?? "GET",
    agent,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(opts.accept !== undefined ? { accept: opts.accept } : {}),
    },
  });
  // Captured from the request, not the response: a keep-alive agent takes the
  // socket back (and nulls res.socket) as soon as the response ends.
  let socket: net.Socket | undefined;
  req.on("socket", (s: net.Socket) => (socket = s));
  const done = new Promise<{ status: number; body: string; socket: net.Socket }>((resolve, reject) => {
    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => {
        if (socket === undefined) return reject(new Error("response without a socket"));
        resolve({ status: res.statusCode ?? 0, body, socket });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });
  req.end();
  return { done, req };
}

function socketClosed(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

describe("startDaemonHost drain()", () => {
  it("lets a slow in-flight request finish, then resolves drained — and closes its keep-alive socket", async () => {
    const { host, entered, release } = await bootHost();
    const agent = new http.Agent({ keepAlive: true });
    open.push(async () => agent.destroy());

    const slow = get(host.port, "/v1/slow", agent);
    await entered();

    let drainSettled = false;
    const draining = host.drain(2_000).then((outcome) => {
      drainSettled = true;
      return outcome;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(drainSettled).toBe(false);

    release();
    const res = await slow.done;
    expect(res.status).toBe(200);
    expect(res.body).toBe("slow-done");
    expect(await draining).toEqual({ drained: true, inFlight: 0 });

    // The keep-alive connection that carried it must not stay open to feed in
    // another request.
    await socketClosed(res.socket);
    expect(res.socket.destroyed).toBe(true);
  });

  it("refuses a new connection once drain has started", async () => {
    const { host, entered, release } = await bootHost();
    const slow = get(host.port, "/v1/slow", false);
    await entered();

    const draining = host.drain(2_000);
    await expect(get(host.port, "/v1/fast", false).done).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });

    release();
    await slow.done;
    expect(await draining).toEqual({ drained: true, inFlight: 0 });
  });

  it("gives up at the deadline with the count left, and close() still tears it down", async () => {
    const { host, entered } = await bootHost();
    const stuck = get(host.port, "/v1/slow", false);
    const stuckFailed = stuck.done.then(
      () => "completed",
      () => "failed"
    );
    await entered();

    const started = Date.now();
    const outcome = await host.drain(150);
    const elapsed = Date.now() - started;
    expect(outcome).toEqual({ drained: false, inFlight: 1 });
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(1_000);

    await expect(host.close()).resolves.toBeUndefined();
    expect(await stuckFailed).toBe("failed");
  });

  it("resolves at once with only an idle keep-alive connection open, and closes it", async () => {
    const { host } = await bootHost();
    const agent = new http.Agent({ keepAlive: true });
    open.push(async () => agent.destroy());

    const res = await get(host.port, "/v1/fast", agent).done;
    expect(res.body).toBe("fast");
    expect(res.socket.destroyed).toBe(false);

    const started = Date.now();
    expect(await host.drain(2_000)).toEqual({ drained: true, inFlight: 0 });
    expect(Date.now() - started).toBeLessThan(200);
    await socketClosed(res.socket);
    expect(res.socket.destroyed).toBe(true);
  });

  it("does not wait on an upgraded /v1/events socket; close() destroys it", async () => {
    const { host } = await bootHost();
    const ws = net.connect(host.port, "127.0.0.1");
    open.push(async () => { ws.destroy(); });
    const upgraded = new Promise<string>((resolve, reject) => {
      let buf = "";
      ws.setEncoding("utf8");
      ws.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes("\r\n\r\n")) resolve(buf);
      });
      ws.on("error", reject);
    });
    ws.write(
      [
        "GET /v1/events HTTP/1.1",
        `Host: 127.0.0.1:${host.port}`,
        `Authorization: Bearer ${TOKEN}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(await upgraded).toMatch(/^HTTP\/1\.1 101 /);

    const closed = socketClosed(ws).then(() => "closed" as const);
    const started = Date.now();
    expect(await host.drain(2_000)).toEqual({ drained: true, inFlight: 0 });
    expect(Date.now() - started).toBeLessThan(200);
    // Drain never destroys it. A server-side destroy only reaches the client on
    // a later turn, so give it one before asserting the socket is still open.
    const settle = new Promise<"open">((r) => setTimeout(() => r("open"), 100));
    expect(await Promise.race([closed, settle])).toBe("open");

    await host.close();
    expect(await closed).toBe("closed");
  });

  it("cuts a standing event-stream GET instead of waiting on it", async () => {
    const { host, entered } = await bootHost();
    const stream = get(host.port, "/v1/stream", false, { accept: "text/event-stream" });
    const streamOutcome = stream.done.then(
      () => "ended",
      () => "cut"
    );
    await entered();

    const started = Date.now();
    expect(await host.drain(2_000)).toEqual({ drained: true, inFlight: 0 });
    expect(Date.now() - started).toBeLessThan(500);
    expect(await streamOutcome).toBe("cut");
  });

  it("still waits on a POST that answers as an event stream (a tool call in flight)", async () => {
    const { host, entered } = await bootHost();
    const call = get(host.port, "/v1/stream", false, {
      method: "POST",
      accept: "application/json, text/event-stream",
    });
    const callFailed = call.done.then(
      () => "ended",
      () => "failed"
    );
    await entered();

    expect(await host.drain(150)).toEqual({ drained: false, inFlight: 1 });
    await host.close();
    expect(await callFailed).toBe("failed");
  });

  it("close() after drain() resolves rather than rejecting on a second server.close()", async () => {
    const { host } = await bootHost();
    expect(await host.drain(500)).toEqual({ drained: true, inFlight: 0 });
    await expect(host.close()).resolves.toBeUndefined();
  });
});
