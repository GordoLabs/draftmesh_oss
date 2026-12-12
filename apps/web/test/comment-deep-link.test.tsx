// @vitest-environment jsdom
//
// Comment deep link: `?openWs=<ws>&doc=<docPath>&marker=<markerId>`.
//
// Two halves, one pipeline, so both live here:
//
//   CONSUME — cold boot with a `marker` param selects the workspace, opens
//     the document, expands the comments panel, and focuses the matching
//     chip's number badge. Structured after boot-deep-link.test.tsx (URL
//     pushed before render) with document-view-fragment-nav.test.tsx's
//     "assert the reveal actually landed" ending. A marker id that no longer
//     resolves degrades to a dismissible notice with the document still open
//     — never an error screen, and never the SECTION notice, whose copy would
//     be a lie here.
//
//   PRODUCE — the AnnotationChip's "Copy link to comment" mints exactly that
//     URL through the one shared buildDeepLinkHref, with a clipboard-denied
//     fallback matching the "Copy link to section" affordance.
//
// The two are tested against each other on purpose (produce → parse), because
// a builder and a boot reader that disagree is precisely the bug no
// single-sided test catches.
//
// Privacy invariants carried over from the neighbouring suites: no raw marker
// envelope in the DOM, no daemon token, and NO MARKER ID in telemetry tags
// (web.deeplink.copy's schema forbids marker ids).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  identityResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { parseDeepLink } from "../src/workspaces/deep-link-param";

// ---------------------------------------------------------------------------
// Fixture: one workspace, one document, two open comments
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSCOMMENTLINK0000000AA", path: "/Users/maya/comment-link-test" });
const DOC_PATH = "plan.md";
// A "## Beta" heading is present so the marker-beats-section test has a
// fragment that WOULD resolve if the section pipeline were allowed to fire.
const DOC_CONTENT = "# Plan\n\nAlpha paragraph.\n\n## Beta\n\nBeta paragraph.\n";

// Offsets ascending: chip numbering is position in the offset-sorted list, so
// FIRST = chip 1, SECOND = chip 2.
const FIRST = marker({ id: "c-first", spliceByteOffset: 10, payload: { text: "first note" } });
const SECOND = marker({ id: "c-second", spliceByteOffset: 30, payload: { text: "second note" } });

function docItem(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-08-20T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function makeFetch(): typeof fetch {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers: [FIRST, SECOND], versionId: "V1" })),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ) as unknown as typeof fetch;
}

// ---------------------------------------------------------------------------
// Telemetry recorder
// ---------------------------------------------------------------------------

type RecordedEvent = { event: WebTelemetryEvent; tags: TelemetryTags | undefined };

function makeRecordingTelemetry(): { telemetry: Telemetry; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const telemetry: Telemetry = {
    emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
      events.push({ event, tags: tags as TelemetryTags | undefined });
    },
  };
  return { telemetry, events };
}

// ---------------------------------------------------------------------------
// Render / navigation helpers (same shape as the neighbouring suites)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

async function openDocument(path: string): Promise<void> {
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName));
    if (leaf == null) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** jsdom implements neither scrollIntoView nor the clipboard. */
function stubScrollIntoView(): ReturnType<typeof vi.fn> {
  const spy = vi.fn();
  (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = spy;
  return spy;
}

function stubClipboardSuccess(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, writable: true, configurable: true });
  return writeText;
}

function stubClipboardFailure(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) },
    writable: true,
    configurable: true,
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Boot: the marker deep link resolves
// ---------------------------------------------------------------------------

