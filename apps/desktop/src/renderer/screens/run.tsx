// The screens of a deployment that is under way, finished or in trouble.
import { useState } from "react";
import { DNS_NAMES, type AppInfo, type DeployerApi, type DeploymentView, type Finishing, type SourceView, type UserError, type WebLimitState } from "../../shared/contract";
import { hasSignInChoice, isClosed, isDeleted, liveDomain, TARGETS, whatOf } from "../steps";
import { Button, CopyRow, Dialog, ErrorPanel, Page, Panel, Progress, StateMark, TextField, useSay, type PageAction, type Runner } from "../ui";
import { DnsConnect } from "./dns";
import { CheckForUpdates, LastCheck, shortRepository } from "./source";

interface Props {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
}

export function Deploying({ runner, view }: Props) {
  const say = useSay();
  // On a server the user has, the installation itself is one of these steps.
  const long = view.target === "server";
  return (
    <Page
      title={runner.busy === "ssh" ? "Changing remote access" : runner.busy === "limit" ? "Opening the firewall" : "Deploying"} error={runner.error}
      lead={say(`${long ? `Installing ${whatOf(view).name} can take up to 15 minutes.` : "This takes a few minutes."} You can keep using your computer, but keep this app open until it is done.`)}
    >
      <Progress steps={view.progress} activeHint={long ? "In progress. This can take up to 15 minutes." : undefined} />
    </Page>
  );
}

export function Removing({ runner, view }: Props) {
  const say = useSay();
  return (
    <Page title={`Deleting ${view.settings.domain}`} error={runner.error} lead={say("This takes a few minutes. Keep this app open until it is done.")}>
      <Progress steps={view.progress} />
    </Page>
  );
}

// --- Finishing -------------------------------------------------------------

/** What to type when the provider's form already adds the zone. True whatever the zone is. */
function shortNames(domain: string): { page: string; name: string }[] {
  const dot = domain.indexOf(".");
  const parent = domain.slice(dot + 1);
  const whole = { page: domain, name: "@" };
  return parent.includes(".") ? [{ page: parent, name: domain.slice(0, dot) }, whole] : [whole];
}

