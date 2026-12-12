// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearEditRecovery, editRecoveryKey, EDIT_RECOVERY_TTL_MS, forgetEditRecovery, readEditRecovery, rememberEditRecovery, recoveryDownload } from "../src/workspaces/edit-recovery";

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); vi.restoreAllMocks(); });
const key = editRecoveryKey("p-one", "ws-one", "plan.md");
const draft = { principalId: "p-one", content: "unsaved", savedContents: ["saved", "pending"] };

describe("same-tab dismissal recovery", () => {
  it("retains unsaved bytes and both possible saved baselines only for their owner/document", () => {
    expect(rememberEditRecovery(key, draft)).toBe(true);
    expect(readEditRecovery(key, "p-one")).toMatchObject(draft);
    expect(readEditRecovery(editRecoveryKey("p-one", "ws-two", "plan.md"), "p-one")).toBeNull();
    forgetEditRecovery(key);
    expect(readEditRecovery(key, "p-one")).toBeNull();
  });
  it("expires after thirty minutes and removes another account's drafts", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    rememberEditRecovery(key, draft);
    vi.mocked(Date.now).mockReturnValue(now + EDIT_RECOVERY_TTL_MS);
    expect(readEditRecovery(key, "p-one")).toBeNull();
    vi.mocked(Date.now).mockReturnValue(now);
    rememberEditRecovery(key, draft);
    expect(readEditRecovery(key, "p-two")).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  });
  it("clears only recovery on sign-out and handles malformed and oversized entries", () => {
    sessionStorage.setItem("unrelated", "kept");
    rememberEditRecovery(key, draft);
    clearEditRecovery();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem("unrelated")).toBe("kept");
    sessionStorage.setItem(key, "{");
    expect(readEditRecovery(key, "p-one")).toBeNull();
    expect(rememberEditRecovery(key, { ...draft, content: "x".repeat(3 * 1024 * 1024) })).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
  });
  it("keeps storage refusal outside the save state machine", () => {
    vi.stubGlobal("sessionStorage", { length: 0, key: () => null, getItem: () => null,
      setItem: () => { throw new Error("quota"); }, removeItem: () => {} });
    expect(rememberEditRecovery(key, draft)).toBe(false);
    expect(readEditRecovery(key, "p-one")).toBeNull();
  });
  it("cannot recreate a cleared draft from the departing editor after sign-out", () => {
    rememberEditRecovery(key, draft);
    clearEditRecovery(true);
    expect(rememberEditRecovery(key, draft)).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
  });
  it.each([["data.json", "application/json"], ["page.html", "text/html"], ["plan.md", "text/markdown"], ["script.py", "text/plain"]])("downloads %s in its original format", (path, mime) => {
    const file = recoveryDownload(path!, { ...draft, expiresAt: Date.now() + 1000 });
    expect(file.filename).toBe(path!.replace(/(\.[^.]+)$/, ".unsaved$1"));
    expect(file.mime).toBe(`${mime};charset=utf-8`);
    expect(file.content).toBe(draft.content);
  });
});