describe("comment deep link — boot", () => {
  it("opens the document, expands the comments panel, and focuses the linked chip", async () => {
    const scrollSpy = stubScrollIntoView();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${SECOND.id}`);

    await renderAndSettle(storeWith(makeFetch()));

    // The comments panel starts COLLAPSED (document-view.tsx's
    // commentsExpanded useState(false)), so the chip existing at all is the
    // evidence that the reveal expanded it — not merely that markers loaded.
    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='2']") as HTMLElement | null;
      if (!btn) throw new Error("linked chip's nav button not present");
      return btn;
    });

    // Chip 2, because SECOND sits at the later spliceByteOffset — the reveal
    // addresses chips by position in the offset-sorted list, so landing on
    // "2" is what proves it resolved the right annotation.
    const chip = navBtn.closest("[data-dm-marker-id]");
    expect(chip?.getAttribute("data-dm-marker-id")).toBe(SECOND.id);

    await waitFor(() => {
      expect(document.activeElement).toBe(navBtn);
    });
    expect(scrollSpy).toHaveBeenCalled();

    // The comment's own body is on screen — the point of the link.
    expect(document.body.textContent ?? "").toContain("second note");

    // Neither not-found notice fires on the happy path.
    expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
    expect(document.querySelector("[data-dm-section-not-found]")).toBeNull();

    // Privacy: no raw marker envelope, no daemon token.
    expect(document.body.innerHTML).not.toContain("@draftmesh{");
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("keeps the revealed chip when the identity arrives after the reveal (#1602)", async () => {
    // A late /v1/identity turns DocumentView's edit-recovery key from null to
    // a key on an already-seeded document. That re-check used to re-run the
    // whole doc-open seed, whose WEB-008 reset closed the inspector the
    // one-shot `&marker=` reveal had just opened — and nothing re-reveals.
    stubScrollIntoView();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${SECOND.id}`);

    let releaseIdentity: () => void = () => {};
    const identityGate = new Promise<void>((resolve) => {
      releaseIdentity = resolve;
    });
    const fetchFn = mswFetch(
      http.get("*/v1/identity", async () => {
        await identityGate;
        return identityResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [FIRST, SECOND], versionId: "V1" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));

    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='2']") as HTMLElement | null;
      if (!btn) throw new Error("linked chip's nav button not present");
      return btn;
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(navBtn);
    });

    // Now the principal lands, on a document that is already open and revealed.
    await act(async () => {
      releaseIdentity();
      await new Promise((r) => setTimeout(r, 50));
    });
    // Settled, not polled: the chip must STILL be on screen, not merely have
    // appeared once.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(fetchFn).toHaveBeenCalledWith(expect.stringContaining("/v1/identity"), expect.anything());
    expect(document.querySelector("[data-dm-chip-nav-btn='2']")).not.toBeNull();
    expect(document.body.textContent ?? "").toContain("second note");
  });

  it("degrades to a dismissible notice when the linked comment is gone, leaving the document open", async () => {
    stubScrollIntoView();
    // A link that outlived its comment — resolved, rejected, or deleted since
    // the URL was minted. The COMMON case, not an edge one.
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=c-vanished`);

    await renderAndSettle(storeWith(makeFetch()));

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-marker-notice]") as HTMLElement | null;
      if (!el) throw new Error("marker notice not present");
      return el;
    });
    expect(notice.getAttribute("data-dm-marker-notice")).toBe("missing");
    // Its own copy — reusing the section notice here would tell the user a
    // heading vanished when in fact their comment did.
    expect(notice.textContent ?? "").toContain("no longer in this document");
    expect(notice.textContent ?? "").not.toContain("section");
    expect(document.querySelector("[data-dm-section-not-found]")).toBeNull();

    // Non-blocking: the document itself opened normally.
    expect(await screen.findByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // And it is dismissible.
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
    });
  });

  it("lets the MARKER win when a URL carries both marker and #section", async () => {
    // Nothing mints such a URL today, but two reveal pipelines scrolling the
    // same surface would make the landing position a rAF race. The marker is
    // the more specific intent, so it decides — and the section pipeline must
    // not run AT ALL, not merely lose the race.
    //
    // The fragment here is deliberately UNRESOLVABLE. A resolvable one would
    // make this test vacuous: its only visible effect is a transient CM6
    // heading highlight that jsdom never produces, so the assertion would
    // hold whether or not the pipeline ran (verified by mutation). An
    // unresolvable fragment has an outcome that IS observable — the
    // section-not-found notice — so its absence is real evidence that
    // setBootFragment was never armed.
    const scrollSpy = stubScrollIntoView();
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${FIRST.id}#no-such-heading`
    );

    await renderAndSettle(storeWith(makeFetch()));

    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='1']") as HTMLElement | null;
      if (!btn) throw new Error("linked chip's nav button not present");
      return btn;
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(navBtn);
    });
    expect(scrollSpy).toHaveBeenCalled();

    // The section pipeline never ran, so neither of its two outcomes exists.
    expect(document.querySelector("[data-dm-section-not-found]")).toBeNull();
    expect(document.querySelector(".dm-section-highlight")).toBeNull();
    expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
  });

  it("still shows the SECTION notice for an unresolvable fragment when no marker is present", async () => {
    // The control for the test above: same unresolvable fragment, no marker.
    // Without this, "no section notice appeared" could just mean the notice
    // never fires in this harness — which is exactly the vacuity that made an
    // earlier version of the marker-wins assertion worthless.
    stubScrollIntoView();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}#no-such-heading`);

    await renderAndSettle(storeWith(makeFetch()));

    await waitFor(() => {
      const el = document.querySelector("[data-dm-section-not-found]");
      if (el === null) throw new Error("section-not-found notice not present");
    });
    expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
  });

  it("never claims an ORPHANED comment is gone — it is still on screen", async () => {
    // An orphaned comment is filtered out of the chip list (no anchor, so no
    // position to scroll to) but is NOT gone: the panel renders it in its own
    // "Orphaned comments" section, with a working Resolve. Treating "absent
    // from the chip list" as "absent from the document" would print
    // "no longer in this document" directly above the comment itself — a
    // notice contradicted by the screen it is sitting on.
    stubScrollIntoView();
    const ORPHAN = marker({
      id: "c-orphan",
      spliceByteOffset: 20,
      orphaned: true,
      payload: { text: "orphaned note" },
    });
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${ORPHAN.id}`);

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [FIRST, ORPHAN], versionId: "V1" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-marker-notice]") as HTMLElement | null;
      if (!el) throw new Error("marker notice not present");
      return el;
    });
    expect(notice.getAttribute("data-dm-marker-notice")).toBe("unanchored");
    // The load-bearing assertion: it must NOT claim the comment is gone.
    expect(notice.textContent ?? "").not.toContain("no longer in this document");

    // ...because the comment is demonstrably right there, in the section the
    // notice names — which the reveal expanded the panel to show.
    const orphanSection = await waitFor(() => {
      const el = document.querySelector("[aria-label='Orphaned comments']") as HTMLElement | null;
      if (!el) throw new Error("orphaned section not rendered");
      return el;
    });
    expect(orphanSection.textContent ?? "").toContain("orphaned note");
  });

  it("sends a link to a RESOLVED comment to the Resolved disclosure, never calls it missing", async () => {
    // REWRITTEN for #406. A resolved thread used to keep a numbered chip in
    // the list, so the link simply revealed it. Resolved is history now: out of
    // the list, out of the numbering, out of every count, and reachable only
    // through the panel's "Resolved (N)" disclosure. What must NOT happen is
    // the reader being told "no longer in this document" about a comment that
    // is demonstrably right there — the same lie the unanchored arm exists to
    // prevent. So the panel expands, the disclosure OPENS, and the notice says
    // where it went.
    stubScrollIntoView();
    const RESOLVED = marker({
      id: "c-resolved",
      spliceByteOffset: 30,
      status: "resolved",
      payload: { text: "settled note" },
    });
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${RESOLVED.id}`);

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [FIRST, RESOLVED], versionId: "V1" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-marker-notice]") as HTMLElement | null;
      if (!el) throw new Error("no marker notice");
      return el;
    });
    expect(notice.getAttribute("data-dm-marker-notice")).toBe("resolved");
    // The load-bearing assertion: it must NOT claim the comment is gone.
    expect(notice.textContent ?? "").not.toContain("no longer in this document");
    // …nor send the reader to the orphaned section, which cannot hold it.
    expect(notice.textContent ?? "").not.toContain("Orphaned");

    // The panel is open, the disclosure is open, and the row is on screen.
    await screen.findByRole("region", { name: "Comments panel" });
    const disclosure = screen.getByRole("button", { name: /Resolved \(1\)/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(`[data-dm-resolved-row='${RESOLVED.id}']`)).not.toBeNull();

    // And it is NOT a numbered chip: the one open comment keeps chip 1, and
    // there is no chip 2 for the numbering to hand out.
    expect(document.querySelector("[data-dm-chip-nav-btn='2']")).toBeNull();
  });

  it("survives the SHARE-GRANT fallback (a workspace this device isn't a member of)", async () => {
    // The doc deep-link effect has two arms, and this is the one a shared
    // "look at my comment" link actually takes: a grantee's own
    // /v1/workspaces list can never contain the owner's workspace, so the
    // boot attempts the open and lets the server authorize it. Stashing the
    // marker in only the registered arm would compile, pass every other test
    // here, and quietly drop the marker for exactly the audience the feature
    // exists for. See deep-link-grant-fallback.test.tsx for the arm itself.
    const scrollSpy = stubScrollIntoView();
    const MINE = wsSummary({ ws: "01WSMINE000000000000000AA", path: "/Users/maya/mine" });
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${SECOND.id}`);

    const fetchFn = mswFetch(
      // The deep-linked workspace is NOT in the list below — only MINE is.
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [FIRST, SECOND], versionId: "V1" })),
      http.get(`*/v1/workspaces/${MINE.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([MINE])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));

    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='2']") as HTMLElement | null;
      if (!btn) throw new Error("linked chip's nav button not present after the grant fallback");
      return btn;
    });
    expect(navBtn.closest("[data-dm-marker-id]")?.getAttribute("data-dm-marker-id")).toBe(SECOND.id);
    await waitFor(() => {
      expect(document.activeElement).toBe(navBtn);
    });
    expect(scrollSpy).toHaveBeenCalled();
    expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
  });

  it("leaves an ordinary marker-less deep link untouched", async () => {
    // Regression guard on the shared boot path: adding `marker` must not
    // change what a plain `?openWs=&doc=` link does.
    stubScrollIntoView();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);

    await renderAndSettle(storeWith(makeFetch()));

    expect(await screen.findByRole("heading", { name: "Plan" })).toBeTruthy();
    expect(document.querySelector("[data-dm-marker-notice]")).toBeNull();
    // The panel stays collapsed — no reveal was requested, so nothing expands.
    expect(document.querySelector("[data-dm-chip-nav-btn]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Produce: "Copy link to comment"
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Issue #939: the notifications menu jumps into a document that is ALREADY
// open, again and again. The boot marker is read once per DocumentView mount,
// so these jumps ride a separate, identity-keyed prop — every one reveals.
// ---------------------------------------------------------------------------

describe("comment deep link — repeat jumps from the notifications menu (#939)", () => {
  it("reveals each chosen row's marker in the open document, after a boot link already consumed one", async () => {
    stubScrollIntoView();
    const viewer = { name: "Maya", principalId: "p-maya" };
    const first = marker({ ...FIRST, author: "Dana Whitfield", assignedTo: viewer });
    const second = marker({ ...SECOND, author: "Dana Whitfield", assignedTo: viewer });
    const fetchFn = mswFetch(
      // The sweep fires ?status=open and ?status=resolved&type=question on this
      // path, and the participants roster reads it bare; answer all but resolved.
      http.get(`*/v1/workspaces/${WS.ws}/markers`, ({ request }) => {
        if (new URL(request.url).searchParams.get("status") === "resolved") return undefined;
        return new Response(
          JSON.stringify({
            items: [
              { docPath: DOC_PATH, marker: first },
              { docPath: DOC_PATH, marker: second },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [first, second], versionId: "V1" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(DOC_PATH)], null)),
      http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;
    // The boot link consumes DocumentView's read-once initialMarker.
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${FIRST.id}`);
    await renderAndSettle(storeWith(fetchFn));
    const navFor = (n: string) =>
      document.querySelector(`[data-dm-chip-nav-btn='${n}']`) as HTMLElement | null;
    await waitFor(() => expect(document.activeElement).toBe(navFor("1")));

    async function chooseFromBell(markerText: RegExp): Promise<void> {
      await waitFor(() => expect(screen.getByTestId("header-notifications-badge").textContent).toBe("2"));
      fireEvent.click(screen.getByTestId("header-notifications-trigger"));
      const menu = await screen.findByRole("dialog", { name: "Notifications" });
      const rows = Array.from(menu.querySelectorAll<HTMLElement>("[data-dm-notification-row]"));
      expect(rows.length).toBe(2);
      // Both rows name the same document; tell them apart by marker.
      const row = rows.find((r) => markerText.test(r.getAttribute("data-dm-marker-ref") ?? "")) ?? null;
      if (row === null) throw new Error("no row for marker");
      fireEvent.click(row);
    }

    await chooseFromBell(/c-second/);
    await waitFor(() => expect(document.activeElement).toBe(navFor("2")));
    // And back again: a SECOND jump in the same mount still reveals.
    await chooseFromBell(/c-first/);
    await waitFor(() => expect(document.activeElement).toBe(navFor("1")));
  });
});

describe("comment deep link — Copy link to comment", () => {
  /** Boot straight onto a chip via the deep link, which expands the panel for
   *  us, then hand back the copy button on the chip that link addressed. */
  /** #406: "Copy link" moved into the chip's "⋯" menu, so reaching it is one
   *  step longer — open that chip's menu, then take the row. The affordance's
   *  accessible name and data hook are unchanged. */
  async function openChipMenu(markerId: string): Promise<void> {
    const chip = await waitFor(() => {
      const el = document.querySelector(`[data-dm-marker-id='${markerId}']`) as HTMLElement | null;
      if (!el) throw new Error(`chip ${markerId} not rendered`);
      return el;
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
  }

  async function bootToChipCopyButton(
    telemetry?: Telemetry,
    markerId: string = SECOND.id
  ): Promise<HTMLElement> {
    stubScrollIntoView();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${markerId}`);
    await renderAndSettle(storeWith(makeFetch()), telemetry);
    await openChipMenu(markerId);
    return await waitFor(() => {
      const btn = document.querySelector(`[data-dm-copy-comment-link='${markerId}']`) as HTMLElement | null;
      if (!btn) throw new Error("copy-link row not present in the chip's menu");
      return btn;
    });
  }

  it("copies a URL that parses back to this exact workspace, document and marker", async () => {
    const writeText = stubClipboardSuccess();
    const { telemetry, events } = makeRecordingTelemetry();

    const copyBtn = await bootToChipCopyButton(telemetry);
    expect(copyBtn.getAttribute("aria-label")).toBe("Copy link to comment");
    expect(copyBtn.getAttribute("title")).toBe("Copy link to comment");

    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const href = writeText.mock.calls[0]![0] as string;

    // The round trip is the assertion that matters: a builder and a boot
    // reader that disagree is the bug neither side's own test would catch.
    expect(parseDeepLink(href)).toEqual({
      ok: true,
      value: { ws: WS.ws, docPath: DOC_PATH, section: null, marker: SECOND.id },
    });
    // section: null above is deliberate — a comment link addresses the
    // COMMENT, and minting a fragment too would arm a pipeline we then have
    // to arbitrate away.
    expect(href).not.toContain("#");

    // Confirmation names the right thing.
    const status = await waitFor(() => {
      const el = document.querySelector("[data-dm-copy-link-status]") as HTMLElement | null;
      if (!el) throw new Error("no copy confirmation");
      return el;
    });
    expect(status.textContent ?? "").toContain("Comment link copied");

    // Telemetry: target "comment", and the MARKER ID NEVER appears in tags
    // (web.deeplink.copy's schema forbids marker ids).
    const copyEvents = events.filter((e) => e.event === "web.deeplink.copy");
    expect(copyEvents.length).toBe(1);
    expect(copyEvents[0]!.tags).toEqual({ ws: WS.ws, outcome: "success", target: "comment" });
    expect(JSON.stringify(copyEvents[0]!.tags)).not.toContain(SECOND.id);
    expect(JSON.stringify(copyEvents[0]!.tags)).not.toContain("second note");
  });

  it("surfaces the manual-copy fallback, labelled as a COMMENT link, when the clipboard is denied", async () => {
    stubClipboardFailure();
    const { telemetry, events } = makeRecordingTelemetry();

    const copyBtn = await bootToChipCopyButton(telemetry);
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    const fallback = await waitFor(() => {
      const el = document.querySelector("[data-dm-copy-link-fallback]") as HTMLElement | null;
      if (!el) throw new Error("no fallback field");
      return el;
    });
    // The accessible name is the only thing telling a screen-reader user what
    // they are about to copy — "Section link" here would be plain wrong.
    const input = within(fallback).getByRole("textbox", { name: "Comment link" }) as HTMLInputElement;
    expect(parseDeepLink(input.value)).toEqual({
      ok: true,
      value: { ws: WS.ws, docPath: DOC_PATH, section: null, marker: SECOND.id },
    });

    const copyEvents = events.filter((e) => e.event === "web.deeplink.copy");
    expect(copyEvents[0]!.tags).toEqual({ ws: WS.ws, outcome: "fallback", target: "comment" });
  });

  it("offers the affordance on every chip, addressing each by its own marker id", async () => {
    const writeText = stubClipboardSuccess();
    await bootToChipCopyButton(undefined, SECOND.id);

    // Both chips are on screen once the panel is expanded; each carries its
    // own copy row rather than the affordance living on the linked one.
    await openChipMenu(FIRST.id);
    const firstBtn = await waitFor(() => {
      const btn = document.querySelector(`[data-dm-copy-comment-link='${FIRST.id}']`) as HTMLElement | null;
      if (!btn) throw new Error("no copy button on the first chip");
      return btn;
    });
    await act(async () => {
      fireEvent.click(firstBtn);
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(parseDeepLink(writeText.mock.calls[0]![0] as string)).toEqual({
      ok: true,
      value: { ws: WS.ws, docPath: DOC_PATH, section: null, marker: FIRST.id },
    });
  });
});

// ---------------------------------------------------------------------------
// Links INSIDE a comment body navigate in-app
// ---------------------------------------------------------------------------

describe("comment body links — the comments aside is inside DocLinkContext", () => {
  // Review finding: comment bodies render markdown as of this change set, so
  // `[the brief](brief.md)` inside a comment is a live anchor. The comments
  // `<aside>` is a SIBLING of the `<article>`, and the DocLinkContext.Provider
  // used to close inside that article — so DmLink saw no context, fell through
  // to a plain `<a href>`, and a click HARD-NAVIGATED the browser out of the
  // SPA. The very same comment rendered in the in-place margin (inside the
  // article) navigated in-app. One provider now covers both.
  const OTHER_PATH = "brief.md";
  const LINKED = marker({
    id: "c-linked",
    spliceByteOffset: 30,
    payload: { text: "See [the brief](brief.md) before replying." },
  });

  function makeLinkFetch(onOtherRead: () => void): typeof fetch {
    return mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}`, () => {
        onOtherRead();
        return docReadResponse({ content: "# Brief\n", markers: [], versionId: "V2" });
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [FIRST, LINKED], versionId: "V1" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse([docItem(DOC_PATH), docItem(OTHER_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ) as unknown as typeof fetch;
  }


  it("a link clicked inside the expanded pop-out navigates in-app, and the dialog goes with it", async () => {
    // React context propagates THROUGH createPortal (a portal keeps its
    // position in the React tree), so the pop-out inherits the chip's
    // DocLinkContext and its links navigate in-app rather than hard-navigating
    // — the same fix as the aside. The follow-on worth pinning is that the
    // dialog does not linger over a document it no longer belongs to: the
    // pop-out renders from inside the chip's <li>, and the new document has no
    // such marker, so the chip unmounts and takes the portal with it.
    stubScrollIntoView();
    const otherReads = vi.fn();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${LINKED.id}`);
    await renderAndSettle(storeWith(makeLinkFetch(otherReads)));

    const chip = await waitFor(() => {
      const el = document.querySelector(`[data-dm-marker-id='${LINKED.id}']`) as HTMLElement | null;
      if (!el) throw new Error("linked chip not rendered");
      return el;
    });
    // #406: Expand moved into the chip's "⋯" menu alongside Copy link.
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("menuitem", { name: "Expand comment" }));
    });
    const dialog = screen.getByRole("dialog");
    const anchor = dialog.querySelector("a[href='brief.md']") as HTMLAnchorElement | null;
    expect(anchor).not.toBeNull();

    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      anchor?.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(otherReads).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("intercepts an internal link in a chip body instead of leaving the app", async () => {
    stubScrollIntoView();
    const otherReads = vi.fn();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}&marker=${LINKED.id}`);
    await renderAndSettle(storeWith(makeLinkFetch(otherReads)));

    // The deep link expands the panel, so the chip (and its body) are on screen.
    const chip = await waitFor(() => {
      const el = document.querySelector(`[data-dm-marker-id='${LINKED.id}']`) as HTMLElement | null;
      if (!el) throw new Error("linked chip not rendered");
      return el;
    });
    const anchor = chip.querySelector("a[href='brief.md']") as HTMLAnchorElement | null;
    expect(anchor).not.toBeNull();
    // A plain anchor (no context) would carry neither of these.
    expect(anchor?.getAttribute("target")).toBeNull();

    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      anchor?.dispatchEvent(click);
    });
    // preventDefault is DmLink's in-app branch: without the provider the event
    // sails through and the browser performs a real navigation.
    expect(click.defaultPrevented).toBe(true);
    // …and the navigation actually happened, in-app: the other document read.
    await waitFor(() => {
      expect(otherReads).toHaveBeenCalled();
    });
  });
});
