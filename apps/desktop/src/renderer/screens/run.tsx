// The screens of a deployment that is under way, finished or in trouble.
import { useState } from "react";
import type { DeployerApi, DeploymentView, Finishing, UserError } from "../../shared/contract";
import { liveDomain, TARGETS } from "../steps";
import { Button, CopyRow, Dialog, ErrorPanel, Page, Panel, Progress, StateMark, TextField, type PageAction, type Runner } from "../ui";

interface Props {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
}

export function Deploying({ runner, view }: Props) {
  // On a server the user has, the installation itself is one of these steps.
  const long = view.target === "server";
  return (
    <Page
      title={runner.busy === "ssh" ? "Changing remote access" : "Deploying"} error={runner.error}
      lead={`${long ? "Installing DraftMesh can take up to 15 minutes." : "This takes a few minutes."} You can keep using your computer, but keep this app open until it is done.`}
    >
      <Progress steps={view.progress} activeHint={long ? "In progress. This can take up to 15 minutes." : undefined} />
    </Page>
  );
}

export function Removing({ runner, view }: Props) {
  return (
    <Page title={`Deleting ${view.settings.domain}`} error={runner.error} lead="This takes a few minutes. Keep this app open until it is done.">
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

function Dns({ api, runner, view, finishing }: Props & { finishing: Finishing }) {
  const domain = liveDomain(view);
  const { dns, publicIp } = finishing;
  const mark = dns.state === "resolved" ? "done" : dns.state === "wrong" ? "failed" : "active";
  const title = {
    waiting: dns.automatic ? "Waiting for the address to work" : "Add this record for your domain",
    resolved: "The address points at your server",
    wrong: "The address points somewhere else",
  }[dns.state];
  return (
    <section className="panel task">
      <h2><StateMark state={mark} /> {title}</h2>
      {dns.state === "resolved" && <p>{domain} leads to {publicIp}.</p>}
      {dns.state === "wrong" && (
        <p className="found">
          {domain} leads to <b>{dns.found.join(", ") || "another address"}</b>, not to <b>{publicIp}</b>. Change
          the record so that it has only the value below. If your provider can proxy the record, turn that off.
        </p>
      )}
      {dns.state === "waiting" && (dns.automatic
        ? <p>The app created the address record. It usually works within a few minutes.</p>
        : <p>Open the DNS settings where you manage your domain, and add a record with these values. The app notices by itself, usually within a few minutes, but it can take up to an hour or more.</p>)}
      {dns.state !== "resolved" && (!dns.automatic || dns.state === "wrong") && (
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
          </div>
        </>
      )}
    </section>
  );
}

function FinishingTasks(props: Props & { finishing: Finishing }) {
  const { view, finishing: { install, site } } = props;
  return (
    <>
      <Dns {...props} />
      <section className="panel task">
        <h2><StateMark state={install.state} /> Install DraftMesh</h2>
        {install.state === "active" && <p>The server is installing DraftMesh. This can take up to 15 minutes.</p>}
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
          : "Once the address works and DraftMesh is installed, the server gets a security certificate by itself."}</p>
      </section>
    </>
  );
}

const leftovers = (view: DeploymentView) => view.target === "server"
  ? "Parts of DraftMesh may already be on your server. If you don't want to continue, delete the deployment."
  : `Parts of the deployment may already exist in your ${TARGETS[view.target].account} and cost money. If you don't want to continue, delete it.`;

/** Saved edits the server does not have yet. */
const Undeployed = ({ runner, onDiscard, label = "Drop the changes" }: { runner: Runner; onDiscard: () => void; label?: string }) => (
  <Panel tone="note" title="Some changes are not deployed">
    <p>These changes have not reached the server. You can drop them and leave it as it is.</p>
    <Button onClick={onDiscard} disabled={runner.busy !== null}>{label}</Button>
  </Panel>
);

export function Finish(props: Props & { onChange: () => void; onDelete: () => void; onDiscard: () => void; onAbandon: () => void }) {
  const { api, runner, view, onChange, onDelete, onDiscard, onAbandon } = props;
  const { finishing } = view;
  const up = finishing?.site.state === "done" && finishing.setupLinkReady;
  return (
    <Page
      title="Finish setting up" error={runner.error ?? view.problem}
      lead={!finishing || finishing.dns.state === "resolved" || (finishing.dns.automatic && finishing.dns.state !== "wrong")
        ? "Nothing to do for now. The app checks each part and tells you when it is ready."
        : "One part needs you: the address record. The rest happens by itself."}
      back={{ label: "Change settings", onClick: onChange, disabled: runner.busy !== null }}
      primary={{
        label: "Create your owner account", disabled: !up || runner.busy !== null,
        onClick: () => void runner.call("setup", () => api.openSetupLink(view.id)),
      }}
    >
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      {finishing ? <FinishingTasks {...props} finishing={finishing} /> : <p className="muted">Checking the server…</p>}
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {!up && <p className="muted">If you don't have an owner account yet, you can create it when all three are done.</p>}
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
  onRetry: () => void; onChange: () => void; onDelete: () => void; onAllow: () => void; onDiscard: () => void; onConnect: () => void;
  onAbandon: () => void;
}) {
  const { api, runner, view, onRetry, onChange, onDelete, onAllow, onDiscard, onConnect, onAbandon } = props;
  const busy = runner.busy !== null;
  if (view.removalFailed) return <RemovalFailed {...props} />;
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
          <p>Your internet address may have changed, for example because you moved to another network. The server only lets the app in from the address it knows.</p>
          <Button onClick={onAllow} disabled={busy}>Allow this computer</Button>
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
          <p>Nothing on the server is touched. If the server still runs, DraftMesh and your documents stay on it, but this app can't change or delete them any more. The key the app added for itself stays there too, and no longer opens anything.</p>
        ) : (
          <p>
            The app found nothing of this deployment in the connected account. Check your provider's console first: anything that is still there keeps
            costing money. After you remove the deployment from the list, the app can't delete anything of it any more.
          </p>
        )}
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
  server: "Nothing is backed up until you arrange it. Include the folder /var/lib/draftmesh in your server's backups.",
};

