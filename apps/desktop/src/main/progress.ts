// Terraform's events, folded into a few steps with plain names.
import type { ProgressStep } from "../shared/contract";
import type { PlannedChange, TerraformEvent } from "../shared/internal";

export const OTHER_LABEL = "Other settings";

/** "module.x.aws_instance.this[0]" to "aws_instance"; null for a data source. */
export function resourceType(address: string): string | null {
  const parts = address.replace(/\[[^\]]*\]/g, "").split(".");
  if (parts.length < 2 || parts.at(-3) === "data") return null;
  return parts.at(-2) ?? null;
}

export function duration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

export interface ResourceSteps {
  steps(): ProgressStep[];
  onEvent(event: TerraformEvent): void;
  finish(): void;
  fail(): void;
}

interface Group {
  label: string;
  /** Operations still to come, by address: a replacement is a delete and a create. */
  left: Map<string, number>;
  seconds: number;
  state: ProgressStep["state"];
}

export function createResourceSteps(labelOf: (type: string) => string, planned: PlannedChange[]): ResourceSteps {
  const groups = new Map<string, Group>();
  const add = (address: string, type: string, operations: number): Group => {
    const label = labelOf(type);
    let group = groups.get(label);
    if (!group) groups.set(label, (group = { label, left: new Map(), seconds: 0, state: "pending" }));
    if (!group.left.has(address)) {
      group.left.set(address, operations);
      if (group.state === "done") group.state = "active";
    }
    return group;
  };
  for (const { address, type, action } of planned) add(address, type, action === "replace" ? 2 : 1);

  return {
    steps: () => [...groups.values()].map(({ label, seconds, state }) => ({
      id: label.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      label,
      state,
      ...(seconds > 0 && state !== "pending" ? { note: duration(seconds) } : {}),
    })),
    onEvent({ kind, address, action, elapsedSeconds }) {
      const type = address && action !== "read" ? resourceType(address) : null;
      if (!address || !type) return;
      const group = add(address, type, 1);
      group.seconds = Math.max(group.seconds, elapsedSeconds ?? 0);
      if (kind === "start") group.state = "active";
      if (kind === "error") group.state = "failed";
      if (kind === "done") {
        group.left.set(address, Math.max(0, (group.left.get(address) ?? 1) - 1));
        if (group.state !== "failed" && [...group.left.values()].every((n) => n === 0)) group.state = "done";
      }
    },
    finish() {
      for (const group of groups.values()) group.state = "done";
    },
    fail() {
      for (const group of groups.values()) if (group.state === "active") group.state = "failed";
    },
  };
}
