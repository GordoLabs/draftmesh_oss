import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleServerError } from "../../apps/daemon/src/http.js";

// Issue #1058: on the hosted service the daemon's console line is container
// stdout, which Alloy ships to Grafana Cloud. It gets the same path redaction
// the durable `error` diagnostic record has had since OBS-003.

afterEach(() => {
  vi.restoreAllMocks();
});

function printed(err: unknown): string {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  consoleServerError("GET /v1/workspaces/{ws}/docs/*", "01HZZZZZZZZZZZZZZZZZZZZZZZ", err);
  return spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
}

describe("consoleServerError (#1058)", () => {
  it("redacts an absolute document path in an error's stack and message", () => {
    const err = new Error("ENOENT: no such file or directory, open '/data/workspaces/acme/hr/layoffs-q4.md'");
    const line = printed(err);
    expect(line).toContain("server error:");
    expect(line).toContain("ENOENT");
    expect(line).toContain("<path>");
    expect(line).not.toContain("layoffs-q4");
  });

  it("redacts the message when an error has no stack", () => {
    const err = new Error("open '/data/workspaces/acme/board/acquisition-of-acme.md'");
    err.stack = undefined;
    expect(printed(err)).not.toContain("acquisition-of-acme");
  });

  it("redacts a thrown string", () => {
    expect(printed("failed reading /data/workspaces/acme/plan.md")).not.toContain("plan.md");
  });

  it("keeps the route label and workspace id, and prints no detail for a null cause", () => {
    const line = printed(null);
    expect(line).toBe("[daemon] GET /v1/workspaces/{ws}/docs/* ws=01HZZZZZZZZZZZZZZZZZZZZZZZ server error");
  });
});
