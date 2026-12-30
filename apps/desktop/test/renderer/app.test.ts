// @vitest-environment jsdom
import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { DeployerApi, DeploymentView, DnsHost, SettingsInput } from "../../src/shared/contract";
import { App } from "../../src/renderer/app";
import { Gate } from "../../src/renderer/screens/people";
import { createFakeApi, createFakeServer, FAKE_FINGERPRINT, fakeView, PREVIEWS, TRACKER, type FakeApi, type FakeOptions } from "../../src/renderer/fake-api";

// Many test files run at once, and the default second is short then.
configure({ asyncUtilTimeout: 5000 });
afterEach(cleanup);
// jsdom has none. Chromium's returns a promise, which broke an effect that returned it.
Element.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as Element["scrollIntoView"];

// The DigitalOcean permission "ssh_key" is a literal name on their page, and passes.
const BANNED = /terminal|command line|npm |sudo|\bssh\b|terraform (init|apply)/i;

/** Everything a person can read or hear on the screen, placeholders and labels included. */
function wording(): string {
  const attributes = [...document.querySelectorAll("[aria-label],[placeholder],[title]")].flatMap((e) =>
    ["aria-label", "placeholder", "title"].map((a) => e.getAttribute(a) ?? ""));
  return [document.body.textContent ?? "", ...attributes].join("\n");
}

const TENANT = "11111111-2222-3333-4444-555555555555";
const user = userEvent.setup({ delay: null });
const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
/** Waits for the button as a person does: some are disabled while the account's choices load, and a click then does nothing. */
const press = async (name: string | RegExp) => {
  await screen.findByRole("button", { name });
  await waitFor(() => expect((button(name) as HTMLButtonElement).disabled).toBe(false));
  await user.click(button(name));
};
const called = (api: FakeApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);

function open(options: FakeOptions = {}) {
  const api = createFakeApi({ tick: 5, ...options });
  render(createElement(App, { api }));
  return api;
}

/** Opens the app on one deployment. */
async function openView(view: DeploymentView, options: FakeOptions = {}) {
  const api = open({ deployments: [view], ...options });
  await press(/^Open /);
  return api;
}

const preview = (name: string) => PREVIEWS[name]!()[0]!;

describe("setting up on DigitalOcean", () => {
  it("goes from the welcome screen to a ready server", async () => {
    const api = open();
    await heading(/server of your own/);
    await press("Get started");
    await heading("What do you want to set up?");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "DraftMesh" }).checked).toBe(true);
    await press("Continue");
    await heading("Where should DraftMesh run?");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "DigitalOcean" }).checked).toBe(true);
    await press("Continue");

    const connect = await heading("Connect your DigitalOcean account");
    expect(document.activeElement).toBe(connect);
    await press(/Open the API tokens page/);
    expect(called(api, "openLink")).toEqual([["do-token"]]);
    const token = ["dop", "example", "value"].join("-");
    await user.type(screen.getByLabelText("API token"), token);
    await press("Connect");

    await heading("Choose the web address");
    expect(called(api, "connect")).toEqual([["d1", { target: "digitalocean", token }, false]]);
    await user.type(screen.getByLabelText("Domain"), "https://Docs.Example.com/");
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: "Create the address record for me" })).checked).toBe(true);
    await press("Continue");

    await heading("Choose the server");
    expect((await screen.findByRole<HTMLInputElement>("radio", { name: "4 GB memory" })).checked).toBe(true);
    expect(screen.queryByRole("radio", { name: "2 GB memory" })).toBeNull();
    await press("Continue");

    await heading("Choose how people sign in");
    await press("Continue");

    await heading("Review your choices");
    expect(called(api, "saveSettings").at(-1)?.[1]).toMatchObject({
      domain: "docs.example.com", dnsZone: "example.com", region: "nyc3", size: "s-2vcpu-4gb", diskGb: 20, signIn: { kind: "builtin" },
    });
    await press("Check the plan");

    await screen.findByText("Will be created");
    const price = screen.getByRole("heading", { name: "About $24 a month for the server" }).closest("section")!;
    expect(price.textContent).toContain("the data disk, taxes and extra traffic are not included");
    expect(called(api, "apply")).toEqual([]);
    await press("Deploy");

    await heading("Deploying");
    await heading("Finish setting up");
    await heading("Your server is ready");
    await press("Create your owner account");
    expect(called(api, "openSetupLink")).toHaveLength(1);
  });

  it("removes the old draft when another place is chosen", async () => {
    const api = await openView(fakeView());
    await heading("Connect your DigitalOcean account");
    await press("Where (done)");
    await user.click(await screen.findByRole("radio", { name: "Google Cloud" }));
    await press("Continue");
    await heading("Connect your Google Cloud project");
    expect(called(api, "forget")).toEqual([["d1"]]);
    expect((await api.list()).map((v) => v.target)).toEqual(["gcp"]);
  });
});

describe("connecting", () => {
  it("shows a rejected token and keeps the field", async () => {
    await openView(fakeView());
    await user.type(await screen.findByLabelText("API token"), "bad");
    await press("Connect");
    expect((await screen.findByRole("alert")).textContent).toContain("DigitalOcean did not accept this token.");
    expect(screen.getByLabelText<HTMLInputElement>("API token").value).toBe("bad");
  });

  it("clears secrets once connected", async () => {
    // Asked for from the review, so the connect step can be opened again afterwards.
    await openView({ ...preview("draft"), credentials: "missing" });
    await user.type(await screen.findByLabelText("API token"), "example-value");
    expect(screen.getByLabelText<HTMLInputElement>("API token").type).toBe("password");
    await press("Show API token");
    expect(screen.getByLabelText<HTMLInputElement>("API token").type).toBe("text");
    await press("Connect");
    await heading("Choose the web address");
    await press("Connect (done)");
    await press("Connect with different details");
    expect((await screen.findByLabelText<HTMLInputElement>("API token")).value).toBe("");
    expect(document.body.innerHTML).not.toContain("example-value");
  });

  it("loads the choices again for another account", async () => {
    const api = await openView(preview("address"));
    await heading("Choose the web address");
    await screen.findByText(/^example\.com\./);
    const before = called(api, "options").length;
    await press("Connect (done)");
    await press("Connect with different details");
    await user.type(await screen.findByLabelText("API token"), "example");
    await press("Connect");
    await heading("Choose the web address");
    await waitFor(() => expect(called(api, "options")).toHaveLength(before + 1));
  });

  const OFFER = { from: "d2", account: "Example team", usedBy: ["wiki.example.com", "issues.example.com"] };

  it("uses a saved account with one press", async () => {
    const api = await openView(fakeView(), { savedKeys: { offers: [OFFER], sharedWith: [] } });
    const saved = await screen.findByRole<HTMLInputElement>("radio", { name: "Use your saved DigitalOcean account" });
    expect(saved.checked).toBe(true);
    expect(screen.getByText("Example team. Used by wiki.example.com and issues.example.com")).toBeTruthy();
    expect(screen.queryByLabelText("API token")).toBeNull();
    await press("Connect");
    await heading("Choose the web address");
    expect(called(api, "connectSaved")).toEqual([["d1", "d2"]]);
    expect(called(api, "connect")).toEqual([]);
  });

  it("takes a different key beside a saved one, and tells several apart", async () => {
    const api = await openView(fakeView(), { savedKeys: { offers: [OFFER, { ...OFFER, from: "d3", usedBy: ["docs.example.org"] }], sharedWith: [] } });
    await screen.findByRole("radio", { name: "Use the key of docs.example.org" });
    await user.click(screen.getByRole("radio", { name: "Use a different key" }));
    await user.type(screen.getByLabelText("API token"), "example");
    await press("Connect");
    await heading("Choose the web address");
    expect(called(api, "connect")).toEqual([["d1", { target: "digitalocean", token: "example" }, false]]);
  });

  it.each([true, false])("replaces a shared key everywhere unless told not to (%s)", async (everywhere) => {
    const api = await openView(fakeView({ credentials: "remembered", accountLabel: "Example team" }), { savedKeys: { offers: [OFFER], sharedWith: ["blog.example.com"] } });
    await heading("Choose the web address");
    await press("Back");
    await press("Connect with different details");
    await user.type(await screen.findByLabelText("API token"), "example");
    const box = screen.getByRole<HTMLInputElement>("checkbox", { name: "Also replace the key of blog.example.com" });
    expect(box.checked).toBe(true);
    if (!everywhere) await user.click(box);
    await press("Connect");
    await heading("Choose the web address");
    expect(called(api, "connect")).toEqual([["d1", { target: "digitalocean", token: "example" }, false, everywhere]]);
  });

  it("explains why details can't be remembered", async () => {
    await openView(fakeView(), { canRemember: false });
    const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Remember on this computer" });
    expect(box.disabled).toBe(true);
    expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toContain("no protected place");
  });

  it("offers AWS profiles only when there are some", async () => {
    await openView(fakeView({ target: "aws" }));
    await screen.findByLabelText("Access key ID");
    expect(screen.queryByRole("tab")).toBeNull();
    cleanup();
    const api = await openView(fakeView({ target: "aws" }), { awsProfiles: ["work"] });
    await user.click(await screen.findByRole("tab", { name: "Profile on this computer" }));
    await press("Connect");
    await heading("Choose the web address");
    expect(called(api, "connect")[0]?.[1]).toEqual({ target: "aws", kind: "profile", profile: "work" });
  });

  it("asks the user to confirm a server's fingerprint, then connects with it", async () => {
    const api = await openView(fakeView({ target: "server" }));
    await press("Connect");
    const address = await screen.findByLabelText("Server address");
    expect(address.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(address.getAttribute("aria-describedby")!.split(" ").at(-1)!)?.textContent).toBe("Enter the server's address.");
    expect(document.activeElement).toBe(address);
    expect(called(api, "connect")).toEqual([]);

    await user.type(address, "203.0.113.10");
    await user.type(screen.getByLabelText("Password", { selector: "input:not([type=radio])" }), "example");
    await press("Connect");
    await heading("Is this your server?");
    expect(screen.getByText(FAKE_FINGERPRINT)).toBeTruthy();
    expect(wording()).not.toMatch(BANNED);

    await press("No, go back");
    await heading("Connect to your server");
    expect(screen.getByLabelText<HTMLInputElement>("Password", { selector: "input:not([type=radio])" }).value).toBe("example");
    await press("Connect");
    await press("Yes, this is my server");
    await heading("Choose the web address");
    expect((called(api, "connect").at(-1)?.[1] as { acceptedFingerprint?: string }).acceptedFingerprint).toBe(FAKE_FINGERPRINT);
    // A first contact is not a warning.
    expect(screen.queryByText("The server's identity has changed")).toBeNull();
    // The server step does not apply here.
    await user.type(screen.getByLabelText("Domain"), "docs.example.com");
    await press("Continue");
    await heading("Choose how people sign in");
  });

  it("warns when a known server's identity has changed, and goes back by default", async () => {
    const before = "SHA256:" + "k".repeat(43);
    const api = await openView(fakeView({ target: "server" }), { previousFingerprint: before });
    await user.type(await screen.findByLabelText("Server address"), "203.0.113.10");
    const password = () => screen.getByLabelText<HTMLInputElement>("Password", { selector: "input:not([type=radio])" });
    await user.type(password(), "example");
    await press("Connect");
    await heading("The server's identity has changed");
    expect(screen.getByText(before)).toBeTruthy();
    expect(screen.getByText(FAKE_FINGERPRINT)).toBeTruthy();
    expect(wording()).toMatch(/reinstalled/);
    expect(wording()).toMatch(/someone is between you and the server/);
    expect(wording()).not.toMatch(/first time/i);
    expect(wording()).not.toMatch(BANNED);
    // What Enter does.
    expect(button("Go back").getAttribute("type")).toBe("submit");
    await press("Go back");
    await heading("Connect to your server");
    expect(called(api, "connect")).toHaveLength(1);
    await press("Connect");
    await press("Trust the new identity and connect");
    await heading("Choose the web address");
    expect((called(api, "connect").at(-1)?.[1] as { acceptedFingerprint?: string }).acceptedFingerprint).toBe(FAKE_FINGERPRINT);
  });
});

