// Document rename, client half (issue #1734, specs/document-rename-design.md
// D2, D6, D7 and §4): the name rules, the target path, the exact request, the
// one silent 412 retry, and the copy for each answer.

import { describe, expect, it } from "vitest";
import { http } from "msw";
import {
  CANT_REACH_COPY,
  RENAME_EMPTY_COPY,
  RENAME_GONE_COPY,
  RENAME_SLASH_COPY,
  RENAME_STALE_COPY,
  readRenameBase,
  renameDocument,
  renameFailureMessage,
  renameNameError,
  renamePath,
  renameTarget,
  renamedToast,
  stemOf,
  validateRenameName,
} from "../src/workspaces/doc-rename";
import type { ListFailure } from "../src/workspaces/list-failure";
import { docRead, envelopeResponse, json, requestOver } from "./doc-delete-fixtures";

const WS = "01WSRENAME00000000000000";
const RENAME = `*/v1/workspaces/${WS}/rename`;
const DOC = `*/v1/workspaces/${WS}/docs/notes/plan.md`;

const posts = (calls: { method: string; url: string; body?: string }[]) => calls.filter((c) => c.method === "POST");
const gets = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "GET");

function envelope(code: string, extra: Record<string, unknown> = {}): ListFailure {
  return {
    kind: "envelope",
    envelope: { code, action: "x", message: "The host's message.", retryable: false, ...extra } as never,
  };
}

describe("validateRenameName (D2)", () => {
  it("refuses an empty, blank, '.' or '..' name with 'Enter a name.'", () => {
    for (const name of ["", "   ", ".", "..", " .. "]) expect(validateRenameName(name)).toBe(RENAME_EMPTY_COPY);
  });
  it("refuses a slash or a backslash", () => {
    expect(validateRenameName("a/b")).toBe(RENAME_SLASH_COPY);
    expect(validateRenameName("a\\b")).toBe(RENAME_SLASH_COPY);
  });
  it("admits an ordinary name", () => {
    expect(validateRenameName("roadmap")).toBeNull();
    expect(validateRenameName("v1.2 notes")).toBeNull();
  });
  it("judges the name a typed extension leaves: '.md' alone is empty", () => {
    expect(renameNameError("plan.md", ".md")).toBe(RENAME_EMPTY_COPY);
    expect(renameNameError("plan.md", "roadmap.MD")).toBeNull();
  });
});

describe("stemOf / renameTarget (D2)", () => {
  it("the stem is the file name without its extension", () => {
    expect(stemOf("notes/plan.md")).toBe("plan");
    expect(stemOf("README")).toBe("README");
    expect(stemOf("a/v1.2.md")).toBe("v1.2");
  });
  it("keeps the folder and the source's extension", () => {
    expect(renameTarget("plan.md", "roadmap")).toBe("roadmap.md");
    expect(renameTarget("notes/2026/plan.md", "roadmap")).toBe("notes/2026/roadmap.md");
  });
  it("drops ONE typed trailing copy of the extension, any case", () => {
    expect(renameTarget("notes/plan.md", "roadmap.md")).toBe("notes/roadmap.md");
    expect(renameTarget("notes/plan.md", "roadmap.MD")).toBe("notes/roadmap.md");
    expect(renameTarget("notes/plan.md", "roadmap.md.md")).toBe("notes/roadmap.md.md");
    expect(renameTarget("plan.md", "  roadmap  ")).toBe("roadmap.md");
  });
  it("keeps another format's extension: an .html stays .html", () => {
    expect(renameTarget("site/index.html", "home")).toBe("site/home.html");
    expect(renameTarget("site/index.html", "home.md")).toBe("site/home.md.html");
  });
});

