/**
 * Route templating for diagnostics (OBS-001).
 *
 * The scrubber is the ONE thing standing between a request path and a log the
 * story forbids from holding content, so its truncation rules get direct
 * tests rather than being asserted only through a daemon integration.
 */
import { describe, it, expect } from "vitest";
import {
  redactPaths,
  scrubRouteTemplate,
  workspaceIdFromPath,
} from "@draftmesh/contracts";

const WS = "01J8ZQKX9YB3H4M5N6P7R8T9VW";

describe("scrubRouteTemplate", () => {
  it("templates a ULID workspace segment", () => {
    expect(scrubRouteTemplate(`/v1/workspaces/${WS}/search`)).toBe("/v1/workspaces/{ws}/search");
  });

  it("leaves a workspace-free route alone", () => {
    expect(scrubRouteTemplate("/v1/workspaces")).toBe("/v1/workspaces");
    expect(scrubRouteTemplate("/v1/cloud/session")).toBe("/v1/cloud/session");
  });

  it("truncates everything after a docs segment to a single star", () => {
    expect(scrubRouteTemplate(`/v1/workspaces/${WS}/docs/notes/quarterly plan.md`)).toBe(
      "/v1/workspaces/{ws}/docs/*"
    );
  });

  it("keeps the bare docs collection route", () => {
    expect(scrubRouteTemplate(`/v1/workspaces/${WS}/docs`)).toBe("/v1/workspaces/{ws}/docs");
  });

  it("truncates chat-imports and doc-frame the same way", () => {
    expect(scrubRouteTemplate(`/v1/workspaces/${WS}/chat-imports/conv-42`)).toBe(
      "/v1/workspaces/{ws}/chat-imports/*"
    );
    // doc-frame is TOP-LEVEL, not under /v1 — its token must be scrubbed there too.
    expect(scrubRouteTemplate("/doc-frame/s3cr3t-frame-token")).toBe("/doc-frame/*");
  });

  it("templates the guest token without swallowing the resource segment", () => {
    expect(scrubRouteTemplate("/guest/api/s3cr3t-guest-token/doc")).toBe("/guest/api/{token}/doc");
    expect(scrubRouteTemplate("/guest/api/s3cr3t-guest-token/comment")).toBe(
      "/guest/api/{token}/comment"
    );
  });

  it("drops a query string rather than templating it", () => {
    const template = scrubRouteTemplate(`/v1/workspaces/${WS}/markers?q=merger%20terms`);
    expect(template).toBe("/v1/workspaces/{ws}/markers");
    expect(template).not.toContain("merger");
  });

  it("never lets a document path survive, whatever follows docs", () => {
    for (const path of [
      `/v1/workspaces/${WS}/docs/a/b/c/d/secret.md`,
      `/v1/workspaces/${WS}/docs/secret.md/history`,
      `/v1/workspaces/${WS}/docs/secret.md/markers/01ABC`,
    ]) {
      expect(scrubRouteTemplate(path)).toBe("/v1/workspaces/{ws}/docs/*");
    }
  });
});

describe("workspaceIdFromPath", () => {
  it("reads the workspace segment positionally", () => {
    expect(workspaceIdFromPath(`/v1/workspaces/${WS}/docs/a.md`)).toBe(WS);
  });

  it("is null when the route names no workspace", () => {
    expect(workspaceIdFromPath("/v1/workspaces")).toBeNull();
    expect(workspaceIdFromPath("/v1/cloud/session")).toBeNull();
  });

  it("does not mistake another resource's ULID for a workspace", () => {
    // Agent, grant and conflict ids are ULIDs too; filing one under `ws`
    // would make the field a liar.
    expect(workspaceIdFromPath(`/v1/agents/${WS}`)).toBeNull();
    expect(workspaceIdFromPath(`/v1/conflicts/${WS}/resolve`)).toBeNull();
  });

  it("is null for a workspace segment that is not ULID-shaped", () => {
    expect(workspaceIdFromPath("/v1/workspaces/not-a-ulid/docs")).toBeNull();
  });
});

/**
 * Write-time path redaction (OBS-003).
 *
 * An error record's `message` and `stack` are the one place a DOCUMENT NAME can
 * reach the diagnostic log — `ENOENT … open '/…/quarterly-plan.md'` names the
 * file the request was about. OBS-003 makes those records readable over HTTP
 * and MCP, so they are scrubbed on the way in.
 */
describe("redactPaths", () => {
  it("replaces an absolute path in an ENOENT message", () => {
    expect(
      redactPaths("ENOENT: no such file or directory, open '/Users/dana/board/quarterly-plan.md'")
    ).toBe("ENOENT: no such file or directory, open '<path>'");
  });

  it("keeps stack frames recognizable — function names and line/column survive", () => {
    const stack = [
      "Error: boom",
      "    at readDoc (/Users/dana/src/draftmesh/apps/daemon/src/docs/read.ts:42:11)",
      "    at async handler (/Users/dana/src/draftmesh/apps/daemon/src/http.ts:1200:5)",
    ].join("\n");

    const redacted = redactPaths(stack);

    expect(redacted).toContain("at readDoc (<path>:42:11)");
    expect(redacted).toContain("at async handler (<path>:1200:5)");
    expect(redacted).toContain("Error: boom");
    expect(redacted).not.toContain("/Users/dana");
  });

  it("leaves text with no absolute path untouched", () => {
    expect(redactPaths("version conflict on save")).toBe("version conflict on save");
    expect(redactPaths("")).toBe("");
  });

  it("does not redact a single leading segment", () => {
    // One segment is not a filesystem location — `/tmp` alone tells a reader
    // nothing about a document.
    expect(redactPaths("wrote to /tmp")).toBe("wrote to /tmp");
  });

  it("redacts every path in a message, not just the first", () => {
    expect(redactPaths("copy /a/b/c.md -> /d/e/f.md")).toBe("copy <path> -> <path>");
  });

  it("KNOWN LIMIT: a path containing a space is redacted only up to the space", () => {
    // Documented in redactPaths' comment: widening the character class to eat
    // spaces would swallow the prose around every path. What survives is a
    // basename fragment, not a location.
    expect(redactPaths("open '/Users/s/ws/quarterly plan.md'")).toBe("open '<path> plan.md'");
  });
});

describe("scrubRouteTemplate — diagnostics profile names (issue #236)", () => {
  it("keeps the bare listing route and truncates a profile name to a star", () => {
    expect(scrubRouteTemplate("/v1/diagnostics/profiles")).toBe("/v1/diagnostics/profiles");
    expect(
      scrubRouteTemplate("/v1/diagnostics/profiles/cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile")
    ).toBe("/v1/diagnostics/profiles/*");
  });
});

