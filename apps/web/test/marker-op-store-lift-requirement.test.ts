// @vitest-environment node
//
// Phase 4: "Remove requirement" is ONE PATCH carrying `requires: null` — the
// engine reads an absent key as "keep", so the null must be on the wire.

import { describe, expect, it, vi } from "vitest";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { marker, markerPatchResponse } from "./helpers";

describe("submit liftRequirement", () => {
  it("PATCHes {baseVersionId, requires: null} to the marker and succeeds", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) =>
      markerPatchResponse(marker({ id: "q-1" }), "V2")
    );
    const store = createMarkerOpStore({ request });
    await store.submit("ws-1", "plan.md", { kind: "liftRequirement", markerId: "q-1" }, "V0");
    expect(store.getState().status).toBe("succeeded");
    const [url, init] = request.mock.calls[0]!;
    expect(url).toContain("/markers/q-1");
    expect((init as { method: string }).method).toBe("PATCH");
    const body = JSON.parse((init as { body: string }).body) as Record<string, unknown>;
    expect(body).toEqual({ baseVersionId: "V0", requires: null });
  });
});
