// @vitest-environment node
// Pure module tests — no DOM required (matches doc-save-store.test.ts).
//
// Covered:
//   - the create PUT carries `{ content, baseVersionId: "" }` and reports the versionId
//   - base_required on a RETRY (after an ambiguous attempt) + read-back match
//     → success (our own create landed)
//   - base_required on a FIRST attempt → name-taken with NO read-back, even
//     when the existing bytes equal the seed (#99 — an untouched document
//     holds exactly its own seed)
//   - only ambiguous outcomes (unreachable, malformed 200) arm the retry
//     heal; a definite envelope refusal does not
//   - `knownExisting` suppresses the heal entirely: a path the caller knew was
//     occupied can never hold a create of ours, and it disarms a stale mark
//   - retry base_required + read-back mismatch → name-taken (Open-it, never
//     recover_base copy), and the mismatch disarms the gate — the ambiguity is
//     resolved, our write is provably not there
//   - retry base_required + unreadable read-back → name-taken, gate stays armed
//   - transport failure → unreachable; malformed 200 → malformed-response
//   - path composition, including no double extension and folder handling
//   - the three seeds

import { describe, it, expect, vi } from "vitest";
import {
  CREATABLE_EXTENSIONS,
  composeNewDocPath,
  createDocCreator,
  seedContentFor,
} from "../src/workspaces/doc-create";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  badRequestResponse,
  baseRequiredResponse,
  docReadResponse,
  docSaveResponse,
} from "./helpers";

const WS = "01WSCREATE0000000000000A";

interface CapturedCall {
  path: string;
  method: string | undefined;
  body: string | undefined;
  cache: string | undefined;
}

/** Method-keyed request stub that records every call. */
function stubRequest(handlers: {
  PUT?: () => Response | Promise<Response>;
  GET?: () => Response | Promise<Response>;
}): { request: DaemonRequest; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const request: DaemonRequest = vi.fn<DaemonRequest>(async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body, cache: init?.cache });
    const handler = init?.method === "GET" ? handlers.GET : handlers.PUT;
    if (handler === undefined) throw new Error(`unrouted ${init?.method ?? "GET"} ${path}`);
    return handler();
  });
  return { request, calls };
}

