// The README npm shows on the package page: the repository README with every
// relative link and image made absolute to the repository (the package page
// has no repository around it to resolve `docs/…` against).

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REPOSITORY_URL, publishedReadme, repositoryWebUrl } from "../publish-manifest.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WEB = "https://github.com/GordoLabs/draftmesh_oss";
const RAW = "https://raw.githubusercontent.com/GordoLabs/draftmesh_oss";

describe("repositoryWebUrl", () => {
  it("turns the npm repository URL into the browsable one", () => {
    expect(repositoryWebUrl(REPOSITORY_URL)).toBe(WEB);
    expect(repositoryWebUrl("git+https://example.test/acme/docs.git")).toBe("https://example.test/acme/docs");
  });
});

describe("publishedReadme", () => {
  it("makes inline links absolute: files to blob/, a trailing-slash path to tree/", () => {
    expect(publishedReadme("See [config](docs/configuration.md) and [the example](examples/mcp-agent/).")).toBe(
      `See [config](${WEB}/blob/main/docs/configuration.md) and [the example](${WEB}/tree/main/examples/mcp-agent/).`
    );
  });

  it("points images at the raw file", () => {
    expect(publishedReadme("![shot](docs/images/editor.svg)")).toBe(`![shot](${RAW}/main/docs/images/editor.svg)`);
  });

  it("pins every target to the ref it is given", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(publishedReadme("[a](LICENSE) ![b](x.png)", { ref: sha })).toBe(`[a](${WEB}/blob/${sha}/LICENSE) ![b](${RAW}/${sha}/x.png)`);
  });

  it("strips a leading ./ and a leading /, and keeps a fragment or query", () => {
    expect(publishedReadme("[a](./docs/agents.md#tokens) [b](/SECURITY.md?plain=1)")).toBe(
      `[a](${WEB}/blob/main/docs/agents.md#tokens) [b](${WEB}/blob/main/SECURITY.md?plain=1)`
    );
  });

  it("rewrites a link whose text is a code span, a title, and both targets of a linked image", () => {
    expect(publishedReadme('[`docker-compose.yml`](docker-compose.yml "compose")')).toBe(
      `[\`docker-compose.yml\`](${WEB}/blob/main/docker-compose.yml "compose")`
    );
    expect(publishedReadme("[![badge](docs/b.svg)](docs/README.md)")).toBe(
      `[![badge](${RAW}/main/docs/b.svg)](${WEB}/blob/main/docs/README.md)`
    );
  });

  it("rewrites reference definitions and HTML src/href attributes", () => {
    expect(publishedReadme("[cfg]: docs/configuration.md \"Config\"")).toBe(`[cfg]: ${WEB}/blob/main/docs/configuration.md "Config"`);
    expect(publishedReadme('<img src="docs/logo.png" alt="x"> <a href="docs/">docs</a>')).toBe(
      `<img src="${RAW}/main/docs/logo.png" alt="x"> <a href="${WEB}/tree/main/docs/">docs</a>`
    );
  });

  it("leaves absolute, mailto, protocol-relative and in-page targets alone", () => {
    const text =
      "[a](https://example.test/x) [b](http://127.0.0.1:4400) [c](mailto:support@draftmesh.com) [d](//cdn.test/x.png) [e](#install)";
    expect(publishedReadme(text)).toBe(text);
  });

  it("never touches fenced code, inline code spans, or a path that climbs out of the repository", () => {
    const text = ["```md", "[a](docs/x.md)", "```", "~~~", "![b](y.png)", "~~~", "`[c](z.md)` [d](../outside.md)"].join("\n");
    expect(publishedReadme(text)).toBe(text);
  });

  it("leaves no relative link or image in the repository's own README", () => {
    const out = publishedReadme(readFileSync(path.join(repoRoot, "README.md"), "utf8"));
    const inFence = new Set();
    let fenced = false;
    out.split("\n").forEach((line, index) => {
      if (/^ {0,3}(`{3,}|~{3,})/u.test(line)) fenced = !fenced;
      else if (fenced) inFence.add(index);
    });
    const targets = out
      .split("\n")
      .filter((_line, index) => !inFence.has(index))
      .map((line) => line.replace(/`[^`]*`/gu, ""))
      .flatMap((line) => [...line.matchAll(/\]\(\s*<?([^)\s>]+)/gu)].map((match) => match[1]));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(target, target).toMatch(/^(?:https:\/\/|mailto:|#)/u);
    expect(out).toContain(`${WEB}/blob/main/docker-compose.yml`);
    expect(out).toContain(`${WEB}/tree/main/examples/mcp-agent/`);
  });
});
