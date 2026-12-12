// @vitest-environment jsdom
//
// WEB north-star acceptance test (editor rebuild plan, Task 2.3): a comment
// added on text the user JUST typed, plus a bold applied to a word that is
// ALSO commented, must both survive an auto-save + reload with byte-fidelity.
// This is the test that kills "bug a" (comment-on-just-typed silently
// dropped) and "bug b" (bold reverted when a comment exists nearby).
//
// Task 3.1 (the document-view.tsx cutover) landed WITHOUT wiring `EditorShell`
// into <App/> — document-view.tsx composes the same underlying primitives
// directly instead (see its own module doc comment). This test is kept
// against `EditorShell` (a smaller, from-scratch composition of the same
// editor/store layer) as a fast, focused regression guard on that shared
// layer with stubbed stores — not as a claim that `EditorShell` is what ships.
//
// Review iteration 1 (marker-byte divergence BLOCKING fix): `EditorShell` no
// longer fabricates its own marker bytes on a successful add — it adopts
// whatever the daemon's canonical content turns out to be, via
// `docReadStore.silentRefresh()` (see use-marker-op-adopt.ts and
// editor-shell.tsx's module doc comment). This test's fake daemon therefore
// actually persists the marker into its `currentContent` on POST — the same
// "GET must reflect what POST/PATCH just wrote" contract the real daemon and
// apps/web/e2e/harness/editor-shell.tsx's fake both honor — rather than
// returning a canned, content-blind marker echo.
//
// SPIKE-ER-01 found that CM6 collapses native mouse/DOM text selection made
// directly against rendered content, and that fireEvent-driven typing/clicks
// against a real CM6 `contentDOM` are unreliable under jsdom. Per the plan's
// task text, this test drives the CM6 EditorView IMPERATIVELY (dispatching
// changes/selections directly) for anything CM-selection-shaped, while
// keeping every ASSERTION on user-visible output: rendered text, the
// `AnnotationMargin` chip (see the P1-1 note below), absence of raw
// "@draftmesh" bytes in the DOM, and the literal bytes captured in the
// auto-save PUT body.
//
// #1460 U4 note: the rendered CodeMirror surface is gone (View is on
// ProseMirror), so `EditorShell` shows the raw buffer — the "code" surface —
// and a marker's `<!-- @draftmesh{} -->` bytes are plain CM6 text there. The
// user-visible representation of a marker this test asserts on is
// `AnnotationMargin`'s own chip (`data-dm-marker-id` on a `role="listitem"`),
// and the bold is asserted in the buffer bytes.
//
// Fake timers are installed BEFORE any edit (mirroring
// document-view-autosave.test.tsx) so every debounce timer armed by
// scheduler.onEdit() is a *fake* timer from the start — arming one under real
// timers and then switching to fake timers would orphan it (fake timers only
// patch `setTimeout` going forward; a timer already scheduled under the real
// implementation keeps running on the real clock and would never fire via
// `vi.advanceTimersByTimeAsync`). Only `setTimeout`/`clearTimeout` are faked
// (not requestAnimationFrame/Date) so CM6's own internal scheduling is
// unaffected — CM6 paints synchronously inside `view.dispatch`, so this is
// safe either way, but scoping the fake-timer surface is the same discipline
// the rest of the suite uses.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { parseMarkers, serializeMarker } from "@draftmesh/contracts";
import { EditorShell } from "../../src/editor/editor-shell";
import { createDocReadStore, type DocReadStore } from "../../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../../src/workspaces/doc-save-store";
import { createMarkerOpStore } from "../../src/workspaces/marker-op-store";
import type { DaemonRequest } from "../../src/connection/connection-store";
import { docReadResponse, docSaveResponse, markerAddResponse, marker } from "../helpers";
import { http } from "msw";
import { mswFetch } from "../msw-fetch";
import { endSelectionGesture } from "../cm-test-utils";

