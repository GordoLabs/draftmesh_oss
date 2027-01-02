// @vitest-environment jsdom
//
// Cmd/Ctrl-K command palette (SEARCH Phase B + Phase C semantic).
//
// Two levels, deliberately:
//
//  - <CommandPalette> directly, with a hand-rolled DaemonRequest, for
//    everything about the overlay itself: instant name hits, one flat keyboard
//    selection across all three sections, Enter, focus trap + restore, the
//    quiet retry on a failed text search, and the silent absence of Related
//    when semantic search is unavailable.
//  - <App> for the accelerator, because Cmd/Ctrl-K is a DOCUMENT-level listener
//    owned by ProtectedShell, and "doesn't fire over another modal" is only
//    meaningful against the real dialog tree.
//
// Timer discipline (from search-store.test.ts): advance EXACTLY the debounce
// the test is after — 200ms for text (typeAndSettle), 500ms for text+semantic
// (typeAndSettleAll). A blanket advance trips the store's 10s text abort timer
// and manufactures a spurious "unreachable" that reads like a real bug. The
// 60s semantic abort is far enough out that only the tests that deliberately
// advance minutes reach it.

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocListItem, SearchHit } from "@draftmesh/contracts";
import { CommandPalette, paletteSnippetText, type PaletteRow } from "../src/ui/command-palette";
import { resolvePendingOffsetReveal } from "../src/ui/document-view";
import { useWorkspaceDocs } from "../src/workspaces/use-workspace-docs";
import { createDocTreeStore } from "../src/workspaces/doc-tree-store";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore, type DaemonRequest } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
  notFoundResponse,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = "01WSPALETTEAAAAAAAAAAAAAAA";
const DEBOUNCE = 200;

function doc(path: string): DocListItem {
  return { path, byteSize: 100, modifiedAt: "2026-07-28T00:00:00.000Z" };
}

const DOCS: DocListItem[] = [
  doc("notes/architecture.md"),
  doc("notes/api-design.md"),
  doc("readme.md"),
];

/** The slower semantic debounce — see search-store.ts SEMANTIC_DEBOUNCE_MS. */
const SEMANTIC_DEBOUNCE = 500;

