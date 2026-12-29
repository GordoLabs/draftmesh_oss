import { useState } from "react";
import type { DeployerApi, DeploymentView, ProductId, ProductInfo, SourceView, TargetId } from "../../shared/contract";
import { nameWhat, TARGETS } from "../steps";
import { Button, LinkButton, Page, Panel, RadioCards, type PageAction, type Runner } from "../ui";
import { AddHere, CheckForUpdates, LastCheck, type Offer } from "./source";

/** The way to a Deployer that is not on one person's computer. */
const DeployerOffer = ({ onStart }: { onStart: () => void }) => (
  <Panel title="Working with other administrators?">
    <p>Put this Deployer on a server of its own. Administrators then sign in to it with a browser, cloud keys stay in one place, and you can limit it to your organization's network.</p>
    <Button onClick={onStart}>Set up a Deployer server</Button>
  </Panel>
);

/** `onDeployer`: missing on a Deployer server, which is one already. */
export function Welcome({ api, runner, notice, onStart, onDeployer }: {
  api: DeployerApi; runner: Runner; notice: string | null; onStart: () => void; onDeployer?: () => void;
}) {
  return (
    <Page
      title="Put DraftMesh on a server of your own"
      lead="The Deployer sets up everything for you. You answer a few questions, check the plan, and it does the rest."
      error={runner.error}
      primary={{ label: "Get started", onClick: onStart }}
    >
      {notice && <Panel tone="note"><p role="status">{notice}</p></Panel>}
      <div className="two-up">
        <section>
          <h2>What you will have</h2>
          <ul className="plain-list">
            <li>A DraftMesh site at your own web address, with a secure connection</li>
            <li>Documents kept on a server that you control</li>
            <li>A link to create the owner account and invite your team</li>
          </ul>
        </section>
        <section>
          <h2>What you need</h2>
          <ul className="plain-list">
            <li>A DigitalOcean, AWS or Google Cloud account, or a Linux server you already have</li>
            <li>A domain name whose settings you can change</li>
            <li>About 20 minutes, mostly waiting</li>
          </ul>
        </section>
      </div>
      <p className="muted">Nothing is created and nothing costs money until you choose Deploy.</p>
      <LinkButton api={api} link="deployment-guide" runner={runner}>Read the deployment guide</LinkButton>
      {onDeployer && <DeployerOffer onStart={onDeployer} />}
    </Page>
  );
}

export function statusOf(view: DeploymentView): { text: string; tone: "good" | "bad" | "busy" | "idle" } {
  switch (view.stage) {
    case "draft": return { text: "Not deployed yet", tone: "idle" };
    case "planning": return { text: "Checking the plan", tone: "busy" };
    case "review": return { text: "Waiting for your review", tone: "idle" };
    case "applying": return { text: "Deploying", tone: "busy" };
    case "finishing": return { text: "Finishing", tone: "busy" };
    case "ready": return { text: "Ready", tone: "good" };
    case "failed": return { text: view.removalFailed ? "Not fully deleted" : "Needs attention", tone: "bad" };
    case "removing": return { text: "Deleting", tone: "busy" };
  }
}

/** Its page offers the update. In every other stage something else comes first. */
const canUpdate = (view: DeploymentView): boolean => view.stage === "ready" && view.upgradeAvailable;

export function Home({ api, runner, views, source, notice, onSource, onOpen, onNew, onDeployer }: {
  api: DeployerApi; runner: Runner; views: DeploymentView[]; source: SourceView | null; notice: string | null; onSource: (source: SourceView) => void;
  onOpen: (id: string) => void; onNew: () => void; onDeployer?: () => void;
}) {
  const updates = views.filter(canUpdate).length;
  return (
    <Page
      title="Your deployments" error={runner.error}
      primary={{ label: "Set up another server", onClick: onNew }}
    >
      {notice && <Panel tone="note"><p role="status">{notice}</p></Panel>}
      <ul className="deployments">
        {views.map((view) => {
          const status = statusOf(view);
          const name = view.settings.domain || "No address yet";
          return (
            <li key={view.id} className="panel">
              <div>
                <h2>{name}</h2>
                <p className="muted">{view.product === "deployer" ? "Deployer server, " : view.product !== "draftmesh" && `${view.about.name}, `}{TARGETS[view.target].name}</p>
                <p className={`status ${status.tone}`}>{status.text}{canUpdate(view) && ", update available"}</p>
                {view.problem && <p className="deployment-problem"><b>{view.problem.title}</b> {view.problem.hint}</p>}
              </div>
              <div className="deployment-actions">
                {(view.stage === "draft" || view.stage === "failed") && !view.hasResources && (
                  <Button
                    kind="link" label={`Remove ${name} from the list`} disabled={runner.busy !== null}
                    onClick={() => void runner.call("forget", () => api.forget(view.id))}
                  >
                    Remove from list
                  </Button>
                )}
                <Button onClick={() => onOpen(view.id)} label={`Open ${name}`}>Open</Button>
              </div>
            </li>
          );
        })}
      </ul>
      {views.some((view) => view.hasResources) && (
        <Panel title="Updates">
          <LastCheck
            source={source}
            found={updates === 0 ? "No updates found." : `${updates === 1 ? "1 server" : `${updates} servers`} can be updated. Open a server to update it.`}
          />
          <CheckForUpdates api={api} runner={runner} products={views.map((view) => view.product)} onSource={onSource} />
        </Panel>
      )}
      {onDeployer && !views.some((view) => view.product === "deployer") && <DeployerOffer onStart={onDeployer} />}
    </Page>
  );
}

export function ChooseProduct({ runner, offers, onChoose, onAdd, onBack }: {
  runner: Runner; offers: Offer[]; onChoose: (product: ProductId) => void; onAdd: () => void; onBack: () => void;
}) {
  const [product, setProduct] = useState<ProductId>(offers[0]?.id ?? "draftmesh");
  const busy = runner.busy !== null;
  return (
    <Page
      title="What do you want to set up?" error={runner.error} back={{ label: "Back", onClick: onBack, disabled: busy }}
      primary={{ label: runner.busy === `add ${product}` ? "Getting it ready…" : "Continue", onClick: () => onChoose(product), disabled: busy }}
    >
      <RadioCards
        legend="Product" hideLegend value={product} onChange={setProduct}
        choices={offers.map(({ id, name, summary }) => ({ value: id, title: name, text: summary }))}
      />
      <AddHere onAdd={onAdd} disabled={busy} />
    </Page>
  );
}

export function Where({ runner, product, initial, back, onChoose }: {
  runner: Runner; product: ProductInfo; initial: TargetId; back?: PageAction; onChoose: (target: TargetId) => void;
}) {
  const [target, setTarget] = useState<TargetId>(initial);
  return (
    <Page
      title={`Where should ${nameWhat(product).name} run?`}
      lead={product.id === "deployer"
        ? "It gets a server of its own, with its own address. It can then deploy to any of these places."
        : "You can't move a deployment later, but you can set up another one."}
      error={runner.error} back={back}
      primary={{ label: "Continue", onClick: () => onChoose(target), disabled: runner.busy !== null }}
    >
      <RadioCards
        legend={`Where ${nameWhat(product).name} runs`} hideLegend value={target} onChange={setTarget}
        choices={(Object.keys(TARGETS) as TargetId[]).map((id) => ({
          value: id,
          title: TARGETS[id].name,
          text: <>{TARGETS[id].line} <span className="suits">{TARGETS[id].suits}</span></>,
          badge: id === "digitalocean" ? "Simplest" : undefined,
        }))}
      />
    </Page>
  );
}
