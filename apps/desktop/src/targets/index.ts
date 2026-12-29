import { answerErrors, DRAFTMESH, infoOf, type Product } from "../products";
import type { FieldErrors, SettingsInput, TargetId } from "../shared/contract";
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
export function validateSettings(target: TargetId, input: SettingsInput, product: Product = DRAFTMESH): FieldErrors {
  const { signIn, networks: hasNetworks, customImage } = infoOf(product);
  const networks = hasNetworks ? networksError(input.allowedNetworks) : null;
  const { kind } = input.signIn;
  return {
    ...validateShared(input), ...validators[target].validate(input), ...answerErrors(product, input),
    ...(networks ? { allowedNetworks: networks } : {}),
    ...((kind === "builtin" ? signIn.builtin : kind === "oidc" ? signIn.oidc : signIn.workos) ? {} : { signIn: `Choose one of the ways to sign in that ${product.name} has.` }),
    ...(input.image.kind === "custom" && !customImage ? { image: `${product.name} is always built from its repository.` } : {}),
  };
}
