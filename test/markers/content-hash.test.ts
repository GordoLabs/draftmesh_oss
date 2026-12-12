import { describe, expect, it } from "vitest";
import { contentHash } from "@draftmesh/engine/docs/content-hash";

const COMMENT = '<!-- @draftmesh{ "type":"comment", "id":"c-1", "payload":{ "text":"hi" } } -->';
const APPROVAL =
  '<!-- @draftmesh{ "type":"approval", "id":"a-1", "author":"Dana", "principalId":"01H", "payload":{ "decision":"approved", "contentHash":"sha256:x" } } -->';

describe("contentHash (feat-2026-07-16-signoff D2)", () => {
  it("returns sha256:<hex> shape", () => {
    expect(contentHash("Hello.\n")).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("adding a marker does not move the hash (marker mid-doc, own line)", () => {
    const prose = "Line one.\n\nLine two.\n";
    const withMarker = `Line one.\n${COMMENT}\n\nLine two.\n`;
    expect(contentHash(withMarker)).toBe(contentHash(prose));
  });

  it("adding an approval marker at EOF does not move the hash (AC2 root)", () => {
    const prose = "Line one.\n";
    expect(contentHash(`${prose}${APPROVAL}\n`)).toBe(contentHash(prose));
  });

  it("marker at EOF with NO trailing newline strips identically", () => {
    const prose = "Line one.\nno final newline";
    expect(contentHash(`${prose}${APPROVAL}`)).toBe(contentHash(prose));
  });

  it("removing a marker does not move the hash", () => {
    const withTwo = `A.\n${COMMENT}\n${APPROVAL}\nB.\n`;
    const withOne = `A.\n${APPROVAL}\nB.\n`;
    expect(contentHash(withTwo)).toBe(contentHash(withOne));
    expect(contentHash(withOne)).toBe(contentHash("A.\nB.\n"));
  });

  it("a prose edit DOES move the hash", () => {
    expect(contentHash("Line one.\n")).not.toBe(contentHash("Line one!\n"));
  });

  it("a degraded (malformed) marker contributes to the hash", () => {
    const malformed = '<!-- @draftmesh{ not json at all } -->';
    const doc = `A.\n${malformed}\nB.\n`;
    expect(contentHash(doc)).not.toBe(contentHash("A.\nB.\n"));
  });

  it("only ONE trailing newline is stripped with the marker span", () => {
    // "A.\n" + marker + "\n\n" + "B.\n": strip marker + one \n, keep the second.
    const doc = `A.\n${COMMENT}\n\nB.\n`;
    expect(contentHash(doc)).toBe(contentHash("A.\n\nB.\n"));
  });

  it("ignores indentation that belongs only to an own-line marker", () => {
    const prose = "A.\nB.\n";
    const withIndentedMarker = `A.\n   ${COMMENT}\nB.\n`;
    expect(contentHash(withIndentedMarker)).toBe(contentHash(prose));
  });
});
