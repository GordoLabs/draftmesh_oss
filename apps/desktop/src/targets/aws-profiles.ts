import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** The profile names in the AWS config files under `home`. Reads section headers only, never values. */
export async function listAwsProfiles(home: string = homedir()): Promise<string[]> {
  const headers = async (file: string): Promise<string[]> => {
    const text = await readFile(join(home, ".aws", file), "utf8").catch(() => "");
    return Array.from(text.matchAll(/^[ \t]*\[[ \t]*([^\]\r\n]+?)[ \t]*\]/gm), (m) => m[1]!);
  };
  const names = new Set(await headers("credentials"));
  for (const header of await headers("config")) {
    // Every other section ([sso-session x], [services x]) is not a profile.
    const name = header === "default" ? header : /^profile\s+(.+)$/.exec(header)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => Number(b === "default") - Number(a === "default") || a.localeCompare(b));
}
