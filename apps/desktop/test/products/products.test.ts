import { describe, expect, it } from "vitest";
import { CATALOG, DEPLOYER, DRAFTMESH, answerErrors, envFor, foldersOf, infoOf, missingAnswers, parseProduct, productOf, readManifest } from "../../src/products";
import { input, record, TRACKER, TRACKER_FILE } from "../main/fakes";

const changed = (over: object, install: object = {}) => ({ ...TRACKER_FILE, ...over, install: { ...TRACKER_FILE.install, ...install } });

describe("a settings file", () => {
  it("fills in what may be left out", () => {
    expect(TRACKER).toMatchObject({ data: "Your data", exampleDomain: "app.example.com", memoryGb: 4, env: {}, signIn: { builtin: true } });
    expect(readManifest(JSON.stringify(TRACKER_FILE))).toEqual(TRACKER);
  });

  it.each<[string, object, RegExp]>([
    ["another format", changed({ format: 2 }), /"format" must be 1/],
    ["a misspelled field", changed({ helth: "/x" }), /"helth" is not a field/],
    ["no health check", changed({ health: undefined }), /"health"/],
    ["an id that is a path", changed({ id: "../etc" }), /"id"/],
    ["the id of a built-in product", changed({ id: "draftmesh" }), /which is taken/],
    ["a name on two lines", changed({ name: "a\nb" }), /"name"/],
    ["no compose file", { ...changed({}), install: { service: "api" } }, /"install.compose" is missing/],
    ["a compose file outside the repository", changed({}, { compose: "deploy/../../x.yaml" }), /"install.compose"/],
    ["a command as the script", changed({}, { prepare: "x.sh; reboot" }), /"install.prepare"/],
    ["an option as the script", changed({}, { prepare: "-c" }), /"install.prepare"/],
    ["the service of the proxy", changed({}, { service: "caddy" }), /"install.service"/],
    ["a port as text", changed({}, { port: "8080" }), /"install.port"/],
    ["a setting of the installation", changed({}, { generate: ["COMPOSE_FILE"] }), /the Deployer sets it/],
    ["a setting that is set twice", changed({}, { generate: ["OWNER_EMAIL"] }), /OWNER_EMAIL in two places/],
    ["an unknown placeholder", changed({ env: { A: "{token}" } }), /\{token\}/],
    ["a quote in a setting", changed({ env: { A: "x' y" } }), /single quote/],
    ["no way to sign in", changed({ signIn: { builtin: false } }), /at least one way/],
    ["two questions with one id", changed({ questions: [TRACKER_FILE.questions[0], { ...TRACKER_FILE.questions[0], env: "B" }] }), /two questions/],
  ])("may not have %s", (_what, file, message) => {
    expect(() => readManifest(JSON.stringify(file))).toThrow(message);
  });

  it("must be JSON, and an object", () => {
    expect(() => readManifest("{")).toThrow("not valid JSON");
    expect(() => parseProduct([])).toThrow("must be an object");
  });
});

describe("the products", () => {
  it("keep the folders of the servers that already run", () => {
    for (const product of [DRAFTMESH, DEPLOYER]) expect(foldersOf(product)).toEqual({ install: "/opt/draftmesh", data: "/var/lib/draftmesh" });
    expect(foldersOf(TRACKER)).toEqual({ install: "/opt/deployer/tracker", data: "/var/lib/deployer/tracker" });
  });

  it("come from the record, but a built-in one never does", () => {
    expect(productOf({ product: "tracker", definition: TRACKER })).toBe(TRACKER);
    expect(productOf({ product: "draftmesh", definition: TRACKER })).toBe(DRAFTMESH);
    expect(() => productOf({ product: "tracker", definition: null })).toThrow("Unknown product");
  });

  it("tell the pages nothing about the installation", () => {
    expect(JSON.stringify(infoOf(TRACKER))).not.toMatch(/compose|generate|prepare/);
  });
});

describe("answers", () => {
  const good = { answers: { email: "a@example.com" }, secretAnswers: { password: "long enough $1" } };

  it("reach the server under the names in the file", () => {
    const settings = input({ ...good });
    expect(envFor(TRACKER, record({ settings }), undefined, good.secretAnswers)).toEqual({ OWNER_EMAIL: "a@example.com", OWNER_PASSWORD: "long enough $1" });
  });

  it("are checked", () => {
    expect(answerErrors(TRACKER, input(good))).toEqual({});
    expect(answerErrors(TRACKER, input({ answers: { email: "a" }, secretAnswers: { password: "short" } })))
      .toEqual({ "answer.email": expect.stringContaining("email address"), "answer.password": "Use at least 12 characters." });
    // They end up in single quotes.
    for (const password of ["it's a password", "a long password\nA=1", "a long password\\"]) {
      expect(answerErrors(TRACKER, input({ ...good, secretAnswers: { password } }))).toHaveProperty(["answer.password"]);
    }
  });

  it("that are secret may be saved already", () => {
    expect(answerErrors(TRACKER, input({ answers: good.answers }))).toEqual({});
    expect(missingAnswers(TRACKER, {})).toEqual(["password"]);
    expect(missingAnswers(TRACKER, good.secretAnswers)).toEqual([]);
  });
});

it("lists products that anyone can find", () => {
  const ids = CATALOG.map(({ id }) => id);
  expect(new Set([...ids, DRAFTMESH.id, DEPLOYER.id]).size).toBe(ids.length + 2);
  for (const { id, name, summary, repository, branch } of CATALOG) {
    expect(id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
    expect(repository).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
    expect([name, summary, branch].every((text) => text.length > 0)).toBe(true);
  }
});
