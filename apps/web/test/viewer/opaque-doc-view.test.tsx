// @vitest-environment jsdom
//
// The opaque-document viewer shell (#141): chrome renders from metadata alone,
// the fallback carries the exact mandated copy, a registered renderer's output
// fills the preview slot (and a throwing one collapses to the fallback via the
// error boundary), and — INV-3 — no marker/mode/export affordance exists in
// any state.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpaqueDocView, formatByteSize } from "../../src/viewer/opaque-doc-view";
import { createOpaqueDocStore } from "../../src/viewer/opaque-doc-store";
import type { OpaqueRendererComponent } from "../../src/viewer/renderer-registry";
import type { DaemonRequest } from "../../src/connection/connection-store";
import type { DocHistoryState, DocHistoryStore } from "../../src/workspaces/doc-history-store";

afterEach(cleanup);

const ENVELOPE = {
  path: "report.docx",
  encoding: "binary",
  byteSize: 24300,
  versionId: "V1",
  contentHash: "h1",
};
const BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

const META_PATH = "/v1/workspaces/ws1/docs/report.docx";
const RAW_PATH = "/v1/workspaces/ws1/docs/report.docx?raw=1";

function stubRequest(opts?: { capability?: string }): DaemonRequest {
  return async (path) => {
    if (path === META_PATH) {
      return new Response(JSON.stringify(ENVELOPE), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          // #1185: the cloud host's advisory grant-ceiling echo.
          ...(opts?.capability !== undefined ? { "x-dm-capability": opts.capability } : {}),
        },
      });
    }
    if (path === RAW_PATH) {
      return new Response(BYTES.slice().buffer as ArrayBuffer, { status: 200 });
    }
    if (path.includes("/history")) {
      return new Response(JSON.stringify({ items: [], nextCursor: null, hasMore: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new TypeError(`no route for ${path}`);
  };
}

function stubHistoryStore(loaded?: boolean): DocHistoryStore {
  const state: DocHistoryState =
    loaded === true
      ? {
          status: "loaded",
          ws: "ws1",
          path: "report.docx",
          versions: [
            { versionId: "V2", when: "1 hour ago", whatChanged: "Saved version", principal: "Aria" },
            { versionId: "V1", when: "2 hours ago", whatChanged: "Saved version", principal: "Aria" },
          ],
          nextCursor: null,
          searchTruncated: false,
          loadingMore: false,
          loadMoreFailure: null,
        }
      : { status: "idle" };
  return {
    getState: () => state,
    subscribe: () => () => {},
    open: vi.fn(async () => {}),
    loadMore: vi.fn(async () => {}),
    rollback: vi.fn(async () => ({
      result: { kind: "noop" as const },
      token: { gen: -1 },
    })),
    isRollbackCurrent: () => false,
    reset: vi.fn(),
  } as unknown as DocHistoryStore;
}

function renderShell(opts: {
  rendererFor?: Parameters<typeof createOpaqueDocStore>[0]["rendererFor"];
  request?: DaemonRequest;
  historyLoaded?: boolean;
}) {
  const request = opts.request ?? stubRequest();
  const store = createOpaqueDocStore({
    request,
    rendererFor: opts.rendererFor ?? (() => undefined),
  });
  const history = stubHistoryStore(opts.historyLoaded);
  render(
    <OpaqueDocView
      store={store}
      docHistoryStore={history}
      ws="ws1"
      path="report.docx"
      request={request}
      onBack={() => {}}
      canGoBack={false}
    />
  );
  return { store, history };
}

describe("formatByteSize", () => {
  it("renders human-readable sizes", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(24300)).toBe("24.3 KB");
    expect(formatByteSize(1_200_000)).toBe("1.2 MB");
  });
});