function textResponse(hits: SearchHit[], truncated = false): Response {
  return new Response(JSON.stringify({ mode: "text", hits, truncated }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function semanticResponse(hits: SearchHit[], truncated = false): Response {
  return new Response(JSON.stringify({ mode: "semantic", hits, truncated }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A DaemonRequest that answers each /search POST by the mode it asked for. */
function modeRequest(handlers: {
  text: () => Response | Promise<Response>;
  semantic: () => Response | Promise<Response>;
}): DaemonRequest {
  return async (path, init) => {
    if (!path.endsWith("/search")) throw new Error(`unexpected request: ${path}`);
    const body = JSON.parse(init?.body ?? "{}") as { mode?: string };
    return body.mode === "semantic" ? await handlers.semantic() : await handlers.text();
  };
}

/** Type `query` and advance past BOTH debounces so all three sections land. */
async function typeAndSettleAll(query: string): Promise<void> {
  const input = screen.getByRole("combobox");
  await act(async () => {
    fireEvent.change(input, { target: { value: query } });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);
  });
}

/** A DaemonRequest that answers every /search POST with `make()`. */
function searchRequest(make: () => Response | Promise<Response>): DaemonRequest {
  return async (path) => {
    if (path.endsWith("/search")) return await make();
    throw new Error(`unexpected request: ${path}`);
  };
}

/** Mount the palette and settle the debounced text search for `query`. */
async function typeAndSettle(query: string): Promise<void> {
  const input = screen.getByRole("combobox");
  await act(async () => {
    fireEvent.change(input, { target: { value: query } });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// The overlay itself
// ---------------------------------------------------------------------------

describe("CommandPalette overlay", () => {
  it("keeps commands usable without a selected workspace and activates with Enter", () => {
    const run = vi.fn();
    const request = vi.fn(async () => new Response("{}")) as unknown as DaemonRequest;
    render(<CommandPalette ws={null} docs={[]} request={request} commands={[{ id: "admin-audit", label: "Administration: Audit", onActivate: run }]} onActivate={() => {}} onClose={() => {}} />);
    expect(screen.getByRole("option", { name: "Administration: Audit" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Search this workspace" }), { key: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  /**
   * Epic #406. The rule this replaces was "whatever is first holds focus", and
   * with Sign out as the only command in a signed-in local session that made
   * Cmd-K + Enter end the session. The new rule has two halves and both are
   * asserted here: an ordinary row still activates on Enter with no arrowing,
   * and a destructive one NEVER does — even when it is the only row there is.
   */
  it("opens the first non-destructive row on Enter, and never a destructive one", () => {
    const signOut = vi.fn();
    const goHome = vi.fn();
    const request = vi.fn(async () => new Response("{}")) as unknown as DaemonRequest;
    const sections = [
      { id: "workspace", heading: "Workspace", rows: [{ id: "home", label: "Go home", onActivate: goHome }] },
      {
        id: "session",
        heading: "Session",
        rows: [{ id: "sign-out", label: "Sign out", destructive: true, onActivate: signOut }],
      },
    ];
    const { rerender } = render(
      <CommandPalette ws={null} docs={[]} request={request} sections={sections} onActivate={() => {}} onClose={() => {}} />
    );

    // A query that matches both rows: "Sign out" is present but must not hold
    // the default selection.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "o" } });
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Search this workspace" }), { key: "Enter" });
    expect(goHome).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();

    // Now the ONLY surviving row is the destructive one. Enter does nothing at
    // all — there is no selection to fire.
    rerender(
      <CommandPalette ws={null} docs={[]} request={request} sections={sections} onActivate={() => {}} onClose={() => {}} />
    );
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "sign out" } });
    expect(screen.getByRole("option", { name: "Sign out" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Search this workspace" }), { key: "Enter" });
    expect(signOut).not.toHaveBeenCalled();

    // But the keyboard can still REACH it — a control nobody can select is
    // not a fix, it is a second bug.
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Search this workspace" }), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Search this workspace" }), { key: "Enter" });
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("ranks file names client-side with no network at all", async () => {
    // No request may be issued: a 1-character query is below the text-search
    // floor, so the ONLY work is local ranking.
    const request: DaemonRequest = async (path) => {
      throw new Error(`unexpected request: ${path}`);
    };
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={request}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "a" } });
    });

    const files = screen.getByRole("listbox", { name: "Documents" });
    const rows = within(files).getAllByRole("option");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("api-design.md")])
    );

    // "idle" is NOT "loaded with zero hits" — nothing may claim "no matches"
    // for a search that was never attempted.
    expect(screen.queryByText("No documents match.")).toBeNull();
  });

  it("moves one selection over name and text matches and Enter activates the right hit", async () => {
    const activated: SearchHit[] = [];
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() =>
          textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api call…", offset: 4321, matchCount: 3 }])
        )}
        onActivate={(hit) => activated.push(hit)}
        onClose={() => {}}
      />
    );

    await typeAndSettle("api");

    const rows = within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option");
    // The name matched first; the document found by its text comes after it.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("api-design.md");
    expect(rows[1]!.textContent).toContain("…api call…");

    const input = screen.getByRole("combobox");
    expect(rows[0]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    await act(async () => {});
    expect(rows[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(activated).toEqual([{ path: "deep/guide.md", score: 0.5, snippet: "…api call…", offset: 4321, matchCount: 3 }]);
  });

  it("shows a quiet retry when the text search fails, and keeps the name hits", async () => {
    let attempt = 0;
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() => {
          attempt += 1;
          return attempt === 1
            ? notFoundResponse("No such workspace.")
            : textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 10 }]);
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettle("api");

    // The failure is reported...
    expect(screen.getByText("No such workspace.")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Try again" });
    // ...beside the name hits, which a text failure must never clear.
    expect(
      within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option").length
    ).toBeGreaterThan(0);

    // With the retry button mounted the trap has TWO focusable controls, which
    // is the only configuration where a wrong first/last wrap would show.
    // Asserted synchronously — waitFor deadlocks under fake timers.
    const input = screen.getByRole("combobox");
    input.focus();
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(retry);
    fireEvent.keyDown(retry, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    // Retry re-runs the SAME query (the store's re-entry guard is cleared by
    // the reset that precedes it) and this time succeeds.
    await act(async () => {
      fireEvent.click(retry);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE);
    });

    expect(screen.queryByText("No such workspace.")).toBeNull();
    expect(
      within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option")
    ).toHaveLength(2);
  });

  it("traps Tab inside the dialog and restores focus on unmount", async () => {
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const { unmount } = render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    // Focus moves into the palette (scheduled on rAF, as in share-panel).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const input = screen.getByRole("combobox");
    expect(document.activeElement).toBe(input);

    // With the input as the only focusable control, Tab wraps to itself and
    // never escapes to the opener behind the overlay.
    fireEvent.keyDown(input, { key: "Tab" });
    expect(document.activeElement).not.toBe(opener);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).not.toBe(opener);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("closes on Escape and on a backdrop click", async () => {
    let closes = 0;
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {
          closes += 1;
        }}
      />
    );

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(closes).toBe(1);

    const backdrop = document.querySelector("[data-dm-command-palette-backdrop]");
    fireEvent.click(backdrop as Element);
    expect(closes).toBe(2);

    // A click INSIDE the dialog is not a backdrop click.
    fireEvent.click(screen.getByRole("dialog"));
    expect(closes).toBe(2);
  });

  it("says the list is still loading rather than 'no matching file names' mid-drain", async () => {
    // Opening the palette on a workspace whose Files pane was never expanded
    // starts the doc-list load right then — `docs` is legitimately empty for a
    // beat, and calling that "no matches" is wrong about a query about to match.
    const { rerender } = render(
      <CommandPalette
        ws={WS}
        docs={[]}
        docsLoading
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "readme" } });
    });
    expect(screen.getByText("Loading this workspace's files…")).toBeTruthy();
    expect(screen.queryByText("No documents match.")).toBeNull();

    // The page lands: the SAME query now ranks against it without retyping —
    // the store's re-entry guard recomputes nameHits on the longer list.
    rerender(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        docsLoading={false}
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );
    await act(async () => {});
    expect(
      within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option")[0]!.textContent
    ).toContain("readme.md");

    // And once the drain is done an unmatched query does say "no matches".
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "zzzz" } });
      await vi.advanceTimersByTimeAsync(DEBOUNCE);
    });
    expect(screen.getByText("No documents match.")).toBeTruthy();
  });

  it("says what it needs instead of searching nothing when no workspace is selected", async () => {
    // The no-workspace palette is still a real modal, not a decorative one:
    // focus enters it, Tab is trapped, and Escape closes it. That only holds
    // because the input is readOnly rather than `disabled` — a disabled input
    // is unfocusable AND is excluded by FOCUSABLE_SELECTORS, which would
    // silently kill focus entry, the Tab trap, and Escape (whose keydown is a
    // React onKeyDown on the dialog, so it needs focus INSIDE the dialog)
    // while the footer kept advertising "Esc to close".
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.appendChild(opener);
    opener.focus();

    let closes = 0;
    const { unmount } = render(
      <CommandPalette
        ws={null}
        docs={[]}
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {
          closes += 1;
        }}
      />
    );
    const input = screen.getByRole("combobox") as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(/Select a workspace first/)).toBeTruthy();

    // Focus enters the dialog (rAF, as in share-panel) and leaves the opener.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(document.activeElement).toBe(input);

    // Both keys are dispatched through document.activeElement (share-panel's
    // idiom), because "which element the real browser would deliver this to"
    // IS the bug: with a disabled input, focus is still on the opener OUTSIDE
    // an aria-modal dialog, so neither key ever reaches the dialog's React
    // onKeyDown.
    //
    // Tab is asserted as TRAPPED via cancellation, not via activeElement:
    // jsdom never moves focus on a synthetic Tab, so `activeElement` alone
    // would pass against the broken version too. A cancelled event means the
    // trap actually ran — with a disabled input FOCUSABLE_SELECTORS matches
    // nothing and the handler early-returns uncancelled.
    expect(fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" })).toBe(false);
    expect(
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true })
    ).toBe(false);
    expect(document.activeElement).not.toBe(opener);

    // And Escape really does close, as the footer promises.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(closes).toBe(1);

    // Focus restore is only reachable in this state now that focus entered at
    // all — before, the cleanup's focus() was a no-op because it had never
    // moved off the opener.
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

// ---------------------------------------------------------------------------
// The Related section (SEARCH Phase C semantic).
// ---------------------------------------------------------------------------

