import type { ReactNode } from "react";
import type { DeployerApi, DeploymentView, PlanReview, TargetOptions } from "../../shared/contract";
import { sizeText, TARGETS, usd, type ConfigStep } from "../steps";
import { Button, LinkButton, Page, Panel, Progress, type PageAction, type Runner } from "../ui";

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

function Plan({ api, runner, view, review }: { api: DeployerApi; runner: Runner; view: DeploymentView; review: PlanReview }) {
  const cloud = view.target !== "server";
  const list = (title: string, items: PlanReview["create"]) => items.length > 0 && (
    <section>
      <h2>{title}</h2>
      <ul className="plan-list">
        {items.map((i) => <li key={i.label}><span>{i.label}</span>{i.count > 1 && <span className="count">{i.count}</span>}</li>)}
      </ul>
    </section>
  );
  const pricing = view.target === "aws" ? "aws-pricing" as const : view.target === "gcp" ? "gcp-pricing" as const : null;
  return (
    <>
      {review.replacesMachine && (
        <Panel tone="warn" title={cloud ? "The site will be down for a few minutes" : "DraftMesh will restart"}>
          <p>{cloud
            ? "The app replaces the server with a new one. Your documents, accounts and address move to it."
            : "The site is unavailable for a few minutes. Your documents and accounts stay."}</p>
        </Panel>
      )}
      <div className="plan">
        {list("Will be created", review.create)}
        {list("Will be changed", review.change)}
        {list("Will be removed", review.remove)}
      </div>
      {cloud && (
        <Panel tone="note" title={review.monthlyUsd !== null ? `About ${usd(review.monthlyUsd)} a month for the server` : "This costs money"}>
          <p>
            These are paid resources in your {TARGETS[view.target].account}. {TARGETS[view.target].name} bills you for them until you delete them.
            {review.monthlyUsd !== null && " This price is for the server only: the documents disk, taxes and extra traffic are not included."}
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
        {row("Address", "address", <>{s.domain}<br /><span className="muted">{s.dnsZone ? "The app creates the address record" : "You add the address record"}</span></>)}
        {target !== "server" && row("Server", "server", (
          <>
            {size ? sizeText(size) : s.size}, {s.diskGb} GB disk<br />
            <span className="muted">{label(options?.regions, s.region)}{s.zone && `, ${s.zone}`}, named {s.name}</span>
          </>
        ))}
        {row("Sign-in", "signin", (
          <>
            {s.signIn.kind === "oidc" ? `Single sign-on (${s.signIn.name})` : "Email and password"}
            {s.image.kind === "custom" && <><br /><span className="muted">Custom image: {s.image.image}</span></>}
          </>
        ))}
      </dl>
    </section>
  );
}