/** A running deployment whose address record the app created. */
const automatic = (change: Partial<DeploymentView> = {}): DeploymentView => ({
  ...preview("ready"), upgradeAvailable: false, settings: { ...preview("ready").settings, dnsZone: "example.com" }, ...change,
});
const saved = (api: FakeApi) => called(api, "saveSettings").at(-1)?.[1] as SettingsInput;

describe("settings", () => {
  it("lets the automatic address record be turned off when the account does not offer its domain", async () => {
    const draft = { ...preview("draft"), settings: { ...preview("draft").settings, dnsZone: "example.com" } };
    for (const zones of [[], [{ value: "example.org", label: "example.org" }]]) {
      const api = await openView(draft, { zones });
      await press("Edit address");
      const box = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Keep creating the address record for me" });
      expect(box.checked).toBe(true);
      expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toContain("does not offer the domain");
      expect(screen.queryByRole("radio", { name: "I add it myself" })).toBeNull();
      await user.click(box);
      expect(screen.getByRole<HTMLInputElement>("radio", { name: "I add it myself" }).checked).toBe(true);
      expect(document.activeElement).toBe(box);
      await press("Save");
      await heading("Review your choices");
      expect(saved(api).dnsZone).toBe("");
      cleanup();
    }
  });

  it("connects before the address when the app manages its record, so the record is not dropped", async () => {
    const api = await openView(automatic({ credentials: "missing" }));
    await press("Change settings");
    await press("Edit address");
    await user.type(await screen.findByLabelText("API token"), "example");
    await press("Connect");
    await heading("Choose the web address");
    const field = screen.getByLabelText("Domain");
    await user.clear(field);
    await user.type(field, "wiki.example.com");
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: "Create the address record for me" })).checked).toBe(true);
    await press("Save");
    await heading("Change settings");
    expect(saved(api)).toMatchObject({ domain: "wiki.example.com", dnsZone: "example.com" });
  });

  it("does not bring the old address back when the page moves the focus while the field is emptied", async () => {
    await openView(automatic({ credentials: "missing" }));
    await press("Change settings");
    await press("Edit address");
    await user.type(await screen.findByLabelText("API token"), "example");
    // As soon as the field is there, before the page has put the focus on its heading.
    const emptied = new Promise<HTMLInputElement>((resolve) => {
      const observer = new MutationObserver(() => {
        const field = screen.queryByLabelText<HTMLInputElement>("Domain");
        if (!field) return;
        observer.disconnect();
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "");
        field.dispatchEvent(new Event("input", { bubbles: true }));
        resolve(field);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    await press("Connect");
    const field = await emptied;
    await waitFor(() => expect(document.activeElement).not.toBe(field));
    expect(field.value).toBe("");
  });

  it("keeps the automatic record, and says so, when the address is edited without the account", async () => {
    const api = await openView(automatic({ credentials: "missing" }));
    await press("Change settings");
    await press("Edit address");
    await heading("Connect your DigitalOcean account");
    await press("Cancel");
    await heading("Choose the web address");
    const field = screen.getByLabelText("Domain");
    await user.clear(field);
    await user.type(field, "wiki.example.com");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Keep creating the address record for me" }).checked).toBe(true);
    expect(wording()).toContain("This stays as you saved it");
    await press("Save");
    await heading("Change settings");
    expect(saved(api)).toMatchObject({ domain: "wiki.example.com", dnsZone: "example.com" });
  });

  it("marks an empty or impossible disk size without sending it", async () => {
    const api = await openView(preview("server"));
    for (const text of ["", "5", "20.5", "2000"]) {
      const disk = await screen.findByLabelText<HTMLInputElement>("Disk for documents");
      await user.clear(disk);
      if (text) await user.type(disk, text);
      await press("Continue");
      expect(await screen.findByText("Enter a whole number of GB from 10 to 1000.")).toBeTruthy();
      expect(disk.getAttribute("aria-invalid")).toBe("true");
      await waitFor(() => expect(document.activeElement).toBe(disk));
    }
    // The size travels with the other steps' edits.
    await press("Address (done)");
    await heading("Choose the web address");
    await waitFor(() => expect((button("Continue") as HTMLButtonElement).disabled).toBe(false));
    await press("Continue");
    await heading("Choose the server");
    expect(called(api, "saveSettings")).toEqual([]);
  });

  /** On single sign-on, with a saved secret. */
  const withSecret = (): DeploymentView => ({
    ...preview("draft"), hasClientSecret: true,
    settings: { ...preview("draft").settings, signIn: { kind: "oidc", issuer: "https://id.example.com", clientId: "draftmesh", name: "Team" } },
  });

  it("drops the saved client secret when the provider or client changes", async () => {
    for (const label of ["Issuer", "Client ID"]) {
      const api = await openView(withSecret());
      await press("Edit sign-in");
      expect(wording()).toContain("Leave this empty to keep it.");
      await user.type(await screen.findByLabelText(label), "2");
      expect(wording()).toContain("the saved secret is removed when you save");
      expect(screen.queryByRole("checkbox", { name: "Remove the saved secret" })).toBeNull();
      await press("Save");
      await heading("Review your choices");
      expect(saved(api).clientSecret).toBe("");
      expect((await api.list())[0]!.hasClientSecret).toBe(false);
      cleanup();
    }
  });

  it("drops the old client secret even when the sign-in edit is saved from another step", async () => {
    const api = await openView({ ...withSecret(), credentials: "missing" });
    await user.type(await screen.findByLabelText("API token"), "example");
    await press("Connect");
    await press("Continue");
    await heading("Choose the server");
    await screen.findByLabelText("Region");
    await press("Continue");
    await user.type(await screen.findByLabelText("Client ID"), "2");
    await press("Server (done)");
    await screen.findByLabelText("Region");
    await press("Continue");
    await heading("Choose how people sign in");
    expect(saved(api)).toMatchObject({ clientSecret: "", signIn: { clientId: "draftmesh2" } });
  });

  it("removes the saved client secret when asked, and keeps it otherwise", async () => {
    const api = await openView(withSecret());
    await press("Edit sign-in");
    const box = () => screen.findByRole<HTMLInputElement>("checkbox", { name: "Remove the saved secret" });
    await user.click(await box());
    await user.click(await box());
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).clientSecret).toBeUndefined();
    await press("Edit sign-in");
    await user.click(await box());
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).clientSecret).toBe("");
  });

  it("waits for the account's domains before going on, and says when they can't be loaded", async () => {
    const api = createFakeApi({ tick: 5, deployments: [preview("address")] });
    let answer = (_ok: boolean) => {};
    const options = api.options;
    api.options = (...args) => new Promise((resolve, reject) => { answer = (ok) => (ok ? resolve(options(...args)) : reject(new Error("offline"))); });
    render(createElement(App, { api }));
    await press(/^Open /);
    await screen.findByText("Looking for domains in your account…");
    expect((button("Continue") as HTMLButtonElement).disabled).toBe(true);
    answer(false);
    expect((await screen.findByRole("alert")).textContent).toContain("could not be loaded");
    expect((button("Continue") as HTMLButtonElement).disabled).toBe(false);
    await press("Try again");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    answer(true);
    await user.type(screen.getByLabelText("Domain"), "docs.example.com");
    expect(await screen.findByRole("checkbox", { name: "Create the address record for me" })).toBeTruthy();
  });

  it("ties a field error to its field and moves there", async () => {
    await openView(preview("address"));
    await heading("Choose the web address");
    await user.type(screen.getByLabelText("Domain"), "nonsense");
    await press("Continue");
    const field = await screen.findByLabelText("Domain");
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(field.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)?.textContent)).toContain(
      "Enter a domain name, such as docs.example.com.",
    );
    expect(document.activeElement).toBe(field);
  });

  it("collects single sign-on details and shows the redirect address", async () => {
    const api = await openView(preview("draft"));
    await press("Edit sign-in");
    await user.click(await screen.findByRole("radio", { name: "Single sign-on" }));
    await press("Save");
    expect(await screen.findByText("Choose your provider.")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Provider"), "Another provider");
    expect(screen.getByText("https://docs.example.com/auth/callback")).toBeTruthy();
    await press("Copy redirect address");
    expect(called(api, "copyText")).toEqual([["https://docs.example.com/auth/callback"]]);
    await user.type(screen.getByLabelText("Issuer"), "https://id.example.com");
    await press("Save");
    expect(await screen.findByText("Enter the client ID.")).toBeTruthy();
    await user.type(screen.getByLabelText("Client ID"), "draftmesh");
    await user.type(screen.getByLabelText("Client secret"), "example");
    await press("Save");
    await heading("Review your choices");
    expect(called(api, "saveSettings").at(-1)?.[1]).toMatchObject({
      clientSecret: "example", signIn: { kind: "oidc", issuer: "https://id.example.com", clientId: "draftmesh", name: "Single sign-on" },
    });

    // An empty secret keeps the saved one.
    await press("Edit sign-in");
    expect((await screen.findByLabelText<HTMLInputElement>("Client secret")).value).toBe("");
    await press("Save");
    await heading("Review your choices");
    expect((called(api, "saveSettings").at(-1)?.[1] as { clientSecret?: string }).clientSecret).toBeUndefined();
  });

  it.each([
    ["Microsoft Entra ID", "Directory (tenant) ID", TENANT, `https://login.microsoftonline.com/${TENANT}/v2.0`, "Microsoft"],
    ["Okta", "Okta address", "https://example-admin.okta.com/admin/dashboard", "https://example.okta.com", "Okta"],
    ["Google Workspace", null, "", "https://accounts.google.com", "Google"],
    ["Keycloak", "Realm address", "https://id.example.com/realms/team", "https://id.example.com/realms/team", "Keycloak"],
  ])("guides through %s, and recognizes it again", async (provider, label, typed, issuer, name) => {
    const api = await openView(preview("draft"));
    await press("Edit sign-in");
    await user.click(await screen.findByRole("radio", { name: "Single sign-on" }));
    await user.selectOptions(screen.getByLabelText("Provider"), provider);
    expect(screen.queryByLabelText("Issuer")).toBeNull();
    await user.type(screen.getByLabelText("Client ID"), "draftmesh");
    if (provider !== "Keycloak") {
      // A web application there always has a secret, so an empty field is a mistake.
      await press("Save");
      expect(await screen.findByText("Enter the client secret.")).toBeTruthy();
    }
    if (label) await user.type(screen.getByLabelText(label), typed);
    await user.type(screen.getByLabelText("Client secret"), "example");
    expect(screen.queryByText("Enter the client secret.")).toBeNull();
    if (provider === "Microsoft Entra ID") {
      await press("Copy manifest entry");
      const [entry] = called(api, "copyText").at(-1) as [string];
      expect(JSON.parse(`{${entry}}`).optionalClaims.idToken).toEqual([{ name: "email" }, { name: "xms_edov" }]);
    }
    await press("Save");
    await heading("Review your choices");
    expect(saved(api)).toMatchObject({ clientSecret: "example", signIn: { kind: "oidc", issuer, clientId: "draftmesh", name } });

    await press("Edit sign-in");
    const chosen = await screen.findByLabelText<HTMLSelectElement>("Provider");
    expect(chosen.selectedOptions[0]!.textContent).toBe(provider);
    // The saved secret is enough.
    await press("Save");
    await heading("Review your choices");
  });

  it("collects WorkOS details, and never passes on a secret typed for another provider", async () => {
    const api = await openView(preview("draft"));
    await press("Edit sign-in");
    await user.click(await screen.findByRole("radio", { name: "Single sign-on" }));
    await user.selectOptions(screen.getByLabelText("Provider"), "Okta");
    await user.type(screen.getByLabelText("Client secret"), "example");
    await user.selectOptions(screen.getByLabelText("Provider"), "Keycloak");
    expect(screen.getByLabelText<HTMLInputElement>("Client secret").value).toBe("");
    await user.type(screen.getByLabelText("Client secret"), "example");
    await user.click(screen.getByRole("radio", { name: "WorkOS" }));
    expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("");
    expect(wording()).toContain("the app uses the key to add the addresses of docs.example.com to WorkOS");
    expect(screen.queryByLabelText("New people can")).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Read the WorkOS setup guide/ }));
    expect(called(api, "openLink")).toEqual([["workos-guide"]]);
    expect(wording()).toContain("WorkOS shows a production key only once.");
    await user.type(screen.getByLabelText("Client ID"), "client_example");
    await user.type(screen.getByLabelText("API key"), "sk_example");
    await user.type(screen.getByLabelText("Organization ID (optional)"), "org_example");
    await user.selectOptions(screen.getByLabelText("New people can"), "editor");
    await user.type(screen.getByLabelText("AuthKit domain (optional)"), "https://example.authkit.app/");
    await press("Save");
    await heading("Review your choices");
    expect(saved(api)).toMatchObject({
      clientSecret: "sk_example",
      signIn: { kind: "workos", clientId: "client_example", organizationId: "org_example", joinRole: "editor", authkitDomain: "example.authkit.app", name: "WorkOS" },
    });
    expect(wording()).toContain("WorkOS");
  });

  it("shows what it adds to WorkOS, and what the user has to check there", async () => {
    await openView(preview("review-workos"));
    expect(screen.getByText("https://docs.example.com/auth/callback")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy redirect address" })).toBeNull();
    expect(screen.getByText("Check WorkOS before you deploy")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Copy resource indicator/ })).toBeTruthy();
  });

  it("keeps the plan while a choice is only looked at, and asks for a new one after a change", async () => {
    const api = await openView(preview("review"));
    await press("Edit address");
    await heading("Choose the web address");
    await press("Cancel");
    await heading("Check the plan");
    await press("Edit address");
    await press("Save");
    await heading("Review your choices");
    // Dropping the plan would also drop a running server's unsaved-to-the-cloud changes.
    expect(called(api, "discardPlan")).toEqual([]);
  });

  it("leaves a running server alone when its changes are cancelled", async () => {
    const api = await openView(preview("ready"));
    await press("Update");
    await screen.findByText("Will be changed");
    expect(screen.getByText("The site will be down for a few minutes")).toBeTruthy();
    await press("Cancel the changes");
    await heading("Your server is ready");
    expect(called(api, "discardPlan")).toHaveLength(1);
  });

  it("asks for a client secret that is gone, then comes back", async () => {
    const api = createFakeApi({ tick: 5, deployments: [{
      ...preview("ready"), settings: { ...preview("ready").settings, signIn: { kind: "oidc", issuer: "https://id.example.com", clientId: "draftmesh", name: "Team" } },
    }] });
    api.setSsh = async () => ({ ok: false, error: { title: "The client secret is gone.", hint: "Enter it again." }, fields: { clientSecret: "Enter the client secret again." } });
    render(createElement(App, { api }));
    await press(/^Open /);
    await press("Turn off remote access");
    await heading("Choose how people sign in");
    expect(screen.getByRole("alert").textContent).toContain("The client secret is gone.");
    const field = screen.getByLabelText("Client secret");
    expect(document.activeElement).toBe(field);
    await user.type(field, "example");
    await press("Save");
    await heading("Your server is ready");
  });

  it("keeps the region, name and disk of a running server fixed, and says why", async () => {
    await openView({ ...preview("ready"), upgradeAvailable: false });
    expect(wording()).not.toContain("size, disk");
    await press("Change settings");
    await heading("Change settings");
    expect(screen.queryByRole("button", { name: "Edit where" })).toBeNull();
    await press("Edit server");
    expect((await screen.findByLabelText<HTMLSelectElement>("Region")).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Name in your account").disabled).toBe(true);
    const disk = screen.getByLabelText<HTMLInputElement>("Disk for documents");
    expect(disk.disabled).toBe(true);
    expect(document.getElementById(disk.getAttribute("aria-describedby")!)?.textContent).toContain("can't be changed any more");
  });
});