function Dns({ api, runner, view, info, finishing }: Props & { info: AppInfo | null; finishing: Finishing }) {
  const domain = liveDomain(view);
  const { dns, publicIp } = finishing;
  const { host } = dns;
  const [attempt, setAttempt] = useState(0);
  const problem = dns.state === "resolved" ? null : dns.problem;
  const mark = dns.state === "resolved" ? "done" : (dns.state === "wrong" && !dns.automatic) || problem ? "failed" : "active";
  const written = dns.automatic && !problem;
  const title = problem ? "The app could not write the address record" : {
    waiting: dns.automatic ? "Waiting for the address to work" : "Add this record for your domain",
    proxied: "Waiting for the site to open through Cloudflare",
    resolved: "The address points at your server",
    wrong: written ? "Waiting for the new address to take over" : "The address points somewhere else",
  }[dns.state];
  return (
    <section className="panel task">
      <h2><StateMark state={mark} /> {title}</h2>
      {dns.state === "resolved" && <p>{domain} leads to your server at {publicIp}.</p>}
      {problem && (
        <>
          <p><b>{problem.title}</b> {problem.hint}</p>
          {problem.detail && <details><summary>Show details</summary><pre tabIndex={0}>{problem.detail}</pre></details>}
          <Button onClick={() => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }} disabled={runner.busy !== null}>Write the record again</Button>
          {host && <DnsConnect api={api} runner={runner} view={view} info={info} provider={host.provider} attempt={attempt} />}
          <p>You can also add it yourself where you manage your domain. The app notices by itself.</p>
        </>
      )}
      {dns.state === "proxied" && (
        <p>
          {domain} goes through Cloudflare's proxy. It opens once the server is ready, if two things are right in Cloudflare: under SSL/TLS, the
          encryption mode is <b>Full (strict)</b>, and the record for {domain} has the value <b>{publicIp}</b>. If it has not opened 15 minutes after
          {" "}{whatOf(view).name} is installed, turn the proxy off for this record, and turn it back on when the site is up.
        </p>
      )}
      {dns.state === "wrong" && written && (
        <p>
          The app has written the record. {domain} still leads to <b>{dns.found.join(", ")}</b>, because an old answer can stay in use for a while,
          sometimes for hours. If it does not change, compare the record with these values.
        </p>
      )}
      {dns.state === "wrong" && !written && (
        <p className="found">
          {domain} leads to <b>{dns.found.join(", ") || "another address"}</b>, not to <b>{publicIp}</b>. Change
          the record so that it has only the value below. Cloudflare's proxy can stay on. Another company's proxy has to be off.
        </p>
      )}
      {dns.state === "waiting" && !problem && (dns.automatic
        ? (
          <p>
            The app sees to the address record. It usually works within a few minutes.
            {host && ` If it takes more than an hour, check that ${host.zone.name} uses the name servers of ${DNS_NAMES[host.provider]}.`}
          </p>
        )
        : <p>Open the DNS settings where you manage your domain, and add a record with these values. The app notices by itself, usually within a few minutes, but it can take up to an hour or more.</p>)}
      {(problem || (dns.state !== "resolved" && dns.state !== "proxied" && (!dns.automatic || dns.state === "wrong"))) && (
        <>
          <dl className="copy-list">
            <CopyRow api={api} runner={runner} label="Type" value="A" copy={false} />
            <CopyRow api={api} runner={runner} label="Name" value={domain} />
            <CopyRow api={api} runner={runner} label="Value" value={publicIp} />
          </dl>
          <div className="hint">
            <p>Some providers add the domain to the name for you. There, enter a shorter name:</p>
            <ul>
              {shortNames(domain).map(({ page, name }) => (
                <li key={page}>if you are on the settings page for {page}, enter <b className="code-inline">{name}</b></li>
              ))}
            </ul>
            <p>At Cloudflare, you can turn the proxy on for this record. Then also set the SSL/TLS encryption mode to Full (strict).</p>
          </div>
        </>
      )}
    </section>
  );
}

function FinishingTasks(props: Props & { info: AppInfo | null; finishing: Finishing }) {
  const { view, finishing: { install, site } } = props;
  const { name } = whatOf(view);
  return (
    <>
      <Dns {...props} />
      <section className="panel task">
        <h2><StateMark state={install.state} /> Install {name}</h2>
        {install.state === "active" && <p>The server is installing {name}. This can take up to 15 minutes.</p>}
        {install.state === "failed" && (
          <p>
            The installation stopped.{install.lines.length > 0 && " The log below shows where."}
            {view.stage === "failed" && " When you try again, the app runs the installation again."}
          </p>
        )}
        {install.lines.length > 0 && (
          <details>
            <summary>Show the installation log</summary>
            <pre tabIndex={0}>{install.lines.join("\n")}</pre>
          </details>
        )}
      </section>
      <section className="panel task">
        <h2><StateMark state={site.state} /> Open the site securely</h2>
        <p>{site.state === "done"
          ? `https://${liveDomain(props.view)} is up.`
          : `Once the address works and ${name} is installed, the server gets a security certificate by itself.`}</p>
      </section>
    </>
  );
}

const leftovers = (view: DeploymentView) => view.target === "server"
  ? "Parts of the installation may already be on your server. If you don't want to continue, delete the deployment."
  : `Parts of the deployment may already exist in your ${TARGETS[view.target].account} and cost money. If you don't want to continue, delete it.`;

/** Saved edits the server does not have yet. */
const Undeployed = ({ runner, onDiscard, label = "Drop the changes" }: { runner: Runner; onDiscard: () => void; label?: string }) => (
  <Panel tone="note" title="Some changes are not deployed">
    <p>These changes have not reached the server. You can drop them and leave it as it is.</p>
    <Button onClick={onDiscard} disabled={runner.busy !== null}>{label}</Button>
  </Panel>
);