export function Manage({ api, runner, view, onChange, onDelete, onSsh, onUpgrade, onDiscard, onAbandon }: Props & {
  onChange: () => void; onDelete: () => void; onSsh: (open: boolean) => void; onUpgrade: () => void; onDiscard: () => void;
  onAbandon: () => void;
}) {
  const busy = runner.busy !== null;
  const cloud = view.target !== "server";
  const linkReady = view.finishing?.setupLinkReady === true;
  const open: PageAction = { label: "Open DraftMesh", onClick: () => void runner.call("open", () => api.openSite(view.id)), disabled: busy };
  const setup: PageAction = {
    label: "Create your owner account", onClick: () => void runner.call("setup", () => api.openSetupLink(view.id)), disabled: busy,
  };
  const canRenew = !cloud || view.sshOpen;
  return (
    <Page
      title="Your server is ready" lead={<>DraftMesh is running at <b>https://{liveDomain(view)}</b>.</>}
      error={runner.error ?? view.problem} primary={linkReady ? setup : open} back={linkReady ? open : undefined}
    >
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      {view.upgradeAvailable && (
        <Panel tone="note" title="An update is available">
          <p>This app comes with a newer version of DraftMesh. You see the plan before anything changes. Take a backup first.</p>
          <Button onClick={onUpgrade} disabled={busy}>Update</Button>
        </Panel>
      )}
      <div className="manage">
        <section>
          <div>
            <h2>Owner account</h2>
            <p>
              {linkReady
                ? "Create it now if you have not yet. The link works once, for 24 hours."
                : "If you have not created it yet, get a new one-time link."}
              {" "}Getting a new link restarts DraftMesh, which takes a few seconds.
              {!canRenew && " Allow this computer first."}
            </p>
          </div>
          <Button onClick={() => void runner.call("renew", () => api.renewSetupLink(view.id))} disabled={busy || !canRenew}>
            {runner.busy === "renew" ? "Getting a link…" : "Get a new link"}
          </Button>
        </section>
        {cloud && (
          <section>
            <div>
              <h2>Remote access</h2>
              <p>{view.sshOpen
                ? "The app uses this only to get setup links. Once you have your owner account, it is safer to turn it off. If your internet address changed, allow this computer again."
                : "Nobody can sign in to the server itself. Allow this computer when you need a new setup link."}</p>
            </div>
            <div className="button-stack">
              {view.sshOpen && <Button onClick={() => onSsh(false)} disabled={busy}>Turn off remote access</Button>}
              <Button onClick={() => onSsh(true)} disabled={busy}>Allow this computer</Button>
            </div>
          </section>
        )}
        <section>
          <div>
            <h2>Settings</h2>
            <p>Change the address, {cloud ? (view.diskFixed ? "size " : "size, disk ") : ""}or sign-in. You see the plan before anything changes.</p>
          </div>
          <Button onClick={onChange} disabled={busy}>Change settings</Button>
        </section>
        <section>
          <div>
            <h2>Backups</h2>
            <p>{BACKUPS[view.target]}</p>
          </div>
        </section>
        <section>
          <div>
            <h2>This deployment's folder</h2>
            <p>It holds the only record of what the app created. Keep it, and back it up: without it, the app can't change or delete this deployment.</p>
          </div>
          <Button onClick={() => runner.quiet(api.revealFolder(view.id))}>Show the folder</Button>
        </section>
        <section>
          <div>
            <h2>Delete</h2>
            <p>{cloud ? "Deletes the server and its documents for good." : "Stops DraftMesh. Your documents stay on the server."}</p>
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
          <p>DraftMesh is stopped and the site goes offline. Your documents stay on the server, in the folder /var/lib/draftmesh.</p>
        ) : (
          <p><b>The server and every document on it are lost for good.</b> This can't be undone. Export or back up anything you want to keep first.</p>
        )}
        {view.target === "aws" && <p>AWS keeps one last snapshot of the data disk in your account, and charges for it until you delete it there.</p>}
        {!dnsZone && <p>Afterwards, remove the address record for {liveDomain(view)} where you manage the domain.</p>}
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
