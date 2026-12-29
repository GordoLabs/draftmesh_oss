// The manager with everything real behind it. The two editions differ only in what Host holds: the
// Electron app (main.ts) and the server (../web/main.ts).
import { resolve4, resolveNs } from "node:dns/promises";
import { join } from "node:path";
import { createDnsProviders } from "../dns";
import { fetchCloudflareRanges } from "../dns/cloudflare-ranges";
import { detectDns } from "../dns/detect";
import { createSource } from "../engine/source";
import { DEPLOYER } from "../products";
import { createShelf } from "../engine/shelf";
import { createStore } from "../engine/store";
import { createTerraform } from "../engine/terraform";
import type { SecretBox } from "../shared/internal";
import { RELEASE_BRANCH, RELEASE_COMMIT, RELEASE_REPOSITORY } from "../shared/release";
import { createWorkosSetup } from "../signin/workos";
import { createSsh } from "../ssh/client";
import { createFinisher } from "../ssh/finisher";
import { createOnboarding } from "../ssh/onboarding";
import { createTargets, extraEnv, validateSettings } from "../targets";
import { createManager, type Manager, type ManagerDeps } from "./manager";

const LOOK_FOR_UPDATES_MS = 60 * 60_000;

export interface Host extends Pick<
  ManagerDeps,
  "edition" | "version" | "platform" | "awsProfiles" | "picker" | "openExternal" | "copyText" | "revealFolder" | "onChange" | "onRemoved"
> {
  /** The folder for deployments, tools and settings. */
  data: string;
  templatesDir: string;
  locksDir: string;
  box: SecretBox;
  /** For downloads and GitHub: Electron's honours the proxy settings of the computer. */
  fetchFn: typeof fetch;
  /** Where DraftMesh comes from until an admin says otherwise. The public repository when left out. */
  source?: { repository: string; branch: string };
}

export function buildManager(host: Host): Manager {
  const { data, templatesDir, locksDir, box, fetchFn, source, ...own } = host;
  const standard = { repository: RELEASE_REPOSITORY, branch: RELEASE_BRANCH };
  const now = (): Date => new Date();
  const isStandard = !source || (source.repository === standard.repository && source.branch === standard.branch);
  const manager = createManager({
    ...own,
    store: createStore({ root: join(data, "deployments"), templatesDir, locksDir, box }),
    source: createSource({
      path: join(data, "source.json"), box, fetchFn, now, standard,
      // The commit in the bundle is one of the public repository.
      defaults: isStandard ? { ...standard, commit: RELEASE_COMMIT } : { ...source, commit: "" },
    }),
    shelf: createShelf({ dir: join(data, "products"), box, fetchFn, now }),
    terraform: createTerraform({ toolsDir: join(data, "tools"), fetchFn }),
    targets: createTargets(),
    dns: createDnsProviders(),
    workos: createWorkosSetup(),
    detectDns: (domain) => detectDns(resolveNs, domain),
    onboarding: createOnboarding(),
    finisher: createFinisher({ ssh: createSsh() }),
    validateSettings,
    extraEnv,
    resolve4,
    cloudflareRanges: () => fetchCloudflareRanges(),
    canRemember: box.available,
    now,
  });
  const look = async (): Promise<void> => {
    // One after the other: each product is one or two requests to its GitHub.
    for (const { id } of await manager.products()) if (id !== DEPLOYER.id) await manager.checkSource(id).catch(() => undefined);
  };
  void look();
  setInterval(() => void look(), LOOK_FOR_UPDATES_MS).unref();
  return manager;
}
