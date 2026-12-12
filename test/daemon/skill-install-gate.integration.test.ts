// Issue #707 D5 (§8 invariant 13): the approved-only skill gate, through the
// hosted test host.
//
//   PATCH /v1/workspaces/{ws} { skillInstallGate }
//   GET   /v1/workspaces/{ws}/export?format=skill
//
// The discriminating sequence: `references/x.md` goes v1 → v2 WITHOUT
// touching SKILL.md, then SKILL.md is approved, then x.md goes v2 → v3. The
// approved package must ship v2 — the tree the person saw when they approved
// — not v3 (HEAD) and not v1 (SKILL.md's own latest version before the
// approval, which is what the marker's `payload.versionId` names since #206).
//
// #1407 Wave D: the device-side install (`POST …/install-skill`,
// `GET …/skill-install-status`), the local marker-trust tier and the
// cloud-bound device half went with the local daemon. The export route
// resolves approvals by history (F8 strict), the resolver's fail-closed default.

import { afterEach, describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { buildGatedSkillPackage, resolveApprovedSkillVersion } from "@draftmesh/daemon/docs/skill-package";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { createInMemoryWorkspaceFactsStore } from "@draftmesh/daemon/workspaces/facts-store";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

const SKILL_MD =
  "---\nname: release-notes\ndescription: Draft release notes from a changelog, when a version ships.\n---\n\n" +
  "# Release notes\n\nFollow [the tone guide](references/x.md).\n";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => {});
});

async function setup(): Promise<{
  call: HostedClient;
  ws: string;
  host: HostedTestHost;
}> {
  // The cloud directory's row carries the stored install gate (the map's
  // F10 block reads it from the row); this directory does the same over the
  // host's facts store.
  const facts = createInMemoryWorkspaceFactsStore();
  const listed: string[] = [];
  const host = await startHostedTestHost({
    maxDocumentBytes: 5_000_000,
    workspaceFacts: facts,
    workspaceDirectory: async () => ({
      ok: true,
      value: await Promise.all(
        listed.map(async (id): Promise<WorkspaceSummary> => {
          const f = await facts.get(id);
          return {
            ws: id,
            path: "release-notes",
            state: "synced",
            syncEnabled: true,
            availability: "available",
            preexistingGitDetected: false,
            writesNotice: "",
            access: "owner",
            kind: f.kind,
            agentMemoryPolicy: f.agentMemoryPolicy ?? null,
            skillInstallGate: f.skillInstallGate ?? null,
          };
        })
      ),
    }),
  });
  daemons.push(host);
  const call = host.client;
  const ws = await host.createWorkspace("release-notes");
  listed.push(ws);
  await host.seedDoc(ws, "SKILL.md", SKILL_MD);
  await host.seedDoc(ws, "references/x.md", "# Tone v1\n");
  expect((await call("PATCH", `/v1/workspaces/${ws}`, { kind: "skill" })).status).toBe(200);
  return { call, ws, host };
}

/**
 * The workspace's own store, called directly — no route — so the resolver's
 * mode is exactly what the test passes.
 */
function storeFor(host: HostedTestHost, ws: string): DocStore {
  return host.docStore(ws);
}

async function saveRef(call: HostedClient, ws: string, content: string): Promise<void> {
  const read = (await (await call("GET", `/v1/workspaces/${ws}/docs/references/x.md`)).json()) as {
    versionId: string;
  };
  const saved = await call("PUT", `/v1/workspaces/${ws}/docs/references/x.md`, {
    content,
    baseVersionId: read.versionId,
  });
  expect(saved.status).toBe(200);
}

async function exportedRef(call: HostedClient, ws: string): Promise<string> {
  const res = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
  expect(res.status).toBe(200);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const ref = files["release-notes/references/x.md"];
  if (ref === undefined) throw new Error(`no reference in the zip: ${Object.keys(files).join(", ")}`);
  return Buffer.from(ref).toString("utf8");
}

