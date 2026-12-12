// @vitest-environment jsdom
//
// Issue #1179 — the phone reader renders the whole document through
// ProseMarkdown, so indented (non-fenced) code already renders as code there.
// This is the regression guard: Maya's README *Install* section must stay a
// `pre > code` block holding the three commands on their own lines, never a
// paragraph that glues them onto one line.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProseMarkdown } from "../src/ui/markdown-view";

afterEach(cleanup);

const README = "## Install\n\n    pnpm install\n    pnpm build\n    ./bin/mesh-runner --config runner.toml\n";

describe("ProseMarkdown — indented code (#1179)", () => {
  it("renders a 4-space indented block as pre > code with one command per line", () => {
    const { container } = render(<ProseMarkdown content={README} />);
    const code = container.querySelector("pre > code");
    expect(code).not.toBeNull();
    expect(code!.textContent).toBe("pnpm install\npnpm build\n./bin/mesh-runner --config runner.toml\n");
    const glued = Array.from(container.querySelectorAll("p")).filter((p) =>
      (p.textContent ?? "").includes("pnpm install")
    );
    expect(glued).toEqual([]);
  });

  it("renders a tab-indented block as pre > code", () => {
    const { container } = render(<ProseMarkdown content={"## Install\n\n\tpnpm install\n\tpnpm build\n"} />);
    const code = container.querySelector("pre > code");
    expect(code).not.toBeNull();
    expect(code!.textContent).toBe("pnpm install\npnpm build\n");
  });
});