describe("CommandPalette Related section", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const SEMANTIC_HIT: SearchHit = {
    path: "legal/msa.md",
    score: 0.81,
    snippet: "…the term auto-renews annually…",
    offset: 9042,
  };

  it("renders semantic hits under Related, below Text matches", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }]),
          semantic: () => semanticResponse([SEMANTIC_HIT], true),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");

    const relatedRows = within(screen.getByRole("listbox", { name: "Related" })).getAllByRole("option");
    expect(relatedRows).toHaveLength(1);
    expect(relatedRows[0]!.textContent).toContain("msa.md");
    expect(relatedRows[0]!.textContent).toContain("…the term auto-renews annually…");
    expect(screen.getByText("More documents were related — narrow your search to see them.")).toBeTruthy();

    // Section order in the DOM: Files, then Text matches, then Related — which
    // is also the order the flat keyboard index walks.
    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toEqual(["Documents", "Related"]);
  });

  it("shows a subtle loading row while the first (index-building) query runs", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([]),
          // Never settles: stands in for a first-query server-side index build.
          semantic: () => new Promise<Response>(() => {}),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");
    expect(screen.getByText("Looking for related passages…")).toBeTruthy();

    // Still loading a full minute in — the request must not have been aborted
    // on the text lane's 10s budget.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(screen.getByText("Looking for related passages…")).toBeTruthy();
    // And it stays a status row, never an error.
    expect(screen.queryByText(/unavailable/i)).toBeNull();
  });

  it("explains itself while the workspace is being indexed, instead of going silent", async () => {
    // The cold build no longer blocks the query: the host answers instantly
    // with no hits and `indexing: true`. Rendering that as an empty Related
    // section would be indistinguishable from "nothing is related" — the exact
    // silence users read as the feature being broken — so it gets a row.
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }]),
          semantic: () =>
            new Response(JSON.stringify({ mode: "semantic", hits: [], truncated: false, indexing: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");

    expect(screen.getByText(/Indexing this workspace/)).toBeTruthy();
    // A status row, not an error — there is nothing for the user to fix.
    expect(screen.queryByText(/unavailable/i)).toBeNull();
    // And the other two sections are untouched by it.
    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toEqual(["Documents", "Related"]);
  });

  // Issue #515: a query-led build that is still running answers with what it
  // has indexed so far. Those hits are real, but the list may be incomplete,
  // and the palette must say so rather than let it read as the whole answer.
  function partialSemanticResponse(indexPartial: boolean | undefined): Response {
    return new Response(
      JSON.stringify({
        mode: "semantic",
        hits: [{ path: "legal/msa.md", score: 0.8, snippet: "renewal terms", offset: 2 }],
        truncated: false,
        ...(indexPartial !== undefined ? { indexPartial } : {}),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  it("says 'Still indexing' under non-empty Related results from a partial index", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([]),
          semantic: () => partialSemanticResponse(true),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");

    const note = screen.getByTestId("semantic-index-partial");
    expect(note.textContent).toBe("Still indexing this workspace — showing what's indexed so far.");
    expect(note.getAttribute("role")).toBe("status");
    // The hits themselves still render beneath the Related heading.
    expect(screen.getByRole("listbox", { name: "Related" }).querySelectorAll("[role=option]").length).toBe(1);
    // And it is not the empty-index row.
    expect(screen.queryByText(/Indexing this workspace — related passages/)).toBeNull();
  });

  it("does not say 'Still indexing' when the index is complete", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([]),
          semantic: () => partialSemanticResponse(undefined),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");

    expect(screen.getByRole("listbox", { name: "Related" })).toBeTruthy();
    expect(screen.queryByTestId("semantic-index-partial")).toBeNull();
    expect(screen.queryByText(/Still indexing/)).toBeNull();
  });

  it("stays silent when a BUILT index simply matched nothing", async () => {
    // The negative that keeps the indexing row meaningful: an empty answer with
    // no flag is a real "nothing related", and that must not promise results.
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }]),
          semantic: () => semanticResponse([]),
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");

    expect(screen.queryByText(/Indexing this workspace/)).toBeNull();
    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toEqual(["Documents"]);
  });

  /**
   * The daemon's answer for mode:"semantic" on a host that never wired it — the
   * full shared envelope, because `isErrorEnvelope` rejects a bare
   * `{code, message}` and the store only trusts `detail` on a real envelope.
   */
  function semanticNotAvailableResponse(): Response {
    return new Response(
      JSON.stringify({
        code: "bad_request",
        action: "fix_request",
        message: "Bad request.",
        retryable: false,
        detail: "semantic search is not available",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  it("is simply ABSENT when semantic search is unavailable — no banner, no retry", async () => {
    // 400 is what a host with semantic search unwired returns; the palette must
    // say nothing about it in a section of its own. (With text hits present
    // there is nothing to say at all — see the "No text matches" cases below.)
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }]),
          semantic: semanticNotAvailableResponse,
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    // A query that also ranks file names locally, so the Files section is
    // present to prove the semantic outcome left it alone.
    await typeAndSettleAll("readme");

    expect(screen.queryByRole("listbox", { name: "Related" })).toBeNull();
    expect(screen.queryByText("Related")).toBeNull();
    expect(screen.queryByText(/semantic search is not available/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The name match and the text match are entirely unaffected.
    expect(
      within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option")
    ).toHaveLength(2);
  });

  // Issue #287: the palette said "No documents match." on a host whose own MCP
  // door answered "semantic search is not available" in the same minute. The
  // empty text state now repeats the host's words — and ONLY when the host
  // actually said them.
  describe("the empty Text matches line and the host's own capability statement", () => {
    it("says the host's own words when the host reports semantic search is not available", async () => {
      render(
        <CommandPalette
          ws={WS}
          docs={DOCS}
          request={modeRequest({
            text: () => textResponse([]),
            semantic: semanticNotAvailableResponse,
          })}
          onActivate={() => {}}
          onClose={() => {}}
        />
      );

      await typeAndSettleAll("what could go wrong with this plan");

      expect(
        screen.getByText("No documents match. Semantic search is not available on this DraftMesh.")
      ).toBeTruthy();
      // Still no Related section, no banner of its own, no retry.
      expect(screen.queryByText("Related")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("says 'right now' when a shipped host answers the 501 it actually sends: wired, but it cannot embed", async () => {
      // This is the answer on every shipped DraftMesh (local main.ts and the
      // cloud host both wire a searcher unconditionally): the engine contains
      // an embedder failure as 501 feature_unavailable with the message in
      // `detail`. The 400 above is only reachable on a host composed without
      // a searcher, so without this case the sentence would only ever finish
      // on a test harness.
      render(
        <CommandPalette
          ws={WS}
          docs={DOCS}
          request={modeRequest({
            text: () => textResponse([]),
            semantic: () =>
              new Response(
                JSON.stringify({
                  code: "feature_unavailable",
                  action: "feature_unavailable",
                  message: "Semantic search is not available on this host.",
                  retryable: false,
                  detail: "embedding failed: the local model could not be loaded",
                }),
                { status: 501, headers: { "Content-Type": "application/json" } }
              ),
          })}
          onActivate={() => {}}
          onClose={() => {}}
        />
      );

      await typeAndSettleAll("what could go wrong with this plan");

      expect(
        screen.getByText(
          "No documents match. Semantic search is not available right now on this DraftMesh."
        )
      ).toBeTruthy();
      // Still no Related section, no banner of its own, no retry — and the
      // envelope's technical detail is not put on screen.
      expect(screen.queryByText("Related")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(screen.queryByText(/embedding failed/)).toBeNull();
    });

    it("never turns a detail naming the retired setup verb into an instruction (#1533)", async () => {
      render(
        <CommandPalette
          ws={WS}
          docs={DOCS}
          request={modeRequest({
            text: () => textResponse([]),
            semantic: () =>
              new Response(
                JSON.stringify({
                  code: "feature_unavailable",
                  action: "feature_unavailable",
                  message: "Semantic search is not available on this host.",
                  retryable: false,
                  detail:
                    "semantic model unavailable: semantic search is not installed on this computer, so only file names and text were searched. Text search is unaffected. To add semantic search, run `draftmesh setup --semantic` once (about 500 MB, CPU only, no GPU files).",
                }),
                { status: 501, headers: { "Content-Type": "application/json" } }
              ),
          })}
          onActivate={() => {}}
          onClose={() => {}}
        />
      );

      await typeAndSettleAll("what could go wrong with this plan");

      expect(
        screen.getByText(
          "No documents match. Semantic search is not available right now on this DraftMesh."
        )
      ).toBeTruthy();
      // Hosted-only there is no verb to run, and the detail stays off screen.
      expect(screen.queryByText(/draftmesh setup/)).toBeNull();
      expect(screen.queryByText(/500 MB/)).toBeNull();
      expect(screen.queryByText("Related")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("stays 'No documents match.' when semantic search IS available and matched nothing", async () => {
      render(
        <CommandPalette
          ws={WS}
          docs={DOCS}
          request={modeRequest({
            text: () => textResponse([]),
            semantic: () => semanticResponse([]),
          })}
          onActivate={() => {}}
          onClose={() => {}}
        />
      );

      await typeAndSettleAll("what could go wrong with this plan");

      expect(screen.getByText("No documents match.")).toBeTruthy();
      expect(screen.queryByText(/Semantic search is not available/)).toBeNull();
    });

    it("stays 'No documents match.' on a transient semantic failure — that is not the host saying so", async () => {
      // A 503 is the lane being unavailable, not the host declaring it has no
      // semantic search; claiming the latter would be a different lie.
      render(
        <CommandPalette
          ws={WS}
          docs={DOCS}
          request={modeRequest({
            text: () => textResponse([]),
            semantic: () => new Response("", { status: 503 }),
          })}
          onActivate={() => {}}
          onClose={() => {}}
        />
      );

      await typeAndSettleAll("what could go wrong with this plan");

      expect(screen.getByText("No documents match.")).toBeTruthy();
      expect(screen.queryByText(/Semantic search is not available/)).toBeNull();
    });
  });

  it("walks ONE flat selection across all three sections and Enter activates the semantic hit with its offset", async () => {
    const activated: SearchHit[] = [];
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4321 }]),
          semantic: () => semanticResponse([SEMANTIC_HIT]),
        })}
        onActivate={(hit) => activated.push(hit)}
        onClose={() => {}}
      />
    );

    // A query that also ranks file names locally, so the Files section is
    // present to prove the semantic outcome left it alone.
    await typeAndSettleAll("readme");

    const nameRows = within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option");
    const textRows = within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option");
    const input = screen.getByRole("combobox");

    // Arrow all the way past Files AND Text matches into Related — the only way
    // a per-section index (rather than one flat one) would show.
    for (let i = 0; i < nameRows.length + textRows.length; i += 1) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
    }
    await act(async () => {});
    const relatedRows = within(screen.getByRole("listbox", { name: "Related" })).getAllByRole("option");
    expect(relatedRows[0]!.getAttribute("aria-selected")).toBe("true");
    // aria-activedescendant points at the SAME row — the flat index and the
    // painted rows agree.
    expect(input.getAttribute("aria-activedescendant")).toBe(relatedRows[0]!.id);

    // Enter activates it, offset intact, through the same onActivate path the
    // text hits use — that offset is what the document view reveals.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(activated).toEqual([SEMANTIC_HIT]);

    // ArrowUp walks back across the Related/Text boundary.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    await act(async () => {});
    expect(
      within(screen.getByRole("listbox", { name: "Documents" }))
        .getAllByRole("option")
        .at(-1)!
        .getAttribute("aria-selected")
    ).toBe("true");
  });

  it("activates a semantic row on click too", async () => {
    const activated: SearchHit[] = [];
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([]),
          semantic: () => semanticResponse([SEMANTIC_HIT]),
        })}
        onActivate={(hit) => activated.push(hit)}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("renewal terms");
    const row = within(screen.getByRole("listbox", { name: "Related" })).getAllByRole("option")[0]!;
    fireEvent.mouseDown(row);
    expect(activated).toEqual([SEMANTIC_HIT]);
  });

  it("does not search semantically below its 3-character floor", async () => {
    let semanticCalls = 0;
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={modeRequest({
          text: () => textResponse([]),
          semantic: () => {
            semanticCalls += 1;
            return semanticResponse([SEMANTIC_HIT]);
          },
        })}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettleAll("zq"); // text floor is 2, semantic floor is 3
    expect(semanticCalls).toBe(0);
    expect(screen.queryByRole("listbox", { name: "Related" })).toBeNull();
    // The text lane DID run at two characters — the floors are independent.
    expect(screen.getByText("No documents match.")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// useWorkspaceDocs — the drained list the palette ranks against.
// ---------------------------------------------------------------------------

describe("useWorkspaceDocs", () => {
  it("reports loading (not an empty workspace) while the first page is in flight", async () => {
    let releasePage: (() => void) | null = null;
    const deferred = new Promise<Response>((resolve) => {
      releasePage = () => resolve(docsPageResponse(DOCS, null));
    });
    const treeStore = createDocTreeStore({
      request: async (path) =>
        path.includes("/docs") ? await deferred : Promise.reject(new Error(path)),
    });

    const { result } = renderHook(() => useWorkspaceDocs(treeStore, WS));

    // First tick: the store hasn't even been created yet (ensureWorkspace runs
    // in an effect) — `idle`, which is still "not answered", never "empty".
    expect(result.current.docs).toEqual([]);
    expect(result.current.loading).toBe(true);

    await act(async () => {
      releasePage?.();
      await deferred;
    });
    expect(result.current.docs.map((d) => d.path)).toEqual(DOCS.map((d) => d.path));
    expect(result.current.loading).toBe(false);
  });

  it("stays quiet — no store, no request — when no workspace is passed", async () => {
    const treeStore = createDocTreeStore({
      request: async (path) => {
        throw new Error(`unexpected request: ${path}`);
      },
    });
    const { result } = renderHook(() => useWorkspaceDocs(treeStore, null));
    await act(async () => {});
    expect(result.current.docs).toEqual([]);
    // Not "loading": nothing was asked for, so nothing is pending.
    expect(result.current.loading).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The pending-offset reveal gate in DocumentView.
//
// Unit-tested through the extracted pure helper rather than a mounted
// DocumentView: CM6 reports zero geometry in jsdom, so a mount could only ever
// prove "did not throw" — it could not distinguish revealing at the right
// offset from revealing at the wrong one, which is the whole point of these
// clauses.
// ---------------------------------------------------------------------------

describe("resolvePendingOffsetReveal", () => {
  const pending = { ws: WS, path: "guide.md", offset: 10 };
  const loaded = { status: "loaded", ws: WS, path: "guide.md", content: "0123456789abc" };
  const seed = { key: `${WS}::guide.md` };

  it("reveals once the doc is loaded and its editor seed is mounted", () => {
    expect(resolvePendingOffsetReveal(pending, loaded, seed)).toEqual({
      action: "reveal",
      offset: 10,
    });
  });

  it("waits while nothing is pending, the doc is still loading, or the seed lags", () => {
    expect(resolvePendingOffsetReveal(null, loaded, seed)).toEqual({ action: "wait" });
    expect(resolvePendingOffsetReveal(pending, { status: "loading" }, seed)).toEqual({
      action: "wait",
    });
    // The read store flips to "loaded" a render before the seed effect mounts
    // the new EditorSurface — revealing there silently no-ops.
    expect(resolvePendingOffsetReveal(pending, loaded, null)).toEqual({ action: "wait" });
    expect(
      resolvePendingOffsetReveal(pending, loaded, { key: `${WS}::other.md` })
    ).toEqual({ action: "wait" });
  });

  it("waits when the open document is a different path or a different workspace", () => {
    expect(
      resolvePendingOffsetReveal(pending, { ...loaded, path: "other.md" }, {
        key: `${WS}::other.md`,
      })
    ).toEqual({ action: "wait" });
    // Same relative path, different workspace — the collision the deep-link
    // guard exists for.
    const otherWs = "01WSOTHERBBBBBBBBBBBBBBBBB";
    expect(
      resolvePendingOffsetReveal(pending, { ...loaded, ws: otherWs }, {
        key: `${otherWs}::guide.md`,
      })
    ).toEqual({ action: "wait" });
  });

  it("drops an out-of-range offset instead of handing it to CM6", () => {
    // scrollIntoView THROWS past the document end, inside a rAF where React
    // cannot catch it — a doc that shrank between search and open lands here.
    expect(
      resolvePendingOffsetReveal({ ...pending, offset: 9_999 }, loaded, seed)
    ).toEqual({ action: "drop" });
    expect(resolvePendingOffsetReveal({ ...pending, offset: -1 }, loaded, seed)).toEqual({
      action: "drop",
    });
    // Exactly at the end is a legal CM6 position.
    expect(
      resolvePendingOffsetReveal({ ...pending, offset: loaded.content.length }, loaded, seed)
    ).toEqual({ action: "reveal", offset: loaded.content.length });
  });
});

// ---------------------------------------------------------------------------
// The Cmd/Ctrl-K accelerator, against the real shell
// ---------------------------------------------------------------------------

describe("Cmd/Ctrl-K accelerator", () => {
  const WS_SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });

  async function bootShell(): Promise<ConnectionStore> {
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: mswFetch(
        http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse(DOCS, null)),
        http.get("*/v1/workspaces", () => workspacesResponse([WS_SUMMARY])),
        http.get("*/v1/info", () => infoResponse())
      ),
    });
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await waitFor(() => {
      expect(screen.getByTestId("protected-shell")).toBeTruthy();
    });
    return store;
  }

  it("opens on Cmd-K, closes on Escape, and toggles closed on a second Cmd-K", async () => {
    await bootShell();
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();

    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const dialog = await screen.findByRole("dialog", { name: "Search this workspace" });
    expect(dialog).toBeTruthy();

    // The drained doc list is already in memory, so name hits are instant.
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "read" } });
    });
    expect(
      within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option")[0]!.textContent
    ).toContain("readme.md");

    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();

    // Ctrl-K opens it too, and a second one toggles it shut.
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(screen.getByRole("dialog", { name: "Search this workspace" })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();
  });

  it("does not open over another modal dialog", async () => {
    await bootShell();

    // Stand in for any of the app's modals (share panel, unregister,
    // duplicate-workspace) — the guard is a DOM query, not a state flag,
    // precisely because SharePanel lives inside DocumentView where the shell
    // cannot see it.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);

    const evt = new KeyboardEvent("keydown", { key: "k", metaKey: true, cancelable: true, bubbles: true });
    await act(async () => {
      document.dispatchEvent(evt);
    });
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();
    // And the key is left alone rather than swallowed.
    expect(evt.defaultPrevented).toBe(false);

    modal.remove();
  });
});

