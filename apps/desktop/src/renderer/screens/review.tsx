import type { ReactNode } from "react";
import { DNS_NAMES, type DeployerApi, type DeploymentView, type PlanReview, type TargetOptions } from "../../shared/contract";
import { hasSignInChoice, isAnswered, isClosed, liveDomain, sizeText, TARGETS, usd, type ConfigStep, whatOf } from "../steps";
import { Button, CopyRow, LinkButton, Page, Panel, Progress, useSay, type PageAction, type Runner } from "../ui";

export function Review({ api, runner, view, options, back, onEdit, onPlan, onDeploy }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; options: TargetOptions | null; back?: PageAction;
  onEdit: (step: ConfigStep) => void; onPlan: () => void; onDeploy: () => void;
}) {
  const { stage, review, settings } = view;
  const busy = runner.busy !== null;
  if (stage === "planning") {
    return (
      <Page key="planning" title="Checking the plan" lead="The app is working out what to create. Nothing changes yet." error={runner.error}>
        <Progress steps={view.progress} />
      </Page>
    );
  }
  if (stage === "review" && review) {
    return (
      <Page
        key="plan" title="Check the plan" error={runner.error} back={back}
        lead={`This is what the app will do ${view.target === "server" ? "on your server" : `in your ${TARGETS[view.target].account}`} for ${settings.domain}.`}
        primary={{ label: "Deploy", onClick: onDeploy, disabled: busy }}
      >
        <Plan api={api} runner={runner} view={view} review={review} />
        <Summary view={view} options={options} onEdit={onEdit} disabled={busy} />
      </Page>
    );
  }
  return (
    <Page
      key="summary" title={view.hasResources ? "Change settings" : "Review your choices"} error={runner.error} back={back}
      lead={view.hasResources
        ? "Your changes are saved, but nothing on the server changes until you check the plan and deploy it."
        : "Next, the app checks your account and shows exactly what it will create. You decide after that."}
      primary={{ label: "Check the plan", onClick: onPlan, disabled: busy }}
    >
      <Summary view={view} options={options} onEdit={onEdit} disabled={busy} />
    </Page>
  );
}

const WORKOS_LABELS = { redirect: "Redirect address", signOut: "Sign-out redirect", ai: "Resource indicator" };

function WorkosAddresses({ api, runner, workos }: { api: DeployerApi; runner: Runner; workos: NonNullable<PlanReview["workos"]> }) {
  const rows = (addresses: typeof workos.add, copy: boolean) => (
    <dl className="copy-list">
      {addresses.map(({ kind, uri }) => <CopyRow key={kind} api={api} runner={runner} label={WORKOS_LABELS[kind]} value={uri} copy={copy} />)}
    </dl>
  );
  return (
    <>
      {workos.add.length > 0 && (
        <Panel tone="note" title="WorkOS">
          <p>The app adds {workos.add.length === 1 ? "this address" : "these addresses"} to your WorkOS environment. What is there already stays as it is.</p>
          {rows(workos.add, false)}
        </Panel>
      )}
      {workos.byHand.length > 0 && (
        <Panel tone="warn" title="Check WorkOS before you deploy">
          <p>Your API key does not let the app see or add {workos.byHand.length === 1 ? "this address" : "these addresses"}. Make sure the WorkOS dashboard has {workos.byHand.length === 1 ? "it" : "them"}, or sign-in there won't work.</p>
          {rows(workos.byHand, true)}
        </Panel>
      )}
    </>
  );
}