describe("the approved-only skill install gate (#707 D5)", () => {
  it("gate latest (the default) ships HEAD", async () => {
    const { call, ws } = await setup();
    expect(await exportedRef(call, ws)).toBe("# Tone v1\n");
    await saveRef(call, ws, "# Tone v2\n");
    expect(await exportedRef(call, ws)).toBe("# Tone v2\n");
  });

  it("gate approved with no approval refuses export with 422 skill_not_approved", async () => {
    const { call, ws } = await setup();
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);

    const exported = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(exported.status).toBe(422);
    expect(await exported.json()).toMatchObject({ code: "skill_not_approved" });

    // A "changes requested" is not an approval.
    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const asked = await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
      decision: "changes_requested",
      baseVersionId: skill.versionId,
    });
    expect(asked.status).toBe(200);
    expect((await call("GET", `/v1/workspaces/${ws}/export?format=skill`)).status).toBe(422);
  });

  it("ships the tree as it stood at the approval: an edit before it is in, an edit after it is out", async () => {
    const { call, ws } = await setup();
    // v1 → v2 without touching SKILL.md.
    await saveRef(call, ws, "# Tone v2\n");

    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const approved = await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
      decision: "approved",
      baseVersionId: skill.versionId,
    });
    expect(approved.status).toBe(200);
    const approvalVersion = ((await approved.json()) as { versionId: string }).versionId;

    // v2 → v3 after the approval: not signed off.
    await saveRef(call, ws, "# Tone v3\n");
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);

    expect(await exportedRef(call, ws)).toBe("# Tone v2\n");

    // The approval marker itself never ships.
    const zipped = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    const shipped = unzipSync(new Uint8Array(await zipped.arrayBuffer()))["release-notes/SKILL.md"];
    expect(shipped).toBeDefined();
    expect(Buffer.from(shipped ?? new Uint8Array()).toString("utf8")).not.toContain("@draftmesh");

    // The map reports the same pin export shipped.
    const map = (await (await call("GET", `/v1/workspaces/${ws}/map`)).json()) as {
      facts?: {
        skillInstall?: { gate: string; required: boolean; orgRequired: boolean; approved: { versionId: string } | null };
      };
    };
    // F10: an OWNER-chosen gate — `required` folds it in, `orgRequired` does not.
    expect(map.facts?.skillInstall).toMatchObject({
      gate: "approved",
      required: true,
      orgRequired: false,
      approved: { versionId: approvalVersion },
    });

    // Back to latest: HEAD ships again.
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: null })).status).toBe(200);
    expect(await exportedRef(call, ws)).toBe("# Tone v3\n");
  });

  it("a file added after the approval is not shipped under the gate", async () => {
    const { call, ws } = await setup();
    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    expect(
      (
        await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
          decision: "approved",
          baseVersionId: skill.versionId,
        })
      ).status
    ).toBe(200);
    const added = await call("PUT", `/v1/workspaces/${ws}/docs/references/later.md`, {
      content: "# Added later\n",
      baseVersionId: "",
    });
    expect(added.status).toBe(200);
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);

    const res = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(res.status).toBe(200);
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files)).not.toContain("release-notes/references/later.md");
    expect(Object.keys(files)).toContain("release-notes/references/x.md");
  });

  // The marker bytes of a REAL approval, carried into another workspace by an
  // ordinary save — a content commit, never an approval write, whose
  // `payload.versionId` names a version in ANOTHER workspace. The hosted host
  // verifies the approval write (F8); a pasted marker is never one.
  async function forgedMarker(host: HostedTestHost, call: HostedClient, ws: string): Promise<string> {
    // Take a REAL approval envelope's shape from a scratch approval, then
    // re-mint it: a fresh id, a newer timestamp, its payload.versionId kept.
    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const approved = await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
      decision: "approved",
      baseVersionId: skill.versionId,
    });
    expect(approved.status).toBe(200);
    const raw = (await host.readDoc(ws, "SKILL.md")) ?? "";
    const match = /<!-- @draftmesh(\{.*?"type":"approval".*?\}) -->/u.exec(raw);
    if (match === null || match[1] === undefined) throw new Error(`no approval envelope in: ${raw}`);
    const envelope = JSON.parse(match[1]) as Record<string, unknown>;
    expect((envelope["payload"] as { versionId?: unknown } | undefined)?.versionId).toEqual(expect.any(String));
    return `<!-- @draftmesh${JSON.stringify({
      ...envelope,
      id: "a-01FORGEDFORGEDFORGEDFORGE0",
      timestamp: new Date(Date.now() + 60_000).toISOString(),
    })} -->`;
  }

  async function pasteIntoSkill(call: HostedClient, ws: string, content: string): Promise<string> {
    const read = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const saved = await call("PUT", `/v1/workspaces/${ws}/docs/SKILL.md`, { content, baseVersionId: read.versionId });
    expect(saved.status).toBe(200);
    const savedVersion = ((await saved.json()) as { versionId: string }).versionId;
    // The paste survived the save: this is the bytes-only forgery.
    const back = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as {
      markers: Array<{ id: string; type: string }>;
    };
    expect(back.markers.some((m) => m.id === "a-01FORGEDFORGEDFORGEDFORGE0" && m.type === "approval")).toBe(true);
    return savedVersion;
  }

  it("F8 strict mode (the hosted rule, and the default): a pasted approval marker does not verify", async () => {
    const scratch = await setup();
    const forged = await forgedMarker(scratch.host, scratch.call, scratch.ws);

    const { call, ws, host } = await setup();
    const pastedVersion = await pasteIntoSkill(call, ws, `${SKILL_MD}\n${forged}\n`);
    const store = storeFor(host, ws);

    expect(await resolveApprovedSkillVersion(store, { approvalTrust: "history" })).toEqual({ ok: true, value: null });
    // No mode named: fail closed.
    expect(await resolveApprovedSkillVersion(store)).toEqual({ ok: true, value: null });
    // Contrast: the same bytes DO count under the local rule, so the option is
    // really threaded rather than ignored.
    const local = await resolveApprovedSkillVersion(store, { approvalTrust: "marker" });
    expect(local.ok && local.value?.versionId).toBe(pastedVersion);

    const gated = await buildGatedSkillPackage({ store, workspaceId: ws, required: true, approvalTrust: "history" });
    expect(gated.approved).toBeNull();
    expect(gated.result.ok).toBe(false);
    if (!gated.result.ok) expect(gated.result.error.code).toBe("skill_not_approved");
    const gatedDefault = await buildGatedSkillPackage({ store, workspaceId: ws, required: true });
    expect(gatedDefault.result.ok).toBe(false);

    // Through the real route (history trust): no unlock.
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);
    const exported = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(exported.status).toBe(422);
    expect(await exported.json()).toMatchObject({ code: "skill_not_approved" });
  });

  it("F8 strict mode: a newer forged marker never displaces a real approval — the real one still pins", async () => {
    const { call, ws, host } = await setup();
    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const approved = await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
      decision: "approved",
      baseVersionId: skill.versionId,
    });
    expect(approved.status).toBe(200);
    const approvalVersion = ((await approved.json()) as { versionId: string }).versionId;

    const scratch = await setup();
    const forged = await forgedMarker(scratch.host, scratch.call, scratch.ws);
    const pastedVersion = await pasteIntoSkill(
      call,
      ws,
      `${(await host.readDoc(ws, "SKILL.md")) ?? ""}\n${forged}\n`
    );
    const store = storeFor(host, ws);

    const strict = await resolveApprovedSkillVersion(store, { approvalTrust: "history" });
    expect(strict.ok && strict.value?.versionId).toBe(approvalVersion);
    // Under the local rule the newer self-asserted marker wins.
    const local = await resolveApprovedSkillVersion(store, { approvalTrust: "marker" });
    expect(local.ok && local.value?.versionId).toBe(pastedVersion);
  });

  // #887 spec D10.4 (an author must approve): the same forged envelope with
  // the cloud host's Reviewer-seat stamp, carried in as pasted bytes.
  function asReviewer(marker: string): string {
    const envelope = JSON.parse(/<!-- @draftmesh(\{.*\}) -->/u.exec(marker)?.[1] ?? "{}") as {
      payload: Record<string, unknown>;
    };
    return `<!-- @draftmesh${JSON.stringify({ ...envelope, payload: { ...envelope.payload, seat: "reviewer" } })} -->`;
  }

  it("D10.4: a reviewer-only approval does not unlock export, under either trust", async () => {
    const scratch = await setup();
    const reviewed = asReviewer(await forgedMarker(scratch.host, scratch.call, scratch.ws));

    const { call, ws, host } = await setup();
    await pasteIntoSkill(call, ws, `${SKILL_MD}\n${reviewed}\n`);
    const back = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as {
      markers: Array<{ id: string; payload?: { seat?: string } }>;
    };
    expect(back.markers.find((m) => m.id === "a-01FORGEDFORGEDFORGEDFORGE0")?.payload?.seat).toBe("reviewer");
    const store = storeFor(host, ws);
    expect(await resolveApprovedSkillVersion(store, { approvalTrust: "marker" })).toEqual({ ok: true, value: null });
    expect(await resolveApprovedSkillVersion(store, { approvalTrust: "history" })).toEqual({ ok: true, value: null });

    // Through the real route (the host's composed trust).
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);
    const exported = await call("GET", `/v1/workspaces/${ws}/export?format=skill`);
    expect(exported.status).toBe(422);
    expect(await exported.json()).toMatchObject({ code: "skill_not_approved" });
  });

  it("D10.4: an author approval still pins when a newer reviewer approval sits beside it", async () => {
    const { call, ws, host } = await setup();
    const skill = (await (await call("GET", `/v1/workspaces/${ws}/docs/SKILL.md`)).json()) as { versionId: string };
    const approved = await call("POST", `/v1/workspaces/${ws}/docs/SKILL.md/approvals`, {
      decision: "approved",
      baseVersionId: skill.versionId,
    });
    expect(approved.status).toBe(200);
    const approvalVersion = ((await approved.json()) as { versionId: string }).versionId;

    const scratch = await setup();
    const reviewed = asReviewer(await forgedMarker(scratch.host, scratch.call, scratch.ws));
    await pasteIntoSkill(call, ws, `${(await host.readDoc(ws, "SKILL.md")) ?? ""}\n${reviewed}\n`);
    const store = storeFor(host, ws);

    // Contrast with the F8 test above: the same newer marker WITHOUT the stamp
    // wins under the local rule; with it, the author approval pins in both modes.
    for (const approvalTrust of ["history", "marker"] as const) {
      const resolved = await resolveApprovedSkillVersion(store, { approvalTrust });
      expect(resolved.ok && resolved.value?.versionId).toBe(approvalVersion);
    }
    expect((await call("PATCH", `/v1/workspaces/${ws}`, { skillInstallGate: "approved" })).status).toBe(200);
    expect(await exportedRef(call, ws)).toBe("# Tone v1\n");
  });
});
