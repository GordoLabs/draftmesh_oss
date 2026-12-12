import { describe, expect, it } from "vitest";
import { tryParseWriteBody } from "../src/parse.js";

describe("tryParseWriteBody preserveMarkers", () => {
  it("accepts the additive boolean field and leaves old bodies valid", () => {
    expect(tryParseWriteBody({ content: "# Doc\n", baseVersionId: "v1", preserveMarkers: true })).toMatchObject({
      ok: true,
      value: { content: "# Doc\n", baseVersionId: "v1", preserveMarkers: true },
    });
    expect(tryParseWriteBody({ content: "# Doc\n", baseVersionId: "v1" })).toMatchObject({
      ok: true,
      value: { content: "# Doc\n", baseVersionId: "v1" },
    });
  });

  it("rejects non-boolean values", () => {
    expect(tryParseWriteBody({ content: "# Doc\n", baseVersionId: "v1", preserveMarkers: "true" })).toMatchObject({
      ok: false,
      error: '"preserveMarkers" must be a boolean',
    });
  });
});
