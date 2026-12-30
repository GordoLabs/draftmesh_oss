// Letting the app write the address record at the user's DNS provider.
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  DNS_NAMES, DNS_PROVIDER_IDS,
  type AppInfo, type DeployerApi, type DeploymentSettings, type DeploymentView, type DnsCredentials, type DnsHost, type DnsProviderId, type DnsZone, type FieldErrors, type LinkId, type UserError,
} from "../../shared/contract";
import { ReplaceEverywhere, SavedKeyChoice, useSavedKeys } from "../saved-keys";
import { hasProxyCertificate, hostZones } from "../steps";
import { Button, Checkbox, LinkButton, Panel, RadioCards, SelectField, TextField, useFocusInvalid, useSay, type Runner } from "../ui";
import { Instruction } from "./connect";

interface Base {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
}

interface Field {
  key: string;
  label: string;
  missing: string;
  secret: boolean;
}
const TOKEN: Field[] = [{ key: "token", label: "API token", missing: "Paste the token.", secret: true }];

const GUIDES: Record<DnsProviderId, { link: LinkId; open: string; title: string; text: ReactNode; fields: Field[] }> = {
  cloudflare: {
    link: "cloudflare-tokens", open: "Open the API tokens page", title: "Create a token", fields: TOKEN,
    text: (
      <>
        Choose <b>Create Token</b>, then the template <b>Edit zone DNS</b>. Under Permissions, add a second line: <b>Zone</b>, <b>Zone</b>, <b>Read</b>.
        Under Zone Resources, choose your domain. Then create the token.
      </>
    ),
  },
  godaddy: {
    link: "godaddy-tokens", open: "Open the access tokens page", title: "Create a personal access token", fields: TOKEN,
    text: <>Sign in with the account that has the domain. Give the token the scopes <b>domains.domain:read</b> and <b>domains.dns:update</b>.</>,
  },
  route53: {
    link: "aws-keys", open: "Open the IAM users page", title: "Create an access key",
    text: (
      <>
        Create a user in the AWS account that manages the domain, and attach the policy <b>AmazonRoute53FullAccess</b>. Open the user,
        choose <b>Security credentials</b>, then <b>Create access key</b>.
      </>
    ),
    fields: [
      { key: "accessKeyId", label: "Access key ID", missing: "Paste the access key ID.", secret: false },
      { key: "secretAccessKey", label: "Secret access key", missing: "Paste the secret access key.", secret: true },
    ],
  },
  digitalocean: {
    link: "do-token", open: "Open the API tokens page", title: "Generate a token", fields: TOKEN,
    text: <>Choose <b>Generate New Token</b>, then <b>Custom Scopes</b>, and allow everything under <b>domain</b>.</>,
  },
  hetzner: {
    link: "hetzner-console", open: "Open Hetzner Console", title: "Generate a token", fields: TOKEN,
    text: <>Open the project that has your domain. Choose <b>Security</b>, <b>API tokens</b>, <b>Generate API token</b>, and allow <b>Read &amp; Write</b>.</>,
  },
  porkbun: {
    link: "porkbun-keys", open: "Open the API access page", title: "Create an API key",
    text: <>Create a key there. Then open the details of your domain at Porkbun and turn on <b>API Access</b>.</>,
    fields: [
      { key: "apiKey", label: "API key", missing: "Paste the API key.", secret: true },
      { key: "secretKey", label: "Secret key", missing: "Paste the secret key.", secret: true },
    ],
  },
};

const NO_ERRORS: Record<string, string> = {};