export function Finish(props: Props & { info: AppInfo | null; onChange: () => void; onDelete: () => void; onDiscard: () => void; onAbandon: () => void }) {
  const { api, runner, view, onChange, onDelete, onDiscard, onAbandon } = props;
  const { finishing } = view;
  const { ownerLink } = view.about;
  const up = finishing?.site.state === "done" && (finishing.setupLinkReady || !ownerLink);
  return (
    <Page
      title="Finish setting up" error={runner.error ?? view.problem}
      lead={finishing && finishing.dns.state === "proxied" && !finishing.dns.problem
        ? "Check two settings in Cloudflare. The rest happens by itself."
        : !finishing || finishing.dns.state === "resolved" || (finishing.dns.automatic && !finishing.dns.problem)
        ? "Nothing to do for now. The app checks each part and tells you when it is ready."
        : "One part needs you: the address record. The rest happens by itself."}
      back={{ label: "Change settings", onClick: onChange, disabled: runner.busy !== null }}
      primary={{
        label: ownerLink ? "Create your owner account" : `Open ${whatOf(view).name}`, disabled: !up || runner.busy !== null,
        onClick: () => void (ownerLink ? runner.call("setup", () => api.openSetupLink(view.id)) : runner.call("open", () => api.openSite(view.id))),
      }}
    >
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      {finishing ? <FinishingTasks {...props} finishing={finishing} /> : <p className="muted">Checking the server…</p>}
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {!up && ownerLink && <p className="muted">If you don't have an owner account yet, you can create it when all three are done.</p>}
      <details>
        <summary>I want to stop</summary>
        <p>{leftovers(view)}</p>
        <Button kind="danger" onClick={onDelete} disabled={runner.busy !== null}>Delete…</Button>
      </details>
    </Page>
  );
}

// --- Failed ----------------------------------------------------------------

const UNKNOWN: UserError = { title: "Something stopped the last step.", hint: "Try again. If it stops at the same place, change the settings." };

export function Failed(props: Props & {
  onRetry: () => void; onChange: () => void; onDelete: () => void; onAllow: () => void; onOpen: () => void; onDiscard: () => void; onConnect: () => void;
  onAbandon: () => void; info: AppInfo | null;
}) {
  const { api, runner, view, onRetry, onChange, onDelete, onAllow, onOpen, onDiscard, onConnect, onAbandon } = props;
  const busy = runner.busy !== null;
  const say = useSay();
  if (view.removalFailed) return <RemovalFailed {...props} />;
  if (isDeleted(view)) return <DnsLeft {...props} />;
  return (
    <Page
      title={view.finishing ? "The site is not up yet" : view.hasResources ? "The last step did not finish" : "The plan could not be checked"}
      error={runner.error ?? view.problem}
      back={{ label: "Change settings", onClick: onChange, disabled: busy }}
      primary={{ label: "Try again", onClick: onRetry, disabled: busy }}
    >
      <ErrorPanel error={view.error ?? UNKNOWN} />
      {view.finishing && <FinishingTasks {...props} finishing={view.finishing} />}
      {view.finishing && view.target !== "server" && (
        <Panel title="If the app can't reach the server">
          <p>{say("Your internet address may have changed, for example because you moved to another network. The server only lets the app in from the address it knows.")}</p>
          <Button onClick={onAllow} disabled={busy}>{say("Allow this computer")}</Button>
        </Panel>
      )}
      {view.finishing && isClosed(view) && (
        <Panel title="If the site no longer goes through Cloudflare">
          <p>The server lets only Cloudflare connect. If you turned the proxy off in Cloudflare, nobody can open the site until you let everyone connect.</p>
          <Button onClick={onOpen} disabled={busy}>Open to everyone</Button>
        </Panel>
      )}
      {view.hasResources && view.canDiscard && (
        <Undeployed runner={runner} onDiscard={onDiscard} label={view.finishing ? undefined : "Go back to the running server"} />
      )}
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.hasResources ? (
        <Panel title="If you want to stop">
          <p>{leftovers(view)}</p>
          <Button kind="danger" onClick={onDelete} disabled={busy}>Delete…</Button>
        </Panel>
      ) : (
        <Panel title="If you want to stop">
          <p>Nothing was created, so you can simply remove this deployment from the list.</p>
          <Button onClick={() => void runner.call("forget", () => api.forget(view.id))} disabled={busy}>Remove from list</Button>
        </Panel>
      )}
    </Page>
  );
}

