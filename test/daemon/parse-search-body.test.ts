import { describe, expect, it } from "vitest";
import { tryParseSearchBody } from "../../apps/daemon/src/parse.js";

describe("tryParseSearchBody", () => {
  it("passes the folder and the typo switch through", () => {
    const body = { query: "q", mode: "text", folder: "eng/db", correctTypos: true };
    expect(tryParseSearchBody(body)).toEqual({ ok: true, value: body });
  });
  it("leaves both out when they are not sent", () => {
    expect(tryParseSearchBody({ query: "q", mode: "text" })).toEqual({ ok: true, value: { query: "q", mode: "text" } });
  });
  it("refuses the wrong types and unknown keys", () => {
    for (const extra of [{ folder: 1 }, { correctTypos: "yes" }, { folders: "eng" }]) {
      expect(tryParseSearchBody({ query: "q", mode: "text", ...extra }).ok).toBe(false);
    }
  });
});
