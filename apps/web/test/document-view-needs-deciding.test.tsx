// @vitest-environment jsdom
//
// Issue #250 D5 — the Needs-deciding block, the header open-questions badge,
// and the detected-candidate track/dismiss flow.
//
// Harness is the comments-panel one (renderAndSettle → pickWorkspace →
// openDocument), with one addition: the doc-scoped
// GET …/docs/{path}/questions route. Note that `mswFetch`'s DEFAULT_HANDLERS
// answer that route 501 when a test does not declare it (see msw-fetch.ts),
// which is exactly the route-unavailable case T7 asserts on.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  marker,
  markerAddResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { resetThreadFilters } from "../src/ui/comments-filter-memory";
import { DISMISSED_QUESTIONS_KEY, dismissalKey } from "../src/workspaces/questions-store";

// #1167 D6: a cloud-bound copy, so the room has other people in it and an
// unaddressed ask stays "Unanswered" rather than the solo "For you".
const WS = wsSummary({
  ws: "01WSQST000000000000000BB",
  path: "/Users/maya/questions-test",
  cloudWorkspaceId: "01CLOUD000000000000000BB",
});
const DOC_PATH = "notes.md";
const DOC_CONTENT = "# Notes\n\nship by Q3\n\nShould we ship on Friday?\n\nOther stuff.";
const V0 = "V0";

