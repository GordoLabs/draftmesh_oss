// @vitest-environment jsdom
//
// Phase 4 hand-off (p4-interfaces §6): the "Human decision" badge. Shown iff
// the marker is an OPEN question or sign-off request carrying `requires`.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Annotation } from "@draftmesh/contracts";
import {
  HUMAN_DECISION_TITLE,
  HumanDecisionBadge,
  humanDecisionLabel,
  RequiresSelect,
  requiresToSend,
} from "../src/ui/human-decision-badge";
import { parseAnnotation } from "../src/workspaces/doc-read-store";

afterEach(() => {
  cleanup();
});

function marker(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "question",
    id: "m-1",
    author: "Dana",
    status: "open",
    replies: [],
    payload: { prompt: "Ship?" },
    spliceByteOffset: 0,
    requires: "human",
    ...over,
  };
}

function badge(): HTMLElement | null {
  return document.querySelector("[data-dm-human-decision]");
}

describe("HumanDecisionBadge — visibility", () => {
  it("shows on an open question with requires", () => {
    render(<HumanDecisionBadge marker={marker()} />);
    expect(badge()?.textContent).toBe("Human decision");
    expect(badge()?.getAttribute("title")).toBe(HUMAN_DECISION_TITLE);
    expect(HUMAN_DECISION_TITLE).toBe("An agent cannot make this decision.");
  });

  it("shows on an open sign-off request with requires", () => {
    render(<HumanDecisionBadge marker={marker({ type: "approval_request", payload: {} })} />);
    expect(badge()?.textContent).toBe("Human decision");
  });

  it("is absent on any other marker type, even carrying requires", () => {
    for (const type of ["comment", "suggestion", "approval"] as const) {
      expect(humanDecisionLabel(marker({ type }))).toBeNull();
    }
    render(<HumanDecisionBadge marker={marker({ type: "comment", payload: { text: "x" } })} />);
    expect(badge()).toBeNull();
  });

  it("is absent on a resolved marker", () => {
    render(<HumanDecisionBadge marker={marker({ status: "resolved" })} />);
    expect(badge()).toBeNull();
  });

  it("is absent without requires", () => {
    const { requires: _r, ...plain } = marker();
    render(<HumanDecisionBadge marker={plain} />);
    expect(badge()).toBeNull();
  });
});

describe("HumanDecisionBadge — labels", () => {
  it("'Decision by <name>' for an addressee requirement", () => {
    render(
      <HumanDecisionBadge marker={marker({ requires: "addressee", assignedTo: { name: "Raj  Patel", principalId: "p-raj" } })} />
    );
    expect(badge()?.textContent).toBe("Decision by Raj Patel");
  });

  it("'Decision by the addressee' when there is no name", () => {
    expect(humanDecisionLabel(marker({ requires: "addressee" }))).toBe("Decision by the addressee");
    expect(humanDecisionLabel(marker({ requires: "addressee", assignedTo: { name: "  " } }))).toBe(
      "Decision by the addressee"
    );
  });

  it("an unrecognised stored value fails closed to 'Human decision'", () => {
    expect(humanDecisionLabel(marker({ requires: "typo" as never }))).toBe("Human decision");
  });
});

describe("requiresToSend — judged at send time", () => {
  const dana = { name: "Dana", principalId: "p-dana" };
  const raj = { name: "Raj", principalId: "p-raj" };
  const bot = { name: "release-bot", principalId: "01AGENTULID", principalKind: "agent" as const };

  it("anyone sends nothing; a person sends human", () => {
    expect(requiresToSend("", [dana])).toBeUndefined();
    expect(requiresToSend("human", [])).toBe("human");
    expect(requiresToSend("human", [dana])).toBe("human");
    expect(requiresToSend("human", [{ name: "Dana" }])).toBe("human");
  });
  it("only the addressee needs exactly one addressee", () => {
    expect(requiresToSend("addressee", [dana])).toBe("addressee");
    expect(requiresToSend("addressee", [])).toBeUndefined();
    expect(requiresToSend("addressee", [dana, raj])).toBeUndefined();
  });
  it("never sends a requirement the engine refuses for its addressee", () => {
    // checkRequirementShape: "A request that requires a person cannot be addressed to an agent."
    expect(requiresToSend("human", [bot])).toBeUndefined();
    expect(requiresToSend("human", [dana, bot])).toBeUndefined();
    expect(requiresToSend("human", [{ name: "door", principalId: "agent-door" }])).toBeUndefined();
    expect(requiresToSend("human", [{ name: "token", principalId: "apitoken-t1" }])).toBeUndefined();
    // "requires: addressee needs one person as the addressee (assignedTo with a principalId)."
    expect(requiresToSend("addressee", [bot])).toBeUndefined();
    expect(requiresToSend("addressee", [{ name: "Dana" }])).toBeUndefined();
    expect(requiresToSend("addressee", [{ name: "Dana", principalId: "  " }])).toBeUndefined();
  });
});

describe("RequiresSelect — offers only what the engine accepts", () => {
  const option = (name: string): HTMLOptionElement => screen.getByRole("option", { name }) as HTMLOptionElement;

  it("an agent addressee disables A person and Only the addressee, and shows a stale choice as the default", () => {
    render(
      <RequiresSelect
        value="human"
        onChange={() => {}}
        addressees={[{ name: "release-bot", principalId: "a-1", principalKind: "agent" }]}
      />
    );
    expect(option("A person").disabled).toBe(true);
    expect(option("Only the addressee").disabled).toBe(true);
    expect((screen.getByRole("combobox", { name: "Who decides" }) as HTMLSelectElement).value).toBe("");
  });

  it("one person with an id enables both", () => {
    render(<RequiresSelect value="addressee" onChange={() => {}} addressees={[{ name: "Dana", principalId: "p-dana" }]} />);
    expect(option("A person").disabled).toBe(false);
    expect(option("Only the addressee").disabled).toBe(false);
    expect((screen.getByRole("combobox", { name: "Who decides" }) as HTMLSelectElement).value).toBe("addressee");
  });
});

// The web's marker parser must carry the Phase 4 fields through, or the badge
// (and the agent bylines) could never show on a real read.
describe("parseAnnotation keeps requires and onBehalfOf", () => {
  const raw = {
    type: "question",
    id: "q-9",
    author: "release-bot",
    principalKind: "agent",
    status: "open",
    replies: [],
    payload: { prompt: "Ship?" },
    spliceByteOffset: 4,
  };

  it("keeps requires on a question, normalized fail-closed", () => {
    expect(parseAnnotation({ ...raw, requires: "addressee" })?.requires).toBe("addressee");
    expect(parseAnnotation({ ...raw, requires: "nonsense" })?.requires).toBe("human");
    expect(parseAnnotation(raw)?.requires).toBeUndefined();
  });

  it("drops requires on a type that takes none", () => {
    expect(parseAnnotation({ ...raw, type: "comment", payload: { text: "x" }, requires: "human" })?.requires).toBeUndefined();
  });

  it("keeps a valid onBehalfOf", () => {
    expect(parseAnnotation({ ...raw, onBehalfOf: { name: "Sasha", principalId: "u-sasha" } })?.onBehalfOf).toEqual({
      name: "Sasha",
      principalId: "u-sasha",
    });
    expect(parseAnnotation({ ...raw, onBehalfOf: { name: "" } })?.onBehalfOf).toBeUndefined();
  });
});
