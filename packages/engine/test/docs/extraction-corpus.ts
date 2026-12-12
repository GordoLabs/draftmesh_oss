/**
 * Issue #1675: a seeded corpus of random Markdown documents for the
 * workspace-map extraction's differential test. Test-only.
 *
 * Built from the shapes the extractors care about — GFM tables (row keys,
 * links, markers in cells, escaped pipes), lists (nested, loose, ordered),
 * blockquotes, inline/reference/pinned links, reference definitions (repeats,
 * case and whitespace variants, footnotes), images, code fences, html blocks,
 * human comments, DraftMesh markers with linked thread text, front matter,
 * CRLF line endings and surrogate pairs — so a change to any extraction step
 * that moves an output for one of them shows up as a digest change.
 *
 * Deterministic: the same seed yields the same documents on every machine
 * (a mulberry32 PRNG, no Math.random, no clock).
 */
import { serializeMarker, type Annotation } from "@draftmesh/contracts";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Rng {
  int(n: number): number;
  pick<T>(xs: readonly T[]): T;
  chance(p: number): boolean;
}

function rng(seed: number): Rng {
  const next = mulberry32(seed);
  return {
    int: (n) => Math.floor(next() * n),
    pick: (xs) => xs[Math.floor(next() * xs.length)] as (typeof xs)[number],
    chance: (p) => next() < p,
  };
}

const WORDS = [
  "gasket", "supplier", "decision", "datasheet", "the", "a", "is", "and", "of", "review",
  "Release", "plan", "IP67", "wording", "certification", "in", "progress", "Ünïcødé", "naïve",
  "😀", "𝒳", "家", "e.g.", "i.e.", "vs.", "etc.", "x", "—", "pipe\\|escaped", "`code`",
];
const LABELS = ["r1", "R1", "ref two", "Ref  Two", "spec", "[nested", "^f1", "^note", "ünï", "😀 lab"];
const TARGETS = [
  "a.md", "b/c.md", "../up.md", "./same.md", "dir/sub/deep.md", "notes%20one.md", "100%.md",
  "a.md#section-one", "b/c.md#D-004", "https://example.com/x.md", "mailto:x@y.z", "#frag-only",
  "//proto.rel/x.md", "img.png", "data.json", "page.html", "q.md?x=1#y", "",
];
const ROW_KEYS = ["D-001", "D-002", "d-002", "ECO-0142", "ADR-008", "R-1", "Notes", "1-D", "**D-009**", "`T-77`"];

function words(r: Rng, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) out.push(r.pick(WORDS));
  return out.join(" ");
}

function marker(r: Rng, id: string): string {
  const types = ["comment", "question", "suggestion"] as const;
  const type = r.pick(types);
  const text = `${words(r, 2)} [${r.pick(["see", "x", "it"])}](${r.pick(TARGETS)}${r.chance(0.3) ? ' "as of 2026-01-02 0123456789ab"' : ""}) ${words(r, 1)}`;
  const payload =
    type === "question" ? { prompt: text } : type === "suggestion" ? { find: "gasket", replace: "seal", note: text } : { text };
  const res = serializeMarker({
    id,
    type,
    author: r.pick(["Marisol Vega", "agent:bot"]),
    status: r.pick(["open", "resolved"]),
    replies: r.chance(0.3) ? [{ author: "Ana", text: `reply [r](${r.pick(TARGETS)})`, at: "2026-01-01T00:00:00Z" }] : [],
    spliceByteOffset: 0,
    ...(r.chance(0.5) ? { anchor: r.pick(["gasket", "D-002", "supplier", "the"]) } : {}),
    payload,
  } as unknown as Annotation);
  return res.ok ? res.marker : `<!-- plain ${id} -->`;
}

function inlineLink(r: Rng): string {
  switch (r.int(7)) {
    case 0:
      return `[${words(r, 2)}](${r.pick(TARGETS)})`;
    case 1:
      return `[${words(r, 1)}](${r.pick(TARGETS)} "as of 2026-0${1 + r.int(9)}-1${r.int(9)} ${"0123456789abcdef".slice(r.int(4), r.int(4) + 12)}")`;
    case 2:
      return `[${words(r, 1)}][${r.pick(LABELS)}]`;
    case 3:
      return `[${r.pick(LABELS)}]`;
    case 4:
      return `![${words(r, 1)}](${r.pick(TARGETS)})`;
    case 5:
      return `<${r.pick(["https://x.y/z", "a.md", "mailto:q@r.s"])}>`;
    default:
      return `[^${r.pick(["f1", "note", "x"])}]`;
  }
}

