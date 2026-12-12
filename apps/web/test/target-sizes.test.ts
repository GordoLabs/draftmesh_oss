// Issue #778 — target size (WCAG 2.2 AA 2.5.8 on desktop, 44px on phone).
//
// jsdom applies no stylesheet and measures no layout, so the per-site tests
// (help-link, inspector, doc-folder-breadcrumb, annotation-chip-suggestion,
// mobile-reader-screen) assert that each control CARRIES the shared class.
// This file is the other half: the CSS source contract that those classes
// actually reserve the size, read from styles.css as text.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8").replace(/\s+/g, " ");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[}\\s])${escaped} \\{([^}]*)\\}`).exec(css);
  if (match === null) throw new Error(`no rule for ${selector}`);
  return match[1] ?? "";
}

describe("#778 target-size classes (styles.css)", () => {
  it(".dm-hit-target reserves an invisible, centred hit area of at least 24x24", () => {
    expect(rule(".dm-hit-target")).toContain("position: relative;");
    const before = rule(".dm-hit-target::before");
    expect(before).toContain('content: "";');
    expect(before).toContain("position: absolute;");
    expect(before).toContain("width: max(100%, 24px);");
    expect(before).toContain("height: max(100%, 24px);");
    expect(before).toContain("transform: translate(-50%, -50%);");
    // A hit area, not a bigger visual: nothing paints.
    expect(before).not.toMatch(/background|border|box-shadow|outline/);
  });
});