function doc(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-06-14T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function baseRoutes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

const QUESTIONS_ROUTE = `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/questions`;

interface WireCandidate {
  id: string;
  text: string;
  line: number;
  spliceByteOffset: number;
  quote: string;
  heading?: { text: string; slug: string };
  source: "section" | "interrogative" | "prefix";
}

function candidate(over?: Partial<WireCandidate>): WireCandidate {
  return {
    id: "cand-1",
    text: "Should we ship on Friday?",
    line: 5,
    spliceByteOffset: 44,
    quote: "Should we ship on Friday?",
    heading: { text: "Notes", slug: "notes" },
    source: "interrogative",
    ...over,
  };
}

function questionsResponse(
  candidates: WireCandidate[],
  over?: { open?: number; resolved?: number; truncated?: boolean }
): Response {
  return new Response(
    JSON.stringify({
      versionId: V0,
      contentHash: "hash-0",
      open: over?.open ?? 0,
      resolved: over?.resolved ?? 0,
      candidates,
      truncated: over?.truncated ?? false,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** An open `question` marker with a prompt (and optional choices). */
function question(over?: Partial<Annotation>): Annotation {
  return marker({
    type: "question",
    id: "q-1",
    status: "open",
    payload: { prompt: "Ship on Friday?" },
    spliceByteOffset: 20,
    ...over,
  });
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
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
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Open the Comments panel via its sticky-bar toggle. */
async function expandComments(): Promise<void> {
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  fireEvent.click(toggle);
  await screen.findByRole("region", { name: "Comments panel" });
}

function needsDeciding(): HTMLElement | null {
  return document.querySelector("[data-dm-needs-deciding]");
}

/** In-memory `localStorage` (the repo's convention — see
 *  document-view-comments-viewmode.test.tsx): this environment's global is not
 *  a Storage, so the real thing throws and the store's own try/catch would
 *  silently swallow every write, hiding the persistence this file asserts. */
function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  });
  return store;
}

beforeEach(() => {
  stubLocalStorage();
});

afterEach(() => {
  cleanup();
  // Module-level by design (the choice has to outlive the panel being
  // arbitrated closed), so one test's chip would otherwise be the next
  // test's default — every case here shares one ws + path.
  resetThreadFilters();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// T1: the block renders tracked questions AND detected candidates
// ---------------------------------------------------------------------------

describe("T1: Needs deciding renders tracked questions + found-in-the-text candidates", () => {
  it("lists the open question as a chip and the candidate as a row with its section", async () => {
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([candidate()], { open: 1 })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({ content: DOC_CONTENT, markers: [question()], versionId: V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const block = await waitFor(() => {
      const el = needsDeciding();
      if (el === null) throw new Error("no Needs deciding block");
      return el;
    });

    // Heading + count.
    expect(block.textContent).toContain("Needs deciding");
    expect(block.textContent).toContain("1 open question");

    // The tracked question renders as a chip inside its own list.
    const questionList = within(block).getByRole("list", { name: "Open questions" });
    expect(within(questionList).getAllByRole("listitem")).toHaveLength(1);
    expect(questionList.textContent).toContain("Ship on Friday?");

    // The candidate row: sentence, section heading, and both buttons.
    expect(block.textContent).toContain("Found in the text (1)");
    const row = block.querySelector('[data-dm-question-candidate="cand-1"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("Should we ship on Friday?");
    expect(row?.textContent).toContain("Notes");
    expect(within(row as HTMLElement).getByRole("button", { name: "Track as question" })).not.toBeNull();
    expect(within(row as HTMLElement).getByRole("button", { name: "Dismiss" })).not.toBeNull();

    // The question is STILL in the ordinary list below — surfaced, not moved.
    const mainList = screen.getByRole("list", { name: "Comments" });
    expect(within(mainList).getAllByRole("listitem")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// T2: Track as question → addQuestion POST with the candidate's anchor + kind
// ---------------------------------------------------------------------------

describe("T2: Track as question posts the candidate anchor with kind heuristic", () => {
  it("POSTs type=question, the candidate quote/offset, prompt, and payload.kind", async () => {
    const bodies: unknown[] = [];
    const tracked = question({ id: "q-tracked", payload: { prompt: "Should we ship on Friday?", kind: "heuristic" } });

    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([candidate()])),
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(tracked, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: V0 })),
      ...baseRoutes(),
    ];

    const fetchFn = mswFetch(...routes);
    const recording: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers") && typeof init?.body === "string") {
        bodies.push(JSON.parse(init.body));
      }
      return (fetchFn as unknown as typeof fetch)(input, init);
    };

    await renderAndSettle(storeWith(recording));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const track = await screen.findByRole("button", { name: "Track as question" });
    await act(async () => {
      fireEvent.click(track);
    });

    await waitFor(() => {
      if (bodies.length === 0) throw new Error("no marker POST");
    });
    expect(bodies[0]).toMatchObject({
      type: "question",
      anchor: { quote: "Should we ship on Friday?", spliceByteOffset: 44 },
      payload: { prompt: "Should we ship on Friday?", kind: "heuristic" },
    });
    // Provenance lives INSIDE the payload, never at the top level.
    expect(Object.keys(bodies[0] as Record<string, unknown>)).not.toContain("kind");
  });
});

// ---------------------------------------------------------------------------
// T3: Dismiss hides the row and persists to localStorage
// ---------------------------------------------------------------------------

describe("T3: Dismiss is per-browser", () => {
  it("removes the row and writes docPath+id to draftmesh.questions.dismissed", async () => {
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([candidate()])),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const dismiss = await screen.findByRole("button", { name: "Dismiss" });
    await act(async () => {
      fireEvent.click(dismiss);
    });

    // The row is gone and — with no tracked questions either — so is the block.
    await waitFor(() => {
      if (document.querySelector('[data-dm-question-candidate="cand-1"]') !== null) {
        throw new Error("candidate row still present");
      }
    });
    expect(needsDeciding()).toBeNull();

    const stored: unknown = JSON.parse(localStorage.getItem(DISMISSED_QUESTIONS_KEY) ?? "null");
    expect(Array.isArray(stored)).toBe(true);
    expect((stored as string[])[0]).toContain(DOC_PATH);
    expect((stored as string[])[0]).toContain("cand-1");
  });

  it("a candidate dismissed in a previous session never renders", async () => {
    localStorage.setItem(
      DISMISSED_QUESTIONS_KEY,
      JSON.stringify([dismissalKey(DOC_PATH, "cand-1")])
    );

    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([candidate(), candidate({ id: "cand-2", text: "Who owns this?" })])),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    await waitFor(() => {
      const block = needsDeciding();
      if (block === null) throw new Error("no block");
      expect(block.textContent).toContain("Found in the text (1)");
    });
    expect(document.querySelector('[data-dm-question-candidate="cand-1"]')).toBeNull();
    expect(document.querySelector('[data-dm-question-candidate="cand-2"]')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T4 (#406 — REWRITTEN): the open-questions COUNT moved off the header.
//
// The header used to carry an "N open questions" pill of its own beside the
// comments count, a second number on a row this phase reduced to one constant
// 48px line. The count now lives where the questions do: the panel head's
// "Questions (n)" filter chip. These cases keep every rule the pill's tests
// proved — the count is over OPEN questions, it includes an orphaned one, it
// is absent at zero, and reaching it opens the block — and re-point them at
// the chip.
// ---------------------------------------------------------------------------

describe("T4: the open-questions count, on the panel head's Questions chip", () => {
  function questionsChip(): HTMLElement | null {
    return document.querySelector('[data-dm-thread-filter="questions"]');
  }

  it("counts one and two, and the header carries no second number of its own", async () => {
    const one: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [question()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...one) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    // The pill is gone from the document bar — one count, not two.
    expect(document.querySelector("[data-dm-open-questions-badge]")).toBeNull();
    await expandComments();
    expect(questionsChip()?.textContent).toBe("Questions (1)");

    cleanup();

    const two: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [question(), question({ id: "q-2", spliceByteOffset: 30 })],
            versionId: V0,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...two) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();
    expect(questionsChip()?.textContent).toBe("Questions (2)");
  });

  it("counts only OPEN questions — a resolved one and a comment do not", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [
              question(),
              question({ id: "q-2", status: "resolved", spliceByteOffset: 30 }),
              marker({ id: "c-9", spliceByteOffset: 32 }),
            ],
            versionId: V0,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();
    expect(questionsChip()?.textContent).toBe("Questions (1)");
    // The resolved question is history: in no chip count, and reachable only
    // under the disclosure.
    expect(screen.getByRole("button", { name: /Resolved \(1\)/ })).not.toBeNull();
  });

  it("counts an ORPHANED open question, and lists it in Needs deciding", async () => {
    // A question orphans when the sentence it was anchored on is edited —
    // which is what happens while the document is being revised in ANSWER to
    // it. Excluding it made the surface built to show "what this still needs
    // decided" hide exactly those, and made the count disagree with the
    // route's own `open` count, which has no orphan notion.
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([], { open: 2 })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [
              question(),
              question({ id: "q-orphan", orphaned: true, spliceByteOffset: 30 }),
            ],
            versionId: V0,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const block = needsDeciding();
    expect(block).not.toBeNull();
    const list = within(block as HTMLElement).getByRole("list", { name: "Open questions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    // The orphan renders WITHOUT a chip number: it has no place in the
    // document, so there is nothing for a numbered nav button to jump to.
    const numbers = within(list)
      .getAllByRole("listitem")
      .map((li) => li.getAttribute("data-dm-chip-number"));
    expect(numbers).toContain("1");
    expect(numbers).not.toContain("0");

    // The CHIP counts only what the panel can filter to — an orphan has no
    // place in the list — so it reads 1 while the block above shows 2. The
    // block is the surface that exists to carry exactly that difference.
    expect(questionsChip()?.textContent).toBe("Questions (1)");
  });

  it("draws no Questions chip at all when the document has no open questions", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [marker()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    expect(document.querySelector("[data-dm-open-questions-badge]")).toBeNull();
    await expandComments();
    expect(questionsChip()).toBeNull();
  });

  it("selecting the chip replaces the Needs-deciding block rather than doubling it", async () => {
    // Both render the same open question, numbered the same. Under the
    // Questions chip the list IS that block's list, so the block stands down.
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([], { open: 1 })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [question()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Collapsed by default.
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();
    await expandComments();
    expect(needsDeciding()).not.toBeNull();

    await act(async () => { fireEvent.click(questionsChip()!); });
    expect(needsDeciding()).toBeNull();
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(within(within(region).getByRole("list", { name: "Comments" })).getAllByRole("listitem")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// T5: empty state — no questions, no candidates ⇒ no block at all
// ---------------------------------------------------------------------------

describe("T5: empty state hides the block entirely", () => {
  it("renders no Needs-deciding section when both lists are empty", async () => {
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([])),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [marker()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    // Give the questions fetch a chance to land before asserting absence.
    await waitFor(() => {
      if (screen.queryByRole("list", { name: "Comments" }) === null) throw new Error("panel not settled");
    });
    expect(needsDeciding()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T6: Answer / Reopen are wired for chips in BOTH lists
// ---------------------------------------------------------------------------

describe("T6: Answer and Reopen are wired", () => {
  it("clicking a choice button sends ONE PATCH carrying addReply and status resolved", async () => {
    const patches: unknown[] = [];
    const asked = question({ payload: { prompt: "Ship on Friday?", options: ["Yes", "No"] } });
    const answered = question({
      status: "resolved",
      replies: [{ id: "r-1", author: "maya", text: "Yes", timestamp: "2026-09-11T10:00:00.000Z" }],
    });

    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([])),
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/q-1`, () => markerPatchResponse(answered, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [asked], versionId: V0 })),
      ...baseRoutes(),
    ];

    const fetchFn = mswFetch(...routes);
    const recording: typeof fetch = async (input, init) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "PATCH" && typeof init?.body === "string") patches.push(JSON.parse(init.body));
      return (fetchFn as unknown as typeof fetch)(input, init);
    };

    await renderAndSettle(storeWith(recording));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const block = await waitFor(() => {
      const el = needsDeciding();
      if (el === null) throw new Error("no block");
      return el;
    });
    // Singular on purpose: the block holds exactly one chip, so a second
    // control named "Yes" would be a bug — and getAllByRole()[0] would hide it.
    const yes = within(block).getByRole("button", { name: "Yes" });
    await act(async () => {
      fireEvent.click(yes);
    });

    await waitFor(() => {
      if (patches.length === 0) throw new Error("no PATCH");
    });
    expect(patches[0]).toMatchObject({ addReply: { text: "Yes" }, status: "resolved" });
  });

  it("a RESOLVED question leaves the list for the disclosure, dimmed and action-free (#406)", async () => {
    // REWRITTEN. This case used to click **Reopen** on the resolved question's
    // chip in the main list. Resolved threads are no longer in that list at
    // all: they collapse to the bottom "Resolved (N)" disclosure as one dimmed,
    // action-free row (the board's `.rres`). The behaviour asserted here is the
    // new rule — that a resolved question is out of the list, out of every
    // count, and carries no controls where it now lives.
    const resolved = question({
      status: "resolved",
      replies: [{ id: "r-1", author: "maya", text: "Yes", timestamp: "2026-09-11T10:00:00.000Z" }],
    });

    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () => questionsResponse([])),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [resolved], versionId: V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    // Resolved ⇒ not in Needs deciding, not in the list, not in the count.
    expect(needsDeciding()).toBeNull();
    expect(screen.getByRole("button", { name: /Comments, 0 open/ })).not.toBeNull();
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(within(region).queryByRole("list", { name: "Comments" })).toBeNull();
    expect(document.querySelector("[data-dm-thread-filter='questions']")).toBeNull();

    // It is under the disclosure, and the disclosure is shut until asked.
    const disclosure = screen.getByRole("button", { name: /Resolved \(1\)/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { fireEvent.click(disclosure); });
    const row = document.querySelector("[data-dm-resolved-row='q-1']");
    expect(row).not.toBeNull();
    // #406 P1: no Resolve, no "⋯", no reply box: the row is still a line of
    // history, not a chip. Reopen is there because resolving is one click
    // with a five-second Undo, and once that strip retires this row was the
    // only place the thread could still be seen and the only place it could
    // not be acted on. #1188: an ANSWERED question's row adds exactly one
    // more — Reply, which expands the thread in place (it opens no box here).
    const rowButtons = within(row as HTMLElement).queryAllByRole("button");
    expect(rowButtons.map((b) => b.textContent)).toEqual(["Reopen", "Reply"]);
    expect(within(row as HTMLElement).queryByRole("button", { name: "Thread actions" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T7: route failure hides Found-in-the-text but keeps tracked questions
// ---------------------------------------------------------------------------

describe("T7: the route degrades silently", () => {
  it("a 501 host still shows the tracked question and its badge, with no candidate list", async () => {
    const routes: RequestHandler[] = [
      // QUESTIONS_ROUTE deliberately NOT declared — DEFAULT_HANDLERS answer it 501.
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [question()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const block = await waitFor(() => {
      const el = needsDeciding();
      if (el === null) throw new Error("no block");
      return el;
    });
    expect(block.textContent).toContain("1 open question");
    expect(block.textContent).not.toContain("Found in the text");
    expect(block.querySelector("[data-dm-question-candidates]")).toBeNull();
    // No error surface anywhere — the block is a glance, not a gate.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a malformed 200 body is treated as unavailable, not rendered", async () => {
    const routes: RequestHandler[] = [
      http.get(`*${QUESTIONS_ROUTE}`, () =>
          new Response(JSON.stringify({ candidates: "nope" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [question()], versionId: V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandComments();

    const block = await waitFor(() => {
      const el = needsDeciding();
      if (el === null) throw new Error("no block");
      return el;
    });
    expect(block.textContent).not.toContain("Found in the text");
  });
});
