// @vitest-environment jsdom
//
// Issue #1589 (defect A), end to end through DocumentView: in Edit, an Enter
// at a paragraph's soft wrap is saved (v5); the host's own
// `workspace.file.changed` for that save refreshes the read store (simulated
// here by the `silentRefresh` that event's scheduler calls); then Backspace
// rejoins and saves (v6). When the refreshed bytes differ from the editor's
// anywhere in the document (here another writer's edit to a later paragraph),
// DocumentView's external-change adopt (AT-35) re-projects ProseMirror through
// `handle.adopt`. That fresh parse dropped the split's recorded soft wrap, so
// v6 read `*type*;hourly-by-design`. When the refreshed bytes are exactly the
// saved ones nothing re-projects, which is why the slip looked intermittent.

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { http } from "msw";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { createConnectionStore } from "../src/connection/connection-store";
import { TOKEN, stubProvider, infoResponse, docReadResponse, docSaveResponse } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { getPmEditor } from "./pm-test-utils";
import { DocumentView } from "../src/ui/document-view";
import { rememberMode } from "../src/ui/doc-mode-memory";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(() => cleanup());

const PATH = "docs/architecture.md";
const SOURCE = "# Architecture\n\nRetries are per connector *type*;\nhourly-by-design jobs back off.\n\nTail.\n";
const SPLIT = "# Architecture\n\nRetries are per connector *type*;\n\nhourly-by-design jobs back off.\n\nTail.\n";

/** The first doc position of `needle` in the PM text. */
function posOf(e: Editor, needle: string): number {
  let found = -1;
  e.state.doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (!node.isText) return true;
    const at = node.text!.indexOf(needle);
    if (at >= 0) found = pos + at;
    return found < 0;
  });
  if (found < 0) throw new Error(`no ${JSON.stringify(needle)} in the doc`);
  return found;
}

function press(e: Editor, pos: number, name: "Enter" | "Backspace"): void {
  act(() => {
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    expect(e.view.someProp("handleKeyDown", (handler) => handler(e.view, event))).toBe(true);
  });
}

/**
 * Mount DocumentView in Edit on SOURCE. The host stores each PUT; the next
 * read answers it with `elsewhere` applied (another writer's commit landing
 * between this save and the refresh), or verbatim.
 */
async function mountEditing(ws: string, elsewhere: (saved: string) => string) {
  let current = SOURCE;
  let version = 0;
  const puts: string[] = [];
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${ws}/docs/docs/architecture.md`, () =>
      docReadResponse({ content: current, markers: [], versionId: `V${version}` })
    ),
    http.put(`*/v1/workspaces/${ws}/docs/docs/architecture.md`, async ({ request }) => {
      const body = (await request.json()) as { content: string };
      puts.push(body.content);
      current = elsewhere(body.content);
      version += 1;
      return docSaveResponse(`V${version}`);
    }),
    http.get("*/v1/info", () => infoResponse())
  );
  const connStore = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connStore.connect();
  const conn = connStore.getState();
  if (conn.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = conn;
  rememberMode(ws, PATH, "edit");
  const docReadStore = createDocReadStore({ request });
  render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
    />
  );
  await act(async () => {
    void docReadStore.open(ws, PATH);
  });
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
  const save = async (count: number) => {
    fireEvent.blur(document.querySelector('[data-testid="pm-host"]')!);
    await waitFor(() => expect(puts.length).toBe(count));
  };
  const refresh = async () => {
    await act(async () => {
      await docReadStore.silentRefresh(ws, PATH);
    });
  };
  return { puts, save, refresh };
}

describe("issue #1589 — a saved split, a refresh, then the rejoin saves the original soft wrap", () => {
  it("the refresh carries another writer's edit, so the editor re-projects: v6 still has the wrap", async () => {
    const elsewhere = (saved: string) => saved.replace("Tail.", "Tail, edited elsewhere.");
    const { puts, save, refresh } = await mountEditing("01WS1589REPROJECTAAAAAAAAA", elsewhere);
    const e = getPmEditor();
    press(e, posOf(e, "\n"), "Enter");
    await save(1);
    expect(puts[0]).toBe(SPLIT);
    await refresh();
    // The refresh did land: the other writer's paragraph is in the editor.
    expect(e.state.doc.textContent).toContain("Tail, edited elsewhere.");
    press(e, posOf(e, "hourly"), "Backspace");
    await save(2);

    expect(puts[1]).toBe(elsewhere(SOURCE));
  });

  it("control: the refresh returns exactly the saved bytes, nothing re-projects, and v6 has the wrap", async () => {
    const { puts, save, refresh } = await mountEditing("01WS1589SAMEBYTESAAAAAAAAA", (saved) => saved);
    const e = getPmEditor();
    press(e, posOf(e, "\n"), "Enter");
    await save(1);
    await refresh();
    press(e, posOf(e, "hourly"), "Backspace");
    await save(2);

    expect(puts[1]).toBe(SOURCE);
  });
});
