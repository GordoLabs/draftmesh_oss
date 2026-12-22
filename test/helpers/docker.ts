// Is a container runtime reachable? Docker-backed suites gate on this so they
// skip cleanly, instead of failing, on a machine with Docker stopped:
//
//   const docker = await dockerAvailable();
//   describe.skipIf(!docker)("... (Docker)", () => { ... });

import { getContainerRuntimeClient } from "testcontainers";

const PROBE_TIMEOUT_MS = 3_000;

let probe: Promise<boolean> | undefined;

/** true iff a container runtime answers within 3 s (testcontainers getContainerRuntimeClient).
 *  Memoised per process. Throws only under DM_TEST_REQUIRE_DOCKER=1 (CI's Docker suites), where a
 *  skipped suite would pass without testing anything. */
export function dockerAvailable(): Promise<boolean> {
  probe ??= detect().then((available) => {
    if (!available && process.env.DM_TEST_REQUIRE_DOCKER === "1") throw new Error("DM_TEST_REQUIRE_DOCKER=1, but no container runtime answered");
    return available;
  });
  return probe;
}

async function detect(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
  const client = (async (): Promise<boolean> => {
    try {
      await getContainerRuntimeClient();
      return true;
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([client, timeout]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
