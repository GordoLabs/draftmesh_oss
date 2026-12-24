import { copyFileSync, existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DeployError } from "../shared/internal";

/**
 * When Terraform cannot save the state it writes errored.tfstate in its working folder, and that copy
 * is then the only record of what exists. Moves it into state/; throws rather than go on without it.
 */
export function rescueState(folder: string): void {
  const templates = join(folder, "templates");
  if (!existsSync(templates)) return;
  for (const root of readdirSync(templates)) {
    const errored = join(templates, root, "errored.tfstate");
    if (!existsSync(errored)) continue;
    const state = join(folder, "state", "terraform.tfstate");
    try {
      if (existsSync(state)) copyFileSync(state, `${state}.before-${Date.now()}`);
      renameSync(errored, state);
    } catch (cause) {
      throw new DeployError({
        title: "The record of what this deployment created could not be saved.",
        hint: "Check that this computer's disk is not full, then try again. Nothing more is changed until it is saved.",
        detail: cause instanceof Error ? cause.message : String(cause),
      }, { cause });
    }
  }
}
