// ---------------------------------------------------------------------------
// GET /v1/workspaces/{ws}/mentionables — route wiring (issue #163, spec D2).
//
// This server keeps no hosted roster, so the route answers 501
// feature_unavailable on every verb, BEFORE method discrimination: the verb
// must not be an oracle for whether a deployment has the surface at all.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

describe("the surface is unavailable", () => {
  let host: HostedTestHost;
  let call: HostedClient;

  beforeEach(async () => {
    host = await startHostedTestHost();
    call = host.client;
  });

  afterEach(async () => {
    await host.close();
  });

  it("answers 501 feature_unavailable, on GET and before method discrimination", async () => {
    for (const method of ["GET", "POST", "PATCH", "DELETE"] as const) {
      const res = await call(method, "/v1/workspaces/01WS0000000000000000000001/mentionables");
      expect(res.status, method).toBe(501);
      expect(((await res.json()) as { code: string }).code).toBe("feature_unavailable");
    }
  });

  it("is still behind the loopback host token", async () => {
    const res = await call(
      "GET",
      "/v1/workspaces/01WS0000000000000000000001/mentionables",
      undefined,
      { token: null }
    );
    expect(res.status).toBe(401);
  });
});