describe("renameDocument (D6)", () => {
  it("sends exactly {from, to, baseVersionId} to the rename route, with the base it just read", async () => {
    const { request, calls } = requestOver(
      http.get(DOC, () => docRead({ versionId: "v-head" })),
      http.post(RENAME, () => json({ versionId: "v-new", updated: ["a.md", "b.md"], skipped: [] }))
    );
    const result = await renameDocument(request, WS, "notes/plan.md", "notes/roadmap.md", () =>
      readRenameBase(request, WS, "notes/plan.md")
    );
    expect(result).toEqual({
      ok: true,
      value: { from: "notes/plan.md", to: "notes/roadmap.md", versionId: "v-new", updated: ["a.md", "b.md"], skipped: [] },
    });
    expect(renamePath(WS)).toBe(`/v1/workspaces/${WS}/rename`);
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    const post = posts(calls)[0]!;
    expect(post.url).toBe(`/v1/workspaces/${WS}/rename`);
    expect(JSON.parse(post.body!)).toEqual({ from: "notes/plan.md", to: "notes/roadmap.md", baseVersionId: "v-head" });
    expect(Object.keys(JSON.parse(post.body!))).toEqual(["from", "to", "baseVersionId"]);
  });

  it("a 412 is re-read and re-sent once with the fresh base", async () => {
    let read = 0;
    let sent = 0;
    const { request, calls } = requestOver(
      http.get(DOC, () => docRead({ versionId: `v${++read}` })),
      http.post(RENAME, () =>
        ++sent === 1 ? envelopeResponse("precondition_failed", 412) : json({ versionId: "v-new", updated: [], skipped: [] })
      )
    );
    const result = await renameDocument(request, WS, "notes/plan.md", "notes/roadmap.md", () =>
      readRenameBase(request, WS, "notes/plan.md")
    );
    expect(result.ok).toBe(true);
    expect(gets(calls)).toHaveLength(2);
    expect(posts(calls).map((c) => JSON.parse(c.body!).baseVersionId)).toEqual(["v1", "v2"]);
  });

  it("a second 412 is the answer: D6's sentence, and exactly two rename POSTs", async () => {
    const { request, calls } = requestOver(
      http.get(DOC, () => docRead()),
      http.post(RENAME, () => envelopeResponse("precondition_failed", 412))
    );
    const result = await renameDocument(request, WS, "notes/plan.md", "notes/roadmap.md", () =>
      readRenameBase(request, WS, "notes/plan.md")
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(renameFailureMessage(result.failure, "notes/roadmap.md")).toBe(RENAME_STALE_COPY);
    expect(posts(calls)).toHaveLength(2);
  });

  it("any other refusal is not retried", async () => {
    const { request, calls } = requestOver(
      http.get(DOC, () => docRead()),
      http.post(RENAME, () => envelopeResponse("bad_request", 400))
    );
    const result = await renameDocument(request, WS, "notes/plan.md", "notes/roadmap.md", () =>
      readRenameBase(request, WS, "notes/plan.md")
    );
    expect(result.ok).toBe(false);
    expect(posts(calls)).toHaveLength(1);
  });

  it("a base read that fails sends nothing", async () => {
    const { request, calls } = requestOver(http.get(DOC, () => envelopeResponse("not_found", 404)));
    const result = await renameDocument(request, WS, "notes/plan.md", "notes/roadmap.md", () =>
      readRenameBase(request, WS, "notes/plan.md")
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(renameFailureMessage(result.failure, "notes/roadmap.md")).toBe(RENAME_GONE_COPY);
    expect(posts(calls)).toEqual([]);
  });
});

describe("renameFailureMessage (§4)", () => {
  it("maps each answer to the spec's sentence", () => {
    expect(renameFailureMessage(envelope("bad_request"), "notes/roadmap.md")).toBe(
      "A document named roadmap.md already exists here, or that name can't be used."
    );
    expect(
      renameFailureMessage(envelope("path_refused", { detail: "That name is held by a share." }), "notes/roadmap.md")
    ).toBe("That name is held by a share.");
    expect(
      renameFailureMessage(envelope("forbidden", { detail: "Renaming needs Edit on the whole workspace." }), "x.md")
    ).toBe("Renaming needs Edit on the whole workspace.");
    expect(renameFailureMessage(envelope("forbidden"), "x.md")).toBe("The host's message.");
    expect(renameFailureMessage(envelope("not_found"), "x.md")).toBe(RENAME_GONE_COPY);
    expect(renameFailureMessage(envelope("precondition_failed"), "x.md")).toBe(RENAME_STALE_COPY);
    expect(renameFailureMessage({ kind: "unreachable" }, "x.md")).toBe(CANT_REACH_COPY);
    expect(renameFailureMessage({ kind: "malformed-response" }, "x.md")).toBe(CANT_REACH_COPY);
  });
});

describe("renamedToast (D7)", () => {
  it("names both names, and the updated-link count when there is one", () => {
    expect(renamedToast("notes/plan.md", "notes/roadmap.md", 0)).toBe("Renamed plan.md to roadmap.md.");
    expect(renamedToast("plan.md", "roadmap.md", 1)).toBe("Renamed plan.md to roadmap.md. Links in 1 document were updated.");
    expect(renamedToast("plan.md", "roadmap.md", 2)).toBe(
      "Renamed plan.md to roadmap.md. Links in 2 documents were updated."
    );
  });
});
