// ---------------------------------------------------------------------------
// AGENT-010: /v1/connect on the hosted composition.
//
// The catalog is instructions and the host serves it; the config writes that
// once touched the user's own Claude/Cursor/Codex files belonged to the local
// daemon (deleted, #1407 Wave D) and answer 501. Getting that wrong in either
// direction is a real regression:
//   - gate the whole family and a browser-only user is told "this build
//     doesn't offer assistant setup", which is the one surface that would have
//     told them how to connect at all;
//   - open the writes and the host advertises a Connect button backed by a
//     writer that has no filesystem to write to.
//
// Composed rather than deployed, like mcp-cloud-host.test.ts: boots
// composeHost (#1407 Wave C) with the off-device connect service
// compose-cloud-host.ts wires, and needs no Postgres.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeHost } from "../src/host/compose-host.js";
import {
  STUB_CLOUD_CONNECT,
  STUB_CLOUD_ORIGIN as CLOUD_ORIGIN,
  STUB_SESSION_HEADERS,
  composeHostStubOptions,
} from "./compose-host-fixture.js";

interface Started {
  port: number;
  /** Headers every request carries: the host gate's bearer + the session. */
  headers: Record<string, string>;
  close: () => Promise<void>;
}

async function startCloud(): Promise<Started> {
  const handle = await composeHost(
    await composeHostStubOptions({ assistantConnect: STUB_CLOUD_CONNECT })
  );
  return {
    port: handle.port,
    headers: { authorization: `Bearer ${handle.token}`, ...STUB_SESSION_HEADERS },
    close: handle.close,
  };
}

describe("/v1/connect on the hosted composition", () => {
  let cloud: Started;

  beforeAll(async () => {
    cloud = await startCloud();
  });

  afterAll(async () => {
    await cloud.close();
  });

  it("serves the harness catalog on the cloud host — cloud rows, off device", async () => {
    const res = await fetch(`http://127.0.0.1:${cloud.port}/v1/connect/harnesses`, {
      headers: cloud.headers,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      onDevice: boolean;
      cloudMcpUrl: string;
      harnesses: { modes: { mode: string; method: string }[] }[];
    };
    expect(body.onDevice).toBe(false);
    expect(body.cloudMcpUrl).toBe(`${CLOUD_ORIGIN}/mcp`);
    expect(body.harnesses.length).toBeGreaterThan(0);
    for (const harness of body.harnesses) {
      expect(harness.modes.map((m) => m.mode)).toEqual(["cloud"]);
      expect(harness.modes[0]?.method).not.toBe("config_write");
    }
  });

  it("still refuses every WRITE on the cloud host", async () => {
    // The catalog opening up must not have opened the writers with it: these
    // reach for a config file in a home directory this process does not have.
    const post = await fetch(`http://127.0.0.1:${cloud.port}/v1/connect/cursor`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cloud.headers },
      body: JSON.stringify({ mode: "cloud" }),
    });
    expect(post.status).toBe(501);
    expect(await post.json()).toMatchObject({ code: "feature_unavailable", retryable: false });

    const del = await fetch(`http://127.0.0.1:${cloud.port}/v1/connect/cursor`, {
      method: "DELETE",
      headers: cloud.headers,
    });
    expect(del.status).toBe(501);
  });
});
