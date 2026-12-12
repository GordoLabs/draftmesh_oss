// Issue #1228 (specs/legacy-serializer-pin-escaping-design.md, D7): the
// fixtures that freeze the serializer's bytes as mdast-util-to-markdown 2.1.2
// wrote them. They are recorded once, on 2.1.2, and every later library
// version must reproduce them (with the two named exceptions in
// serializer-escaping-golden.test.ts). The recorder refuses on any other
// version, so a bump can never re-record the freeze away.
//
// Record (only with 2.1.2 resolved): DM_1228_RECORD=1 pnpm vitest run \
//   apps/web/test/editor/serializer-escaping-golden.test.ts \
//   apps/web/test/editor/verify-harness-source-fidelity.test.ts -t '#1228'
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const FROZEN_VERSION = "2.1.2";
export const RECORDING = process.env["DM_1228_RECORD"] === "1";
export const FIXTURE_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "source-fidelity-fixtures");

/** The version the serializer actually runs on: the package.json beside the resolved entry. */
export function resolvedToMarkdownVersion(): string {
  const entry = createRequire(import.meta.url).resolve("mdast-util-to-markdown");
  const manifest = JSON.parse(readFileSync(path.join(path.dirname(entry), "package.json"), "utf8")) as {
    version?: unknown;
  };
  return typeof manifest.version === "string" ? manifest.version : "unknown";
}

export function writeFrozenFixture(name: string, data: object): void {
  const version = resolvedToMarkdownVersion();
  if (version !== FROZEN_VERSION) {
    throw new Error(`#1228: ${name} records ${FROZEN_VERSION}'s bytes; mdast-util-to-markdown ${version} is resolved`);
  }
  writeFileSync(path.join(FIXTURE_DIR, name), formatFixture({ library: FROZEN_VERSION, ...data }));
}

/** One entry of each top-level array or object per line, so a re-record diffs case by case. */
function formatFixture(data: Record<string, unknown>): string {
  const fields = Object.entries(data).map(([key, value]) => {
    let body: string;
    if (Array.isArray(value)) {
      body = `[\n${value.map((item) => JSON.stringify(item)).join(",\n")}\n]`;
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`);
      body = `{\n${entries.join(",\n")}\n}`;
    } else {
      body = JSON.stringify(value);
    }
    return `${JSON.stringify(key)}: ${body}`;
  });
  return `{\n${fields.join(",\n")}\n}\n`;
}

export function readFrozenFixture<T>(name: string): T & { library: string } {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), "utf8")) as T & { library: string };
}
