// Phase 4 hand-off (p4-interfaces §6): the policy file's rule-level
// requirements for the open document — `GET /v1/workspaces/{ws}/policy?path=`
// → `forPath.requirements`. Read once per (ws, path). A server without the
// route (404), a failure, or a file with no rule for this path all read as
// "no requirements", silently: the line this feeds is a quiet hint, and the
// server enforces whether or not the web shows it.

import { useEffect, useRef, useState } from "react";
import type { DaemonRequest } from "../../connection/connection-store";
import { readPolicy } from "../../settings/policy-api";

export type PolicyRequirement = { ruleIndex: number; actions: string[]; agents?: string[] };

const NONE: readonly PolicyRequirement[] = [];

export function usePolicyRequirements(
  request: DaemonRequest,
  ws: string,
  path: string,
): readonly PolicyRequirement[] {
  const [loaded, setLoaded] = useState<{ ws: string; path: string; requirements: readonly PolicyRequirement[] } | null>(
    null,
  );
  // The request function may be a fresh identity every render; holding it in
  // a ref keeps the read keyed on (ws, path) alone.
  const requestRef = useRef(request);
  requestRef.current = request;

  useEffect(() => {
    let live = true;
    void readPolicy(requestRef.current, ws, path).then(
      (result) => {
        if (!live) return;
        const requirements = result.ok ? (result.value.forPath?.requirements ?? NONE) : NONE;
        setLoaded({ ws, path, requirements });
      },
      () => {
        if (live) setLoaded({ ws, path, requirements: NONE });
      },
    );
    return () => {
      live = false;
    };
  }, [ws, path]);

  // A result for another document never shows on this one.
  return loaded !== null && loaded.ws === ws && loaded.path === path ? loaded.requirements : NONE;
}

/**
 * One line per DISTINCT action set, in first-seen order: "Policy: approve and
 * answer here need a person." Two rules naming the same actions say it once.
 */
export function policyRequirementLines(requirements: readonly PolicyRequirement[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of requirements) {
    const actions = [...new Set(r.actions.map((a) => a.trim()).filter((a) => a !== ""))].sort();
    if (actions.length === 0) continue;
    const key = actions.join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`Policy: ${joinActions(actions.map((a) => a.replace(/_/g, " ")))} here need a person.`);
  }
  return lines;
}

function joinActions(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