const providersOf = (view: DeploymentView) => [...new Set(view.dnsLeft.map((left) => left.provider))];

/** The site has a new name, and the record of the old one is still there. */
function OldRecords({ api, runner, view, info }: Props & { info: AppInfo | null }) {
  const [attempt, setAttempt] = useState(0);
  if (view.dnsLeft.length === 0) return null;
  return (
    <Panel tone="warn" title="An old address still leads to this server">
      <p>The app could not delete the record for {view.dnsLeft.map((left) => `${left.domain} at ${DNS_NAMES[left.provider]}`).join(", ")}.</p>
      <Button onClick={() => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }} disabled={runner.busy !== null}>
        Delete the old record
      </Button>
      {providersOf(view).map((provider) => (
        <DnsConnect key={provider} api={api} runner={runner} view={view} info={info} provider={provider} attempt={attempt} />
      ))}
    </Panel>
  );
}

/** Only address records are left of the deployment. */
function DnsLeft({ api, runner, view, info }: Props & { info: AppInfo | null }) {
  const busy = runner.busy !== null;
  const [attempt, setAttempt] = useState(0);
  return (
    <Page
      title="The address record is still there" error={runner.error}
      back={{ label: "Remove from list", onClick: () => void runner.call("forget", () => api.forget(view.id)), disabled: busy }}
      primary={{ label: "Try again", onClick: () => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }, disabled: busy }}
    >
      {view.error && !runner.error && <ErrorPanel error={view.error} />}
      <Panel title="Why it matters">
        <p>Your provider can give the old server's address to somebody else. The name would then lead to their server.</p>
      </Panel>
      <Panel title="If the app can't sign in">
        {providersOf(view).map((provider) => (
          <DnsConnect key={provider} api={api} runner={runner} view={view} info={info} provider={provider} attempt={attempt} />
        ))}
      </Panel>
      <Panel title="If you deleted the record yourself">
        <p>Then nothing is left to do, and you can remove the deployment from the list.</p>
      </Panel>
    </Page>
  );
}

/** A delete that stopped part-way. Everything here goes on deleting; nothing leads to a new plan. */
function RemovalFailed({ runner, view, onRetry, onConnect, onAbandon }: Props & { onRetry: () => void; onConnect: () => void; onAbandon: () => void }) {
  const busy = runner.busy !== null;
  const server = view.target === "server";
  return (
    <Page
      title="The deployment is not fully deleted" error={runner.error ?? view.problem}
      back={view.canAbandon ? { label: "Remove from list", onClick: onAbandon, disabled: busy } : undefined}
      primary={{ label: "Try again", onClick: onRetry, disabled: busy }}
    >
      <ErrorPanel error={view.error ?? { title: "Something stopped the delete.", hint: "Try again to delete the rest." }} />
      {view.canAbandon ? <Panel title="If the server is gone"><p>{goneText(view)}</p></Panel> : (
        <Panel title="What is left">
          <p>Parts of the deployment may still exist in your {TARGETS[view.target].account} and cost money. Trying again deletes the rest.</p>
        </Panel>
      )}
      <Panel title={server ? "If the app can't sign in to the server" : "If the app can't sign in to your account"}>
        <p>Connect again with new sign-in details, then try again.</p>
        <Button onClick={onConnect} disabled={busy}>Connect again</Button>
      </Panel>
    </Page>
  );
}

const goneText = (view: DeploymentView): string => (view.target === "server"
  ? "If you gave up the server, or it can't be reached any more, remove the deployment from the list instead. Nothing on the server is touched."
  : `If you already deleted everything in the console of your ${TARGETS[view.target].account}, remove the deployment from the list instead.`);

/** A delete could not even start, so the deployment is as it was. If its server is gone, only this is left. */
function ServerGone({ runner, view, onAbandon }: Pick<Props, "runner" | "view"> & { onAbandon: () => void }) {
  if (!view.canAbandon) return null;
  return (
    <Panel title="If the server is gone">
      <p>{goneText(view)}</p>
      <Button onClick={onAbandon} disabled={runner.busy !== null}>Remove from list</Button>
    </Panel>
  );
}