describe("OpaqueDocView", () => {
  it("renders the shell chrome from metadata alone: filename, format label, size, Download, History", async () => {
    const { container } = { container: document.body };
    renderShell({});

    await waitFor(() => {
      expect(container.querySelector("[data-dm-opaque-fallback]")).not.toBeNull();
    });

    expect(container.querySelector("[data-dm-opaque-shell]")).not.toBeNull();
    expect(screen.getByText("report.docx")).toBeTruthy();
    expect(screen.getByText(/DOCX/)).toBeTruthy();
    expect(screen.getByText(/24\.3 KB/)).toBeTruthy();
    expect(container.querySelector("[data-dm-opaque-download]")).not.toBeNull();
    expect(screen.getByLabelText("Version history")).toBeTruthy();
  });

  it("no renderer registered → the exact fallback copy, with Download", async () => {
    renderShell({});
    await waitFor(() => {
      expect(screen.getByText("No preview for this file type")).toBeTruthy();
    });
  });

  it("INV-3: no marker/mode/export affordance in any state", async () => {
    renderShell({});
    await waitFor(() => {
      expect(document.body.querySelector("[data-dm-opaque-fallback]")).not.toBeNull();
    });

    // The document-view affordance hooks and copy, none of which may exist.
    expect(document.body.querySelector("[data-dm-mode-indicator]")).toBeNull();
    expect(screen.queryByText("Viewing")).toBeNull();
    expect(screen.queryByText("Suggesting")).toBeNull();
    expect(screen.queryByText("Editing")).toBeNull();
    expect(screen.queryByLabelText(/Comments/)).toBeNull();
    expect(screen.queryByText(/Form reply/)).toBeNull();
    expect(screen.queryByText(/Export/)).toBeNull();
    expect(screen.queryByText(/Approve/)).toBeNull();
    // And no CodeMirror, structurally (INV-1).
    expect(document.body.querySelector(".cm-editor")).toBeNull();
  });

  it("a registered renderer's output fills the preview slot with the fetched bytes", async () => {
    const Fixture: OpaqueRendererComponent = ({ bytes, path, format }) => (
      <div data-testid="fixture-preview">
        {format}:{path}:{bytes.length}
      </div>
    );
    renderShell({ rendererFor: () => async () => ({ default: Fixture }) });

    await waitFor(() => {
      expect(screen.getByTestId("fixture-preview").textContent).toBe("docx:report.docx:4");
    });
    expect(document.body.querySelector("[data-dm-opaque-fallback]")).toBeNull();
  });

  it("a renderer that throws mid-render lands in the fallback, not an error screen", async () => {
    const Throwing: OpaqueRendererComponent = () => {
      throw new Error("parse failure");
    };
    // React logs the boundary catch; keep the test output clean.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderShell({ rendererFor: () => async () => ({ default: Throwing }) });
      await waitFor(() => {
        expect(screen.getByText("No preview for this file type")).toBeTruthy();
      });
      expect(screen.queryByText(/parse failure/)).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("bytes network failure → 'Couldn't load the document.' with Retry and Download", async () => {
    const request: DaemonRequest = async (path) => {
      if (path === META_PATH) {
        return new Response(JSON.stringify(ENVELOPE), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === RAW_PATH) return new Response(null, { status: 500 });
      throw new TypeError(`no route for ${path}`);
    };
    const Fixture: OpaqueRendererComponent = () => <div data-testid="fixture-preview" />;
    renderShell({ request, rendererFor: () => async () => ({ default: Fixture }) });

    await waitFor(() => {
      expect(document.body.querySelector("[data-dm-opaque-load-error]")).not.toBeNull();
    });
    expect(screen.getByText("Couldn't load the document.")).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("expanding History lazily opens the shared history store for this doc", async () => {
    const { history } = renderShell({});
    await waitFor(() => {
      expect(document.body.querySelector("[data-dm-opaque-fallback]")).not.toBeNull();
    });

    fireEvent.click(screen.getByLabelText("Version history"));
    expect(history.open).toHaveBeenCalledWith("ws1", "report.docx");
  });

  // #1185 D6: Restore is an `edit` act (the server refuses `rollback` below
  // it), so the opaque viewer caps it off the doc GET's `x-dm-capability` echo
  // exactly as DocumentView does — and hides it ONLY where that ceiling is
  // known to be below edit.
  describe("Restore follows the read's edit ceiling (#1185)", () => {
    async function openHistoryAndSelectEarlierVersion(capability?: string): Promise<void> {
      renderShell({
        request: stubRequest(capability !== undefined ? { capability } : undefined),
        historyLoaded: true,
      });
      await waitFor(() => {
        expect(document.body.querySelector("[data-dm-opaque-fallback]")).not.toBeNull();
      });
      fireEvent.click(screen.getByLabelText("Version history"));
      const rows = screen.getAllByRole("listitem");
      expect(rows).toHaveLength(2);
      fireEvent.click(rows[1]!.querySelector("button")!);
      await waitFor(() => {
        expect(rows[1]!.querySelector("button")!.getAttribute("aria-current")).toBe("true");
      });
    }

    for (const capability of ["view", "comment", "suggest"]) {
      it(`a ${capability} grantee on a binary file is not offered Restore`, async () => {
        await openHistoryAndSelectEarlierVersion(capability);
        expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
        expect(screen.queryByText("Restore…")).toBeNull();
      });
    }

    it("an edit grantee still restores", async () => {
      await openHistoryAndSelectEarlierVersion("edit");
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
      });
    });

    it("no ceiling header (an owner, or the local daemon) still restores", async () => {
      await openHistoryAndSelectEarlierVersion();
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
      });
    });
  });
});