/** The sign-in details for one provider, and the call that checks them. */
function useDnsForm({ api, runner, view }: Base, provider: DnsProviderId) {
  const [entered, setEntered] = useState<Partial<Record<DnsProviderId, Record<string, string>>>>({});
  const [missing, setMissing] = useState({ provider, errors: NO_ERRORS });
  const [remember, setRemember] = useState(false);
  const saved = useSavedKeys(api, view.id, provider, view.dnsConnected.includes(provider));
  const values = entered[provider] ?? {};
  const errors = missing.provider === provider ? missing.errors : NO_ERRORS;
  useFocusInvalid(errors);
  const connect = async (): Promise<DnsZone[] | null> => {
    const everywhere: [everywhere?: boolean] = saved.sharedWith.length > 0 ? [saved.everywhere] : [];
    const { from } = saved;
    if (from !== null) {
      saved.pick(from);
      const result = await runner.call("dns", () => api.connectDnsSaved(view.id, provider, from, ...everywhere));
      if (!result?.ok) return null;
      saved.reload();
      return result.value;
    }
    const { fields } = GUIDES[provider];
    const empty = Object.fromEntries(fields.filter((f) => !values[f.key]?.trim()).map((f) => [f.key, f.missing]));
    setMissing({ provider, errors: empty });
    if (Object.keys(empty).length > 0) return null;
    const credentials = { provider, ...Object.fromEntries(fields.map((f) => [f.key, values[f.key]!.trim()])) } as DnsCredentials;
    const result = await runner.call("dns", () => api.connectDns(view.id, credentials, remember, ...everywhere));
    if (!result?.ok) return null;
    saved.reload();
    setEntered({});
    return result.value;
  };
  return {
    provider, saved, values, errors, remember, setRemember, connect,
    set: (key: string, value: string) => setEntered((all) => ({ ...all, [provider]: { ...all[provider], [key]: value } })),
  };
}
type DnsForm = ReturnType<typeof useDnsForm>;

function DnsFields({ api, runner, info, form, onConnect }: Pick<Base, "api" | "runner"> & { info: AppInfo | null; form: DnsForm; onConnect: () => void }) {
  const say = useSay();
  const { provider } = form;
  const guide = GUIDES[provider];
  const busy = runner.busy !== null;
  if (form.saved.loading) return <p className="muted" role="status">Looking for saved keys…</p>;
  return (
    <>
      <SavedKeyChoice saved={form.saved} account={`${DNS_NAMES[provider]} key`} disabled={busy} />
      {form.saved.from === null && (
        <>
          <ol className="instructions">
            <Instruction title={guide.title}>
              <p>{guide.text}</p>
              <LinkButton api={api} link={guide.link} runner={runner}>{guide.open}</LinkButton>
            </Instruction>
            <Instruction title="Copy it and paste it here">
              {guide.fields.map((f) => (
                <TextField
                  key={`${provider}-${f.key}`} label={f.label} secret={f.secret} value={form.values[f.key] ?? ""} error={form.errors[f.key]}
                  onChange={(value) => form.set(f.key, value)}
                />
              ))}
            </Instruction>
          </ol>
          <Checkbox
            label={say("Remember on this computer")} checked={form.remember} onChange={form.setRemember} disabled={!info?.canRemember}
            hint={info && !info.canRemember
              ? "This computer has no protected place to keep sign-in details, so the app asks for them each time you open it."
              : "Kept encrypted, and offered for your next server. If you leave this off, the app asks again when it has to change or delete the record later."}
          />
        </>
      )}
      <ReplaceEverywhere saved={form.saved} />
      <Button onClick={onConnect} disabled={busy}>{runner.busy === "dns" ? "Connecting…" : `Connect to ${DNS_NAMES[provider]}`}</Button>
    </>
  );
}

/** Connecting again, where nothing has to be chosen. `attempt`: grows each time the user tries again. */
export function DnsConnect({ info, provider, attempt, ...base }: Base & { info: AppInfo | null; provider: DnsProviderId; attempt: number }) {
  const form = useDnsForm(base, provider);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const name = DNS_NAMES[provider];
  const connect = () => { setConnectedAt(null); void form.connect().then((zones) => { if (zones) setConnectedAt(attempt); }); };
  // These fields are inside a page whose main action is another one.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    if (base.runner.busy === null) connect();
  };
  return (
    <>
      {connectedAt === attempt && <p role="status">Connected to {name}. Now try again.</p>}
      <details onKeyDown={onKeyDown}>
        <summary>Connect to {name} again</summary>
        <DnsFields {...base} info={info} form={form} onConnect={connect} />
      </details>
    </>
  );
}

