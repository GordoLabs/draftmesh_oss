import { useState, type ReactNode } from "react";
import type { DeployerApi, DeploymentView, FieldErrors, LinkId, SettingsInput, SignInSettings } from "../../shared/contract";
import { issuerOf, readIssuer, SSO_PROVIDERS, type SsoProvider } from "../../shared/sso";
import { Checkbox, CopyRow, LinkButton, Panel, SelectField, TextField, type Runner } from "../ui";
import { Instruction } from "./connect";

type OidcSettings = Extract<SignInSettings, { kind: "oidc" }>;

interface Guide {
  /** In the list, and on the sign-in button when nothing else is entered. */
  title: string;
  button: string;
  /** The field that identifies the organization. Absent when there is nothing to ask. */
  address?: { label: string; placeholder: string; empty: string };
  /** A web application there always has a secret. */
  needsSecret: boolean;
  link?: { id: LinkId; text: string };
  create: ReactNode;
  copy: ReactNode;
  after?: { title: string; body: ReactNode; claims?: string };
}

/** What Entra has to be asked for before it says whether an email address is verified. */
export const ENTRA_CLAIMS = `"optionalClaims": { "idToken": [{ "name": "email" }, { "name": "xms_edov" }], "accessToken": [], "saml2Token": [] }`;

const GUIDES: Record<SsoProvider, Guide> = {
  entra: {
    title: "Microsoft Entra ID", button: "Microsoft", needsSecret: true,
    address: { label: "Directory (tenant) ID", placeholder: "00000000-0000-0000-0000-000000000000", empty: "Enter the tenant ID." },
    link: { id: "entra-apps", text: "Open app registrations" },
    create: <p>Under <b>App registrations</b>, choose <b>New registration</b>. Allow accounts in your organization only. As the redirect address, choose <b>Web</b> and enter this one.</p>,
    copy: <p>The two IDs are on the app's <b>Overview</b> page. For the secret, open <b>Certificates &amp; secrets</b>, create a client secret and copy its <b>Value</b>, not its ID.</p>,
    after: {
      title: "Let Microsoft confirm email addresses",
      body: <p>Nobody can sign in without this step. Open the app's <b>Manifest</b>, replace the <b>optionalClaims</b> entry with this one, then save. Microsoft may warn that it does not know <b>xms_edov</b>; you can ignore that. Each person also needs an email address in Microsoft Entra ID, on a domain your organization has verified there.</p>,
      claims: ENTRA_CLAIMS,
    },
  },
  okta: {
    title: "Okta", button: "Okta", needsSecret: true,
    address: { label: "Okta address", placeholder: "example.okta.com", empty: "Enter your Okta address, such as example.okta.com." },
    create: <p>In the Okta admin console, open <b>Applications</b> and choose <b>Create App Integration</b>. Choose <b>OIDC</b>, then <b>Web Application</b>. Enter this address as the sign-in redirect URI, and choose who may use the app.</p>,
    copy: <p>The client ID and secret are on the app's <b>General</b> page. Your Okta address is in the menu under your name.</p>,
  },
  google: {
    title: "Google Workspace", button: "Google", needsSecret: true,
    link: { id: "google-clients", text: "Open Google sign-in clients" },
    create: <p>In Google Cloud, create a client of the type <b>Web application</b> and add this address as an authorized redirect URI. Under <b>Audience</b>, choose <b>Internal</b>, so that only people in your organization can sign in.</p>,
    copy: <p>Google shows the client ID and secret when it has created the client.</p>,
  },
  keycloak: {
    title: "Keycloak", button: "Keycloak", needsSecret: false,
    address: { label: "Realm address", placeholder: "https://id.example.com/realms/example", empty: "Enter the realm's address, starting with https://." },
    create: <p>In your realm, create an <b>OpenID Connect</b> client and turn on <b>Client authentication</b>. Add this address as a valid redirect URI.</p>,
    copy: <p>The secret is on the client's <b>Credentials</b> page. The client ID is the name you gave it.</p>,
    after: {
      title: "Check that email addresses are verified",
      body: <p>In Keycloak, each person needs an email address with <b>Email verified</b> turned on. Others can't sign in.</p>,
    },
  },
  other: {
    title: "Another provider", button: "Single sign-on", needsSecret: false,
    address: { label: "Issuer", placeholder: "https://id.example.com", empty: "Enter your sign-in provider's address, starting with https://." },
    create: <p>Any provider that supports OpenID Connect works. Create a web application there and give it this redirect address.</p>,
    copy: <p>The provider has to say that a person's email address is verified (the claim <b>email_verified</b>). Others can't sign in.</p>,
  },
};

export interface Sso {
  provider: SsoProvider | null;
  typed: string;
  choose(provider: SsoProvider): void;
  type(text: string): void;
  /** The sign-in button's text when nobody chose one. */
  button: string;
  /** What is missing before the settings can be saved. */
  missing(hasSecret: boolean): FieldErrors;
}

