import { describe, expect, expectTypeOf, it } from "vitest";
import type { DocOp } from "@draftmesh/engine/docs/doc-store";
import {
  AGENT_ROLES,
  ACTION_REQUIRED_CAPABILITY,
  DOC_ACTIONS,
  FLOOR_ACTIONS,
  HUMAN_ROLES,
  ROLE_CAPABILITY,
  ROLE_DEFAULTS,
  isFloorAction,
  type Action,
  type AgentRole,
  type HumanRole,
  type Role,
} from "@draftmesh/engine/policy/types";
import type { MetaAgentRole, MetaHumanRole } from "@draftmesh/platform/meta/meta-store";
import { DOC_OP_ACTION, type OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import type { WorkspaceCreator, WorkspaceDirectory } from "../../../apps/daemon/src/types.js";

const ALL_ACTIONS: readonly Action[] = [...DOC_ACTIONS, ...FLOOR_ACTIONS];
const ALL_ROLES: readonly Role[] = [...HUMAN_ROLES, ...AGENT_ROLES];

/** Every DocOp, spelled out so a new op fails this list (and the Record type) until mapped. */
const ALL_DOC_OPS = [
  "read", "read_version", "history", "mentionables", "save", "rollback", "approval",
  "approval_answer", "marker_comment", "marker_suggest", "marker_decide", "memory_entry",
  "memory_decide", "delete", "restore",
] as const satisfies readonly DocOp[];

describe("role unions", () => {
  it("MetaStore role unions equal the engine ones", () => {
    expectTypeOf<MetaHumanRole>().toEqualTypeOf<HumanRole>();
    expectTypeOf<HumanRole>().toEqualTypeOf<MetaHumanRole>();
    expectTypeOf<MetaAgentRole>().toEqualTypeOf<AgentRole>();
    expectTypeOf<AgentRole>().toEqualTypeOf<MetaAgentRole>();
  });
});

describe("ROLE_DEFAULTS", () => {
  it("has a decision for every role x every action", () => {
    expect(Object.keys(ROLE_DEFAULTS).sort()).toEqual([...ALL_ROLES].sort());
    for (const role of ALL_ROLES) {
      expect(Object.keys(ROLE_DEFAULTS[role]).sort()).toEqual([...ALL_ACTIONS].sort());
      for (const action of ALL_ACTIONS) expect(["allow", "deny"]).toContain(ROLE_DEFAULTS[role][action]);
    }
  });

  it("every agent role denies every floor action; only owner holds the floor", () => {
    for (const role of AGENT_ROLES) {
      for (const action of FLOOR_ACTIONS) expect(ROLE_DEFAULTS[role][action]).toBe("deny");
    }
    for (const action of FLOOR_ACTIONS) {
      expect(ROLE_DEFAULTS.owner[action]).toBe("allow");
      expect(ROLE_DEFAULTS.editor[action]).toBe("deny");
      expect(ROLE_DEFAULTS.commenter[action]).toBe("deny");
    }
  });

  it("isFloorAction partitions the action set", () => {
    for (const action of FLOOR_ACTIONS) expect(isFloorAction(action)).toBe(true);
    for (const action of DOC_ACTIONS) expect(isFloorAction(action)).toBe(false);
  });

  it("capability tables cover every role and action", () => {
    for (const role of ALL_ROLES) expect(ROLE_CAPABILITY[role]).toBeTypeOf("string");
    for (const action of ALL_ACTIONS) expect(ACTION_REQUIRED_CAPABILITY[action]).toBeTypeOf("string");
  });
});

describe("DOC_OP_ACTION", () => {
  it("covers the 15 DocOp values with a DocAction or refuse", () => {
    expectTypeOf<keyof typeof DOC_OP_ACTION>().toEqualTypeOf<DocOp>();
    expectTypeOf<(typeof ALL_DOC_OPS)[number]>().toEqualTypeOf<DocOp>();
    expect(Object.keys(DOC_OP_ACTION).sort()).toEqual([...ALL_DOC_OPS].sort());
    expect(ALL_DOC_OPS).toHaveLength(15);
    for (const op of ALL_DOC_OPS) {
      const action = DOC_OP_ACTION[op];
      expect(action === "refuse" || (DOC_ACTIONS as readonly string[]).includes(action)).toBe(true);
    }
    expect(DOC_OP_ACTION.memory_entry).toBe("refuse");
    expect(DOC_OP_ACTION.memory_decide).toBe("refuse");
  });
});

describe("OssDocAccess vs the daemon seams", () => {
  it("createWorkspace and directory are assignable to the daemon's seam types", () => {
    expectTypeOf<OssDocAccess["createWorkspace"]>().toMatchTypeOf<WorkspaceCreator>();
    expectTypeOf<OssDocAccess["directory"]>().toMatchTypeOf<WorkspaceDirectory>();
    // Value-level form of the same check: compiles only when assignable.
    const assign = (a: OssDocAccess): [WorkspaceCreator, WorkspaceDirectory] => [a.createWorkspace, a.directory];
    expect(assign).toBeTypeOf("function");
  });
});
