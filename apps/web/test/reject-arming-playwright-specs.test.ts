// @vitest-environment node
//
// #1171: on a suggestion card, the "Reject suggestion" button no longer
// decides on one click. It arms `RejectReasonForm` (optional reason), and
// only that form's `[data-dm-reject-confirm]` button sends the PATCH.
//
// The Playwright and QA acceptance specs drive the real UI, but neither CI
// nor the gate runs Playwright, so a spec that still clicks Reject once and
// waits for the card to vanish goes red silently (review finding R1-1:
// suggestion-flow, AT-suggest-reject, AT-62 and AT-65's loop). This guard
// reads every Playwright spec source and requires each CLICK on a
// "Reject suggestion" button to be followed, within the next few lines, by a
// click on the confirm button. Visibility/absence assertions on the button
// are untouched.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "../../..");
const SPEC_DIRS = [
  "apps/web/e2e",
  "apps/web/e2e-cloud",
  "apps/web/e2e-shots",
  "apps/web/e2e-video",
];

function specFiles(dir: string): string[] {
  const abs = join(REPO_ROOT, dir);
  let entries: string[];
  try {
    entries = readdirSync(abs);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries) {
    if (name === "node_modules") continue;
    const p = join(abs, name);
    if (statSync(p).isDirectory()) out.push(...specFiles(relative(REPO_ROOT, p)));
    else if (/\.(spec|test)\.tsx?$/.test(name) || /\.ts$/.test(name)) out.push(p);
  }
  return out;
}

// A click on the arming button, e.g.
//   card.getByRole("button", { name: "Reject suggestion" }).click();
const ARMING_CLICK = /getByRole\(\s*"button"\s*,\s*\{\s*name:\s*"Reject suggestion"[^}]*\}\s*\)\s*\.click\(/;
const CONFIRM_CLICK = /\[data-dm-reject-confirm\][^\n]*\.click\(/;
const LOOKAHEAD_LINES = 3;

function unconfirmedRejectClicks(source: string): number[] {
  const lines = source.split("\n");
  const missing: number[] = [];
  lines.forEach((line, i) => {
    if (!ARMING_CLICK.test(line)) return;
    const window = lines.slice(i + 1, i + 1 + LOOKAHEAD_LINES).join("\n");
    if (!CONFIRM_CLICK.test(window)) missing.push(i + 1);
  });
  return missing;
}

describe("Playwright specs follow the #1171 two-step Reject", () => {
  it("the guard itself flags a one-click Reject and accepts an armed+confirmed one", () => {
    expect(
      unconfirmedRejectClicks(
        'await card.getByRole("button", { name: "Reject suggestion" }).click();\nawait expect(x).toHaveCount(0);'
      )
    ).toEqual([1]);
    expect(
      unconfirmedRejectClicks(
        'await card.getByRole("button", { name: "Reject suggestion" }).click();\nawait card.locator("[data-dm-reject-confirm]").click();'
      )
    ).toEqual([]);
  });

  it("every spec click on a \"Reject suggestion\" button is followed by the confirm click", () => {
    const files = SPEC_DIRS.flatMap(specFiles);
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    let armingClicks = 0;
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      armingClicks += src.split("\n").filter((l) => ARMING_CLICK.test(l)).length;
      for (const line of unconfirmedRejectClicks(src)) {
        offenders.push(`${relative(REPO_ROOT, file)}:${line}`);
      }
    }
    // Revisited in #1407 Wave D: every spec that clicked Reject (the local
    // suggestion-flow spec and the qa-tests acceptance suites) drove the
    // deleted local daemon, so `armingClicks` is zero today and no floor is
    // asserted. The guard stays for the first hosted spec that clicks Reject.
    void armingClicks;
    expect(offenders).toEqual([]);
  });
});
