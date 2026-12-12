// @vitest-environment jsdom
//
// The one constant document header (epic #406, Phase 0+1) — the three
// behaviours that are new rather than moved.
//
//   1. The TITLE is the document's first heading, and it falls back to the
//      basename until the content has actually landed. A header that reads
//      "untitled" or blank for a beat on every open is worse than a filename.
//   2. The COUNT is open threads plus open sign-off asks. Resolved threads are
//      not in it: a document whose comments were all answered should read as
//      the finished thing it is, and the old number never fell.
//   3. The COMMAND REGISTRY publishes the GATED verb set to the shell, and
//      publishes `null` on unmount — a palette still listing a closed
//      document's commands would run them against the one on screen.
//
// Driven directly against <DocumentView> (the same harness as
// document-view-deep-link-guard.test.tsx), because `onRegisterCommands` is a
// seam the shell owns and this is the producing half of it.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import type { DocumentCommandRegistration } from "../src/ui/document-commands";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { Annotation } from "@draftmesh/contracts";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  docReadResponse,
  marker,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

// Every case gets its OWN workspace id: doc-mode-memory is a module-level Map,
// so a shared id would leak the previous case's mode into the next one.
const PATH = "requirements/retention-policy.md";
const CONTENT = "# Retention policy\n\nHow long we keep things.\n";

async function mount(opts: {
  ws: string;
  markers?: Annotation[];
  content?: string;
  capability?: string;
  onRegisterCommands?: (reg: DocumentCommandRegistration | null) => void;
}): Promise<{ open: () => Promise<void>; unmount: () => void }> {
  const inner = mswFetch(
    http.get(`*/v1/workspaces/${opts.ws}/docs/${PATH}`, () =>
      docReadResponse({
        content: opts.content ?? CONTENT,
        markers: opts.markers ?? [],
        versionId: "V1",
        ...(opts.capability !== undefined ? { capability: opts.capability } : {}),
      })
    ),
    http.get("*/v1/info", () => infoResponse())
  );

  const connStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: inner,
  });
  await connStore.connect();
  const connState = connStore.getState();
  if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = connState;

  const docReadStore = createDocReadStore({ request });
  const view = render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
      {...(opts.onRegisterCommands !== undefined
        ? { onRegisterCommands: opts.onRegisterCommands }
        : {})}
    />
  );

  return {
    open: async () => {
      await act(async () => {
        void docReadStore.open(opts.ws, PATH);
      });
    },
    unmount: () => view.unmount(),
  };
}

function identityText(): string {
  return document.querySelector("[data-dm-doc-title]")?.textContent ?? "";
}

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// 1. The title
// ---------------------------------------------------------------------------

describe("the header's title line", () => {
  it("falls back to the basename while the read is still in flight, then becomes the first heading", async () => {
    const h = await mount({ ws: "01WSHDRTITLE00000000000AA" });

    // The header is derived from the SEEDED content — the committed string the
    // editor mounted on — so before the seed lands there is nothing to read a
    // heading out of, and the filename is the honest answer.
    await h.open();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-title]")).not.toBeNull();
    });

    await waitFor(() => {
      expect(identityText()).toContain("Retention policy");
    });
    // The folder trail is above it, as the boards print it, and the filename is
    // no longer the headline.
    expect(identityText()).toContain("requirements");
    expect(identityText()).not.toContain("retention-policy.md");
  });

  it("falls back to the basename for a document with no heading at all", async () => {
    const h = await mount({
      ws: "01WSHDRTITLE00000000000BB",
      content: "Just prose, and not one heading anywhere in it.\n",
    });
    await h.open();

    // The fallback is the whole reason the title line can never be blank: a
    // document with nothing to read a name out of still says what file it is,
    // which is strictly more than "Untitled" tells anyone.
    await waitFor(() => {
      expect(identityText()).toContain("retention-policy.md");
    });
    expect((identityText() ?? "").trim()).not.toBe("");
  });

  it("skips a heading that is only a marker comment and takes the next real one", async () => {
    const h = await mount({
      ws: "01WSHDRTITLE00000000000CC",
      // `listDocHeadings` labels this first heading "Untitled section" (#230),
      // which is right for a section picker and useless as a document name —
      // so the header falls through to the heading that has words in it.
      content: "# <!-- @draftmesh{\"v\":1,\"id\":\"m1\",\"type\":\"comment\"} -->\n\n## Real title\n\nBody.\n",
    });
    await h.open();

    await waitFor(() => {
      expect(identityText()).toContain("Real title");
    });
    expect(identityText()).not.toContain("Untitled section");
  });
});

// ---------------------------------------------------------------------------
// 2. The count
// ---------------------------------------------------------------------------

describe("the header's single count", () => {
  it("counts open threads plus open sign-off asks, and ignores resolved threads", async () => {
    const markers: Annotation[] = [
      marker({ id: "c-open", type: "comment", status: "open", payload: { text: "still open" } }),
      marker({
        id: "c-done",
        type: "comment",
        status: "resolved",
        payload: { text: "answered" },
      }),
      marker({ id: "q-open", type: "question", status: "open", payload: { text: "which one?" } }),
      marker({
        id: "q-done",
        type: "question",
        status: "resolved",
        payload: { text: "settled" },
      }),
      marker({ id: "ask-1", type: "approval_request", status: "open", payload: {} }),
      marker({ id: "ask-2", type: "approval_request", status: "resolved", payload: {} }),
    ];
    const h = await mount({ ws: "01WSHDRCOUNT000000000AAA", markers });
    await h.open();

    // 2 open threads + 1 open ask = 3. The resolved comment, the resolved
    // question and the answered ask are all out: the count says what the
    // document still WANTS, which is the only number a header has room for.
    const toggle = await screen.findByRole("button", { name: "Comments, 3 open" });
    expect((toggle.textContent ?? "").trim()).toContain("3");
  });

  it("reads zero on a document whose threads are all resolved", async () => {
    const markers: Annotation[] = [
      marker({ id: "r1", type: "comment", status: "resolved", payload: { text: "done" } }),
      marker({ id: "r2", type: "question", status: "resolved", payload: { text: "done" } }),
    ];
    const h = await mount({ ws: "01WSHDRCOUNT000000000BBB", markers });
    await h.open();

    // The old count was "every marker the panel lists", so this document read
    // as "2" forever — the number never fell, whatever anyone did about it.
    await screen.findByRole("button", { name: "Comments, 0 open" });
  });
});