describe("doc-create — createDoc", () => {
  it("PUTs an empty base and reports the new versionId", async () => {
    const { request, calls } = stubRequest({ PUT: () => docSaveResponse("V1") });
    const creator = createDocCreator({ request });

    const outcome = await creator.createDoc(WS, "specs/plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "created", path: "specs/plan.md", versionId: "V1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.path).toBe(`/v1/workspaces/${WS}/docs/specs/plan.md`);
    expect(JSON.parse(calls[0]?.body ?? "null")).toEqual({
      content: "# Plan\n",
      baseVersionId: "",
    });
  });

  it("heals a retry's base_required to success when the read-back matches the seed", async () => {
    // Attempt 1's PUT is cut off mid-flight — it MAY have landed. Attempt 2's
    // base_required is then ambiguous, and the matching read-back resolves it
    // as "my create landed".
    let puts = 0;
    const { request, calls } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) throw new TypeError("Failed to fetch");
        return baseRequiredResponse();
      },
      GET: () => docReadResponse({ content: "# Plan\n", versionId: "V7" }),
    });
    const creator = createDocCreator({ request });

    const first = await creator.createDoc(WS, "plan.md", "# Plan\n");
    expect(first).toEqual({ kind: "failed", failure: { kind: "unreachable" } });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "created", path: "plan.md", versionId: "V7" });
    // The read-back must bypass the HTTP cache: it re-GETs a URL written
    // milliseconds ago, and a cached copy would report a false collision.
    expect(calls[2]?.method).toBe("GET");
    expect(calls[2]?.cache).toBe("no-store");
  });

  it("reports a first-attempt base_required as name-taken without reading back (#99)", async () => {
    // The Dana case: the path is occupied by an untouched document holding
    // exactly its own seed. With no earlier ambiguous attempt, byte equality
    // proves nothing — this must be a collision, never a silent "created".
    // No GET handler on purpose: the one recorded call IS the assertion that
    // no read-back was issued.
    const { request, calls } = stubRequest({ PUT: () => baseRequiredResponse() });
    const creator = createDocCreator({ request });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });
    expect(calls).toHaveLength(1);
  });

  it("arms the retry heal after a malformed 200 — the create landed unseen", async () => {
    let puts = 0;
    const { request } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) {
          return new Response(JSON.stringify({ nope: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return baseRequiredResponse();
      },
      GET: () => docReadResponse({ content: "# Plan\n", versionId: "V3" }),
    });
    const creator = createDocCreator({ request });

    const first = await creator.createDoc(WS, "plan.md", "# Plan\n");
    expect(first).toEqual({ kind: "failed", failure: { kind: "malformed-response" } });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "created", path: "plan.md", versionId: "V3" });
  });

  it("does not arm the retry heal on a definite envelope refusal", async () => {
    // A refused PUT never landed, so a later base_required with matching
    // bytes is still someone else's document.
    let puts = 0;
    const { request, calls } = stubRequest({
      PUT: () => {
        puts += 1;
        return puts === 1 ? badRequestResponse("path is not allowed") : baseRequiredResponse();
      },
    });
    const creator = createDocCreator({ request });

    const first = await creator.createDoc(WS, "plan.md", "# Plan\n");
    expect(first.kind).toBe("failed");

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });
    expect(calls).toHaveLength(2); // two PUTs, zero GETs
  });

  it("never heals a path the caller knew was occupied (#99)", async () => {
    // The occupied path means no PUT of ours can have created it — so even a
    // cut-off attempt must not arm the heal, or a transport blip would re-open
    // the silent-open: cut-off PUT, retry, byte-identical seed, "created".
    let puts = 0;
    const { request, calls } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) throw new TypeError("Failed to fetch");
        return baseRequiredResponse();
      },
      GET: () => docReadResponse({ content: "# Plan\n", versionId: "V9" }),
    });
    const creator = createDocCreator({ request });

    const first = await creator.createDoc(WS, "plan.md", "# Plan\n", { knownExisting: true });
    expect(first).toEqual({ kind: "failed", failure: { kind: "unreachable" } });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n", { knownExisting: true });

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });
    expect(calls).toHaveLength(2); // two PUTs, zero GETs
  });

  it("disarms a stale mark the moment the caller knows the path is occupied", async () => {
    // Armed without the flag (an older dialog mount), retried with it (the
    // fresh drained list now shows the path): occupied-before-the-attempt
    // wins, and the safe answer is name-taken — one Open-it click at worst.
    let puts = 0;
    const { request, calls } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) throw new TypeError("Failed to fetch");
        return baseRequiredResponse();
      },
      GET: () => docReadResponse({ content: "# Plan\n", versionId: "V9" }),
    });
    const creator = createDocCreator({ request });

    await creator.createDoc(WS, "plan.md", "# Plan\n");
    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n", { knownExisting: true });

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });
    expect(calls).toHaveLength(2); // the stale mark never triggered a GET
  });

  it("reports name-taken when a retry's read-back content differs, and disarms", async () => {
    let puts = 0;
    const { request, calls } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) throw new TypeError("Failed to fetch");
        return baseRequiredResponse();
      },
      GET: () => docReadResponse({ content: "someone else's document\n", versionId: "V2" }),
    });
    const creator = createDocCreator({ request });

    await creator.createDoc(WS, "plan.md", "# Plan\n");
    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });

    // The mismatch resolved the ambiguity — our write is provably not there —
    // so a later attempt is a FIRST attempt again: no read-back, straight to
    // name-taken. A stale mark here would heal a stranger's seed-identical
    // document if the path were freed and re-taken.
    const later = await creator.createDoc(WS, "plan.md", "# Plan\n");
    expect(later).toEqual({ kind: "name-taken", path: "plan.md" });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("reports name-taken when a retry's read-back itself fails", async () => {
    let puts = 0;
    const { request } = stubRequest({
      PUT: () => {
        puts += 1;
        if (puts === 1) throw new TypeError("Failed to fetch");
        return baseRequiredResponse();
      },
      GET: () => {
        throw new TypeError("network down");
      },
    });
    const creator = createDocCreator({ request });

    await creator.createDoc(WS, "plan.md", "# Plan\n");
    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "name-taken", path: "plan.md" });
  });

  it("classifies a transport throw as unreachable", async () => {
    const { request } = stubRequest({
      PUT: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const creator = createDocCreator({ request });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "failed", failure: { kind: "unreachable" } });
  });

  it("carries a non-collision envelope through verbatim", async () => {
    const { request } = stubRequest({ PUT: () => badRequestResponse("path is not allowed") });
    const creator = createDocCreator({ request });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.failure.kind).toBe("envelope");
    if (outcome.failure.kind !== "envelope") throw new Error("expected envelope");
    expect(outcome.failure.envelope.message).toBe("path is not allowed");
  });

  it("classifies an unusable 200 body as malformed-response", async () => {
    const { request } = stubRequest({
      PUT: () =>
        new Response(JSON.stringify({ nope: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    const creator = createDocCreator({ request });

    const outcome = await creator.createDoc(WS, "plan.md", "# Plan\n");

    expect(outcome).toEqual({ kind: "failed", failure: { kind: "malformed-response" } });
  });
});

describe("doc-create — composeNewDocPath", () => {
  it("appends the chosen type's extension inside the folder", () => {
    expect(composeNewDocPath("product", "Q3 onboarding PRD", "markdown")).toEqual({
      path: "product/Q3 onboarding PRD.md",
      format: "markdown",
    });
  });

  it("composes at the workspace root when the folder is blank", () => {
    expect(composeNewDocPath("", "notes", "markdown").path).toBe("notes.md");
    expect(composeNewDocPath("   ", "notes", "markdown").path).toBe("notes.md");
  });

  it("normalizes stray separators around the folder", () => {
    expect(composeNewDocPath("/specs/", "plan", "markdown").path).toBe("specs/plan.md");
  });

  it("never double-appends an extension the user already typed", () => {
    expect(composeNewDocPath("", "notes.md", "markdown").path).toBe("notes.md");
    expect(composeNewDocPath("", "page.HTML", "html").path).toBe("page.HTML");
    expect(composeNewDocPath("", "data.json", "json").path).toBe("data.json");
  });

  it("derives the format from the composed path, not the chosen type", () => {
    // A typed `.json` under type Markdown must still seed as JSON — a `# name`
    // seed in a `.json` file could never be saved from Code mode.
    expect(composeNewDocPath("", "data.json", "markdown")).toEqual({
      path: "data.json",
      format: "json",
    });
  });

  it("does not treat a non-creatable extension as already suffixed", () => {
    expect(composeNewDocPath("", "notes.txt", "markdown").path).toBe("notes.txt.md");
    // Issue #143: a Google reference extension is NOT creatable — references
    // come from Drive, not the blank-doc dialog — so a typed `.gdoc` gets the
    // chosen type's extension appended and the composed format is never gref.
    expect(composeNewDocPath("", "plan.gdoc", "markdown")).toEqual({
      path: "plan.gdoc.md",
      format: "markdown",
    });
  });
});

describe("doc-create — CREATABLE_EXTENSIONS", () => {
  it("offers creatable text formats — never gref or binary", () => {
    expect(CREATABLE_EXTENSIONS).toEqual({ markdown: ".md", html: ".html", json: ".json", css: ".css", javascript: ".js" });
  });
});

describe("doc-create — seedContentFor", () => {
  it("seeds markdown with an H1 matching the typed name", () => {
    expect(seedContentFor("markdown", "Q3 onboarding PRD")).toBe("# Q3 onboarding PRD\n");
  });

  it("seeds JSON with a valid empty object", () => {
    const seed = seedContentFor("json", "dashboard-data");
    expect(seed).toBe("{}\n");
    expect(JSON.parse(seed)).toEqual({});
  });

  it("seeds HTML with a well-formed skeleton carrying the name", () => {
    const seed = seedContentFor("html", "Status <board>");
    expect(seed).toContain("<!doctype html>");
    expect(seed).toContain("<title>Status &lt;board&gt;</title>");
    expect(seed).toContain("<h1>Status &lt;board&gt;</h1>");
    expect(seed.endsWith("</html>\n")).toBe(true);
  });
});

describe("page source creation", () => {
  it("preserves typed source extensions and supplies valid source seeds", () => {
    expect(composeNewDocPath("page", "app.js", "markdown")).toEqual({ path: "page/app.js", format: "javascript" });
    expect(composeNewDocPath("page", "style", "css")).toEqual({ path: "page/style.css", format: "css" });
    for (const format of ["css", "javascript"] as const) expect(seedContentFor(format, "source")).toBe("/* New source file */\n");
  });
});