export function AbandonDialog({ api, runner, view, onClose }: Props & { onClose: () => void }) {
  return (
    <Dialog title={`Remove ${liveDomain(view)} from the list?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void runner.call("forget", () => api.forget(view.id, true)); }}>
        {view.target === "server" ? (
          <p>Nothing on the server is touched. If the server still runs, everything stays on it, but this app can't change or delete them any more. The key the app added for itself stays there too, and no longer opens anything.</p>
        ) : (
          <p>
            The app found nothing of this deployment in the connected account. Check your provider's console first: anything that is still there keeps
            costing money. After you remove the deployment from the list, the app can't delete anything of it any more.
          </p>
        )}
        {!view.settings.dnsZone && <p>The address record for {liveDomain(view)} stays too. If the server is gone, delete the record where you manage the domain.</p>}
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it</Button>
          <button type="submit" className="button danger-solid" disabled={runner.busy !== null}>Remove from list</button>
        </div>
      </form>
    </Dialog>
  );
}

// --- Ready -----------------------------------------------------------------

const BACKUPS = {
  digitalocean: "Nothing is backed up until you arrange it. In DigitalOcean, open Volumes and take a snapshot of the data disk regularly.",
  aws: "Nothing is backed up until you arrange it. In AWS, set up Data Lifecycle Manager to take snapshots of the data disk.",
  gcp: "Nothing is backed up until you arrange it. In Google Cloud, attach a snapshot schedule to the data disk.",
};

const LIMIT_TEXT: Record<WebLimitState, string> = {
  off: "Anyone who knows the server's own address can go around Cloudflare. You can let only Cloudflare connect.",
  unavailable: "Anyone who knows the server's own address can go around Cloudflare. After an update of the server, you can let only Cloudflare connect.",
  waiting: "The app lets only Cloudflare connect once the site has opened through Cloudflare for five minutes. Keep the app open until then. Until it is done, everyone can connect.",
  connect: "The app is to let only Cloudflare connect, but it is not signed in to your account. Until you connect, everyone can reach the server.",
  changing: "The app is changing the firewall and checking that the site still opens. Keep the app open.",
  stuck: "The app could not change the firewall, so everyone can connect.",
  unsure: "The app limited the server to Cloudflare, but has not seen the site open since. If the site does not open, let everyone connect.",
  on: "Only Cloudflare can connect to the server. Before you turn the proxy off in Cloudflare, open the server to everyone here.",
  outdated: "Only Cloudflare can connect to the server, but Cloudflare has added new addresses. Update the list, or some visitors may not reach the site.",
  bypassed: "The address no longer goes through Cloudflare, but the server lets only Cloudflare in, so nobody can open the site. Turn the proxy on again in Cloudflare, or open the server to everyone.",
  opening: "Everyone should be able to connect, but the last change did not finish. Until it does, the server may let only Cloudflare in.",
};
/** What brings the limit on, or up to date. */
const LIMIT_ACTION: Partial<Record<WebLimitState, string>> = {
  off: "Only let Cloudflare connect", connect: "Connect", stuck: "Try again", unsure: "Check now", outdated: "Update the list", bypassed: "Check again",
};

function WebLimit({ runner, view, state, onLimit }: Pick<Props, "runner" | "view"> & { state: WebLimitState; onLimit: (on: boolean) => void }) {
  const busy = runner.busy !== null || state === "changing";
  const action = LIMIT_ACTION[state];
  const say = useSay();
  return (
    <section>
      <div>
        <h2>Who can connect</h2>
        <p role={state === "bypassed" ? "alert" : "status"}>
          {say(LIMIT_TEXT[state])}
          {state === "unavailable" && !view.upgradeAvailable && " The app has no update for this server."}
        </p>
      </div>
      <div className="button-stack">
        {action && <Button onClick={() => onLimit(true)} disabled={busy}>{action}</Button>}
        {state === "waiting" && <Button onClick={() => onLimit(false)} disabled={busy}>Keep it open to everyone</Button>}
        {isClosed(view) && <Button onClick={() => onLimit(false)} disabled={busy}>Open to everyone</Button>}
      </div>
    </section>
  );
}

export function Manage({ api, runner, view, info, source, onSource, onChange, onDelete, onSsh, onLimit, onUpgrade, onDiscard, onAbandon }: Props & {
  onChange: () => void; onDelete: () => void; onSsh: (open: boolean) => void; onLimit: (on: boolean) => void; onUpgrade: () => void; onDiscard: () => void;
  onAbandon: () => void; info: AppInfo | null; source: SourceView | null; onSource: (source: SourceView) => void;
}) {
  const say = useSay();
  const what = whatOf(view);
  // The app refuses anything else while it changes the firewall.
  const busy = runner.busy !== null || view.webLimit === "changing";
  const cloud = view.target !== "server";
  const linkReady = view.finishing?.setupLinkReady === true;
  const open: PageAction = { label: `Open ${what.name}`, onClick: () => void runner.call("open", () => api.openSite(view.id)), disabled: busy };
  const setup: PageAction = {
    label: "Create your owner account", onClick: () => void runner.call("setup", () => api.openSetupLink(view.id)), disabled: busy,
  };
  const canRenew = !cloud || view.sshOpen;
  const bypassed = view.webLimit === "bypassed";
  const limit = view.webLimit && <WebLimit runner={runner} view={view} state={view.webLimit} onLimit={onLimit} />;
  return (
    <Page
      title={bypassed ? "Nobody can open your site" : "Your server is ready"}
      lead={bypassed
        ? <><b>https://{liveDomain(view)}</b> no longer goes through Cloudflare, and the server lets nobody else in.</>
        : <>{what.Name} is running at <b>https://{liveDomain(view)}</b>.</>}
      error={runner.error ?? view.problem} primary={linkReady ? setup : open} back={linkReady ? open : undefined}
    >
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      <OldRecords api={api} runner={runner} view={view} info={info} />
      {view.upgradeAvailable && (
        <Panel tone="note" title="An update is available">
          <p>
            {source && source.repository.toLowerCase() !== view.repository.toLowerCase()
              ? `This server was built from ${shortRepository(view.repository)}. The update brings it to the newest version in ${shortRepository(source.repository)}.`
              : source ? `${shortRepository(source.repository)} has a newer version on the branch ${source.branch}.` : "There is a newer version."}
            {" "}You see the plan before anything changes. Take a backup first.
          </p>
          <Button onClick={onUpgrade} disabled={busy}>Update</Button>
        </Panel>
      )}
      <div className="manage">
        {bypassed && limit}
        <section>
          <div>
            <h2>Updates</h2>
            {view.settings.image.kind === "custom"
              ? <p>This server runs an image that you chose. To move to another version, change the image in the settings.</p>
              : (
                <LastCheck
                  source={source}
                  found={view.upgradeAvailable ? "There is a newer version." : view.releaseCommit === source?.commit ? `${what.Name} is up to date.` : "No update found."}
                />
              )}
          </div>
          {view.settings.image.kind === "release" && <CheckForUpdates api={api} runner={runner} products={[view.product]} onSource={onSource} disabled={busy} />}
        </section>
        {view.about.ownerLink && <section>
          <div>
            <h2>Owner account</h2>
            <p>
              {linkReady
                ? "Create it now if you have not yet. The link works once, for 24 hours."
                : "If you have not created it yet, get a new one-time link."}
              {" "}Getting a new link restarts {what.name}, which takes a few seconds.
              {!canRenew && say(" Allow this computer first.")}
            </p>
          </div>
          <Button onClick={() => void runner.call("renew", () => api.renewSetupLink(view.id))} disabled={busy || !canRenew}>
            {runner.busy === "renew" ? "Getting a link…" : "Get a new link"}
          </Button>
        </section>}
        {cloud && (
          <section>
            <div>
              <h2>Remote access</h2>
              <p>{say(view.sshOpen
                ? `${view.about.ownerLink ? "The app uses this only to get setup links. Once you have your owner account" : "The app used this to set up the server. Now that it runs"}, it is safer to turn it off. If your internet address changed, allow this computer again.`
                : `Nobody can sign in to the server itself.${view.about.ownerLink ? " Allow this computer when you need a new setup link." : ""}`)}</p>
            </div>
            <div className="button-stack">
              {view.sshOpen && <Button onClick={() => onSsh(false)} disabled={busy}>Turn off remote access</Button>}
              <Button onClick={() => onSsh(true)} disabled={busy}>{say("Allow this computer")}</Button>
            </div>
          </section>
        )}
        {!bypassed && limit}
        <section>
          <div>
            <h2>Settings</h2>
            <p>Change the address, {[...(cloud ? ["size"] : []), ...(cloud && !view.diskFixed ? ["disk"] : []), ...(view.product === "deployer" ? ["networks"] : [])].map((part) => `${part}, `).join("")}or {hasSignInChoice(view.about) ? "sign-in" : "your answers"}. You see the plan before anything changes.</p>
          </div>
          <Button onClick={onChange} disabled={busy}>Change settings</Button>
        </section>
        <section>
          <div>
            <h2>Backups</h2>
            <p>{view.target === "server" ? `Nothing is backed up until you arrange it. Include the folder ${view.about.dataFolder} in your server's backups.` : BACKUPS[view.target]}</p>
          </div>
        </section>
        <section>
          <div>
            <h2>This deployment's record</h2>
            <p>{info?.edition === "server"
              ? "This Deployer holds the only record of what it created. Back up its server: without the record, nothing can change or delete this deployment."
              : "This folder holds the only record of what the app created. Keep it, and back it up: without it, the app can't change or delete this deployment."}</p>
          </div>
          {info?.edition !== "server" && <Button onClick={() => runner.quiet(api.revealFolder(view.id))}>Show the folder</Button>}
        </section>
        <section>
          <div>
            <h2>Delete</h2>
            <p>{cloud ? `Deletes the server and ${view.product === "draftmesh" ? "its documents" : "everything on it"} for good.` : `Stops ${what.name}. ${what.kept} stay on the server.`}</p>
          </div>
          <Button kind="danger" onClick={onDelete} disabled={busy}>Delete…</Button>
        </section>
      </div>
    </Page>
  );
}

export function DeleteDialog({ api, runner, view, onClose }: Props & { onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const { domain, dnsZone } = view.settings;
  const matches = typed === domain && domain !== "";
  const destroy = async () => {
    const result = await runner.call("destroy", () => api.destroy(view.id, typed));
    if (result?.ok) onClose();
  };
  return (
    <Dialog title={`Delete ${domain}?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (matches && runner.busy === null) void destroy(); }}>
        {view.target === "server" ? (
          <p>{whatOf(view).Name} is stopped and the site goes offline. {whatOf(view).kept} stay on the server, in the folder {view.about.dataFolder}.</p>
        ) : view.product === "deployer" ? (
          <p><b>The Deployer and its records are lost for good.</b> The servers it set up keep running, but nothing can update or delete them for you any more. Delete those you don't need there first.</p>
        ) : (
          <p><b>The server and {view.product === "draftmesh" ? "every document" : "everything"} on it are lost for good.</b> This can't be undone. Export or back up anything you want to keep first.</p>
        )}
        {view.target === "aws" && <p>AWS keeps one last snapshot of the data disk in your account, and charges for it until you delete it there.</p>}
        {view.ownsDnsRecord && <p>The app also deletes the address record it made for {liveDomain(view)}.</p>}
        {!dnsZone && !view.ownsDnsRecord && <p>Afterwards, remove the address record for {liveDomain(view)} where you manage the domain.</p>}
        {runner.error && <ErrorPanel error={runner.error} />}
        <TextField label={`Type ${domain} to confirm`} value={typed} onChange={setTyped} autoFocus />
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it</Button>
          <button type="submit" className="button danger-solid" disabled={!matches || runner.busy !== null}>Delete</button>
        </div>
      </form>
    </Dialog>
  );
}
