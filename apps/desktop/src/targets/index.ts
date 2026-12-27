import type { FieldErrors, ProductId, SettingsInput, TargetId } from "../shared/contract";
import type { TargetAdapter } from "../shared/internal";
import { awsTarget, type AwsClients } from "./aws";
import { digitalOceanTarget } from "./digitalocean";
import { gcpTarget } from "./gcp";
import { serverTarget } from "./server";
import { networksError, validateShared } from "./validate";

export { listAwsProfiles } from "./aws-profiles";
export { extraEnv } from "./validate";
export type { AwsClients } from "./aws";

export interface TargetDeps {
  fetchFn?: typeof fetch;
  awsClients?: AwsClients;
}

export function createTargets(deps: TargetDeps = {}): Record<TargetId, TargetAdapter> {
  const fetchFn = deps.fetchFn ?? fetch;
  return {
    digitalocean: digitalOceanTarget(fetchFn),
    aws: awsTarget(deps.awsClients),
    gcp: gcpTarget(fetchFn),
    server: serverTarget(),
  };
}

const validators = createTargets();

/** Everything wrong with the settings, by field; empty when they can be saved. */
export function validateSettings(target: TargetId, input: SettingsInput, product: ProductId = "draftmesh"): FieldErrors {
  const networks = product === "deployer" ? networksError(input.allowedNetworks) : null;
  return { ...validateShared(input), ...validators[target].validate(input), ...(networks ? { allowedNetworks: networks } : {}) };
}