// ---------------------------------------------------------------------------
// Issue #228: a text sweep that ran out of its wall-clock budget.
//
// The palette's job here is a single sentence, and getting it wrong is worse
// than saying nothing: an empty partial result looks exactly like "nothing in
// this workspace matches", which is the answer a user acts on.
// ---------------------------------------------------------------------------

function partialTextResponse(hits: SearchHit[], truncated = false): Response {
  return new Response(
    JSON.stringify({ mode: "text", hits, truncated, partial: true, notSearched: 12 }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("command palette — partial text sweeps (issue #228)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("says some documents were not searched, even with hits on screen", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() =>
          partialTextResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }])
        )}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettle("api");

    expect(screen.getByTestId("text-partial").textContent).toBe(
      "Some documents were not searched — try again."
    );
  });

  it("says it with NO hits too — the case an empty list would misreport", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={[]}
        request={searchRequest(() => partialTextResponse([]))}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettle("zzzznothing");

    expect(screen.getByText("No documents match.")).toBeTruthy();
    expect(screen.queryByTestId("text-partial")).not.toBeNull();
  });

  it("suppresses 'narrow your search', which cannot help an unread document", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() =>
          partialTextResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }], true)
        )}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettle("api");

    expect(screen.queryByText("More documents matched — narrow your search to see them.")).toBeNull();
    expect(screen.queryByTestId("text-partial")).not.toBeNull();
  });

  it("a complete sweep shows no partial line at all", async () => {
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() =>
          textResponse([{ path: "deep/guide.md", score: 0.5, snippet: "…api…", offset: 4 }])
        )}
        onActivate={() => {}}
        onClose={() => {}}
      />
    );

    await typeAndSettle("api");

    expect(screen.queryByTestId("text-partial")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Epic #406: sections, the two empty-query lanes, and the quiet lane.
//
// All of it against <CommandPalette> directly. The shell's job is to BUILD
// these props under the right gates (shell-shortcuts.test.tsx); the palette's
// job is to order, filter and focus what it is handed, which is what is
// asserted here. No fake timers: nothing below crosses a debounce.
// ---------------------------------------------------------------------------

describe("CommandPalette sections (epic #406)", () => {
  const request = vi.fn(async () => new Response("{}")) as unknown as DaemonRequest;

  function row(id: string, label: string, over?: Partial<PaletteRow>): PaletteRow {
    return { id, label, onActivate: () => {}, ...over };
  }

  function renderPalette(over?: Partial<Parameters<typeof CommandPalette>[0]>): void {
    render(
      <CommandPalette
        ws={WS}
        docs={[]}
        request={request}
        onActivate={() => {}}
        onClose={() => {}}
        {...over}
      />
    );
  }

  it("shows Waiting on you above Recent documents on an empty query, and no verbs", () => {
    renderPalette({
      waiting: [row("w1", "Priya Raman", { avatar: "PR", detail: "requested your sign-off · personas.md", right: "2h" })],
      recents: [row("r1", "Personas", { icon: "doc", detail: "requirements/personas.md", right: "yesterday" })],
      sections: [{ id: "workspace", heading: "Workspace", rows: [row("n", "New document")] }],
    });

    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toEqual(["Waiting on you", "Recent documents"]);
    // The opening screen is NOT a dump of every verb in the app…
    expect(screen.queryByRole("option", { name: /New document/ })).toBeNull();
    // …and the "type to search" prompt stands down when there is real content.
    expect(screen.queryByText("Type to search titles, file names and text.")).toBeNull();
    expect(screen.getByRole("option", { name: /Priya Raman/ })).toBeTruthy();
    expect(document.body.textContent).toContain("requested your sign-off · personas.md");
    expect(document.body.textContent).toContain("2h");
  });

  it("omits an empty lane entirely rather than heading an empty list", () => {
    renderPalette({ recents: [row("r1", "Personas", { icon: "doc" })] });

    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toEqual(["Recent documents"]);
    expect(headings).not.toContain("Waiting on you");
  });

  it("shows up to 8 recent documents on an empty query (issue #883 AC 13)", () => {
    const recents = Array.from({ length: 10 }, (_, i) => row(`r${i}`, `Recent doc ${i}`, { icon: "doc" }));
    renderPalette({ recents });
    const lane = screen.getByRole("listbox", { name: "Recent documents" });
    const options = within(lane).getAllByRole("option");
    expect(options).toHaveLength(8);
    expect(options[7]?.textContent).toContain("Recent doc 7");
    expect(within(lane).queryByRole("option", { name: /Recent doc 8/ })).toBeNull();
  });

  it("keeps the Files prompt when there is nothing else to open with", () => {
    renderPalette({ waiting: [], recents: [] });
    expect(screen.getByText("Type to search titles, file names and text.")).toBeTruthy();
  });

  it("drops both lanes the moment the user types", () => {
    renderPalette({
      waiting: [row("w1", "Priya Raman", { avatar: "PR" })],
      recents: [row("r1", "Personas", { icon: "doc" })],
      sections: [{ id: "workspace", heading: "Workspace", rows: [row("n", "New document")] }],
    });

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "new" } });

    expect(screen.queryByRole("option", { name: /Priya Raman/ })).toBeNull();
    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).not.toContain("Recent documents");
    expect(headings).toContain("Workspace");
  });

  it("renders the caller's sections in order, filtered by label, with shortcut hints", () => {
    renderPalette({
      sections: [
        {
          id: "this-document",
          heading: "This document — Personas",
          rows: [
            row("view-source", "View markdown source", { shortcut: "⌘⇧M" }),
            row("version-history", "Version history"),
            row("export", "Export as Word (.docx)"),
          ],
        },
        { id: "workspace", heading: "Workspace", rows: [row("new", "New document", { shortcut: "⌘N" })] },
      ],
    });

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "version" } });

    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toContain("This document — Personas");
    // The Workspace section had no matching row, so it is gone — not empty.
    expect(headings).not.toContain("Workspace");
    expect(screen.getByRole("option", { name: /Version history/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /View markdown source/ })).toBeNull();

    // A matching row prints its key, from the same string the menu row uses.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "source" } });
    expect(screen.getByRole("option", { name: /View markdown source/ }).textContent).toContain("⌘⇧M");
  });

  it("has no This document section at all when the shell registered nothing", () => {
    // The shell passes no such section when `onRegisterCommands(null)` has
    // fired (document closed) — the palette must not invent a heading for it.
    renderPalette({
      sections: [{ id: "workspace", heading: "Workspace", rows: [row("new", "New document")] }],
    });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "new" } });

    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings.some((h) => h?.startsWith("This document"))).toBe(false);
    expect(screen.getByRole("option", { name: /New document/ })).toBeTruthy();
  });

  it("holds a quiet section back until the in-workspace sections have answered", () => {
    const quiet = {
      id: "other-workspaces",
      heading: "Other workspaces",
      quiet: true,
      rows: [row("ws2", "Notes")],
    };
    renderPalette({
      sections: [
        // Deliberately does NOT match "N" — the point of the case is a query
        // the in-workspace sections could not answer.
        { id: "workspace", heading: "Workspace", rows: [row("home", "Go home")] },
        quiet,
      ],
    });

    // One character, and nothing in-workspace matched: the quiet lane waits.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "N" } });
    expect(
      Array.from(document.querySelectorAll("h2")).map((h) => h.textContent)
    ).not.toContain("Other workspaces");

    // Two characters is specific enough to have meant it.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "No" } });
    expect(
      Array.from(document.querySelectorAll("h2")).map((h) => h.textContent)
    ).toContain("Other workspaces");
  });

  it("offers a quiet section beside an in-workspace section that DID answer", () => {
    renderPalette({
      sections: [
        { id: "workspace", heading: "Workspace", rows: [row("new", "Notebook")] },
        { id: "other-workspaces", heading: "Other workspaces", quiet: true, rows: [row("ws2", "Notes")] },
      ],
    });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "N" } });

    const headings = Array.from(document.querySelectorAll("h2")).map((h) => h.textContent);
    expect(headings).toContain("Workspace");
    expect(headings).toContain("Other workspaces");
  });

  it("surfaces an exactMatchOnly row only on the exact query", () => {
    renderPalette({
      sections: [
        {
          id: "session",
          heading: "Session",
          rows: [row("sign-out", "Sign out", { exactMatchOnly: true, destructive: true })],
        },
      ],
    });

    // A substring is not enough — "sign" is what someone types on the way to
    // "Sign-off flow", and the row that ends the session must not appear there.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "sign" } });
    expect(screen.queryByRole("option", { name: "Sign out" })).toBeNull();

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "  Sign Out " } });
    expect(screen.getByRole("option", { name: "Sign out" })).toBeTruthy();
  });

  it("walks ONE flat selection from the lanes through the sections", () => {
    const first = vi.fn();
    const second = vi.fn();
    renderPalette({
      recents: [row("r1", "Personas", { icon: "doc", onActivate: first })],
      waiting: [row("w1", "Priya Raman", { avatar: "PR", onActivate: second })],
    });

    // Waiting is rendered first, so it owns index 0 — and the default lands
    // there, not on whichever list happened to be built first.
    const dialog = screen.getByRole("dialog", { name: "Search this workspace" });
    const input = screen.getByRole("combobox");
    expect(input.getAttribute("aria-activedescendant")).toBe("dm-palette-opt-0");
    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("dm-palette-opt-1");
    fireEvent.keyDown(dialog, { key: "Enter" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it("activates a section row on click", () => {
    const run = vi.fn();
    renderPalette({
      sections: [{ id: "workspace", heading: "Workspace", rows: [row("new", "New document", { onActivate: run })] }],
    });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "new" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /New document/ }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("prints the board's footer legend", () => {
    renderPalette({});
    const text = document.body.textContent ?? "";
    expect(text).toContain("↑↓ move");
    expect(text).toContain("↩ open");
    expect(text).toContain("esc close");
  });

  it("invites a jump, not only a search, in the input placeholder", () => {
    renderPalette({});
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Search or jump to…");
  });
});

// ---------------------------------------------------------------------------
// Issue #468: snippets are shown as text, not as Markdown source
// ---------------------------------------------------------------------------

describe("command palette — snippet text (issue #468)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const RAW =
    '**Retention** is covered in [the policy](specs/policy.md) <!-- @draftmesh{"v":1,"id":"c-1","kind":"comment"} --> and `api` calls';

  it("strips emphasis, link syntax and marker envelopes from a Markdown hit's snippet", async () => {
    const activated: SearchHit[] = [];
    render(
      <CommandPalette
        ws={WS}
        docs={DOCS}
        request={searchRequest(() => textResponse([{ path: "deep/guide.md", score: 0.5, snippet: RAW, offset: 4 }]))}
        onActivate={(hit) => activated.push(hit)}
        onClose={() => {}}
      />
    );
    await typeAndSettle("retention");

    const row = within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option")[0]!;
    const text = row.textContent ?? "";
    expect(text).toContain("Retention is covered in the policy");
    expect(text).toContain("api calls");
    expect(text).not.toContain("**");
    expect(text).not.toContain("](");
    expect(text).not.toContain("<!--");
    expect(text).not.toContain("@draftmesh");
    expect(text).not.toContain("`");

    // Display only: activation still hands over the untouched hit.
    fireEvent.mouseDown(row);
    expect(activated[0]?.snippet).toBe(RAW);
  });

  it("leaves a non-Markdown hit's snippet as sent", () => {
    expect(paletteSnippetText({ path: "notes/page.html", score: 1, snippet: "a *b* c" })).toBe("a *b* c");
    expect(paletteSnippetText({ path: "a.md", score: 1, snippet: "a *b* c" })).toBe("a b c");
    expect(paletteSnippetText({ path: "a.md", score: 1 })).toBeNull();
    expect(paletteSnippetText({ path: "a.md", score: 1, snippet: "**" })).toBeNull();
  });

  it("drops a heading prefix the collapsed window left mid-line, keeping hashtags", () => {
    // The two snippets from the 2026-09-24 focus group (Maya, ⌘K "scoped").
    expect(
      paletteSnippetText({ path: "d/0002.md", score: 1, snippet: "# 0002 — Scoped tokens for workers" })
    ).toBe("0002 — Scoped tokens for workers");
    expect(
      paletteSnippetText({
        path: "docs/architecture.md",
        score: 1,
        snippet: "![Worker lifecycle](worker-lifecycle.png) ## Retries use #backoff in C#",
      })
    ).toBe("Worker lifecycle Retries use #backoff in C#");
  });
});

// ---------------------------------------------------------------------------
// Issue #770: a document is named by its TITLE in the palette, as on the
// landing and the phone inbox. The shell resolves titles for the Waiting and
// Recent rows (palette-doc-titles.test.tsx proves that seam through <App/>);
// here: the component paints a title-first row with the path beside it, and
// the Files lane — where a typed query lands, since both empty-query lanes
// stand down on the first keystroke — finds a document by a title word as
// well as by a path fragment, falling back to the bare path when untitled.
// ---------------------------------------------------------------------------

describe("command palette — document titles (issue #770)", () => {
  const TITLED: DocListItem = {
    path: "specs/agent-memory-design.md",
    title: "Team memory and shared standards for agents",
  };
  const UNTITLED: DocListItem = { path: "notes/scratch-pad.md" };
  const BLANK_TITLE: DocListItem = { path: "notes/blank-title.md", title: "   " };
  const TITLE_DOCS: DocListItem[] = [TITLED, UNTITLED, BLANK_TITLE];

  function renderWithDocs(over?: Partial<Parameters<typeof CommandPalette>[0]>): void {
    render(
      <CommandPalette
        ws={WS}
        docs={TITLE_DOCS}
        request={searchRequest(() => textResponse([]))}
        onActivate={() => {}}
        onClose={() => {}}
        {...over}
      />
    );
  }

  async function type(query: string): Promise<void> {
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
    });
  }

  function filesOptions(): HTMLElement[] {
    const files = screen.queryByRole("listbox", { name: "Documents" });
    return files === null ? [] : within(files).queryAllByRole("option");
  }

  it("paints Waiting and Recent rows title-first, with the path as the quieter detail", () => {
    renderWithDocs({
      waiting: [
        {
          id: "w1",
          label: TITLED.title as string,
          avatar: "DW",
          detail: `${TITLED.path} · Dana Whitfield assigned this to you`,
          onActivate: () => {},
        },
      ],
      recents: [
        { id: "r1", label: TITLED.title as string, icon: "doc", detail: TITLED.path, onActivate: () => {} },
      ],
    });

    const waiting = screen.getByRole("listbox", { name: "Waiting on you" });
    const waitingRow = within(waiting).getByRole("option", { name: /Team memory and shared standards/ });
    // The title is the row's first (primary) text; the path follows it.
    const waitingSpans = Array.from(waitingRow.querySelectorAll("span")).map((s) => s.textContent);
    expect(waitingSpans.indexOf(TITLED.title as string)).toBeGreaterThanOrEqual(0);
    expect(waitingRow.textContent?.indexOf(TITLED.title as string)).toBeLessThan(
      waitingRow.textContent?.indexOf(TITLED.path) ?? -1
    );

    const recents = screen.getByRole("listbox", { name: "Recent documents" });
    const recentRow = within(recents).getByRole("option", { name: /Team memory and shared standards/ });
    expect(recentRow.textContent?.indexOf(TITLED.title as string)).toBeLessThan(
      recentRow.textContent?.indexOf(TITLED.path) ?? -1
    );
  });

  it("finds a document by a word of its title, and shows that title under the path", async () => {
    renderWithDocs();
    await type("standards");

    const options = filesOptions();
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain(TITLED.path.replace("specs/", ""));
    expect(options[0]?.querySelector("[data-dm-palette-title]")?.textContent).toBe(TITLED.title);
  });

  it("matches every typed title word, in any order, but not a loose subsequence", async () => {
    renderWithDocs();
    await type("agents team");
    expect(filesOptions()).toHaveLength(1);

    // "tmsa" is a subsequence of the title but no word of it: no title hit,
    // and no path has those letters in order either.
    await type("tmsa");
    expect(filesOptions()).toHaveLength(0);
  });

  it("still finds a document by a path fragment", async () => {
    renderWithDocs();
    await type("scratch");

    const options = filesOptions();
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("scratch-pad.md");
  });

  it("falls back to the file name when the title is missing or blank", async () => {
    renderWithDocs();
    // Path fragment shared by both untitled docs.
    await type("notes/");

    const options = filesOptions();
    const names = (): (string | null | undefined)[] =>
      filesOptions().map((o) => o.querySelector("[data-dm-palette-title]")?.textContent);
    expect(options).toHaveLength(2);
    expect(names()).toEqual(["blank-title.md", "scratch-pad.md"]);

    // A blank title is not a title: its whitespace never matches a query.
    await type("blank");
    expect(names()).toEqual(["blank-title.md"]);
  });
});

