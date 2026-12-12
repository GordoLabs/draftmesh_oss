// Skill export (issue #257 D6, specs/workspace-types-design.md).
//
// What comes out is the skill directory the open Agent Skills spec describes
// and NOTHING else: one top-level folder named exactly the frontmatter
// `name`, every document under it at its own relative path, DraftMesh markers
// stripped from the formats that carry them, and no provenance keys injected
// into the author's own frontmatter. Provenance is DraftMesh's version
// history; the export panel shows the version it exported.
//
// Pure, and deliberately handed bytes rather than a store: registered
// `.py`/`.sh` scripts arrive through either host's DocStore, while the local
// daemon can additionally supply unsupported `scripts/` and `assets/` files
// through its raw filesystem seam. Neither collection difference belongs in
// here.

import { formatDescriptorForPath, isSafeRelativePath, supportsMarkers } from "@draftmesh/contracts";
import { zip, zipSync } from "fflate";
import { stripMarkers } from "../docs/strip-markers.js";

/** One document or file to export. Exactly one of `text` / `bytes` carries the content. */
export interface SkillExportFile {
  path: string;
  text?: string;
  bytes?: Uint8Array;
}

/** One file in the assembled tree, at its path INSIDE the zip. */
export interface SkillExportEntry {
  path: string;
  data: Uint8Array;
}

export interface AssembleSkillExportInput {
  files: readonly SkillExportFile[];
  /** The frontmatter `name` — the export's single top-level folder (D6). */
  skillName: string;
}

export interface AssembledSkillExport {
  entries: SkillExportEntry[];
  /**
   * Paths that were left OUT and why — an unsafe or absolute path, or a file
   * with no content at all. Reported rather than swallowed so a caller can
   * say what did not ship; never a reason to fail the export, since the
   * validity check (D3) has already decided whether the skill may go.
   */
  skipped: { path: string; reason: "unsafe_path" | "no_content" }[];
}

const encoder = new TextEncoder();

/**
 * Assemble the export tree. Every entry is prefixed with `<skillName>/`; a
 * marker-bearing text format (`.md`, `.html`) is passed through
 * `stripMarkers`, and everything else — `.json`, Google pointers, images,
 * OOXML, registered script source, or a file the daemon read raw — is copied
 * verbatim.
 *
 * A path that is not a safe relative path is DROPPED, not repaired: an
 * absolute path or a traversal in an export is a bug upstream, and writing it
 * into a zip a person unpacks is how a zip-slip lands.
 */
export function assembleSkillExport(input: AssembleSkillExportInput): AssembledSkillExport {
  const folder = input.skillName.trim().replace(/^\/+|\/+$/gu, "");
  if (folder === "" || !isSafeRelativePath(folder) || folder.includes("/")) {
    throw new Error(
      `cannot export a skill under the name "${input.skillName}" — a skill's folder is its frontmatter name, one path segment`
    );
  }
  const entries: SkillExportEntry[] = [];
  const skipped: AssembledSkillExport["skipped"] = [];
  const seen = new Set<string>();
  for (const file of input.files) {
    if (!isSafeRelativePath(file.path)) {
      skipped.push({ path: file.path, reason: "unsafe_path" });
      continue;
    }
    const data = contentOf(file);
    if (data === undefined) {
      skipped.push({ path: file.path, reason: "no_content" });
      continue;
    }
    const path = `${folder}/${file.path.split("\\").join("/")}`;
    if (seen.has(path)) continue;
    seen.add(path);
    entries.push({ path, data });
  }
  return { entries, skipped };
}

function contentOf(file: SkillExportFile): Uint8Array | undefined {
  if (file.text !== undefined) {
    const descriptor = formatDescriptorForPath(file.path);
    // `supportsMarkers` is the one source of truth for "this format can carry
    // a comment thread". Registered Python/shell source and unregistered raw
    // files both bypass stripping and are copied as-is.
    const strip = descriptor !== undefined && supportsMarkers(descriptor.format);
    return encoder.encode(strip ? stripMarkers(file.text) : file.text);
  }
  return file.bytes;
}

/**
 * Zip an assembled tree. Deterministic in entry ORDER (the assembly's) so two
 * exports of the same documents differ only where the documents do.
 */
export function zipSkillExport(entries: readonly SkillExportEntry[]): Uint8Array {
  return zipSync(treeOf(entries), { level: 6 });
}

/**
 * The same zip, off the event loop. fflate's async `zip` hands the deflate to
 * a worker; the synchronous one does not, and the package ceiling is 64 MiB on
 * a route that is mounted on the MULTI-TENANT cloud host — where seconds of
 * blocked event loop is every other tenant's request stalled, on demand.
 *
 * `zipSkillExport` stays for tests and for callers already holding the whole
 * tree in memory synchronously.
 */
export function zipSkillExportAsync(
  entries: readonly SkillExportEntry[]
): Promise<Uint8Array> {
  const tree = treeOf(entries);
  return new Promise((resolve, reject) => {
    zip(tree, { level: 6 }, (err, data) => {
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(data);
    });
  });
}

function treeOf(entries: readonly SkillExportEntry[]): Record<string, Uint8Array> {
  const tree: Record<string, Uint8Array> = {};
  for (const entry of entries) tree[entry.path] = entry.data;
  return tree;
}
