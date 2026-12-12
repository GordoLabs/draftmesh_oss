// DEPLOY-012 — /v1/events heartbeat: periodic WS ping frames keep proxies
// (Cloudflare ~100s idle cutoff, reverse-proxy upstream timeouts) from
// reaping quiet connections.
import { Duplex } from "node:stream";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createEventHub,
  encodePingFrame,
  HEARTBEAT_INTERVAL_MS,
} from "../src/host/events.js";

function makeSocket(): { duplex: Duplex; written: Buffer[] } {
  const written: Buffer[] = [];
  const duplex = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      written.push(chunk as Buffer);
      cb();
    },
  });
  return { duplex, written };
}

describe("event hub heartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("encodePingFrame emits FIN + opcode 0x9 with empty payload", () => {
    expect([...encodePingFrame()]).toEqual([0x89, 0x00]);
  });

  it("sends a ping frame to every client each interval", () => {
    const hub = createEventHub();
    const a = makeSocket();
    const b = makeSocket();
    hub.addClient(a.duplex);
    hub.addClient(b.duplex);

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(a.written).toHaveLength(1);
    expect(b.written).toHaveLength(1);
    expect([...a.written[0]!]).toEqual([0x89, 0x00]);

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2);
    expect(a.written).toHaveLength(3);

    hub.close();
  });

  it("stops pinging after close()", () => {
    const hub = createEventHub();
    const a = makeSocket();
    hub.addClient(a.duplex);
    hub.close();
    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 3);
    expect(a.written).toHaveLength(0);
  });

  it("a throwing socket is dropped without stopping the heartbeat for others", () => {
    const hub = createEventHub();
    const bad = makeSocket();
    const good = makeSocket();
    bad.duplex.write = () => {
      throw new Error("boom");
    };
    hub.addClient(bad.duplex);
    hub.addClient(good.duplex);

    vi.advanceTimersByTime(HEARTBEAT_INTERVAL_MS);
    expect(hub.clientCount()).toBe(1);
    expect(good.written).toHaveLength(1);

    hub.close();
  });
});
