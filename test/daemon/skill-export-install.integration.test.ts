// Skill export (#257 D6), through the hosted test host.
//
//   GET  /v1/workspaces/{ws}/export?format=skill  → application/zip
//
// Two halves this feature is most exposed to are both invisible to a stubbed
// store: DraftMesh markers must be gone from the exported `SKILL.md` (a
// harness must never load a review conversation as instructions), and
// `scripts/*.py` and `scripts/*.sh` are ordinary markerless DocStore text.
//
// #1407 Wave D: the device-side install doors (`GET /v1/skill-install-targets`,
// `GET …/skill-install-status`, `POST …/install-skill`) and the raw local
// skill-files seam went with the local daemon. The routes are gone, not
// hidden: they fall through to a 404/405.

import { describe, it, expect, afterEach } from "vitest";
import { unzipSync } from "fflate";
import { validateSkillFolder } from "@draftmesh/engine/skills/validate";
import type { SkillProblem } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

/**
 * A marker that REALLY parses — the envelope the daemon writes, not a
 * plausible-looking one. A fixture whose marker silently stays in the text
 * would make "markers are stripped" pass for the wrong reason, so the first
 * test proves the daemon parsed it before any export asserts it is gone.
 */
const COMMENT_MARKER =
  '<!-- @draftmesh{"type":"comment","id":"c-01M2B8F58988NM8TVEB0SKYX35","author":"Reviewer",' +
  '"principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:00:00.000Z",' +
  '"status":"open","payload":{"text":"is this still true?"}} -->';

const SKILL_MD =
  "---\nname: release-notes\ndescription: Draft release notes from a changelog, when a version ships.\n---\n\n" +
  `# Release notes\n\nFollow [the tone guide](references/tone.md). ${COMMENT_MARKER}\n`;
const TONE_MD = "# Tone\n\nPlain words, short sentences.\n";
const RUN_SH = "#!/bin/sh\necho 'collecting commits'\n";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => {});
});

interface Harness {
  host: HostedTestHost;
  call: HostedClient;
}

async function startHost(maxDocumentBytes: number = 5_000_000): Promise<Harness> {
  const host = await startHostedTestHost({ maxDocumentBytes });
  daemons.push(host);
  return { host, call: host.client };
}

async function register(h: Harness, files: Record<string, string>): Promise<string> {
  const ws = await h.host.createWorkspace("skill");
  for (const [path, content] of Object.entries(files)) await h.host.seedDoc(ws, path, content);
  return ws;
}

/** The complete, valid skill folder: a document tier, a reference, and a syncable script. */
function validSkill(): Record<string, string> {
  return { "SKILL.md": SKILL_MD, "references/tone.md": TONE_MD, "scripts/run.sh": RUN_SH };
}

// ---------------------------------------------------------------------------
// The awkward-but-legal skill, for the round-trip check below. Three things
// the plain fixture does not have, each chosen because marker stripping edits
// the very bytes the validator re-reads:
//   - a FOLDED `description: >` block, so the frontmatter reader has to keep
//     working after the stripper has rewritten lines around it;
//   - an `.html` reference, which `stripMarkers` is parser-driven enough to
//     cover and the reference scan has to still resolve;
//   - all three marker types, one of them on the line that carries the link.
// ---------------------------------------------------------------------------

const SUGGESTION_MARKER =
  '<!-- @draftmesh{"type":"suggestion","id":"s-01M2B8F58988NM8TVEB0SKYX36","author":"Reviewer",' +
  '"principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:01:00.000Z",' +
  '"status":"open","payload":{"op":"replace","replacement":"shorter"}} -->';
const APPROVAL_MARKER =
  '<!-- @draftmesh{"type":"approval","id":"a-01M2B8F58988NM8TVEB0SKYX37","author":"Owner",' +
  '"principalId":"user-2","principalKind":"user","timestamp":"2026-09-12T10:02:00.000Z",' +
  '"status":"resolved","payload":{"decision":"approved","contentHash":"sha256:deadbeef"}} -->';