function Plan({ api, runner, view, review }: { api: DeployerApi; runner: Runner; view: DeploymentView; review: PlanReview }) {
  const say = useSay();
  const cloud = view.target !== "server";
  const list = (title: string, items: PlanReview["create"]) => items.length > 0 && (
    <section>
      <h2>{title}</h2>
      <ul className="plan-list">
        {items.map((i) => <li key={i.label}><span>{i.label}</span>{i.count > 1 && <span className="count">{i.count}</span>}</li>)}
      </ul>
    </section>
  );
  const { dnsHost, onlyCloudflare } = view.settings;
  const limits = view.canLimitWeb && dnsHost?.proxied && onlyCloudflare;
  const closed = isClosed(view);
  const moves = closed && liveDomain(view) !== view.settings.domain;
  const pricing = view.target === "aws" ? "aws-pricing" as const : view.target === "gcp" ? "gcp-pricing" as const : null;
  return (
    <>
      {review.replacesMachine && (
        <Panel tone="warn" title={cloud ? "The site will be down for a few minutes" : `${whatOf(view).name} will restart`}>
          <p>{cloud
            ? `The app replaces the server with a new one. ${whatOf(view).holds} move to it.`
            : `The site is unavailable for a few minutes. ${whatOf(view).holds} stay.`}</p>
          {view.product === "deployer" && <p>Do this only while the Deployer there is not changing a server.</p>}
        </Panel>
      )}
      <div className="plan">
        {list("Will be created", review.create)}
        {list("Will be changed", review.change)}
        {list("Will be removed", review.remove)}
      </div>
      {review.dns && (review.dns.replaces === null ? (
        <Panel tone="note" title="The address record">
          {review.dns.proxyOnly
            ? <p>{review.dns.domain} already leads to your server. The app turns Cloudflare's proxy {review.dns.proxied ? "on" : "off"} for its record.</p>
            : <p>The app writes the address record for {review.dns.domain} at {DNS_NAMES[review.dns.provider]}, so that it leads to your server{review.dns.proxied && " through Cloudflare's proxy"}.</p>}
        </Panel>
      ) : (
        <Panel tone="warn" title={`${review.dns.domain} is in use`}>
          <p>
            It leads to <b>{review.dns.replaces}</b> now. The app changes this record at {DNS_NAMES[review.dns.provider]}, so that it leads to your
            server instead{review.dns.proxied && ", through Cloudflare's proxy"}. Whatever people find at this address today is then gone from it.
          </p>
        </Panel>
      ))}
      {review.workos && <WorkosAddresses api={api} runner={runner} workos={review.workos} />}
      {limits && (!closed || moves) && (
        <Panel tone="note" title="Only Cloudflare can connect">
          <p>{moves && "The app first opens the firewall to everyone, so that the new address can start working. "}About five minutes after the site first opens through Cloudflare, the app closes the server's firewall to everyone else.{say(" Keep the app open until then.")}</p>
        </Panel>
      )}
      {cloud && (
        <Panel tone="note" title={review.monthlyUsd !== null ? `About ${usd(review.monthlyUsd)} a month for the server` : "This costs money"}>
          <p>
            These are paid resources in your {TARGETS[view.target].account}. {TARGETS[view.target].name} bills you for them until you delete them.
            {review.monthlyUsd !== null && " This price is for the server only: the data disk, taxes and extra traffic are not included."}
          </p>
          {review.monthlyUsd === null && pricing && <LinkButton api={api} link={pricing} runner={runner}>See the prices</LinkButton>}
        </Panel>
      )}
    </>
  );
}

function Summary({ view, options, onEdit, disabled }: {
  view: DeploymentView; options: TargetOptions | null; onEdit: (step: ConfigStep) => void; disabled: boolean;
}) {
  const { settings: s, target } = view;
  const label = (choices: TargetOptions["regions"] | undefined, value: string) => choices?.find((c) => c.value === value)?.label ?? value;
  const size = options?.sizes.find((c) => c.value === s.size);
  const row = (name: string, step: ConfigStep, value: ReactNode, editable = true) => (
    <div className="summary-row">
      <dt>{name}</dt>
      <dd>{value}</dd>
      {editable && <Button kind="link" label={`Edit ${name.toLowerCase()}`} onClick={() => onEdit(step)} disabled={disabled}>Edit</Button>}
    </div>
  );
  return (
    <section>
      <h2>Your choices</h2>
      <dl className="summary">
        {row("Where", "where", TARGETS[target].name, !view.hasResources)}
        {row(target === "server" ? "Server" : "Account", "connect", view.credentials === "missing" ? "Not connected" : view.accountLabel ?? "Connected")}
        {row("Address", "address", <>{s.domain}<br /><span className="muted">{s.dnsHost ? `The app writes the address record at ${DNS_NAMES[s.dnsHost.provider]}${s.dnsHost.provider !== "cloudflare" ? "" : s.dnsHost.proxied ? `, with the proxy on${view.canLimitWeb && s.onlyCloudflare ? ", and only Cloudflare can connect" : ""}` : ", with the proxy off"}` : s.dnsZone ? "The app creates the address record" : "You add the address record"}</span></>)}
        {target !== "server" && row("Server", "server", (
          <>
            {size ? sizeText(size) : s.size}, {s.diskGb} GB disk<br />
            <span className="muted">{label(options?.regions, s.region)}{s.zone && `, ${s.zone}`}, named {s.name}</span>
          </>
        ))}
        {view.product === "deployer" && row("Opens from", "signin", s.allowedNetworks.length > 0 ? s.allowedNetworks.join(", ") : "Any network")}
        {view.about.questions.map((q) => (
          <div className="summary-row" key={q.id}>
            <dt>{q.label}</dt>
            <dd>{!isAnswered(view, q) ? "Not answered" : q.type === "password" ? "Saved" : s.answers[q.id]}</dd>
            <Button kind="link" label={`Edit ${q.label.toLowerCase()}`} onClick={() => onEdit("signin")} disabled={disabled}>Edit</Button>
          </div>
        ))}
        {(hasSignInChoice(view.about) || view.about.questions.length === 0) && row("Sign-in", "signin", (
          <>
            {s.signIn.kind === "oidc" ? `Single sign-on (${s.signIn.name})` : s.signIn.kind === "workos" ? (s.signIn.name === "WorkOS" ? "WorkOS" : `WorkOS (${s.signIn.name})`) : "Email and password"}
            {s.image.kind === "custom" && <><br /><span className="muted">Custom image: {s.image.image}</span></>}
          </>
        ))}
      </dl>
    </section>
  );
}
