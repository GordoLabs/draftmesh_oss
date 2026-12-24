import type { DeployerApi } from "../shared/contract";

declare global {
  interface Window {
    /** Exposed by preload.ts. */
    readonly deployer: DeployerApi;
  }
}