// ---------------------------------------------------------------------------
// 2b. The access label — plain text, no pill and no request form
// ---------------------------------------------------------------------------

describe("the header's access label", () => {
  it("says what a comment-capped reader can do as plain text, with where it came from on hover", async () => {
    const h = await mount({ ws: "01WSHDRACCESS00000000AAA", capability: "comment" });
    await h.open();

    const label = await waitFor(() => {
      const el = document.querySelector("[data-dm-mode-static]");
      if (el === null) throw new Error("no access label yet");
      return el as HTMLElement;
    });
    expect(label.tagName).toBe("SPAN");
    expect(label.textContent).toBe("Can comment");
    expect(label.getAttribute("title")).toBe("Access granted by the owner or an admin · Comment");
    // Not a control: no pill to open, no popover, no request-access form.
    expect(document.querySelector("[data-dm-access-pill]")).toBeNull();
    expect(screen.queryByRole("button", { name: /Can comment/ })).toBeNull();
    expect(screen.queryByText(/request/i)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. The command registry
// ---------------------------------------------------------------------------

describe("the command registry", () => {
  it("publishes the gated set for the open document, and null on unmount", async () => {
    const seen: Array<DocumentCommandRegistration | null> = [];
    const ws = "01WSHDRCMDS0000000000AAA";
    const h = await mount({ ws, onRegisterCommands: (reg) => seen.push(reg) });
    await h.open();

    await waitFor(() => {
      expect(seen.filter((r) => r !== null).length).toBeGreaterThan(0);
    });

    const last = [...seen].reverse().find((r) => r !== null) as DocumentCommandRegistration;
    expect(last.ws).toBe(ws);
    expect(last.path).toBe(PATH);
    // The palette's section heading is the same words the header prints.
    expect(last.title).toBe("Retention policy");

    const ids = last.commands.map((c) => c.id);
    // Uncapped read: every mode, the source view, both exports, the inspector.
    expect(ids).toContain("mode-view");
    expect(ids).toContain("mode-suggest");
    expect(ids).toContain("mode-edit");
    expect(ids).toContain("view-source");
    expect(ids).toContain("export-docx");
    expect(ids).toContain("export-pdf");
    expect(ids).toContain("toggle-inspector");
    expect(ids).toContain("copy-link");
    // Sharing and the Agents tab are gone: neither verb is registered. Review
    // stays GATED, not disabled: nobody is owed a review here, so that verb is
    // not offered at all.
    expect(ids).not.toContain("share");
    expect(ids).not.toContain("connect-agent");
    expect(ids).not.toContain("review");
    // No open thread, so there is no handoff to copy.
    expect(ids).not.toContain("copy-handoff");

    // Every id appears once — the palette must not print a verb twice.
    expect(new Set(ids).size).toBe(ids.length);

    // The keys come from the shared table, so the menu row and the palette
    // entry can never print different hints.
    const viewSource = last.commands.find((c) => c.id === "view-source");
    expect(viewSource?.shortcut).toBe("Mod+Shift+M");
    expect(last.commands.find((c) => c.id === "toggle-inspector")?.shortcut).toBe("Mod+\\");

    seen.length = 0;
    act(() => {
      h.unmount();
    });
    // The whole registration is dropped, not diffed away.
    expect(seen).toContain(null);
  });

  it("offers the agent handoff for a document with an open thread, with no agent roster to ask", async () => {
    // The handoff is a clipboard act: an agent reads the comments back through
    // its own door, so the only gate is an open thread to hand off. The view
    // makes no agent request at all — the mount answers none.
    const seen: Array<DocumentCommandRegistration | null> = [];
    const h = await mount({
      ws: "01WSHDRCMDS0000000000CCC",
      markers: [marker({ id: "c-open", type: "comment", status: "open", payload: { text: "why?" } })],
      onRegisterCommands: (reg) => seen.push(reg),
    });
    await h.open();

    await waitFor(() => {
      const last = [...seen].reverse().find((r) => r !== null);
      expect(last?.commands.map((c) => c.id)).toContain("copy-handoff");
    });
  });

  it("a registered command still acts on the CURRENT document state, not the render that produced it", async () => {
    const seen: Array<DocumentCommandRegistration | null> = [];
    const h = await mount({
      ws: "01WSHDRCMDS0000000000BBB",
      onRegisterCommands: (reg) => seen.push(reg),
    });
    await h.open();

    await waitFor(() => {
      expect(seen.filter((r) => r !== null).length).toBeGreaterThan(0);
    });
    const reg = [...seen].reverse().find((r) => r !== null) as DocumentCommandRegistration;
    const toggle = reg.commands.find((c) => c.id === "toggle-inspector");
    expect(toggle).toBeTruthy();

    // Running it opens the comments panel — proof the `run` closure reaches the
    // live component rather than a captured snapshot of the render that first
    // published this set.
    await act(async () => {
      toggle!.run();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Comments, 0 open" }).getAttribute("aria-pressed")
      ).toBe("true");
    });
  });
});