type ZoneList = { zones: DnsZone[] } | { error: UserError };
const UNKNOWN: UserError = { title: "Your domains could not be loaded.", hint: "Check your internet connection, then try again." };

/** `start`: the choice made so far, stored or not. `errors`: what the app said about it. */
export function useDnsChoice(base: Base & { domain: string; start: Pick<DeploymentSettings, "domain" | "dnsHost">; errors: FieldErrors }) {
  const { api, runner, view, domain, errors } = base;
  const [start] = useState(base.start);
  const saved = start.dnsHost;
  // An answer to the error is a new choice of provider, or new sign-in details.
  const [answered, setAnswered] = useState<FieldErrors | null>(null);
  const refused = answered === errors ? undefined : errors.dnsHost;
  const [byApp, setByApp] = useState(saved !== null);
  const [picked, setPicked] = useState<DnsProviderId | null>(saved?.provider ?? null);
  const [detected, setDetected] = useState<{ domain: string; by: DnsProviderId | "other" | null } | null>(null);
  const [lists, setLists] = useState<Partial<Record<DnsProviderId, ZoneList>>>({});
  const [zoneId, setZoneId] = useState<string | null>(null);
  const [proxy, setProxy] = useState<boolean | null>(null);
  const [again, setAgain] = useState(false);
  const [problems, setProblems] = useState(NO_ERRORS);
  useFocusInvalid(problems);
  const clear = () => setProblems(NO_ERRORS);

  const runs = detected?.domain === domain ? detected.by : null;
  const provider = picked ?? (runs !== null && runs !== "other" ? runs : null);
  const form = useDnsForm(base, provider ?? "cloudflare");
  const connected = provider !== null && view.dnsConnected.includes(provider);
  const list = provider === null ? undefined : lists[provider];

  useEffect(() => {
    if (!domain.includes(".")) return;
    let live = true;
    const timer = setTimeout(() => {
      // Only a suggestion: without it, the user picks the provider.
      api.detectDns(domain).then((by) => {
        if (!live) return;
        setDetected({ domain, by });
        if (by !== null && by !== "other") setProblems(NO_ERRORS);
      }, () => {});
    }, 500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, domain]);

  const load = byApp && connected && !list;
  useEffect(() => {
    if (!load) return;
    let live = true;
    const put = (value: ZoneList) => { if (live) setLists((all) => ({ ...all, [provider!]: value })); };
    api.dnsZones(view.id, provider!).then((r) => put(r.ok ? { zones: r.value } : { error: r.error }), () => put({ error: UNKNOWN }));
    return () => { live = false; };
  }, [api, view.id, provider, load]);

  const savedHere = saved !== null && saved.provider === provider ? saved : null;
  const isProxied = (zone: DnsZone | null): boolean => provider === "cloudflare"
    && (proxy ?? (savedHere && domain === start.domain ? savedHere.proxied : zone === null || hasProxyCertificate(domain, zone)));
  const hostIn = (zones: DnsZone[]): DnsHost | null => {
    const fitting = hostZones(domain, zones);
    // With several of one name, only the user can say which one is live. A choice made before stays.
    const zone = fitting.find((z) => z.id === zoneId) ?? fitting.find((z) => z.id === savedHere?.zone.id) ?? (fitting.length === 1 ? fitting[0]! : null);
    return provider && zone ? { provider, zone, proxied: isProxied(zone) } : null;
  };

  const zones = list && "zones" in list ? list.zones : null;
  const same = zones ? hostZones(domain, zones) : [];
  const host = zones && hostIn(zones);
  // The app can't ask the provider right now. What was saved may still be right, so it is not dropped.
  const kept = !zones && savedHere && domain === start.domain && !(refused && !connected)
    ? { ...savedHere, proxied: isProxied(savedHere.zone) } : null;
  const loading = load;
  /** The fields for the sign-in details are on the screen. */
  const asking = provider !== null && !loading && (again || (!zones && !kept));
  const proxied = (host ?? kept)?.proxied ?? isProxied(null);

  const connect = async (): Promise<DnsZone[] | null> => {
    clear();
    const found = await form.connect();
    if (found && provider) {
      setLists((all) => ({ ...all, [provider]: { zones: found } }));
      setAgain(false);
      // A suggestion goes with the domain. An account the user has connected does not.
      setPicked(provider);
      setAnswered(errors);
    }
    return found;
  };

  /** What to save. Undefined: something is missing, and the screen says what. */
  const resolve = async (): Promise<DnsHost | null | undefined> => {
    clear();
    if (!byApp) return null;
    // The domain field has its own message.
    if (domain === "") return null;
    if (!provider) {
      setProblems({ provider: "Choose where your domain is managed." });
      return undefined;
    }
    const pick = (fitting: DnsZone[]) => setProblems(fitting.length > 1
      ? { zone: "Choose one of them." }
      : { provider: "Connect the account that manages this domain, or choose another provider." });
    const typed = asking && (form.saved.from !== null || Object.values(form.values).some((v) => v.trim() !== ""));
    if (!typed && (host ?? kept)) return host ?? kept;
    if (!typed && !again && zones) {
      pick(same);
      return undefined;
    }
    const found = await connect();
    if (!found) return undefined;
    const now = hostIn(found);
    if (!now) pick(hostZones(domain, found));
    return now ?? undefined;
  };

  return {
    byApp, provider, runs, connected, loading, asking, refused, zones, same, zone: host?.zone ?? null, host, kept, proxied, again, form, problems, connect, resolve,
    failure: list && "error" in list ? list.error : null,
    /** Changes when another answer would be saved. */
    key: JSON.stringify([byApp, provider, zoneId, proxy]),
    retry: () => setLists((all) => ({ ...all, [provider!]: undefined })),
    setAgain, setProxy,
    setZoneId: (id: string) => { clear(); setZoneId(id); },
    setByApp: (on: boolean) => { clear(); setByApp(on); },
    pick: (id: DnsProviderId) => { clear(); setAgain(false); setAnswered(errors); runner.setError(null); setPicked(id); },
  };
}

export function DnsChoice({ api, runner, view, info, domain, choice, limit }: Base & {
  info: AppInfo | null; domain: string; choice: ReturnType<typeof useDnsChoice>;
  /** Whether only Cloudflare may connect to the server. */
  limit: { on: boolean; onChange: (on: boolean) => void };
}) {
  const { byApp, provider, runs, zones, same, host, kept, form, failure, problems, asking, refused: error } = choice;
  const suggested = runs !== null && runs !== "other";
  const name = provider ? DNS_NAMES[provider] : "";
  const zone = (host ?? kept)?.zone;
  return (
    <>
      <RadioCards
        legend="Address record" hint="One record at the company that manages your domain makes the address lead to your server."
        value={byApp ? "app" : "self"} onChange={(v) => choice.setByApp(v === "app")}
        choices={[
          {
            value: "app", title: "Let the app write it", ...(suggested ? { badge: `Works with ${DNS_NAMES[runs]}` } : {}),
            text: `You connect the account that manages your domain. Works with ${DNS_PROVIDER_IDS.map((id) => DNS_NAMES[id]).join(", ")}.`,
          },
          { value: "self", title: "I add it myself", text: "After you deploy, the app shows the exact record to add. Works with every provider." },
        ]}
      />
      {error && !byApp && <p className="field-error" role="alert">{error}</p>}
      {byApp && (
        <Panel title="Where your domain is managed">
          <SelectField
            label="DNS provider" value={provider ?? ""} error={problems.provider ?? error} onChange={(id) => choice.pick(id as DnsProviderId)}
            hint={suggested ? `The name servers of ${domain} belong to ${DNS_NAMES[runs]}.` : "Often the company you bought the domain from."}
            choices={DNS_PROVIDER_IDS.map((id) => ({ value: id, label: DNS_NAMES[id] }))}
          />
          {provider && runs !== null && runs !== provider && (
            <Panel tone="warn">
              <p>
                {domain} does not use the name servers of {name}, but {runs === "other" ? "those of a company the app can't write to" : `those of ${DNS_NAMES[runs]}`}.
                A record at {name} has no effect until that changes.
              </p>
            </Panel>
          )}
          {choice.loading && <p className="muted" role="status">Looking for your domains at {name}…</p>}
          {failure && (
            <>
              <p className="field-error" role="alert">{failure.title} {failure.hint}</p>
              <Button onClick={choice.retry} disabled={runner.busy !== null}>Look again</Button>
            </>
          )}
          {!choice.loading && !choice.again && (zones || kept) && (
            <>
              {same.length > 1 && (
                <SelectField
                  label="Zone" value={choice.zone?.id ?? ""} error={problems.zone} onChange={choice.setZoneId}
                  hint={`This account has ${same.length} zones named ${same[0]!.name}. Choose the one whose name servers your domain uses.`}
                  choices={same.map((z) => ({ value: z.id, label: z.id }))}
                />
              )}
              {host ? <p role="status">Connected to {name}. The app writes the record for <b>{domain}</b> in <b>{host.zone.name}</b>.</p>
                : zones ? same.length === 0 && (
                  <p className="field-error" role="alert">
                    {domain === "" ? "Enter the domain above." : `${domain} is not in this ${name} account.`}
                    {zones.length > 0 ? ` It has ${zones.slice(0, 10).map((z) => z.name).join(", ")}${zones.length > 10 ? " and more" : ""}.` : " The app sees no domains there."}
                  </p>
                ) : <p>This stays as you saved it: the app can't look up your domains at {name} right now. Connect again before you change the address.</p>}
              <Button onClick={() => choice.setAgain(true)} disabled={runner.busy !== null}>Connect with different details</Button>
            </>
          )}
          {asking && <DnsFields api={api} runner={runner} info={info} form={form} onConnect={() => void choice.connect()} />}
          {provider === "cloudflare" && zone && (
            <>
              <Checkbox
                label="Use Cloudflare's proxy" checked={choice.proxied} onChange={choice.setProxy}
                hint="Visitors connect to Cloudflare, which filters attacks, and not directly to your server. In Cloudflare, open SSL/TLS for the domain and set the encryption mode to Full (strict): with another mode the site may not open."
              />
              {choice.proxied && view.canLimitWeb && (
                <Checkbox
                  label="Only let Cloudflare connect to the server" checked={limit.on} onChange={limit.onChange}
                  hint="Otherwise, anyone who knows the server's own address can go around Cloudflare. The app closes the firewall once the site opens through Cloudflare. If you later turn the proxy off in Cloudflare itself, the site stops working until you open the firewall here."
                />
              )}
              {choice.proxied && view.target !== "server" && !view.canLimitWeb && (
                <p className="hint">Anyone who knows the server's own address can still go around Cloudflare. After an update of the server, you can let only Cloudflare connect.</p>
              )}
              {choice.proxied && view.target === "server" && (
                <p className="hint">Anyone who knows the server's own address can still go around Cloudflare. To prevent that, limit ports 80 and 443 to Cloudflare's addresses in your server's firewall.</p>
              )}
              {choice.proxied && !hasProxyCertificate(domain, zone) && (
                <Panel tone="warn">
                  <p>
                    Cloudflare's free certificates are for {zone.name} and names directly in front of it, not for {domain}. With the proxy on, the site
                    opens only if you have a certificate for {domain} at Cloudflare. Otherwise, use a shorter address or turn the proxy off.
                  </p>
                </Panel>
              )}
            </>
          )}
        </Panel>
      )}
    </>
  );
}
