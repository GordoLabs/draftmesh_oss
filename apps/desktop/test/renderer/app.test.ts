// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { DeploymentView } from "../../src/shared/contract";
import { App } from "../../src/renderer/app";
import { createFakeApi, FAKE_FINGERPRINT, fakeView, PREVIEWS, type FakeApi, type FakeOptions } from "../../src/renderer/fake-api";

afterEach(cleanup);
// jsdom has none. Chromium's returns a promise, which broke an effect that returned it.
Element.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as Element["scrollIntoView"];

const BANNED = /terminal|command line|npm |sudo|ssh |terraform (init|apply)/i;

/** Everything a person can read or hear on the screen, placeholders and labels included. */
function wording(): string {
  const attributes = [...document.querySelectorAll("[aria-label],[placeholder],[title]")].flatMap((e) =>
    ["aria-label", "placeholder", "title"].map((a) => e.getAttribute(a) ?? ""));
  return [document.body.textContent ?? "", ...attributes].join("\n");
}

const user = userEvent.setup({ delay: null });
const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = async (name: string | RegExp) => user.click(await screen.findByRole("button", { name }));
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
    expect(screen.getByText("About $26 a month")).toBeTruthy();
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
    // The server step does not apply here.
    await user.type(screen.getByLabelText("Domain"), "docs.example.com");
    await press("Continue");
    await heading("Choose how people sign in");
  });
});

describe("settings", () => {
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
    expect(screen.getByText("https://docs.example.com/auth/callback")).toBeTruthy();
    await press("Copy redirect address");
    expect(called(api, "copyText")).toEqual([["https://docs.example.com/auth/callback"]]);
    await press("Save");
    expect(await screen.findByText("Enter the client ID.")).toBeTruthy();
    await user.type(screen.getByLabelText("Issuer"), "https://id.example.com");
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

  it("keeps the region and name of a running server fixed, and its disk from shrinking", async () => {
    const api = await openView({ ...preview("ready"), upgradeAvailable: false });
    await press("Change settings");
    await heading("Change settings");
    expect(screen.queryByRole("button", { name: "Edit where" })).toBeNull();
    await press("Edit server");
    expect((await screen.findByLabelText<HTMLSelectElement>("Region")).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Name in your account").disabled).toBe(true);
    const disk = screen.getByLabelText("Disk for documents");
    await user.clear(disk);
    await user.type(disk, "10");
    await press("Save");
    expect(await screen.findByText("The disk can only grow.")).toBeTruthy();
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
    const api = await openView({ ...preview("ready"), credentials: "missing" });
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

  it("offers the running server only when just the plan failed", async () => {
    await openView(preview("failed"));
    await heading("The last step did not finish");
    expect(screen.queryByRole("button", { name: "Go back to the running server" })).toBeNull();
    cleanup();
    await openView({ ...preview("failed"), progress: [{ id: "plan", label: "Working out what will change", state: "failed" }] });
    expect(await screen.findByRole("button", { name: "Go back to the running server" })).toBeTruthy();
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
