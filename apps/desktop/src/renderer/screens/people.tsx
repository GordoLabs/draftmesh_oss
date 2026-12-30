// Only on a Deployer server: who may use it, and what they did.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { DeployerApi } from "../../shared/contract";
import type { Access, Activity, AdminApi, Me, People as PeopleView } from "../../shared/server-contract";
import { Button, CopyRow, Dialog, ErrorPanel, Page, Panel, TextField, useFocusInvalid, useRunner } from "../ui";

export interface ServerSession {
  admin: AdminApi;
  me: Me;
  signOut(): void;
}

/** Shows the app only to those who may deploy. */
export function Gate({ admin, signOut, children }: { admin: AdminApi; signOut: () => void; children: (me: Me) => ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState(false);
  const ask = useCallback(() => {
    setFailed(false);
    admin.me().then(setMe, () => setFailed(true));
  }, [admin]);
  useEffect(ask, [ask]);
  if (me && (me.access === "owner" || me.access === "admin")) return children(me);
  return (
    <div className="crash">
      {me ? (
        <>
          <h1>You are waiting for access</h1>
          <p>You are signed in as {me.email ?? me.name}. An owner of this Deployer has to let you in before you can deploy or change servers.</p>
          <Button onClick={() => location.reload()}>Check again</Button> <Button kind="link" onClick={signOut}>Sign out</Button>
        </>
      ) : failed ? (
        <>
          <h1>The Deployer does not answer</h1>
          <p>Check your connection. Work that is under way continues on the server.</p>
          <Button onClick={ask}>Try again</Button>
        </>
      ) : <p role="status">Loading…</p>}
    </div>
  );
}

const ACCESS_TEXT: Record<Access, string> = {
  owner: "Owner: deploys, and decides who else may", admin: "Administrator: deploys", waiting: "Waiting for access", off: "No access",
};

const ACTIONS: Record<string, string> = {
  saveSource: "Changed a product's source", addProduct: "Added a product", removeProduct: "Removed a product", create: "Started a deployment", connect: "Connected an account", connectSaved: "Connected a saved account", saveSettings: "Saved settings",
  connectDns: "Connected a DNS provider", connectDnsSaved: "Connected a DNS provider with a saved key", plan: "Checked the plan", apply: "Deployed", discardPlan: "Dropped changes", resume: "Tried again",
  updateDns: "Wrote the address record", openSetupLink: "Opened the setup link", renewSetupLink: "Got a new setup link", setSsh: "Changed remote access",
  setWebLimit: "Changed who can connect", upgrade: "Checked the plan of an update", destroy: "Deleted", forget: "Removed from the list",
  invite: "Invited", cancelInvite: "Canceled an invitation", setAccess: "Changed access",
};

const when = (at: string): string => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function People({ api, session, onBack }: { api: DeployerApi; session: ServerSession; onBack: () => void }) {
  const { admin, me } = session;
  const owner = me.access === "owner";
  const runner = useRunner();
  const { quiet } = runner;
  const [found, setFound] = useState<PeopleView | null>(null);
  const [activity, setActivity] = useState<Activity[] | null>(null);
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [link, setLink] = useState<{ email: string; link: string } | null>(null);
  const [removing, setRemoving] = useState<Me | null>(null);
  useFocusInvalid(errors);
  const load = useCallback(() => {
    if (owner) quiet(admin.people().then(setFound));
    quiet(admin.activity().then(setActivity));
  }, [admin, owner, quiet]);
  useEffect(load, [load]);

  const busy = runner.busy !== null;
  const act = async (name: string, work: () => ReturnType<AdminApi["cancelInvite"]>) => {
    if ((await runner.call(name, work))?.ok) {
      setRemoving(null);
      load();
    }
  };
  const invite = async () => {
    setErrors({});
    const result = await runner.call("invite", () => admin.invite(email), true);
    if (!result) return;
    if (!result.ok) return result.fields && setErrors(result.fields);
    setLink({ email: email.trim(), link: result.value.link });
    setEmail("");
    load();
  };
  return (
    <>
      <Page
        title={owner ? "Administrators" : "Activity"} error={runner.error} back={{ label: "Back", onClick: onBack }}
        lead={owner ? "Administrators can deploy, change and delete every server in this Deployer. Owners also decide who the administrators are." : undefined}
      >
        {owner && found && (
          <ul className="deployments">
            {found.people.map((person) => (
              <li key={person.id} className="panel">
                <div>
                  <h2>{person.name}{person.id === me.id && " (you)"}</h2>
                  {person.email && <p className="muted">{person.email}</p>}
                  <p>{ACCESS_TEXT[person.access]}</p>
                </div>
                {person.id !== me.id && (
                  <div className="button-stack">
                    {person.access !== "admin" && person.access !== "owner" && (
                      <Button label={`Let ${person.name} deploy`} onClick={() => void act("access", () => admin.setAccess(person.id, "admin"))} disabled={busy}>Let them deploy</Button>
                    )}
                    {person.access === "admin" && (
                      <Button label={`Make ${person.name} an owner`} onClick={() => void act("access", () => admin.setAccess(person.id, "owner"))} disabled={busy}>Make owner</Button>
                    )}
                    {person.access === "owner" && (
                      <Button label={`Make ${person.name} an administrator only`} onClick={() => void act("access", () => admin.setAccess(person.id, "admin"))} disabled={busy}>Make administrator only</Button>
                    )}
                    {person.access !== "off" && (
                      <Button kind="danger" label={`Take away the access of ${person.name}`} onClick={() => { runner.setError(null); setRemoving(person); }} disabled={busy}>Take away access</Button>
                    )}
                  </div>
                )}
              </li>
            ))}
            {found.invites.map((open) => (
              <li key={open.id} className="panel">
                <div>
                  <h2>{open.email}</h2>
                  <p className="muted">Invited. The link works until {when(open.expiresAt)}.</p>
                </div>
                <Button label={`Cancel the invitation of ${open.email}`} onClick={() => void act("cancel", () => admin.cancelInvite(open.id))} disabled={busy}>Cancel invitation</Button>
              </li>
            ))}
          </ul>
        )}
        {owner && (
          <Panel title="Invite an administrator">
            <TextField label="Email address" type="email" value={email} error={errors.email} onChange={setEmail} />
            <Button onClick={() => void invite()} disabled={busy}>Create an invitation link</Button>
            {link && (
              <>
                <p role="status">Send this link to {link.email}. It works once, for 7 days, and is not shown again.</p>
                <dl className="copy-list"><CopyRow api={api} runner={runner} label="Link" value={link.link} /></dl>
            </>
          )}
        </Panel>
      )}
      <section>
        {owner && <h2>Activity</h2>}
        {activity === null ? <p className="muted">Loading…</p> : activity.length === 0 ? <p className="muted">Nothing has been changed yet.</p> : (
          <ul className="activity">
            {activity.map((entry, i) => (
              <li key={`${entry.at}-${i}`}>
                <span><b>{ACTIONS[entry.action] ?? entry.action}</b>{!entry.ok && " (did not work)"}{entry.about && <> {entry.about}</>}</span>
                <span className="muted">{entry.who}, {when(entry.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Page>
    {/* Outside the page, which is a form: browsers do not report the submit of a form within a form. */}
    {removing && (
      <Dialog title={`Take away the access of ${removing.name}?`} onClose={() => setRemoving(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void act("access", () => admin.setAccess(removing.id, "off")); }}>
          <p>They are signed out right away. Cloud keys they entered stay in use here until you connect with different ones, so replace those too.</p>
          {runner.error && <ErrorPanel error={runner.error} />}
          <div className="dialog-actions">
            <Button onClick={() => setRemoving(null)}>Keep it</Button>
            <button type="submit" className="button danger-solid" disabled={busy}>Take away access</button>
          </div>
        </form>
      </Dialog>
    )}
    </>
  );
}