/** The provider somebody picked, kept while they look at the other ways to sign in. */
export function useSso(issuer: string, onIssuer: (issuer: string) => void): Sso {
  const [state, setState] = useState(() => readIssuer(issuer));
  const update = (provider: SsoProvider, typed: string) => {
    setState({ provider, typed });
    onIssuer(issuerOf(provider, typed));
  };
  const guide = state && GUIDES[state.provider];
  return {
    provider: state?.provider ?? null,
    typed: state?.typed ?? "",
    choose: (provider) => update(provider, ""),
    type: (text) => { if (state) update(state.provider, text); },
    button: guide?.button ?? "Single sign-on",
    missing: (hasSecret) => {
      if (!state || !guide) return { issuer: "Choose your provider." };
      return {
        ...(guide.address && state.typed.trim() === "" ? { issuer: guide.address.empty } : {}),
        ...(guide.needsSecret && !hasSecret ? { clientSecret: "Enter the client secret." } : {}),
      };
    },
  };
}

export function SsoPanel({ api, runner, view, form, edit, errors, stale, sso, value, change }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; form: SettingsInput;
  edit: (part: Partial<SettingsInput>) => void;
  errors: FieldErrors; stale: boolean; sso: Sso; value: OidcSettings;
  change: (part: Partial<OidcSettings>) => void;
}) {
  const guide = sso.provider && GUIDES[sso.provider];
  return (
    <Panel title="Your identity provider">
      <SelectField
        label="Provider" value={sso.provider ?? ""} error={guide ? undefined : errors.issuer}
        choices={SSO_PROVIDERS.map((id) => ({ value: id, label: GUIDES[id].title }))}
        onChange={(id) => {
          const provider = SSO_PROVIDERS.find((p) => p === id);
          if (!provider || provider === sso.provider) return;
          sso.choose(provider);
          // A secret typed for one provider is never sent to another.
          edit({ clientSecret: undefined });
        }}
      />
      {guide && (
        <ol className="instructions" key={sso.provider}>
          <Instruction title={`Create an application ${sso.provider === "other" ? "at your provider" : `in ${guide.title}`}`}>
            {guide.create}
            <dl className="copy-list">
              <CopyRow api={api} runner={runner} label="Redirect address" value={`https://${form.domain}${view.about.signIn.oidc ?? ""}`} />
            </dl>
            {guide.link && <LinkButton api={api} link={guide.link.id} runner={runner}>{guide.link.text}</LinkButton>}
          </Instruction>
          <Instruction title="Copy its details here">
            {guide.copy}
            {guide.address && (
              <TextField label={guide.address.label} placeholder={guide.address.placeholder} value={sso.typed} error={errors.issuer} onChange={sso.type} />
            )}
            <TextField label="Client ID" value={value.clientId} error={errors.clientId} onChange={(clientId) => change({ clientId })} />
            <TextField
              label="Client secret" secret value={form.clientSecret ?? ""} error={errors.clientSecret}
              hint={stale
                ? `The provider or client ID is new, so the saved secret is removed when you save. Enter the new one${guide.needsSecret ? "." : ", or leave this empty if there is none."}`
                : view.hasClientSecret && form.clientSecret !== "" ? "A secret is saved. Leave this empty to keep it." : undefined}
              onChange={(clientSecret) => edit({ clientSecret: clientSecret || undefined })}
            />
            {!guide.needsSecret && view.hasClientSecret && !stale && !form.clientSecret && (
              <Checkbox
                label="Remove the saved secret" checked={form.clientSecret === ""}
                hint="For a client that has no secret." onChange={(remove) => edit({ clientSecret: remove ? "" : undefined })}
              />
            )}
          </Instruction>
          {guide.after && (
            <Instruction title={guide.after.title}>
              {guide.after.body}
              {guide.after.claims && (
                <dl className="copy-list">
                  <CopyRow api={api} runner={runner} label="Manifest entry" value={guide.after.claims} />
                </dl>
              )}
            </Instruction>
          )}
        </ol>
      )}
      {guide && (
        <TextField
          label="Button name" placeholder={guide.button} value={value.name} error={errors.oidcName}
          hint="Shown on the sign-in page, such as the name of your organization." onChange={(name) => change({ name })}
        />
      )}
      {guide && view.product === "deployer" && (
        <p>When somebody leaves your organization, also take their access away in the Deployer, under <b>Administrators</b>. That signs them out at once.</p>
      )}
      {view.product === "draftmesh" && (sso.provider === "entra" || sso.provider === "okta" || sso.provider === "other") && (
        <p>To remove people from DraftMesh when they leave your organization, turn on <b>Directory sync</b> in DraftMesh after you deploy. It is under <b>Settings</b>, then <b>Members</b>.</p>
      )}
      {view.hasResources && view.settings.signIn.kind === "builtin" && (
        <Panel tone="warn" title="Before you switch a running server">
          <p>Passwords stop working. Each person keeps their account when the email address at your provider is the same as the one they use now, so check the owner's address first.</p>
        </Panel>
      )}
    </Panel>
  );
}