// ---------------------------------------------------------------------------
// P5 shell-wiring: the shell's "Settings" lane. Shown to every caller (owner
// gating lives inside each section); each row opens `?settings=<section>`.
// ---------------------------------------------------------------------------

describe("command palette — Settings rows (P5)", () => {
  const WS_SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });

  async function bootAndOpen(): Promise<HTMLElement> {
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: mswFetch(
        http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse(DOCS, null)),
        http.get("*/v1/workspaces", () => workspacesResponse([WS_SUMMARY])),
        http.get("*/v1/info", () => infoResponse())
      ),
    });
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await screen.findByTestId("protected-shell");
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    return screen.findByRole("dialog", { name: "Search this workspace" });
  }

  async function query(dialog: HTMLElement, text: string): Promise<void> {
    await act(async () => {
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: text } });
    });
  }

  it("lists Members, Agents and tokens, Workspace policy and Storage, in that order", async () => {
    const dialog = await bootAndOpen();
    // Caller sections answer a query, never the empty opening screen; every
    // label carries an "s".
    await query(dialog, "s");
    const lane = await within(dialog).findByRole("listbox", { name: "Settings" });
    expect(within(lane).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Members",
      "Agents and tokens",
      "Workspace policy",
      "Storage",
    ]);
  });

  it.each([
    ["Members", "members"],
    ["Agents and tokens", "agents"],
    ["Workspace policy", "policy"],
    ["Storage", "storage"],
  ])("'%s' closes the palette and opens ?settings=%s", async (label, section) => {
    const dialog = await bootAndOpen();
    await query(dialog, label);
    const lane = await within(dialog).findByRole("listbox", { name: "Settings" });
    const row = within(lane).getAllByRole("option").find((o) => o.textContent === label);
    expect(row).toBeTruthy();
    // Rows activate on mousedown (the palette keeps focus in its input).
    await act(async () => {
      fireEvent.mouseDown(row!);
    });
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();
    expect(new URLSearchParams(window.location.search).get("settings")).toBe(section);
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Where search looks, spelling, and the preview
// ---------------------------------------------------------------------------

describe("command palette — one result per document", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const titled = [
    { path: "product/pricing.md", title: "Pricing and plans" },
    { path: "product/roadmap.md", title: "Roadmap" },
    { path: "notes/call.md", title: "Customer call" },
  ];
  const options = (): HTMLElement[] =>
    within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option");

  /** Answers listings, documents and text searches for two workspaces; records what was asked. */
  function world(search: (ws: string, body: Record<string, unknown>) => unknown) {
    const asked: { url: string; body: Record<string, unknown> }[] = [];
    const request: DaemonRequest = async (input, init) => {
      const url = String(input);
      const ws = /workspaces\/([^/]+)/.exec(url)?.[1] ?? "";
      const json = (value: unknown): Response =>
        new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (url.includes("/search")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        asked.push({ url, body });
        if (body["mode"] === "semantic") return json({ mode: "semantic", hits: [], truncated: false });
        return json({ mode: "text", hits: [], truncated: false, ...(search(ws, body) as object) });
      }
      asked.push({ url, body: {} });
      return json({ docs: [{ path: "deals/acme.md", title: "Acme pricing" }], nextCursor: null });
    };
    return { request, asked };
  }

  function open(request: DaemonRequest, onActivate = vi.fn()) {
    render(
      <CommandPalette
        ws={WS}
        docs={titled}
        folder="product"
        workspaces={[
          { ws: WS, name: "Handbook" },
          { ws: "ws-2", name: "Sales" },
        ]}
        request={request}
        onActivate={onActivate}
        onClose={() => {}}
      />
    );
    return onActivate;
  }

  it("shows a document found by title and by text once, with the words marked and the text's place to open", async () => {
    const hit = { path: "product/pricing.md", score: 1, snippet: "our pricing starts at", offset: 42 };
    const onActivate = open(world(() => ({ hits: [hit] })).request);
    await typeAndSettleAll("pricing");

    expect(options()).toHaveLength(1);
    expect([...options()[0]!.querySelectorAll("mark")].map((m) => m.textContent)).toEqual([
      "Pricing",
      "pricing",
      "pricing",
    ]);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(onActivate.mock.calls[0]?.[0]).toMatchObject({ path: "product/pricing.md", offset: 42 });
    expect(onActivate.mock.calls[0]?.[1]).toBe(WS);
  });

  it("says which spelling it searched for", async () => {
    open(
      world(() => ({ correctedQuery: "customer", hits: [{ path: "notes/call.md", score: 1, snippet: "a customer" }] })).request
    );
    await typeAndSettleAll("custommer");
    expect(document.querySelector("[data-dm-palette-corrected]")?.textContent).toBe(
      "Nothing matches “custommer”. Showing results for customer."
    );
    expect(options()).toHaveLength(1);
  });

  it("'This folder' narrows names here and text on the host", async () => {
    const { request, asked } = world(() => ({}));
    open(request);
    await typeAndSettleAll("ca");
    expect(options()[0]!.textContent).toContain("Customer call");

    fireEvent.click(screen.getByRole("button", { name: "This folder: product" }));
    await typeAndSettleAll("roadmap");
    expect(options().map((o) => o.title)).toEqual(["product/roadmap.md"]);
    expect(asked.filter((a) => a.body["query"] === "roadmap").map((a) => a.body["folder"])).toEqual([
      "product",
      "product",
    ]);
  });

  it("'All workspaces' names each workspace and opens the document there", async () => {
    const onActivate = open(world(() => ({})).request);
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    await typeAndSettleAll("pricing");
    const sales = options().find((o) => o.textContent?.includes("Sales"))!;
    expect(sales.textContent).toContain("Sales › deals › acme.md");
    fireEvent.mouseDown(sales);
    expect(onActivate).toHaveBeenCalledWith(expect.objectContaining({ path: "deals/acme.md" }), "ws-2");
  });

  it("keeps the chosen document selected when text matches arrive above it", async () => {
    open(world(() => ({ hits: [{ path: "notes/call.md", score: 1, snippet: "rdm" }] })).request);
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "rdm" } });
    });
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const chosen = (): string | undefined => options().find((o) => o.getAttribute("aria-selected") === "true")?.title;
    expect(chosen()).toBe("product/roadmap.md");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE);
    });
    expect(options()[0]!.title).toBe("notes/call.md");
    expect(chosen()).toBe("product/roadmap.md");
  });
});