const WS = "01WSTHESIS0000000000000AA";
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nThe quick brown fox.";
const DOC_VERSION_V0 = "V0";

/** Wraps a fetch-shaped stub as a `DaemonRequest` (no connection-store/token
 *  plumbing needed — this test is deliberately below the <App/> level). */
function buildRequest(fetchFn: typeof fetch): DaemonRequest {
  return (path, init) => fetchFn(new URL(path, "http://localhost").toString(), init as RequestInit | undefined);
}

/** Advance the fake clock by 0ms, `times` times — each hop lets one pending
 *  microtask (an `await` inside the fetch-mock chain) resolve, without ever
 *  approaching the 800ms auto-save debounce. Needed because the shell fires
 *  marker submission fire-and-forget (`void handleSubmitComment(...)`) from a
 *  synchronous click handler, so there is no single promise the test can
 *  `await` directly. */
async function flushMicrotasks(times = 15): Promise<void> {
  for (let i = 0; i < times; i++) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function openInto(store: DocReadStore, ws: string, path: string): Promise<{ content: string; versionId: string }> {
  await act(async () => {
    await store.open(ws, path);
  });
  const state = store.getState();
  if (state.status !== "loaded") throw new Error(`expected loaded, got ${state.status}`);
  return { content: state.content, versionId: state.versionId };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Slice 1 thesis: comment-on-just-typed + bold-a-commented-word survive save/reload", () => {
  it("nothing is dropped across a comment, a bold, an auto-save, and a reload", async () => {
    // --- Fake daemon: PUT persists into currentContent/currentVersion; GET
    // always reflects the latest persisted bytes (read-your-writes, mirroring
    // the real daemon). The marker-add POST ALSO actually splices the marker
    // into currentContent (review iteration 1 — see file header): the client
    // no longer trusts its own splice, it adopts whatever the subsequent GET
    // (docReadStore.silentRefresh()) returns, so this fake must be honest
    // about what it persisted. Deliberately NOT reproducing the real daemon's
    // markdown-structural-safety/own-line relocation — that belongs to the
    // host's own store suites, not this stub. ---
    let currentContent = DOC_CONTENT;
    let currentVersion = DOC_VERSION_V0;
    const puts: string[] = [];
    let markerCounter = 0;

    const inner = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: currentContent, versionId: currentVersion })
      ),
      http.put(`*/v1/workspaces/${WS}/docs/${DOC_PATH}`, () => {
        currentVersion = `V-save-${puts.length + 1}`;
        return docSaveResponse(currentVersion);
      })
    );

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const method = ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
      const url = new URL(String(input), "http://localhost");

      if (method === "PUT") {
        const bodyText = String((init as RequestInit | undefined)?.body ?? "");
        try {
          const parsed = JSON.parse(bodyText) as { content?: string };
          if (typeof parsed.content === "string") {
            currentContent = parsed.content;
            puts.push(parsed.content);
          }
        } catch {
          // malformed body — let the routed handler's own contract failure surface
        }
        return inner(input, init);
      }

      if (method === "POST" && url.pathname.endsWith("/markers")) {
        markerCounter += 1;
        const body = JSON.parse(String((init as RequestInit | undefined)?.body ?? "{}")) as {
          anchor?: { spliceByteOffset?: number };
          payload?: { text?: string };
        };
        const offset = Math.max(0, Math.min(body.anchor?.spliceByteOffset ?? 0, currentContent.length));
        const annotation = marker({
          id: `c-${markerCounter}`,
          spliceByteOffset: offset,
          payload: { text: body.payload?.text ?? "" },
        });
        const ser = serializeMarker(annotation);
        if (!ser.ok) throw new Error(`test fake daemon: failed to serialize marker: ${ser.error}`);
        currentContent = currentContent.slice(0, offset) + ser.marker + currentContent.slice(offset);
        currentVersion = `V-marker-${markerCounter}`;
        const reparsed = parseMarkers(currentContent);
        const created = reparsed.annotations.find((a) => a.id === annotation.id) ?? annotation;
        return markerAddResponse(created, currentVersion);
      }

      return inner(input, init);
    });

    const request = buildRequest(fetchFn);
    const docReadStore = createDocReadStore({ request });
    const docSaveStore = createDocSaveStore({ request });
    const markerOpStore = createMarkerOpStore({ request });

    // Fake timers BEFORE any edit — see file header for why this matters.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const opened = await openInto(docReadStore, WS, DOC_PATH);
    expect(opened.content).toBe(DOC_CONTENT);

    let view: EditorView | null = null;
    const { container, unmount } = render(
      <EditorShell
        ws={WS}
        path={DOC_PATH}
        initialDoc={opened.content}
        initialVersionId={opened.versionId}
        docReadStore={docReadStore}
        docSaveStore={docSaveStore}
        markerOpStore={markerOpStore}
        onViewReady={(v) => {
          view = v;
        }}
      />
    );
    expect(view).not.toBeNull();
    const cmView = view as unknown as EditorView;

    // A fresh EditorShell mount defaults to view mode (readOnly CM), where
    // every block always renders as a widget (P1-1: there is no more
    // per-block "active/source" state at all). This test drives the buffer
    // via imperative dispatches (SPIKE-ER-01), which mutate the doc
    // regardless of readOnly — but the Bold command (step 4 below)
    // self-guards on `view.state.readOnly`, so editability still needs to be
    // unlocked via the shell's own "✏️ Edit" control (the harness path under
    // test), not a direct setEditorSurface/readOnly call.
    fireEvent.click(screen.getByRole("button", { name: "Edit document" }));

    // --- Step 1+2: type " jumps" right after "fox." ---
    const afterFox = cmView.state.doc.toString().indexOf("fox.") + "fox.".length;
    act(() => {
      cmView.dispatch({
        changes: { from: afterFox, insert: " jumps" },
        selection: { anchor: afterFox + " jumps".length },
      });
    });
    expect(cmView.state.doc.toString()).toContain("fox. jumps");

    // Review iteration 1 required-fix #1 (ops-start-clean): marker ops may
    // only START on a clean, saved buffer — "Comment on selection" is now
    // disabled while dirty. Advance past the autosave debounce so the
    // just-typed " jumps" is saved BEFORE commenting (this is the flow
    // adjustment the fix's own action plan anticipated: the product
    // invariant is ops-start-clean, not comment-before-save).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    });
    expect(puts.length).toBe(1);
    expect(puts[0]).toContain("fox. jumps");

    // --- Step 3: select "jumps", invoke Comment, submit "verb?". ---
    const jumpsStart = cmView.state.doc.toString().indexOf("jumps");
    const jumpsEnd = jumpsStart + "jumps".length;
    act(() => {
      cmView.dispatch({ selection: { anchor: jumpsStart, head: jumpsEnd } });
      cmView.focus();
      // The bubble only appears once the selection GESTURE is over
      // (src/ui/selection-settle.ts); an imperative CM dispatch has no
      // pointer events of its own, so the release is fired explicitly.
      endSelectionGesture();
    });

    // NOTE: plain getByRole, not findByRole/waitFor — RTL's async queries poll
    // via `setTimeout`, which is faked-and-frozen for the whole test (see file
    // header), so they would hang forever. The composer mounts synchronously
    // (fireEvent flushes the triggered setState within its own act()).
    //
    // ENH-3e/3f: with a non-empty selection in edit mode, the SelectionBubble
    // now ALSO renders its own "Comment on selection" 💬 button, so the plain
    // toolbar button is scoped by its own `role="toolbar"` (aria-label
    // "Editor actions") to disambiguate from the bubble's (aria-label
    // "Text formatting") — both invoke the exact same handleCommentClick.
    const toolbar = screen.getByRole("toolbar", { name: "Editor actions" });
    fireEvent.click(within(toolbar).getByRole("button", { name: "Comment on selection" }));
    const composer = screen.getByRole("form", { name: "Add comment" });
    fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
      target: { value: "verb?" },
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
      // Review iteration 1: a successful add now chains a SECOND round trip
      // (docReadStore.silentRefresh()'s GET) before its canonical content is
      // adopted into the buffer — more async hops than the old bare-POST
      // splice, hence the larger flush budget than the file's 15-iteration
      // default.
      await flushMicrotasks(40);
    });

    expect(markerOpStore.getState().status).toBe("succeeded");

    // AnnotationMargin's chip appears (see the file-header note).
    const chip = container.querySelector('[data-dm-marker-id="c-1"]');
    expect(chip).toBeTruthy();
    expect(chip?.textContent ?? "").toContain("verb?");
    // The marker was spliced immediately before the quoted word.
    expect(cmView.state.doc.toString()).toMatch(/<!-- @draftmesh\{.*"text":"verb\?".*\} -->jumps/);

    // --- Step 4: select "quick", bold it. Chip (from step 3) still present. ---
    const docAfterComment = cmView.state.doc.toString();
    const quickStart = docAfterComment.indexOf("quick");
    const quickEnd = quickStart + "quick".length;
    act(() => {
      cmView.dispatch({ selection: { anchor: quickStart, head: quickEnd } });
      cmView.focus();
      endSelectionGesture();
    });
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));

    expect(cmView.state.doc.toString()).toContain("**quick**");
    // The comment chip survives an edit elsewhere in the same buffer.
    expect(container.querySelector('[data-dm-marker-id="c-1"]')).toBeTruthy();

    // --- Step 5: advance the auto-save debounce; assert nothing was dropped
    // from the PUT body. ---
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(puts.length).toBeGreaterThan(0);
    const lastPut = puts[puts.length - 1] as string;
    expect(lastPut).toContain("jumps");
    expect(lastPut).toContain("**quick**");
    expect(lastPut).toMatch(/<!-- @draftmesh\{.*"text":"verb\?".*\} -->jumps/);
    expect(lastPut).toBe(cmView.state.doc.toString()); // byte-identical to the live buffer

    // --- Step 6: simulate reload — a fresh mount re-reading the stub's
    // latest persisted content. ---
    unmount();

    // A real page reload gets entirely fresh JS module state; this test
    // reuses the same store instances for convenience, so reset the
    // marker-op store explicitly — otherwise the fresh EditorShell's fresh
    // `useMarkerOpAdopt` hook would see the leftover "succeeded" state from
    // the add above and kick off a redundant (here harmless, but unwanted)
    // adopt fetch on mount.
    markerOpStore.reset();

    const reopened = await openInto(docReadStore, WS, DOC_PATH);
    expect(reopened.content).toBe(lastPut); // the daemon's "latest" is exactly what was saved

    let view2: EditorView | null = null;
    const { container: container2 } = render(
      <EditorShell
        ws={WS}
        path={DOC_PATH}
        initialDoc={reopened.content}
        initialVersionId={reopened.versionId}
        docReadStore={docReadStore}
        docSaveStore={docSaveStore}
        markerOpStore={markerOpStore}
        onViewReady={(v) => {
          view2 = v;
        }}
      />
    );
    expect(view2).not.toBeNull();

    // The reloaded buffer holds the prose, the bold and the marker.
    expect(container2.textContent ?? "").toContain("jumps");
    const reloadedDoc = (view2 as EditorView | null)?.state.doc.toString() ?? "";
    expect(reloadedDoc).toContain("**quick**");
    expect(reloadedDoc).toMatch(/<!-- @draftmesh\{.*"text":"verb\?".*\} -->jumps/);

    // AnnotationMargin's chip is back too.
    const chip2 = container2.querySelector('[data-dm-marker-id="c-1"]');
    expect(chip2).toBeTruthy();
    expect(chip2?.textContent ?? "").toContain("verb?");
  });
});
