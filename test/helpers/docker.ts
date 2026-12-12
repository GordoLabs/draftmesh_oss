// Is a container runtime reachable? Docker-backed suites gate on this so they
// skip cleanly, instead of failing, on a machine with Docker stopped:
//
//   const docker = await dockerAvailable();
//   describe.skipIf(!docker)("... (Docker)", () => { ... });

import { getContainerRuntimeClient } from "testcontainers";

const PROBE_TIMEOUT_MS = 3_000;

let probe: Promise<boolean> | undefined;

/** true iff a container runtime answers within 3 s (testcontainers getContainerRuntimeClient).
 *  Memoised per process. Never throws. */
export function dockerAvailable(): Promise<boolean> {
  probe ??= detect();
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
