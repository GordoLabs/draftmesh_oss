// @vitest-environment jsdom
// Raw-bytes document download (#141): the ?raw=1 path shape, the
// Content-Disposition → filename rules, and the object-URL anchor recipe
// (the same contract doc-export carries, minus the format suffix rewriting).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  docRawPath,
  downloadDocBytes,
  downloadFilename,
} from "../src/workspaces/doc-download";
import type { DaemonRequest } from "../src/connection/connection-store";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("docRawPath", () => {
  it("appends ?raw=1 to the per-segment-encoded doc read path", () => {
    expect(docRawPath("ws1", "reports/q3 plan.docx")).toBe(
      "/v1/workspaces/ws1/docs/reports/q3%20plan.docx?raw=1"
    );
  });
});

describe("downloadFilename", () => {
  it("prefers the RFC 5987 filename*", () => {
    const res = new Response(null, {
      headers: {
        "Content-Disposition": `attachment; filename="fallback.docx"; filename*=UTF-8''r%C3%A9port.docx`,
      },
    });
    expect(downloadFilename(res, "report.docx")).toBe("réport.docx");
  });

  it("falls back to the plain filename, then to the path basename verbatim", () => {
    const plain = new Response(null, {
      headers: { "Content-Disposition": 'attachment; filename="served.docx"' },
    });
    expect(downloadFilename(plain, "report.docx")).toBe("served.docx");

    const bare = new Response(null);
    // No extension rewriting — the raw door serves the file as-is.
    expect(downloadFilename(bare, "reports/q3.docx")).toBe("q3.docx");
  });
});

describe("downloadDocBytes", () => {
  function stubAnchorClick(): { clicks: number; lastDownload: () => string | null } {
    const state = { clicks: 0, name: null as string | null };
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      state.clicks += 1;
      state.name = this.download;
    });
    return { get clicks() { return state.clicks; }, lastDownload: () => state.name } as {
      clicks: number;
      lastDownload: () => string | null;
    };
  }

  it("fetches ?raw=1 through the request closure and clicks an object-URL anchor", async () => {
    const calls: string[] = [];
    const request: DaemonRequest = async (path) => {
      calls.push(path);
      return new Response(new Uint8Array([1, 2, 3]).buffer as ArrayBuffer, {
        status: 200,
        headers: { "Content-Disposition": 'attachment; filename="report.docx"' },
      });
    };
    // jsdom has no createObjectURL.
    const createSpy = vi.fn(() => "blob:fake");
    const revokeSpy = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createSpy, revokeObjectURL: revokeSpy }));
    const anchor = stubAnchorClick();

    const outcome = await downloadDocBytes(request, "ws1", "report.docx");

    expect(outcome).toEqual({ ok: true });
    expect(calls).toEqual(["/v1/workspaces/ws1/docs/report.docx?raw=1"]);
    expect(anchor.clicks).toBe(1);
    expect(anchor.lastDownload()).toBe("report.docx");
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("reports HTTP and transport failures without throwing", async () => {
    const failing: DaemonRequest = async () => new Response(null, { status: 404 });
    expect(await downloadDocBytes(failing, "ws1", "report.docx")).toEqual({
      ok: false,
      message: "Download failed (404).",
    });

    const throwing: DaemonRequest = async () => {
      throw new TypeError("network down");
    };
    expect(await downloadDocBytes(throwing, "ws1", "report.docx")).toEqual({
      ok: false,
      message: "Download failed — couldn't reach DraftMesh.",
    });
  });
});
