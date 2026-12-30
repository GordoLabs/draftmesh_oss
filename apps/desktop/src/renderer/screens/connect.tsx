import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import type { AppInfo, Credentials, DeployerApi, DeploymentView, FieldErrors, PickedFile } from "../../shared/contract";
import { ReplaceEverywhere, SavedKeyChoice, useSavedKeys } from "../saved-keys";
import { TARGETS } from "../steps";
import { Button, Checkbox, FileField, LinkButton, Page, Panel, RadioCards, TextField, useFocusInvalid, useSay, type PageAction, type Runner } from "../ui";

interface Secrets {
  token: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  password: string;
  passphrase: string;
}
const NO_SECRETS: Secrets = { token: "", accessKeyId: "", secretAccessKey: "", sessionToken: "", password: "", passphrase: "" };

const TITLES: Record<DeploymentView["target"], string> = {
  digitalocean: "Connect your DigitalOcean account",
  aws: "Connect your AWS account",
  gcp: "Connect your Google Cloud project",
  server: "Connect to your server",
};

export const Instruction = ({ title, children }: { title: string; children: ReactNode }) => (
  <li><h2>{title}</h2>{children}</li>
);

export function Connect({ api, runner, view, info, back, onDone }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; info: AppInfo | null; back?: PageAction; onDone: () => void;
}) {
  const { target } = view;
  const say = useSay();
  const [again, setAgain] = useState(false);
  const [secrets, setSecrets] = useState(NO_SECRETS);
  const [awsKind, setAwsKind] = useState<"keys" | "profile">("keys");
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState("");
  const [file, setFile] = useState<PickedFile | null>(null);
  const [server, setServer] = useState({ host: "", port: "22", user: "root" });
  const [auth, setAuth] = useState<"password" | "keyFile">("password");
  const [offered, setOffered] = useState<{ fingerprint: string; previous?: string } | null>(null);
  const [remember, setRemember] = useState(false);
  const saved = useSavedKeys(api, view.id, null, view.credentials !== "missing");
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);

  useEffect(() => {
    if (target !== "aws") return;
    let live = true;
    // Not being able to list profiles only hides that tab.
    api.awsProfiles().then((found) => {
      if (!live) return;
      setProfiles(found);
      setProfile(found[0] ?? "");
    }, () => {});
    return () => { live = false; };
  }, [api, target]);

  const secret = (key: keyof Secrets) => ({
    secret: true, value: secrets[key], error: errors[key],
    onChange: (value: string) => setSecrets((s) => ({ ...s, [key]: value })),
  });
  const pick = (purpose: "gcp-key" | "ssh-key") =>
    runner.quiet(api.pickFile(purpose).then((picked) => { if (picked) setFile(picked); }));

  /** The credentials, or what is missing. */
  const collect = (): Credentials | FieldErrors => {
    const missing: FieldErrors = {};
    const need = (key: string, value: string, message: string) => {
      if (value.trim() === "") missing[key] = message;
      return value.trim();
    };
    let result: Credentials;
    switch (target) {
      case "digitalocean":
        result = { target, token: need("token", secrets.token, "Paste the token.") };
        break;
      case "aws":
        result = awsKind === "profile"
          ? { target, kind: "profile", profile }
          : {
              target, kind: "keys",
              accessKeyId: need("accessKeyId", secrets.accessKeyId, "Paste the access key ID."),
              secretAccessKey: need("secretAccessKey", secrets.secretAccessKey, "Paste the secret access key."),
              ...(secrets.sessionToken.trim() ? { sessionToken: secrets.sessionToken.trim() } : {}),
            };
        break;
      case "gcp":
        if (!file) missing.file = "Choose the key file you downloaded.";
        result = { target, keyFileRef: file?.ref ?? "" };
        break;
      case "server": {
        const port = Number(server.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) missing.port = "Enter a number from 1 to 65535.";
        if (auth === "password" && secrets.password === "") missing.password = "Enter the password.";
        if (auth === "keyFile" && !file) missing.file = "Choose your private key file.";
        result = {
          target, port,
          host: need("host", server.host, "Enter the server's address."),
          user: need("user", server.user, "Enter the user name."),
          auth: auth === "password"
            ? { kind: "password", password: secrets.password }
            : { kind: "keyFile", keyFileRef: file?.ref ?? "", ...(secrets.passphrase ? { passphrase: secrets.passphrase } : {}) },
        };
      }
    }
    return Object.keys(missing).length > 0 ? missing : result;
  };

  const everywhere: [everywhere?: boolean] = saved.sharedWith.length > 0 ? [saved.everywhere] : [];
  const useSaved = async (from: string) => {
    // Stays the choice when the view says "connected", before this is done.
    saved.pick(from);
    const result = await runner.call("connect", () => api.connectSaved(view.id, from, ...everywhere));
    if (result?.ok) {
      saved.reload();
      setAgain(false);
      onDone();
    }
  };

  const connect = async (acceptedFingerprint?: string) => {
    if (saved.from !== null) return useSaved(saved.from);
    const credentials = collect();
    if (!("target" in credentials)) {
      setErrors(credentials as FieldErrors);
      setOffered(null);
      return;
    }
    setErrors({});
    const sent = acceptedFingerprint && credentials.target === "server" ? { ...credentials, acceptedFingerprint } : credentials;
    const result = await runner.call("connect", () => api.connect(view.id, sent as Credentials, remember, ...everywhere));
    if (!result) return;
    if (!result.ok) {
      if (result.fields) setErrors(result.fields);
      setOffered(null);
    } else if (result.value.kind === "confirmHostKey") {
      setOffered(result.value);
    } else {
      setSecrets(NO_SECRETS);
      setFile(null);
      setOffered(null);
      setAgain(false);
      saved.reload();
      onDone();
    }
  };

  const busy = runner.busy !== null;

  if (view.credentials !== "missing" && !again && !busy) {
    return (
      <Page
        key="connected" title={TITLES[target]} error={runner.error} back={back}
        primary={{ label: "Continue", onClick: onDone }}
      >
        <Panel tone="note">
          <h2>Connected</h2>
          <p>{view.accountLabel ?? `Your ${TARGETS[target].account} is connected.`}</p>
          <Button onClick={() => setAgain(true)}>Connect with different details</Button>
        </Panel>
      </Page>
    );
  }

  if (offered?.previous) {
    const { fingerprint, previous } = offered;
    return (
      <Page
        key="changed" title="The server's identity has changed" error={runner.error}
        lead={`${server.host} does not have the fingerprint the app knows it by. Your sign-in details have not been sent.`}
        primary={{ label: "Go back", onClick: () => setOffered(null), disabled: busy }}
      >
        <Panel tone="warn">
          <h2>The fingerprint the app knows</h2>
          <p className="code">{previous}</p>
          <h2>The fingerprint it has now</h2>
          <p className="code">{fingerprint}</p>
        </Panel>
        <p>This happens when the server was reinstalled, or when its address now belongs to another machine. It can also mean that someone is between you and the server, and could read what you send.</p>
        <Panel title="If you know why it changed">
          <p>Continue only if the server was reinstalled, or if your hosting provider or administrator confirms the new fingerprint.</p>
          <Button kind="danger" onClick={() => void connect(fingerprint)} disabled={busy}>{busy ? "Connecting…" : "Trust the new identity and connect"}</Button>
        </Panel>
      </Page>
    );
  }

  if (offered) {
    const { fingerprint } = offered;
    return (
      <Page
        key="fingerprint" title="Is this your server?" error={runner.error}
        lead={`This is the first time the app has reached ${server.host}. Every server has its own fingerprint, so you can tell that nobody is posing as yours.`}
        back={{ label: "No, go back", onClick: () => setOffered(null), disabled: busy }}
        primary={{ label: busy ? "Connecting…" : "Yes, this is my server", onClick: () => void connect(fingerprint), disabled: busy }}
      >
        <Panel>
          <h2>The server's fingerprint</h2>
          <p className="code">{fingerprint}</p>
        </Panel>
        <p>If your hosting provider or administrator can show you the server's fingerprint, check that it is the same.</p>
        <p>If you can't look it up, check that the address is right and that you are on a network you trust, such as your home or office. The app remembers the fingerprint and stops if it ever changes.</p>
      </Page>
    );
  }

  const fields = (
    <>
      {target === "digitalocean" && (
        <>
          <ol className="instructions">
            <Instruction title="Sign in to DigitalOcean">
              <p>If you are new there, create an account and add a payment method.</p>
              <LinkButton api={api} link="do-signup" runner={runner}>Create an account</LinkButton>
            </Instruction>
            <Instruction title="Generate a token">
              <p>On the API tokens page, choose <b>Generate New Token</b>. Name it Deployer, choose <b>Full Access</b>, then generate it.</p>
              <LinkButton api={api} link="do-token" runner={runner}>Open the API tokens page</LinkButton>
              <details>
                <summary>Limit what the token can do</summary>
                <p>Choose <b>Custom Scopes</b> instead, and allow everything under these names:</p>
                <ul className="scopes">
                  {["droplet", "block_storage", "block_storage_action", "reserved_ip", "firewall", "ssh_key"].map((s) => <li key={s}>{s}</li>)}
                </ul>
                <p>Allow reading for <b>account</b>, <b>regions</b> and <b>sizes</b>. To let the app create the address record for you, allow everything under <b>domain</b> too.</p>
              </details>
            </Instruction>
            <Instruction title="Copy the token and paste it here">
              <p>DigitalOcean shows it only once.</p>
              <TextField label="API token" {...secret("token")} />
            </Instruction>
          </ol>
        </>
      )}

      {target === "aws" && (
        <>
          {profiles.length > 0 && <Tabs value={awsKind} onChange={(kind) => { setAwsKind(kind); setErrors({}); }} />}
          {awsKind === "keys" ? (
            <div {...(profiles.length > 0 ? { role: "tabpanel", id: "aws-panel", "aria-labelledby": "aws-tab-keys" } : {})}>
              <ol className="instructions">
                <Instruction title="Sign in to AWS">
                  <p>If you are new there, create an account and add a payment method.</p>
                  <LinkButton api={api} link="aws-signup" runner={runner}>Create an account</LinkButton>
                </Instruction>
                <Instruction title="Create a user for the Deployer">
                  <p>In IAM, create a user named deployer and attach the policy <b>AmazonEC2FullAccess</b>. To let the app create the address record for you, attach <b>AmazonRoute53FullAccess</b> too.</p>
                  <LinkButton api={api} link="aws-keys" runner={runner}>Open the IAM users page</LinkButton>
                </Instruction>
                <Instruction title="Create an access key and paste it here">
                  <p>Open the user, choose <b>Security credentials</b>, then <b>Create access key</b>. AWS shows the secret part only once.</p>
                  <TextField label="Access key ID" {...secret("accessKeyId")} secret={false} />
                  <TextField label="Secret access key" {...secret("secretAccessKey")} />
                  <details>
                    <summary>My access key is temporary</summary>
                    <TextField label="Session token" hint="Comes with temporary access keys. A temporary key must last until the deployment finishes." {...secret("sessionToken")} />
                  </details>
                </Instruction>
              </ol>
            </div>
          ) : (
            <div role="tabpanel" id="aws-panel" aria-labelledby="aws-tab-profile">
              <RadioCards
                legend="Profile" hint="These sign-in profiles are already set up on this computer." value={profile} onChange={setProfile} dense
                choices={profiles.map((p) => ({ value: p, title: p }))}
              />
            </div>
          )}
        </>
      )}

      {target === "gcp" && (
        <ol className="instructions">
          <Instruction title="Choose a project">
            <p>Sign in to Google Cloud, and choose a project with billing turned on. If you are new there, create an account first.</p>
            <LinkButton api={api} link="gcp-signup" runner={runner}>Create an account</LinkButton>
          </Instruction>
          <Instruction title="Turn on Compute Engine">
            <p>Check that your project is selected at the top of the page, then choose <b>Enable</b>. It can take a minute.</p>
            <LinkButton api={api} link="gcp-compute-api" runner={runner}>Open the Compute Engine API page</LinkButton>
          </Instruction>
          <Instruction title="Create a service account">
            <p>Choose <b>Create service account</b>, name it deployer, and give it the role <b>Compute Admin</b>. To let the app create the address record for you, add the role <b>DNS Administrator</b>.</p>
            <LinkButton api={api} link="gcp-service-accounts" runner={runner}>Open the service accounts page</LinkButton>
          </Instruction>
          <Instruction title="Download its key and choose the file here">
            <p>Open the service account, choose <b>Keys</b>, <b>Add key</b>, <b>Create new key</b>, then <b>JSON</b>. Your browser downloads a file.</p>
            <FileField label="Key file" fileName={file?.name ?? null} error={errors.file ?? errors.keyFileRef} onPick={() => pick("gcp-key")} disabled={busy} />
          </Instruction>
        </ol>
      )}

      {target === "server" && (
        <>
          <Panel>
            <h2>What the server needs</h2>
            <ul className="plain-list">
              <li>A recent Ubuntu or Debian with at least 4 GB of memory</li>
              <li>An address the internet can reach, with ports 80 and 443 open and not used by another website</li>
              <li>The root user, or an administrator who is not asked for a password again</li>
            </ul>
          </Panel>
          <div className="field-row">
            <TextField label="Server address" hint="An IP address or a host name" placeholder="203.0.113.10" value={server.host} error={errors.host} onChange={(host) => setServer({ ...server, host })} />
            <TextField label="Port" hint="Usually 22" inputMode="numeric" value={server.port} error={errors.port} onChange={(port) => setServer({ ...server, port })} />
          </div>
          <TextField label="User name" value={server.user} error={errors.user} onChange={(user) => setServer({ ...server, user })} />
          <RadioCards
            legend="How you sign in" value={auth} dense
            onChange={(kind) => { setAuth(kind); setErrors({}); }}
            choices={[{ value: "password", title: "Password" }, { value: "keyFile", title: "Private key file" }]}
          />
          {auth === "password" ? (
            <TextField label="Password" hint="Used once and never saved." {...secret("password")} />
          ) : (
            <>
              <FileField label="Private key file" fileName={file?.name ?? null} error={errors.file ?? errors.keyFileRef} onPick={() => pick("ssh-key")} disabled={busy} />
              <TextField label="Passphrase" hint="Only if the key file has one. Used once and never saved." {...secret("passphrase")} />
            </>
          )}
        </>
      )}

      {target !== "server" && (
        <Checkbox
          label={say("Remember on this computer")} checked={remember} onChange={setRemember} disabled={!info?.canRemember}
          hint={info && !info.canRemember
            ? "This computer has no protected place to keep sign-in details, so the app asks for them each time you open it."
            : info?.edition === "server"
              ? "Kept encrypted, and offered for your next server. If you leave this off, they are forgotten when the Deployer restarts. Either way, every administrator can use them here."
              : "Kept encrypted, and offered for your next server. If you leave this off, the app asks again the next time you open it and make a change."}
        />
      )}
    </>
  );

  return (
    <Page
      key="form" title={TITLES[target]} error={runner.error} back={back}
      lead={target === "server"
        ? "The app signs in once with your details, then adds a key of its own for later."
        : `The app needs permission to create a server in your ${TARGETS[target].account}.`}
      primary={{ label: busy ? "Connecting…" : "Connect", onClick: () => void connect(), disabled: busy || saved.loading }}
    >
      {saved.loading ? <p className="muted" role="status">Looking for saved keys…</p> : (
        <>
          {target !== "server" && <SavedKeyChoice saved={saved} account={TARGETS[target].account} disabled={busy} />}
          {saved.from === null && fields}
          {target !== "server" && <ReplaceEverywhere saved={saved} />}
        </>
      )}
    </Page>
  );
}

function Tabs({ value, onChange }: { value: "keys" | "profile"; onChange: (value: "keys" | "profile") => void }) {
  const move = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const next = value === "keys" ? "profile" : "keys";
    onChange(next);
    document.getElementById(`aws-tab-${next}`)?.focus();
  };
  return (
    <div role="tablist" aria-label="How to connect" className="tabs" onKeyDown={move}>
      {([["keys", "Access key"], ["profile", "Profile on this computer"]] as const).map(([id, label]) => (
        <button
          key={id} type="button" role="tab" id={`aws-tab-${id}`} aria-selected={value === id} aria-controls="aws-panel"
          tabIndex={value === id ? 0 : -1} onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
