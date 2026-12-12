// @vitest-environment jsdom
//
// The skill landing (issue #257, D3 / D6 — prototype screen 4) and the export
// client call behind it.
//
// The load-bearing assertions here are the honest-absence ones: with no facts
// the check says "Not checked here", NEVER "Valid skill" (#211's scar — a gap
// list that denies in the reassuring direction).

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillCatalog } from "@draftmesh/contracts";
import {
  SkillLanding,
  SKILL_NOT_CHECKED_COPY,
  SKILL_GATE_LOCKED_COPY,
  UNLISTED_FILES_CLOUD_COPY,
} from "../src/ui/skill-landing";
import {
  downloadSkillExport,
  problemsFromBody,
  skillExportFilename,
} from "../src/workspaces/skill-actions";
import { parseSkillInstallFacts, type MapDoc } from "../src/workspaces/workspace-map-store";

const WS = "01WSSKILLAAAAAAAAAAAAAAAAA";

function doc(path: string): MapDoc {
  return { path, title: path, summary: "", summarySource: "none", headingCount: 0 };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const validSkill: SkillCatalog = {
  name: "draftmesh",
  description: "Connect this agent to DraftMesh.",
  ok: true,
  problems: [],
};

afterEach(cleanup);

function renderSkill(over?: Partial<Parameters<typeof SkillLanding>[0]>) {
  return render(
    <SkillLanding
      ws={WS}
      workspaceName="draftmesh"
      skill={validSkill}
      docs={[doc("SKILL.md"), doc("references/harness-setup.md")]}
      request={vi.fn(async () => json({ targets: [] })) as never}
      onOpenDoc={vi.fn()}
      {...over}
    />
  );
}

describe("SkillLanding — catalog and check", () => {
  it("shows the frontmatter name and description verbatim, and the valid verdict", () => {
    renderSkill();
    expect(screen.getByText("draftmesh")).toBeTruthy();
    expect(screen.getByText("Connect this agent to DraftMesh.")).toBeTruthy();
    expect(screen.getByText("✓ Valid skill")).toBeTruthy();
  });

  it("lists the daemon's problems verbatim and counts them — never re-derived here", () => {
    renderSkill({
      skill: {
        name: "draft mesh",
        ok: false,
        problems: [
          { code: "name_invalid", message: "name must be 1–64 characters of [a-z0-9-]." },
          { code: "reference_missing", message: "This reference does not resolve.", path: "references/x.md" },
        ],
      },
    });
    expect(screen.getByText("2 problems")).toBeTruthy();
    expect(screen.getByText("references/x.md")).toBeTruthy();
    expect(screen.queryByText("✓ Valid skill")).toBeNull();
  });

  it("says NOT CHECKED when the host supplied no facts — absent is never 'valid'", () => {
    renderSkill({ skill: undefined });
    expect(screen.getByText("Not checked here")).toBeTruthy();
    expect(screen.getAllByText(SKILL_NOT_CHECKED_COPY).length).toBeGreaterThan(0);
    expect(screen.queryByText("✓ Valid skill")).toBeNull();
  });

  it("reports a workspace-name / skill-name disagreement as advice, not a failure", () => {
    renderSkill({ workspaceName: "Brand voice", skill: { ...validSkill, name: "brand-voice-v2" } });
    expect(screen.getByText(/Harnesses use the skill's name/)).toBeTruthy();
    expect(screen.getByText("✓ Valid skill")).toBeTruthy();
  });

  it("states that .py/.sh sync and what an export cannot include", () => {
    renderSkill();
    expect(screen.getByText(UNLISTED_FILES_CLOUD_COPY)).toBeTruthy();
  });
});

describe("SkillLanding — export", () => {
  it("hands the zip to the browser and names the version it exported", async () => {
    const blobUrl = "blob:dm/1";
    const created = vi.fn(() => blobUrl);
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() });
    const request = vi.fn(
      async (_path: string) =>
        new Response(new Blob(["zip"]), {
          status: 200,
          headers: { "content-disposition": 'attachment; filename="draftmesh.zip"' },
        })
    );
    renderSkill({ request: request as never });
    fireEvent.click(screen.getByRole("button", { name: "Export skill" }));
    await waitFor(() => expect(screen.getByText("draftmesh.zip")).toBeTruthy());
    expect(request.mock.calls[0]?.[0] as string).toBe(`/v1/workspaces/${WS}/export?format=skill`);
  });

  it("renders a 422's problem list instead of a download — a refusal is a result", async () => {
    const request = vi.fn(async () =>
      json(
        {
          code: "skill_invalid",
          message: "This skill can't be exported yet.",
          retryable: false,
          action: "fix_request",
          problems: [{ code: "description_missing", message: "SKILL.md has no description." }],
        },
        422
      )
    );
    renderSkill({ request: request as never });
    fireEvent.click(screen.getByRole("button", { name: "Export skill" }));
    await waitFor(() => expect(screen.getByText("This skill can't be exported yet.")).toBeTruthy());
    expect(screen.getByText("SKILL.md has no description.")).toBeTruthy();
  });
});

describe("skill-actions", () => {
  it("prefers the server's filename over anything derived from the workspace name", () => {
    const res = new Response(null, {
      headers: { "content-disposition": "attachment; filename*=UTF-8''brand%2Dvoice.zip" },
    });
    expect(skillExportFilename(res, "Brand voice")).toBe("brand-voice.zip");
    expect(skillExportFilename(new Response(null), "Brand voice")).toBe("Brand voice.zip");
  });

  it("reads the problem list from the envelope sibling AND from a nested detail", () => {
    const problems = [{ code: "a", message: "b" }];
    expect(problemsFromBody({ problems })).toEqual(problems);
    expect(problemsFromBody({ detail: { problems } })).toEqual(problems);
    expect(problemsFromBody({ detail: "a sentence" })).toEqual([]);
  });

  it("never reaches for the network twice on an unreachable export", async () => {
    const request = vi.fn(async () => {
      throw new Error("offline");
    });
    const outcome = await downloadSkillExport(request as never, WS, "x");
    expect(outcome).toEqual({ ok: false, kind: "failed", message: "Export failed — couldn't reach DraftMesh." });
    expect(request).toHaveBeenCalledTimes(1);
  });
});


// ---------------------------------------------------------------------------
// Issue #707: the install gate.
// ---------------------------------------------------------------------------
describe("SkillLanding — install gate (issue #707)", () => {
  const APPROVED = { versionId: "a1b2c3d4e5f6a7b8", by: "Maya Chen", at: "2026-09-28T12:00:00.000Z" };

  it("renders no gate card when the host reports no gate facts", () => {
    renderSkill();
    expect(screen.queryByRole("region", { name: "Install gate" })).toBeNull();
  });

  it("offers Latest / Approved only to the owner and sets the gate", async () => {
    const onSetInstallGate = vi.fn(async () => undefined);
    renderSkill({
      skillInstall: { gate: "latest", required: false, orgRequired: false, approved: APPROVED },
      onSetInstallGate,
    });
    const latest = screen.getByRole("button", { name: "Latest" });
    const approvedOnly = screen.getByRole("button", { name: "Approved only" });
    expect(latest.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(approvedOnly);
    await waitFor(() => expect(onSetInstallGate).toHaveBeenCalledWith("approved"));
    expect(screen.getByText("Approved version: a1b2c3d4 by Maya Chen on 2026-09-28")).toBeTruthy();
  });

  it("prefers the row's fresher gate over the map's", () => {
    renderSkill({
      skillInstall: { gate: "latest", required: false, orgRequired: false, approved: null },
      installGate: "approved",
      onSetInstallGate: vi.fn(),
    });
    expect(screen.getByRole("button", { name: "Approved only" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("is locked on Approved only when the organization requires it", () => {
    const onSetInstallGate = vi.fn();
    renderSkill({
      skillInstall: { gate: "latest", required: true, orgRequired: true, approved: null },
      onSetInstallGate,
    });
    const approvedOnly = screen.getByRole("button", { name: "Approved only" });
    expect(approvedOnly.getAttribute("aria-pressed")).toBe("true");
    expect((approvedOnly as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Latest" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(SKILL_GATE_LOCKED_COPY)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Latest" }));
    expect(onSetInstallGate).not.toHaveBeenCalled();
  });

  it("an owner's own Approved only is not the organization's lock — it stays switchable", async () => {
    // The host reports required: true whenever the gate is "approved" OR the
    // org requires it; with the gate itself at "approved" that is the owner's
    // choice, never "Your organization requires approved skills".
    const onSetInstallGate = vi.fn(async () => undefined);
    renderSkill({
      skillInstall: { gate: "approved", required: true, orgRequired: false, approved: APPROVED },
      onSetInstallGate,
    });
    expect(screen.queryByText(SKILL_GATE_LOCKED_COPY)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Latest" }));
    await waitFor(() => expect(onSetInstallGate).toHaveBeenCalledWith("latest"));
  });

  it("is locked when the organization requires approval even though the owner also chose Approved only", () => {
    // F20: the lock follows `orgRequired`, never an inference from `gate`.
    // With the owner's own gate at "approved" under an org requirement, the
    // old `required && gate === "latest"` read left the control switchable
    // and never said why it could not be loosened.
    const onSetInstallGate = vi.fn();
    renderSkill({
      skillInstall: { gate: "approved", required: true, orgRequired: true, approved: APPROVED },
      onSetInstallGate,
    });
    expect(screen.getByText(SKILL_GATE_LOCKED_COPY)).toBeTruthy();
    const latest = screen.getByRole("button", { name: "Latest" }) as HTMLButtonElement;
    expect(latest.disabled).toBe(true);
    fireEvent.click(latest);
    expect(onSetInstallGate).not.toHaveBeenCalled();
  });

  it("reads orgRequired off the map facts, inferring it only from a host that predates the field", () => {
    expect(parseSkillInstallFacts({ gate: "approved", required: true, orgRequired: true, approved: null })?.orgRequired).toBe(true);
    expect(parseSkillInstallFacts({ gate: "approved", required: true, orgRequired: false, approved: null })?.orgRequired).toBe(false);
    // Older host: only `required` with the gate at "latest" can be the org's.
    expect(parseSkillInstallFacts({ gate: "latest", required: true, approved: null })?.orgRequired).toBe(true);
    expect(parseSkillInstallFacts({ gate: "approved", required: true, approved: null })?.orgRequired).toBe(false);
  });

  it("says when nothing is approved yet", () => {
    renderSkill({ skillInstall: { gate: "approved", required: false, orgRequired: false, approved: null } });
    expect(screen.getByText("No approved version — request sign-off on SKILL.md")).toBeTruthy();
    // Not the owner: the state reads, no buttons.
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
    expect(screen.getByText("Installs: Approved only")).toBeTruthy();
  });
});
