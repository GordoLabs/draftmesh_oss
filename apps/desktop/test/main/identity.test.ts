import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

// Electron isn't loaded here, so this reads the source. The names decide where people's servers and secrets are found.
it("looks for its data and its keychain entry under the name they were first saved with", () => {
  const main = read("src/main/main.ts");
  expect(main).toContain('const STORED_NAME = "DraftMesh Deployer";');
  expect(main).toContain("app.setName(STORED_NAME);");
  expect(main).toContain('app.setPath("userData", join(app.getPath("appData"), STORED_NAME));');
  expect(JSON.parse(read("package.json"))).toMatchObject({ productName: "DraftMesh Deployer" });
  expect(read("electron-builder.yml")).toMatch(/^appId: org\.draftmesh\.deployer$/m);
});