const FOLDED_SKILL_MD =
  "---\nname: release-notes\ndescription: >\n  Draft release notes from a changelog,\n" +
  "  when a version ships.\n---\n\n" +
  `# Release notes ${APPROVAL_MARKER}\n\n` +
  `Follow [the tone guide](references/tone.md). ${COMMENT_MARKER}\n\n` +
  `See [the table](references/table.html) too. ${SUGGESTION_MARKER}\n`;
const TABLE_HTML = `<p>Rows and columns. ${COMMENT_MARKER}</p>\n`;

function awkwardSkill(): Record<string, string> {
  return {
    "SKILL.md": FOLDED_SKILL_MD,
    "references/tone.md": TONE_MD,
    "references/table.html": TABLE_HTML,
    "scripts/run.sh": RUN_SH,
  };
}

async function unzipExport(h: Harness, ws: string): Promise<Record<string, string>> {
  const res = await h.call("GET", `/v1/workspaces/${ws}/export?format=skill`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/zip");
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const out: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(files)) out[path] = Buffer.from(bytes).toString("utf8");
  return out;
}

describe("GET /v1/workspaces/{ws}/export?format=skill", () => {
  it("the fixture's marker really parses — the premise every strip assertion rests on", async () => {
    const h = await startHost();
    const ws = await register(h, validSkill());
    const res = await h.call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { markers: unknown[]; degradedCount: number };
    expect(doc.markers).toHaveLength(1);
    expect(doc.degradedCount).toBe(0);
  });

  it("zips one top-level folder named for the frontmatter, with markers stripped", async () => {
    const h = await startHost();
    const ws = await register(h, validSkill());
    const zip = await unzipExport(h, ws);

    // The folder is the SKILL's name (D6), not the workspace's folder name.
    expect(Object.keys(zip).sort()).toEqual([
      "release-notes/SKILL.md",
      "release-notes/references/tone.md",
      "release-notes/scripts/run.sh",
    ]);
    expect(zip["release-notes/SKILL.md"]).toContain("name: release-notes");
    expect(zip["release-notes/SKILL.md"]).toContain("Follow [the tone guide](references/tone.md).");
    expect(zip["release-notes/SKILL.md"]).not.toContain("@draftmesh");
    expect(zip["release-notes/SKILL.md"]).not.toContain("is this still true?");
    expect(zip["release-notes/references/tone.md"]).toBe(TONE_MD);
    // Script source is a markerless DraftMesh document and is exported byte
    // for byte through the DocStore tier.
    expect(zip["release-notes/scripts/run.sh"]).toBe(RUN_SH);
  });

  it("the EXPORTED tree still validates — the acceptance bullet, asserted on the output", async () => {
    // The spec's exit condition is "a zip that passes `skills-ref validate`
    // with markers stripped". `validateSkillFolder` runs on the INPUTS inside
    // `buildSkillPackage`, before assembly and before stripping; nothing until
    // now re-ran it on the RESULT. Marker stripping edits the same bytes the
    // frontmatter reader and the reference scan read, so a change to the strip
    // rule could regress this with every existing test still green.
    const h = await startHost();
    const ws = await register(h, awkwardSkill());
    const zip = await unzipExport(h, ws);

    const prefix = "release-notes/";
    const files = Object.entries(zip).map(([path, text]) => {
      expect(path.startsWith(prefix)).toBe(true);
      return { path: path.slice(prefix.length), text };
    });

    // No marker survived anywhere in the tree, `.html` included.
    for (const file of files) expect(file.text).not.toContain("@draftmesh");

    const verdict = validateSkillFolder(files);
    // Nothing at all, not even advice: a dangling reference or a frontmatter
    // the stripper mangled would show up here and nowhere else.
    expect(verdict.problems).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("serves it as an attachment named for the skill, uncached", async () => {
    const h = await startHost();
    const ws = await register(h, validSkill());
    const res = await h.call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="release-notes.zip"'
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    await res.arrayBuffer();
  });

  it("refuses an invalid skill with 422 skill_invalid and the problem list", async () => {
    const h = await startHost();
    const ws = await register(h, {
      // No `description`, and a link to a reference that is not here: both
      // are hard problems, and neither may be reported as a generic 400.
      "SKILL.md": "---\nname: release-notes\n---\n\nSee [the guide](references/missing.md).\n",
    });
    const res = await h.call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; problems: SkillProblem[]; detail?: unknown };
    expect(body.code).toBe("skill_invalid");
    expect(body.problems.map((p) => p.code).sort()).toEqual([
      "description_invalid",
      "reference_missing",
    ]);
    // `problems` rides BESIDE `detail`, never inside it: `detail` is typed
    // `string` and `isErrorEnvelope` rejects anything else.
    expect(typeof body.detail === "object").toBe(false);
  });

  it("refuses a workspace with no SKILL.md at all", async () => {
    const h = await startHost();
    const ws = await register(h, { "notes.md": "# Notes\n" });
    const res = await h.call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { problems: SkillProblem[] };
    expect(body.problems.map((p) => p.code)).toEqual(["skill_missing"]);
  });

  it("a script reference resolves — the script documents are in the CHECK, not only the zip", async () => {
    const h = await startHost();
    const ws = await register(h, {
      "SKILL.md":
        "---\nname: release-notes\ndescription: Draft release notes, when a version ships.\n---\n\n" +
        "Run [the collector](scripts/run.sh).\n",
      "scripts/run.sh": RUN_SH,
    });
    const zip = await unzipExport(h, ws);
    expect(Object.keys(zip).sort()).toEqual([
      "release-notes/SKILL.md",
      "release-notes/scripts/run.sh",
    ]);
  });

  it("ships the DocStore's canonical, marker-stripped bytes for a document under assets/", async () => {
    const h = await startHost();
    // `assets/notes.md` is a real document (`.md` has a descriptor) under a
    // folder the old raw seam walked. The DocStore's canonical copy ships,
    // markers stripped: a comment thread must never reach a harness.
    const ws = await register(h, {
      ...validSkill(),
      "assets/notes.md": `# Notes\n\nA passage. ${COMMENT_MARKER}\n`,
    });
    const zip = await unzipExport(h, ws);
    expect(Object.keys(zip).filter((p) => p.endsWith("notes.md"))).toEqual([
      "release-notes/assets/notes.md",
    ]);
    expect(zip["release-notes/assets/notes.md"]).not.toContain("@draftmesh");
    expect(zip["release-notes/assets/notes.md"]).toContain("A passage.");
  });

  it("400s on any other format, and 405s on a write method", async () => {
    const h = await startHost();
    const ws = await register(h, validSkill());
    // `format=zip` is the workspace archive now (#1407 Phase 2), so the
    // unknown format here is a made-up one.
    const bogus = await h.call("GET", `/v1/workspaces/${ws}/export?format=tarball`);
    expect(bogus.status).toBe(400);
    const missing = await h.call("GET", `/v1/workspaces/${ws}/export`);
    expect(missing.status).toBe(400);
    const posted = await h.call("POST", `/v1/workspaces/${ws}/export?format=skill`, {});
    expect(posted.status).toBe(405);
  });
});

describe("the device install doors are gone (#1407 Wave D)", () => {
  it("every install/status door falls through to a 404/405, even for a malformed body", async () => {
    const h = await startHost();
    const ws = await register(h, validSkill());

    expect([404, 405]).toContain((await h.call("GET", "/v1/skill-install-targets")).status);
    expect([404, 405]).toContain((await h.call("GET", `/v1/workspaces/${ws}/skill-install-status`)).status);
    for (const body of [{ targets: ["claude"] }, { nonsense: true }]) {
      const install = await h.call("POST", `/v1/workspaces/${ws}/install-skill`, body);
      expect([404, 405]).toContain(install.status);
    }
  });
});