describe("after the deployment", () => {
  it("shows what a wrong address record points at, and the record to use", async () => {
    const api = await openView(preview("wrong-dns"));
    await heading("Finish setting up");
    const card = screen.getByRole("heading", { name: /points somewhere else/ }).closest("section")!;
    expect(card.textContent).toContain("198.51.100.4");
    await user.click(within(card).getByRole("button", { name: "Copy value" }));
    await user.click(within(card).getByRole("button", { name: "Copy name" }));
    expect(called(api, "copyText")).toEqual([["203.0.113.10"], ["docs.example.com"]]);
    expect((button("Create your owner account") as HTMLButtonElement).disabled).toBe(true);
  });

  it("deletes only after the exact domain is typed", async () => {
    const api = await openView(preview("ready"));
    await press("Delete…");
    const dialog = await screen.findByRole("dialog", { name: "Delete docs.example.com?" });
    expect(dialog.textContent).toContain("lost for good");
    expect(wording()).not.toMatch(BANNED);
    const confirm = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Delete" });
    const field = within(dialog).getByLabelText("Type docs.example.com to confirm");
    await user.type(field, "docs.example.co{Enter}");
    expect(confirm.disabled).toBe(true);
    expect(called(api, "destroy")).toEqual([]);
    await user.type(field, "m");
    await user.click(confirm);
    expect(called(api, "destroy")).toEqual([["d1", "docs.example.com"]]);
    await heading(/server of your own/);
    expect(screen.getByText("docs.example.com was deleted.")).toBeTruthy();
  });

  it("says a server's documents stay when it is deleted", async () => {
    await openView({ ...preview("ready"), target: "server" });
    await press("Delete…");
    expect((await screen.findByRole("dialog")).textContent).toContain("documents stay on the server");
    expect(screen.queryByRole("button", { name: "Turn off remote access" })).toBeNull();
  });

  it("goes through connect and back when an action needs the account", async () => {
    // Slow enough to see the page in between.
    const api = await openView({ ...preview("ready"), credentials: "missing" }, { tick: 50 });
    await press("Turn off remote access");
    await user.type(await screen.findByLabelText("API token"), "example");
    await press("Connect");
    await heading("Your server is ready");
    // Reconnecting never carries out the action by itself.
    expect(called(api, "setSsh")).toEqual([]);
    await press("Turn off remote access");
    await heading("Changing remote access");
    await heading("Your server is ready");
    expect(screen.queryByRole("button", { name: "Turn off remote access" })).toBeNull();
    expect(button("Allow this computer")).toBeTruthy();
  });

  it("offers to delete a failed deployment that may cost money, and to forget one that can't", async () => {
    await openView(preview("failed"));
    expect((await screen.findByRole("alert")).textContent).toContain("could not create the server");
    expect(button("Delete…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    cleanup();
    const api = await openView({ ...preview("failed"), hasResources: false });
    await heading("The plan could not be checked");
    expect(screen.queryByRole("button", { name: "Delete…" })).toBeNull();
    await press("Remove from list");
    await heading(/server of your own/);
    expect(called(api, "forget")).toEqual([["d1"]]);
  });

  it("keeps the reason on screen when changing remote access fails", async () => {
    const api = createFakeApi({ tick: 5, deployments: [preview("ready")] });
    api.setSsh = async (id) => {
      api.patch(id, { stage: "applying" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      api.patch(id, { stage: "ready" });
      return { ok: false, error: { title: "This would change more than the firewall.", hint: "Deploy the update first." } };
    };
    render(createElement(App, { api }));
    await press(/^Open /);
    await press("Allow this computer");
    expect((await screen.findByRole("alert")).textContent).toContain("more than the firewall");
    await heading("Your server is ready");
  });

  it("lets a mistyped address be changed while the app waits for it", async () => {
    await openView(preview("wrong-dns"));
    await press("Change settings");
    await press("Edit address");
    const field = await screen.findByLabelText("Domain");
    await user.clear(field);
    await user.type(field, "wiki.example.com");
    await press("Save");
    await heading("Change settings");
    // Until it is deployed, the record to add is still the one for the old address.
    await press("Cancel");
    await heading("Finish setting up");
    expect(screen.getByRole("heading", { name: /points somewhere else/ }).closest("section")!.textContent).toContain("docs.example.com");
    await press("Change settings");
    await press("Check the plan");
    await screen.findByText("Will be changed");
  });

  it("offers to go back to the running server only when that is possible", async () => {
    // A plan that failed after a first deployment that failed: nothing runs yet.
    await openView({ ...preview("failed"), progress: [{ id: "plan", label: "Working out what will change", state: "failed" }] });
    await heading("The last step did not finish");
    expect(screen.queryByRole("button", { name: /Go back to the running server|Drop the changes/ })).toBeNull();
    cleanup();
    const api = await openView(preview("failed-plan"));
    await press("Go back to the running server");
    await waitFor(() => expect(screen.queryByRole("heading", { name: "The last step did not finish" })).toBeNull());
    expect(called(api, "discardPlan")).toEqual([["d1"]]);
  });

  it("offers to drop changes that were saved but not deployed", async () => {
    const api = await openView(automatic());
    expect(await screen.findByRole("button", { name: "Change settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Drop the changes" })).toBeNull();
    await press("Change settings");
    await press("Edit address");
    const field = await screen.findByLabelText("Domain");
    await user.clear(field);
    await user.type(field, "wiki.example.com");
    await screen.findByRole("checkbox", { name: "Create the address record for me" });
    await press("Save");
    await heading("Change settings");
    await press("Cancel");
    await heading("Your server is ready");
    await press("Drop the changes");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Drop the changes" })).toBeNull());
    expect((await api.list())[0]!.settings.domain).toBe("docs.example.com");
    cleanup();

    await openView({ ...preview("finishing"), canDiscard: true });
    await heading("Finish setting up");
    expect(button("Drop the changes")).toBeTruthy();
  });

  it("goes on deleting after a delete that stopped, and never plans", async () => {
    const api = await openView(preview("ready"), { destroyError: { title: "The connection dropped.", hint: "Try again." } });
    const confirm = async () => {
      const dialog = await screen.findByRole("dialog", { name: "Delete docs.example.com?" });
      await user.type(within(dialog).getByLabelText("Type docs.example.com to confirm"), "docs.example.com");
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    };
    await press("Delete…");
    await confirm();
    await heading("The deployment is not fully deleted");
    expect(screen.getByRole("alert").textContent).toContain("The connection dropped.");
    // No way to a plan: not from the screen, and not from the steps.
    expect(screen.queryByRole("button", { name: "Change settings" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Steps" })).toBeNull();
    // Nothing on a cloud account may be left behind unseen.
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    await press("Try again");
    await confirm();
    await heading(/server of your own/);
    expect(called(api, "destroy")).toHaveLength(2);
    expect(called(api, "plan")).toEqual([]);
    expect(called(api, "resume")).toEqual([]);
  });

  it("comes back to the stopped delete after connecting again", async () => {
    const api = await openView({ ...preview("failed-removal"), credentials: "missing" });
    await press("Try again");
    await user.type(await screen.findByLabelText("API token"), "example");
    await press("Connect");
    await heading("The deployment is not fully deleted");
    await press("Connect again");
    await press("Continue");
    await heading("The deployment is not fully deleted");
    expect(called(api, "plan")).toEqual([]);
  });

  it("lets a server that is gone be removed from the list, after a confirmation", async () => {
    const api = await openView(preview("failed-removal-server"));
    await press("Remove from list");
    const dialog = await screen.findByRole("dialog", { name: "Remove docs.example.com from the list?" });
    expect(dialog.textContent).toContain("Nothing on the server is touched.");
    await user.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(called(api, "forget")).toEqual([]);
    await press("Remove from list");
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from list" }));
    await heading(/server of your own/);
    expect(called(api, "forget")).toEqual([["d1", true]]);
  });

  it("lets a cloud deployment that is gone be removed from the list, with a warning to look first", async () => {
    const api = await openView(preview("ready"), { gone: true });
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    await press("Delete…");
    const confirm = await screen.findByRole("dialog", { name: "Delete docs.example.com?" });
    await user.type(within(confirm).getByLabelText("Type docs.example.com to confirm"), "docs.example.com");
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await heading("The deployment is not fully deleted");
    expect(wording()).not.toContain("Trying again deletes the rest.");
    await press("Remove from list");
    const dialog = await screen.findByRole("dialog", { name: "Remove docs.example.com from the list?" });
    expect(dialog.textContent).toMatch(/found nothing of this deployment in the connected account.*provider's console first.*can't delete anything/);
    expect(dialog.textContent).not.toContain("on the server");
    expect(called(api, "forget")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Remove from list" }));
    await heading(/server of your own/);
    expect(called(api, "forget")).toEqual([["d1", true]]);
  });

  it("offers both ways on when the user's own server could not be reached for a delete", async () => {
    const api = await openView({ ...preview("ready"), target: "server" }, { gone: true });
    await press("Delete…");
    const confirm = await screen.findByRole("dialog", { name: "Delete docs.example.com?" });
    await user.type(within(confirm).getByLabelText("Type docs.example.com to confirm"), "docs.example.com");
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cannot be reached");
    await heading("Your server is ready");
    expect(button("Change settings")).toBeTruthy();
    await press("Remove from list");
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from list" }));
    await heading(/server of your own/);
    expect(called(api, "forget")).toEqual([["d1", true]]);
    expect(called(api, "openSite")).toEqual([]);
  });

  it.each(["finishing", "failed", "failed-install"])("offers to give up an unreachable server on the %s screen", async (name) => {
    await openView({ ...preview(name), target: "server", canAbandon: true });
    await press("Remove from list");
    expect((await screen.findByRole("dialog")).textContent).toContain("Nothing on the server is touched.");
  });

  it("shows why a request failed after the user has left and come back", async () => {
    const api = createFakeApi({ tick: 5, deployments: [preview("ready")] });
    const problem = { title: "This would change more than the firewall.", hint: "Deploy the update first." };
    let answer = () => {};
    api.setSsh = async (id) => {
      api.patch(id, { stage: "applying" });
      await new Promise<void>((resolve) => { answer = resolve; });
      api.patch(id, { stage: "ready", problem });
      return { ok: false, error: problem };
    };
    render(createElement(App, { api }));
    await press(/^Open /);
    await press("Allow this computer");
    await heading("Changing remote access");
    await press("All deployments");
    await heading("Your deployments");
    answer();
    expect(await screen.findByText(problem.title)).toBeTruthy();
    await press(/^Open /);
    await heading("Your server is ready");
    expect(screen.getByRole("alert").textContent).toContain(problem.title);
  });

  it("clears an old problem once the request works", async () => {
    // Long enough on screen to be seen on a busy computer.
    await openView(preview("undeployed"), { tick: 60 });
    expect((await screen.findByRole("alert")).textContent).toContain("Remote access could not be changed.");
    await press("Allow this computer");
    await heading("Changing remote access");
    await heading("Your server is ready");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that trying again repeats a failed installation", async () => {
    const api = await openView(preview("failed-install"));
    await heading("The site is not up yet");
    expect(wording()).toContain("the app runs the installation again");
    await press("Try again");
    await waitFor(() => expect(called(api, "resume")).toHaveLength(1));
    cleanup();
    await openView({ ...preview("wrong-dns"), stage: "failed" });
    await heading("The site is not up yet");
    expect(wording()).not.toContain("the app runs the installation again");
  });

  it("says how long an installation on the user's own server can take", async () => {
    await openView(preview("applying-server"));
    await heading("Deploying");
    expect(screen.getByText("In progress. This can take up to 15 minutes.").closest("li")!.className).toBe("active");
    cleanup();
    await openView(preview("applying"));
    await heading("Deploying");
    expect(wording()).not.toContain("15 minutes");
  });

  it("tries a failed finish again without a new plan", async () => {
    const api = await openView({ ...preview("wrong-dns"), stage: "failed" });
    await press("Try again");
    await heading("Your server is ready");
    expect(called(api, "resume")).toHaveLength(1);
    expect(called(api, "plan")).toEqual([]);
  });
});

it("turns a rejected call into an error the user can read", async () => {
  const api = createFakeApi({ tick: 5, deployments: [preview("ready")] });
  api.openSite = () => Promise.reject(new Error("channel closed"));
  api.openSetupLink = () => Promise.reject(new Error("channel closed"));
  render(createElement(App, { api }));
  await press(/^Open /);
  await press("Open DraftMesh");
  expect((await screen.findByRole("alert")).textContent).toContain("Something went wrong inside this app.");
  expect((button("Open DraftMesh") as HTMLButtonElement).disabled).toBe(false);
});

it("lets the list be loaded again when it fails", async () => {
  const api = createFakeApi({ tick: 5 });
  const list = api.list;
  api.list = () => Promise.reject(new Error("channel closed"));
  render(createElement(App, { api }));
  await heading("Your deployments could not be loaded");
  api.list = list;
  await press("Try again");
  await heading(/server of your own/);
});

describe("wording", () => {
  it.each(Object.keys(PREVIEWS))("never sends the user to a command on the %s screen", async (name) => {
    const views = PREVIEWS[name]!();
    if (name === "home" || views.length === 0) open({ deployments: views });
    else await openView(views[0]!);
    await screen.findByRole("heading", { level: 1 });
    // The pick lists load after the heading.
    if (name === "server") await screen.findByLabelText("Region");
    expect(wording()).not.toMatch(BANNED);
  });

  it("keeps to plain words on every step for every target", async () => {
    for (const target of ["digitalocean", "aws", "gcp", "server"] as const) {
      await openView({ ...preview("draft"), target, settings: { ...preview("draft").settings, region: "", size: "" }, }, { awsProfiles: ["work"] });
      for (const step of ["Connect", "Address", "Server", "Sign-in"]) {
        const link = screen.queryByRole("button", { name: `${step} (done)` });
        if (link) await user.click(link);
        expect(wording()).not.toMatch(BANNED);
      }
      const connect = screen.queryByRole("button", { name: "Connect (done)" });
      if (connect) {
        await user.click(connect);
        await press("Connect with different details");
        expect(wording()).not.toMatch(BANNED);
      }
      cleanup();
    }
  });
});

describe("the address record at a DNS provider", () => {
  const dnsDraft = (change: Partial<DeploymentView> = {}): DeploymentView => ({ ...preview("draft"), ...change });
  const toAddress = async (view: DeploymentView, options: FakeOptions = {}) => {
    const api = await openView(view, { zones: [], ...options });
    await press("Edit address");
    await screen.findByRole("radio", { name: "Let the app write it" });
    return api;
  };
  const host = { provider: "cloudflare" as const, zone: { id: "zone-1", name: "example.com" }, proxied: true };

  it("suggests the provider of the domain, connects it and saves the zone with one press", async () => {
    const api = await toAddress(dnsDraft(), { detected: "cloudflare" });
    expect(await screen.findByText("Works with Cloudflare")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "DNS provider" }).value).toBe("cloudflare");
    await press("Save");
    expect(await screen.findByText("Paste the token.")).toBeTruthy();
    expect(called(api, "connectDns")).toEqual([]);
    await user.type(screen.getByLabelText("API token"), "example");
    await press("Save");
    await heading("Review your choices");
    expect(called(api, "connectDns")).toEqual([["d1", { provider: "cloudflare", token: "example" }, false]]);
    expect(saved(api)).toMatchObject({ dnsZone: "", dnsHost: host });
    expect(screen.getByText("The app writes the address record at Cloudflare, with the proxy on, and only Cloudflare can connect")).toBeTruthy();
    expect(wording()).not.toMatch(BANNED);
  });

  it("connects a saved key with the same press", async () => {
    const api = await toAddress(dnsDraft(), { detected: "cloudflare", savedKeys: { offers: [{ from: "d2", account: null, usedBy: ["wiki.example.com"] }], sharedWith: [] } });
    expect(await screen.findByText("Works with Cloudflare")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    expect((await screen.findByRole<HTMLInputElement>("radio", { name: "Use your saved Cloudflare key" })).checked).toBe(true);
    expect(screen.queryByLabelText("API token")).toBeNull();
    await press("Save");
    await heading("Review your choices");
    expect(called(api, "connectDnsSaved")).toEqual([["d1", "cloudflare", "d2"]]);
    expect(saved(api)).toMatchObject({ dnsHost: host });
  });

  it("asks which provider when it can't tell, and warns when the domain is elsewhere", async () => {
    const api = await toAddress(dnsDraft(), { detected: "other" });
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    await press("Save");
    expect(await screen.findByText("Choose where your domain is managed.")).toBeTruthy();
    await user.selectOptions(screen.getByRole("combobox", { name: "DNS provider" }), "porkbun");
    expect(await screen.findByText(/does not use the name servers of Porkbun/)).toBeTruthy();
    expect(screen.getByLabelText("Secret key").getAttribute("type")).toBe("password");
    expect(called(api, "saveSettings")).toEqual([]);
    await user.click(screen.getByRole("radio", { name: "I add it myself" }));
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).dnsHost).toBeNull();
  });

  it("does not save a domain that is not in the account", async () => {
    const api = await toAddress(dnsDraft({ dnsConnected: ["cloudflare"], settings: { ...preview("draft").settings, dnsHost: host } }), {
      dnsZones: [{ id: "z9", name: "example.org" }],
    });
    expect((await screen.findByText(/is not in this Cloudflare account/)).textContent).toContain("example.org");
    await press("Save");
    expect(called(api, "saveSettings")).toEqual([]);
    await press("Connect with different details");
    expect(screen.getByLabelText("API token")).toBeTruthy();
  });

  it("keeps a saved choice while the app is not connected", async () => {
    const api = await toAddress(preview("address-dns"));
    expect(screen.getByText(/This stays as you saved it/)).toBeTruthy();
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).dnsHost).toEqual(host);
  });

  it("shows whose address is replaced before anything changes", async () => {
    await openView(preview("review-dns"));
    await heading("Check the plan");
    expect(screen.getByRole("heading", { name: "docs.example.com is in use" })).toBeTruthy();
    expect(screen.getByText("198.51.100.4")).toBeTruthy();
  });

  it("shows the record to add and tries again when the app can't write it", async () => {
    const api = await openView(preview("dns-problem"));
    await heading("Finish setting up");
    expect(screen.getByRole("heading", { name: /could not write the address record/ })).toBeTruthy();
    expect(screen.getByText("203.0.113.10")).toBeTruthy();
    expect(wording()).not.toMatch(BANNED);
    await press("Write the record again");
    await heading("Your server is ready");
    expect(called(api, "updateDns")).toEqual([["d1"]]);
  });

  it("offers only to delete the record once the server is gone", async () => {
    const api = await openView(preview("dns-left"));
    await heading("The address record is still there");
    expect(screen.queryByRole("button", { name: "Change settings" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Steps" })).toBeNull();
    await user.click(screen.getByText("Connect to Cloudflare again"));
    await user.type(screen.getByLabelText("API token"), "example{Enter}");
    expect(await screen.findByText(/Now try again/)).toBeTruthy();
    expect(called(api, "updateDns")).toEqual([]);
    expect(screen.getByLabelText("API token")).toBeTruthy();
    await press("Try again");
    await waitFor(() => expect(called(api, "updateDns")).toEqual([["d1"]]));
  });

  it("says in the delete dialog who deletes the record", async () => {
    await openView({ ...preview("ready"), upgradeAvailable: false, ownsDnsRecord: true, settings: { ...preview("ready").settings, dnsHost: host } });
    await press("Delete…");
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/also deletes the address record/)).toBeTruthy();
    expect(dialog.queryByText(/remove the address record/)).toBeNull();
  });

  const connectedDraft = (dnsHost: DnsHost | null = host) => dnsDraft({ dnsConnected: ["cloudflare"], settings: { ...preview("draft").settings, dnsHost } });

  it("saves nothing when the user leaves while it connects", async () => {
    const api = await toAddress(dnsDraft(), { detected: "cloudflare" });
    let answer = (_: Awaited<ReturnType<DeployerApi["connectDns"]>>): void => undefined;
    api.connectDns = () => new Promise((resolve) => { answer = resolve; });
    await screen.findByText("Works with Cloudflare");
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    await user.type(screen.getByLabelText("API token"), "example");
    await press("Save");
    await press("Cancel");
    await heading("Review your choices");
    answer({ ok: true, value: [host.zone] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(called(api, "saveSettings")).toEqual([]);
  });

  it("turns the proxy off when asked", async () => {
    const api = await toAddress(connectedDraft());
    const proxy = await screen.findByRole<HTMLInputElement>("checkbox", { name: /Use Cloudflare's proxy/ });
    expect(proxy.checked).toBe(true);
    await user.click(proxy);
    await screen.findByText(/The app writes the record for/);
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).dnsHost).toEqual({ ...host, proxied: false });
  });

  it("leaves the proxy off for a name Cloudflare has no certificate for", async () => {
    await toAddress(connectedDraft());
    const field = screen.getByLabelText("Domain");
    await user.clear(field);
    await user.type(field, "docs.team.example.com");
    const proxy = await screen.findByRole<HTMLInputElement>("checkbox", { name: /Use Cloudflare's proxy/ });
    expect(proxy.checked).toBe(false);
    await user.click(proxy);
    expect(screen.getByText(/free certificates/)).toBeTruthy();
  });

  it("asks which of two zones with one name to use", async () => {
    const api = await toAddress(connectedDraft(null), { detected: "cloudflare", dnsZones: [{ id: "old", name: "example.com" }, { id: "live", name: "example.com" }] });
    await screen.findByText("Works with Cloudflare");
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    const zone = await screen.findByRole("combobox", { name: "Zone" });
    await press("Save");
    expect(await screen.findByText("Choose one of them.")).toBeTruthy();
    expect(called(api, "saveSettings")).toEqual([]);
    await user.selectOptions(zone, "live");
    await press("Save");
    await heading("Review your choices");
    expect(saved(api).dnsHost?.zone.id).toBe("live");
  });

  it("says why the domains could not be loaded, and looks again", async () => {
    const api = await openView(connectedDraft(null), { zones: [], detected: "cloudflare" });
    const { dnsZones } = api;
    api.dnsZones = async () => ({ ok: false, error: { title: "Cloudflare cannot be reached.", hint: "Check your connection." } });
    await press("Edit address");
    await screen.findByText("Works with Cloudflare");
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    expect((await screen.findByText(/cannot be reached/)).textContent).toContain("Check your connection.");
    api.dnsZones = dnsZones;
    await press("Look again");
    expect(await screen.findByText(/The app writes the record for/)).toBeTruthy();
  });

  it("says what has to be right in Cloudflare while the site is behind its proxy", async () => {
    await openView(preview("proxied-dns"));
    await heading("Finish setting up");
    expect(screen.getByRole("heading", { name: /through Cloudflare/ })).toBeTruthy();
    expect(screen.getByText("Full (strict)")).toBeTruthy();
    expect(screen.getByText(/Check two settings in Cloudflare/)).toBeTruthy();
    expect(wording()).not.toMatch(BANNED);
  });

  it("offers to delete the record of an old name", async () => {
    const api = await openView(preview("old-dns"));
    await heading("Your server is ready");
    expect(screen.getByText(/wiki.example.com at Cloudflare/)).toBeTruthy();
    await press("Delete the old record");
    expect(called(api, "updateDns")).toEqual([["d1"]]);
    await waitFor(() => expect(screen.queryByText(/wiki.example.com at Cloudflare/)).toBeNull());
    await heading("Your server is ready");
  });

  it("ignores details typed into fields that are not shown any more", async () => {
    const api = await toAddress(connectedDraft());
    await screen.findByText(/The app writes the record for/);
    await press("Connect with different details");
    await user.type(screen.getByLabelText("API token"), "half");
    const select = screen.getByRole("combobox", { name: "DNS provider" });
    await user.selectOptions(select, "godaddy");
    await user.selectOptions(select, "cloudflare");
    expect(screen.queryByLabelText("API token")).toBeNull();
    await press("Save");
    await heading("Review your choices");
    expect(called(api, "connectDns")).toEqual([]);
    expect(saved(api).dnsHost).toEqual(host);
  });

  it("keeps the choice on the way back from a later step that has something missing", async () => {
    const api = await openView({ ...preview("address"), dnsConnected: ["cloudflare"] }, { zones: [], detected: "cloudflare" });
    api.saveSettings = async () => ({ ok: false, error: { title: "Some settings need attention.", hint: "" }, fields: { diskGb: "Enter a number." } });
    await user.type(screen.getByLabelText("Domain"), "docs.example.com");
    await screen.findByText("Works with Cloudflare");
    await user.click(screen.getByRole("radio", { name: "Let the app write it" }));
    await screen.findByText(/The app writes the record for/);
    await user.click(screen.getByRole("checkbox", { name: /Use Cloudflare's proxy/ }));
    await press("Continue");
    await heading("Choose the server");
    await press("Back");
    await heading("Choose the web address");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Let the app write it" }).checked).toBe(true);
    await screen.findByText(/The app writes the record for/);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Use Cloudflare's proxy/ }).checked).toBe(false);
  });

  it("puts a failed write first, also behind the proxy", async () => {
    const view = preview("dns-problem");
    await openView({ ...view, finishing: { ...view.finishing!, dns: { ...view.finishing!.dns, state: "proxied" } } });
    await heading("Finish setting up");
    expect(screen.getByRole("heading", { name: /could not write the address record/ })).toBeTruthy();
    expect(screen.getByText(/One part needs you/)).toBeTruthy();
    expect(screen.getByText("Value")).toBeTruthy();
  });

  it("does not ask to change a record the app has just written", async () => {
    const view = preview("proxied-dns");
    await openView({ ...view, finishing: { ...view.finishing!, dns: { ...view.finishing!.dns, state: "wrong", found: ["198.51.100.4"] } } });
    await heading("Finish setting up");
    expect(screen.getByText(/Nothing to do for now/)).toBeTruthy();
    expect(screen.queryByText(/Change\s+the record/)).toBeNull();
  });
});

describe("letting only Cloudflare connect", () => {
  const LIMIT = /Only let Cloudflare connect/;

  it("is on for a new server behind the proxy, and goes with the proxy", async () => {
    const api = await openView({ ...preview("address-dns"), dnsConnected: ["cloudflare"] });
    await press("Edit address");
    const limit = await screen.findByRole<HTMLInputElement>("checkbox", { name: LIMIT });
    expect(limit.checked).toBe(true);
    await user.click(limit);
    await press("Save");
    await waitFor(() => expect(called(api, "saveSettings").at(-1)?.[1]).toMatchObject({ onlyCloudflare: false, dnsHost: { proxied: true } }));
    await press("Edit address");
    await user.click(await screen.findByRole("checkbox", { name: /Use Cloudflare's proxy/ }));
    expect(screen.queryByRole("checkbox", { name: LIMIT })).toBeNull();
  });

  it.each([
    ["off", "Only let Cloudflare connect", true], ["outdated", "Update the list", true], ["bypassed", "Check again", true], ["stuck", "Try again", true], ["unsure", "Check now", true], ["unsure", "Open to everyone", false],
    ["on", "Open to everyone", false], ["opening", "Open to everyone", false], ["waiting", "Keep it open to everyone", false],
  ] as const)("offers what fits: %s", async (state, action, on) => {
    const api = await openView(preview(`limit-${state}`));
    await screen.findByRole("heading", { name: "Who can connect" });
    expect(wording()).not.toMatch(BANNED);
    await press(action);
    await waitFor(() => expect(called(api, "setWebLimit")).toEqual([["d1", on]]));
  });

  it("offers nothing where nothing can be done, and stays out of the way elsewhere", async () => {
    await openView(preview("limit-unavailable"));
    await screen.findByText(/After an update of the server/);
    expect(screen.queryByRole("button", { name: LIMIT })).toBeNull();
    cleanup();
    await openView(preview("limit-changing"));
    await screen.findByText(/changing the firewall/);
    expect((button("Change settings") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    await openView(preview("ready"));
    await heading("Your server is ready");
    expect(screen.queryByRole("heading", { name: "Who can connect" })).toBeNull();
  });

  it("says first of all when nobody can open the site", async () => {
    await openView(preview("limit-bypassed"));
    await heading("Nobody can open your site");
    expect(screen.getAllByRole("heading", { level: 2 })[0]!.textContent).toBe("Who can connect");
  });

  it("promises nothing in the review that will not happen, and says when the firewall opens first", async () => {
    const review = preview("review-dns");
    await openView({ ...review, canLimitWeb: false });
    await heading("Check the plan");
    expect(wording()).not.toMatch(/only Cloudflare can connect/i);
    await user.click(button("Edit address"));
    await screen.findByText(/After an update of the server/);
    expect(screen.queryByRole("checkbox", { name: LIMIT })).toBeNull();
    cleanup();
    await openView({ ...review, webLimit: "on" });
    await heading("Check the plan");
    expect(screen.queryByRole("heading", { name: "Only Cloudflare can connect" })).toBeNull();
    cleanup();
    await openView({ ...review, webLimit: "on", url: "https://old.example.com" });
    await screen.findByText(/first opens the firewall to everyone/);
  });

  it("offers to open the server when the site does not come up", async () => {
    const api = await openView({ ...preview("failed-install"), webLimit: "on" });
    await press("Open to everyone");
    await waitFor(() => expect(called(api, "setWebLimit")).toEqual([["d1", false]]));
  });
});

describe("another product", () => {
  it("is set up from the list that comes with the Deployer, without typing a repository", async () => {
    const api = open();
    await press("Products");
    expect(await screen.findByText("Add a product here")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Issue tracker source" })).toBeNull();
    await press("Set up Issue tracker");
    await heading("Where should Issue tracker run?");
    expect(called(api, "addProduct")).toEqual([[{ repository: "https://github.com/GordoLabs/issue-tracker", branch: "main" }]]);
    await press("Back");
    await press("Get started");
    await user.click(await screen.findByRole("radio", { name: "Issue tracker" }));
    await press("Continue");
    await heading("Where should Issue tracker run?");
    expect(called(api, "addProduct")).toHaveLength(1);
    await press("Back");
    await press("Products");
    await screen.findByRole("button", { name: "Issue tracker source" });
    expect(screen.queryByRole("button", { name: "Remove Issue tracker" })).toBeNull();
  });

  it("can be added on the way to a new server, and goes on with it", async () => {
    open();
    await press("Get started");
    await press("Add a product");
    await user.type(await screen.findByLabelText("Repository"), "example-org/tracker");
    await press("Add");
    await heading("Where should Example Tracker run?");
  });

  it("stays on the page when a listed one can't be read", async () => {
    const api = open();
    api.addProduct = async () => ({ ok: false, error: { title: "GitHub could not be reached.", hint: "Try again." } });
    await press("Products");
    await press("Set up Issue tracker");
    expect(await screen.findByText("GitHub could not be reached.")).toBeTruthy();
    await heading("Products");
  });

  it("is added from its repository, and then offered beside DraftMesh", async () => {
    const api = open();
    await press("Products");
    await press("Add a product");
    await heading("Add a product");
    expect(screen.getByRole("heading", { name: "Only add software you trust" })).toBeTruthy();
    const repository = screen.getByLabelText("Repository");
    await user.type(repository, "example-org/missing");
    await press("Add");
    expect(await screen.findByText("This repository has no deployer.json.")).toBeTruthy();
    await user.clear(repository);
    await user.type(repository, "example-org/tracker");
    await press("Add");
    await heading("Products");
    expect(called(api, "addProduct").at(-1)).toEqual([{ repository: "example-org/tracker", branch: "main" }]);
    await press("Example Tracker source");
    await heading("Where Example Tracker comes from");
    await press("Back");
    await press("Back");
    await press("Get started");
    await heading("What do you want to set up?");
    await user.click(screen.getByRole("radio", { name: "Example Tracker" }));
    await press("Continue");
    await heading("Where should Example Tracker run?");
    await press("Continue");
    await heading("Connect your DigitalOcean account");
    expect(called(api, "create")).toEqual([["digitalocean", "tracker"]]);
  });

  it("asks its own questions where DraftMesh asks for the sign-in", async () => {
    const api = await openView(preview("tracker-questions"), { products: [TRACKER] });
    await heading("Review your choices");
    expect(screen.getAllByText("Not answered")).toHaveLength(2);
    await press("Edit your password");
    await heading("Set up Example Tracker");
    expect(screen.queryByRole("radio", { name: /WorkOS|company/ })).toBeNull();
    expect(screen.queryByText(/version$/)).toBeNull();
    await press("Save");
    expect(await screen.findAllByText("This needs an answer.")).toHaveLength(2);
    await user.type(screen.getByLabelText("Your email address"), "you@example.com");
    await user.type(screen.getByLabelText("Your password"), "example password");
    await press("Save");
    await heading("Review your choices");
    expect(called(api, "saveSettings").at(-1)?.[1]).toMatchObject({ answers: { email: "you@example.com" }, secretAnswers: { password: "example password" } });
    expect(document.body.textContent).toContain("you@example.com");
    expect(document.body.textContent).not.toContain("example password");
  });

  it("has no owner link where it makes none, and names its own folder and data", async () => {
    await openView(preview("tracker-ready"), { products: [TRACKER] });
    await heading("Your server is ready");
    expect(screen.queryByRole("heading", { name: "Owner account" })).toBeNull();
    expect(document.querySelector("main")!.textContent).not.toContain("DraftMesh");
  });
});

describe("where DraftMesh comes from", () => {
  it("changes the repository, and keeps a wrong one in the form", async () => {
    const api = open();
    await press("Products");
    await press("DraftMesh source");
    await heading("Where DraftMesh comes from");
    const repository = screen.getByLabelText("Repository");
    await user.clear(repository);
    await user.type(repository, "nonsense");
    await press("Save");
    expect(await screen.findByText("Enter owner/name.")).toBeTruthy();
    await user.clear(repository);
    await user.type(repository, "https://github.example.com/tools/draftmesh");
    await user.type(screen.getByLabelText(/^Access token/), "example");
    await press("Save");
    await screen.findByText(/^Saved\./);
    expect(called(api, "saveSource").at(-1)).toEqual([{ repository: "https://github.example.com/tools/draftmesh", branch: "main", token: "example" }, "draftmesh"]);
    expect(document.body.textContent).toContain("github.example.com/tools/draftmesh, branch main");
    await press("Use the public DraftMesh repository");
    await waitFor(() => expect(called(api, "saveSource").at(-1)).toEqual([{ repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", token: "" }, "draftmesh"]));
  });

  it("says what an update brings", async () => {
    await openView({ ...preview("ready"), repository: "https://github.com/GordoLabs/draftmesh_oss" }, { source: { repository: "https://github.example.com/tools/draftmesh", isDefault: false } });
    await waitFor(() => expect(document.body.textContent).toContain("The update brings it to the newest version in github.example.com/tools/draftmesh."));
  });
});

describe("checking for updates", () => {
  const NEWER = "b".repeat(40);
  const current = { ...preview("ready"), upgradeAvailable: false };

  it("finds an update from the list of deployments", async () => {
    const api = open({ deployments: [current], found: { commit: NEWER } });
    await screen.findByText(/^No updates found\. Last checked /);
    await press("Check for updates");
    await screen.findByText(/^1 server can be updated\. Open a server to update it\. Last checked /);
    expect(called(api, "checkSource")).toHaveLength(1);
    expect(screen.getByText("Ready, update available")).toBeTruthy();
  });

  it("finds an update on the page of a server, and offers it there", async () => {
    const api = await openView(current, { found: { commit: NEWER } });
    await screen.findByText(/^DraftMesh is up to date\./);
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    await press("Check for updates");
    await screen.findByText(/^There is a newer version\./);
    await press("Update");
    await waitFor(() => expect(called(api, "upgrade")).toEqual([["d1"]]));
  });

  it("says why a check did not work, and does not claim the server is up to date", async () => {
    await openView(current, { found: { problem: { title: "Could not reach github.com.", hint: "Check the internet connection." } } });
    await press("Check for updates");
    await screen.findByText("The last check did not work. Could not reach github.com. Check the internet connection.");
    expect(document.body.textContent).not.toContain("up to date");
  });

  it("is not offered for an image of one's own, or before there is a server", async () => {
    await openView({ ...current, settings: { ...current.settings, image: { kind: "custom", image: "registry.example.com/draftmesh:1" } } });
    await screen.findByText(/^This server runs an image that you chose/);
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
    cleanup();
    open({ deployments: [preview("draft")] });
    await heading("Your deployments");
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });
});

describe("deploying the Deployer", () => {
  it("asks for its place, address, networks and sign-in", async () => {
    const api = open();
    await press("Set up a Deployer server");
    await heading("Where should the Deployer run?");
    await press("Continue");
    expect(called(api, "create")).toEqual([["digitalocean", "deployer"]]);
    cleanup();

    const again = await openView({ ...preview("draft"), product: "deployer" });
    await press("Edit sign-in");
    await heading("Choose who can use the Deployer");
    await user.type(screen.getByLabelText(/^Only open from these networks/), "203.0.113.0/24, 198.51.100.7");
    await user.click(screen.getByRole("radio", { name: "WorkOS" }));
    expect(screen.queryByLabelText(/AuthKit/)).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Email and password" }));
    await press("Save");
    await waitFor(() => expect((called(again, "saveSettings")[0]![1] as SettingsInput).allowedNetworks).toEqual(["203.0.113.0/24", "198.51.100.7"]));
  });

  it("offers the same identity providers, and points to its own administrators", async () => {
    const api = await openView({ ...preview("draft"), product: "deployer" });
    await press("Edit sign-in");
    await user.click(screen.getByRole("radio", { name: "Single sign-on" }));
    await user.selectOptions(screen.getByLabelText("Provider"), "Microsoft Entra ID");
    expect(document.body.textContent).not.toContain("Directory sync");
    expect(document.body.textContent).toContain("take their access away in the Deployer");
    await user.type(screen.getByLabelText("Directory (tenant) ID"), TENANT);
    await user.type(screen.getByLabelText("Client ID"), "deployer");
    await user.type(screen.getByLabelText("Client secret"), "example");
    await press("Save");
    await heading("Review your choices");
    expect((called(api, "saveSettings").at(-1)![1] as SettingsInput).signIn).toMatchObject({ kind: "oidc", issuer: `https://login.microsoftonline.com/${TENANT}/v2.0` });
  });

  it("warns that its records go with it", async () => {
    await openView(preview("deployer-ready"));
    await press("Delete…");
    expect(screen.getByRole("dialog").textContent).toContain("nothing can update or delete them for you any more");
  });
});

describe("on a Deployer server", () => {
  const openServer = (options: FakeOptions = {}, server = createFakeServer()) => {
    const api = createFakeApi({ tick: 5, edition: "server", ...options });
    render(createElement(App, { api, server }));
    return { api, server };
  };

  it.each(Object.keys(PREVIEWS))("does not speak of the reader's own computer on the %s screen", async (name) => {
    const views = PREVIEWS[name]!();
    openServer({ deployments: views });
    if (name !== "home" && views.length > 0) await press(/^Open /);
    await screen.findByRole("heading", { level: 1 });
    expect(wording()).not.toMatch(/this computer|your computer|app open|open the app|this app|quit the app|Show the folder|Set up a Deployer server/i);
  });

  it("lets an owner invite people and decide about them", async () => {
    const { server } = openServer();
    await press("Administrators");
    await heading("Administrators");
    await press("Let Cy Example deploy");
    await press("Take away the access of Bo Example");
    // Browsers drop the submit of a form within a form; jsdom does not.
    expect(document.querySelector("form form")).toBeNull();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take away access" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.type(screen.getByLabelText("Email address"), "ed@example.com");
    await press("Create an invitation link");
    expect(await screen.findByText(/auth\/invite\?token=/)).toBeTruthy();
    await press("Cancel the invitation of di@example.com");
    await waitFor(() => expect(server.calls).toEqual([
      { method: "setAccess", args: ["m3", "admin"] }, { method: "setAccess", args: ["m2", "off"] },
      { method: "invite", args: ["ed@example.com"] }, { method: "cancelInvite", args: ["i1"] },
    ]));
    await press("Sign out");
    expect(server.calls.at(-1)!.method).toBe("signOut");
  });

  it("shows an administrator only what was done", async () => {
    openServer({}, createFakeServer("admin"));
    await press("Activity");
    await heading("Activity");
    expect(await screen.findByText(/Connected an account/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Invite|access/ })).toBeNull();
  });

  it("keeps out who has to wait", async () => {
    const { admin, signOut } = createFakeServer("waiting");
    render(createElement(Gate, { admin, signOut, children: () => "the app" }));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("You are waiting for access");
    expect(document.body.textContent).not.toContain("the app");
  });
});
