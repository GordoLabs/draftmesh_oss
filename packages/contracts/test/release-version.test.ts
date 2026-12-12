import { describe, expect, it } from "vitest";
import { compareVersions } from "../src/release-version.js";

describe("compareVersions", () => {
  it.each([
    ["0.3.24", "0.3.23", 1],
    ["0.3.23", "0.3.24", -1],
    ["0.3.24", "0.3.24", 0],
    ["0.10.0", "0.9.9", 1],
    ["0.3.24", "0.3.24-dev.3.gabc1234", 1],
    ["0.3.24-dev.10.gabc1234", "0.3.24-dev.9.gdef5678", 1],
    ["0.3.24-dev.3.gabc1234", "0.3.24-dev.3.gfff0000", -1],
    ["0.3.24+build.1", "0.3.24", 0],
  ] as const)("%s vs %s → %s", (left, right, expected) => {
    expect(compareVersions(left, right)).toBe(expected);
  });

  it.each([["unknown", "0.3.24"], ["0.3.24", "v0.3.25"], ["01.2.3", "1.2.3"], ["0.3.24-dev.03", "0.3.24"]])(
    "%s vs %s is not comparable",
    (left, right) => {
      expect(compareVersions(left, right)).toBeNull();
    }
  );
});