function inline(r: Rng): string {
  const parts: string[] = [];
  const n = 1 + r.int(6);
  for (let i = 0; i < n; i += 1) {
    const k = r.int(10);
    if (k < 5) parts.push(words(r, 1 + r.int(8)));
    else if (k < 8) parts.push(inlineLink(r));
    else if (k < 9) parts.push(`*${words(r, 2)}* **${words(r, 1)}**`);
    else parts.push(r.pick(["<span>x</span>", "`a | b`", "a\\[b\\]", "[[[", "]]", "*_"]));
  }
  return parts.join(" ");
}

let markerSeq = 0;

function block(r: Rng): string {
  switch (r.int(16)) {
    case 0:
    case 1: {
      const rows: string[] = [`| ${words(r, 1)} | ${words(r, 1)} | links |`, r.pick(["|---|---|---|", "| :-- | :-: | --: |"])];
      const n = 1 + r.int(8);
      for (let i = 0; i < n; i += 1) {
        const m = r.chance(0.2) ? ` ${marker(r, `t${markerSeq++}`)}` : "";
        rows.push(`| ${r.pick(ROW_KEYS)} | ${inline(r)}${m} | ${r.chance(0.6) ? inlineLink(r) : ""} |`);
      }
      return rows.join("\n");
    }
    case 2: {
      const n = 1 + r.int(6);
      const out: string[] = [];
      for (let i = 0; i < n; i += 1) out.push(`${"  ".repeat(r.int(3))}${r.pick(["-", "*", "1."])} ${inline(r)}`);
      return out.join(r.chance(0.3) ? "\n\n" : "\n");
    }
    case 3:
      return `${"#".repeat(1 + r.int(6))} ${r.chance(0.1) ? "![logo](l.png)" : inline(r)}`;
    case 4:
      return `\`\`\`${r.pick(["", "js", "md"])}\n${inline(r)}\n| a | b |\n[x](y.md)\n\`\`\``;
    case 5:
      return `[${r.pick(LABELS)}]: ${r.pick(TARGETS) || "a.md"}${r.chance(0.4) ? ` "${r.pick(["t", "as of 2026-02-03 abcdefabcdef"])}"` : ""}`;
    case 6:
      return `[^${r.pick(["f1", "note", "x"])}]: ${inline(r)}`;
    case 7:
      return `> ${inline(r)}\n> ${inline(r)}`;
    case 8:
      return r.pick(["<div>\n" + inline(r) + "\n</div>", "<!-- human comment [x](y.md) -->", "<!-- unclosed " + words(r, 2)]);
    case 9:
      return `${inline(r)} ${marker(r, `m${markerSeq++}`)} ${words(r, 2)}`;
    case 10:
      return "---";
    default:
      return `${inline(r)}\n${r.chance(0.3) ? inline(r) : words(r, 3)}`;
  }
}

/** `count` documents from `seed`, each `{ path, content }`. */
export function extractionCorpus(seed: number, count: number): { path: string; content: string }[] {
  const r = rng(seed);
  markerSeq = 0;
  const docs: { path: string; content: string }[] = [];
  for (let d = 0; d < count; d += 1) {
    const blocks: string[] = [];
    if (r.chance(0.2)) {
      const fm = ["---"];
      if (r.chance(0.5)) fm.push(`title: ${words(r, 3)}`);
      if (r.chance(0.3)) fm.push(`description: ${inline(r)}`);
      if (r.chance(0.2)) fm.push("type: metric");
      fm.push("---");
      blocks.push(fm.join("\n"));
    }
    const n = 1 + r.int(14);
    for (let i = 0; i < n; i += 1) blocks.push(block(r));
    let content = blocks.join(r.chance(0.15) ? "\n" : "\n\n") + (r.chance(0.5) ? "\n" : "");
    if (r.chance(0.2)) content = content.replace(/\n/g, "\r\n");
    const path = r.pick(["doc.md", "w7/decision-log.md", "a/b/c.md", "index.md", "notes one.md"]);
    docs.push({ path, content });
  }
  return docs;
}
