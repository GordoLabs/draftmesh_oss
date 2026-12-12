import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildReadResult } from "../../src/docs/read-result.js";
import { saveBodyHash, textContentHash } from "../../src/docs/content-hash.js";
import { contentBytes, toFileContent } from "../../src/version/file-content.js";

const VALID_MARKER =
  '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"tighten this"}} -->';
const MARKER_LOOKING_SOURCE = [
  "\uFEFF#!/usr/bin/env python3\r\n",
  "# coding: utf-8\r\n",
  "value = 'café'\r\n",
  `literal = ${JSON.stringify(VALID_MARKER)}\r\n`,
].join("");

function literalHash(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

describe("markerless script text", () => {
  for (const path of ["scripts/check.py", "scripts/run.sh"]) {
    it(`${path} is read and hashed literally`, () => {
      const result = buildReadResult(path, MARKER_LOOKING_SOURCE, "v1");
      expect(result.content).toBe(MARKER_LOOKING_SOURCE);
      expect(result.markers).toEqual([]);
      expect(result.degradedCount).toBe(0);
      expect(result.duplicateIdCount).toBe(0);
      expect(result.contentHash).toBe(literalHash(MARKER_LOOKING_SOURCE));
      expect(textContentHash(path, MARKER_LOOKING_SOURCE)).toBe(literalHash(MARKER_LOOKING_SOURCE));
      expect(saveBodyHash(path, { content: MARKER_LOOKING_SOURCE })).toBe(
        literalHash(MARKER_LOOKING_SOURCE)
      );
      expect(contentBytes(toFileContent(Buffer.from(result.content, "utf8")))).toEqual(
        Buffer.from(MARKER_LOOKING_SOURCE, "utf8")
      );
    });
  }

  it("keeps invalid UTF-8 script bytes binary instead of transcoding them", () => {
    const invalidUtf8 = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    const content = toFileContent(invalidUtf8);

    expect(content).toBeInstanceOf(Uint8Array);
    expect(contentBytes(content)).toEqual(invalidUtf8);
  });

  it("keeps marker stripping for marker-capable documents", () => {
    const source = `hello\n${VALID_MARKER}\n`;
    expect(textContentHash("notes.md", source)).not.toBe(literalHash(source));
  });
});
