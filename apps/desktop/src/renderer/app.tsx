import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppInfo, DeployerApi, DeploymentView, FieldErrors, ListedProduct, ProductId, ProductInfo, Result, SettingsInput, SourceView, TargetId, TargetOptions, UserError } from "../shared/contract";
import { Rail } from "./rail";
import { Connect } from "./screens/connect";
import { People, type ServerSession } from "./screens/people";
import { Review } from "./screens/review";
import { AbandonDialog, DeleteDialog, Deploying, Failed, Finish, Manage, Removing } from "./screens/run";
import { Address, Server, SignIn, type OptionsState, type SettingsProps } from "./screens/settings";
import { AddProduct, offersOf, Products, Source, sourceKey } from "./screens/source";
import { ChooseProduct, Home, Welcome, Where } from "./screens/start";
import {
  firstIncomplete, isBefore, mergeSettings, neighbour, numberErrors, railStep, screenFor, sortErrors, stepsFor, whatOf, withClientSecret,
  type ConfigStep, type StepId, type Visit,
} from "./steps";
import { Edition, Page, useFocusInvalid, useRunner, type Runner } from "./ui";

type Route = { at: "home" } | { at: "choose" } | { at: "new"; product: ProductId } | { at: "products" } | { at: "add"; from?: "choose" } | { at: "source"; product: ProductId } | { at: "people" } | { at: "open"; id: string };

interface AppProps {
  api: DeployerApi;
  /** On a Deployer server: who is signed in, and the calls about people. */
  server?: ServerSession;
  initialRoute?: Route;
}

export const App = (props: AppProps) => <Edition value={props.server ? "server" : "app"}><Start {...props} /></Edition>;

function Start({ api, server, initialRoute = { at: "home" } }: AppProps) {
  const [views, setViews] = useState<ReadonlyMap<string, DeploymentView> | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [products, setProducts] = useState<ProductInfo[]>([]);
  const [listed, setListed] = useState<ListedProduct[]>([]);
  const [sources, setSources] = useState<Readonly<Record<ProductId, SourceView>>>({});
  const [route, setRoute] = useState<Route>(initialRoute);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const runner = useRunner();
  const { quiet, setError } = runner;
  const known = useRef<ReadonlyMap<string, DeploymentView>>(new Map());
  known.current = views ?? known.current;

  useEffect(() => {
    // Subscribed before listing: an event is always newer than the list's copy.
    const seen = new Map<string, DeploymentView | null>();
    const stopChange = api.onChange((view) => {
      seen.set(view.id, view);
      setViews((all) => all && new Map(all).set(view.id, view));
    });
    const stopRemoved = api.onRemoved((id) => {
      seen.set(id, null);
      const old = known.current.get(id);
      if (old?.stage === "removing") setNotice(`${old.settings.domain} was deleted.`);
      setViews((all) => {
        const rest = new Map(all);
        rest.delete(id);
        return all && rest;
      });
      setRoute((now) => (now.at === "open" && now.id === id ? { at: "home" } : now));
    });
    quiet(api.appInfo().then(setInfo));
    quiet(api.list().then((listed) => {
      const all = new Map(listed.map((v) => [v.id, v]));
      for (const [id, view] of seen) {
        if (view) all.set(id, view);
        else all.delete(id);
      }
      setViews(all);
    }));
    return () => {
      stopChange();
      stopRemoved();
    };
  }, [api, quiet, attempt]);

  const go = useCallback((next: Route) => {
    setError(null);
    setNotice(null);
    setRoute(next);
  }, [setError]);

  // The newest version changes with the hour, and with what other administrators do.
  const at = route.at === "open" ? route.id : route.at;
  const setSource = useCallback((source: SourceView) => setSources((all) => ({ ...all, [source.product]: source })), []);
  const loadProducts = useCallback(async () => {
    const [all, known] = await Promise.all([api.products(), api.listedProducts()]);
    setProducts(all);
    setListed(known);
    for (const source of await Promise.all([...new Set(all.map(({ id }) => sourceKey(id)))].map((id) => api.source(id)))) setSource(source);
  }, [api, setSource]);
  useEffect(() => { quiet(loadProducts()); }, [loadProducts, quiet, at, attempt]);

  const create = async (target: TargetId, product: ProductId, replaces?: string) => {
    const result = await runner.call("create", () => api.create(target, product));
    if (!result?.ok) return;
    const view = result.value;
    setViews((all) => (all?.has(view.id) ? all : new Map(all).set(view.id, view)));
    go({ at: "open", id: view.id });
    // The old draft holds nothing; if it can't be removed it simply stays in the list.
    if (replaces) void api.forget(replaces).catch(() => {});
  };

  const version = info?.version ?? "";
  const who = server && { name: server.me.name, onSignOut: server.signOut };
  const start = (product: ProductId) => () => go({ at: "new", product });
  /** A listed product is only read from its repository now, so that nobody waits for the ones they don't use. */
  const choose = async (product: ProductId) => {
    const listing = products.some(({ id }) => id === product) ? undefined : listed.find(({ id }) => id === product);
    if (!listing) return go({ at: "new", product });
    const result = await runner.call(`add ${product}`, () => api.addProduct({ repository: listing.repository, branch: listing.branch }));
    if (result?.ok) go({ at: "new", product: result.value.id });
  };
  const offers = offersOf(products, listed);
  const startAny = () => go({ at: "choose" });
  const open = route.at === "open" ? views?.get(route.id) : undefined;

  if (!views) {
    return (
      <Shell rail={<Rail target={null} current={null} view={null} canOpen={never} onOpen={noop} onHome={null} who={who} version={version} />}>
        {runner.error
          ? <Page key="broken" title="Your deployments could not be loaded" error={runner.error} primary={{ label: "Try again", onClick: () => { setError(null); setAttempt(attempt + 1); } }} />
          : <p className="loading" role="status">Loading…</p>}
      </Shell>
    );
  }
  if (open) {
    return (
      <Deployment
        key={open.id} api={api} view={open} info={info} source={sources[sourceKey(open.product)] ?? null} onSource={setSource} who={who} onHome={() => go({ at: "home" })}
        onReplace={(target) => create(target, open.product, open.id)} replacing={runner}
      />
    );
  }
  const home = views.size > 0;
  const chosen = route.at === "new" ? products.find(({ id }) => id === route.product) : undefined;
  if (chosen) {
    return (
      <Shell rail={<Rail target={null} current="where" view={null} canOpen={never} onOpen={noop} onHome={home ? () => go({ at: "home" }) : null} who={who} version={version} />}>
        <Where
          runner={runner} product={chosen} initial="digitalocean" onChoose={(target) => void create(target, chosen.id)}
          back={{ label: "Back", onClick: () => go({ at: "home" }) }}
        />
      </Shell>
    );
  }
  const links = [
    { label: "Products", onClick: () => go({ at: "products" }) },
    ...(server ? [{ label: server.me.access === "owner" ? "Administrators" : "Activity", onClick: () => go({ at: "people" }) }] : []),
  ];
  const back = () => go({ at: "home" });
  const toProducts = () => go({ at: "products" });
  const page = route.at === "source" ? sources[route.product] : undefined;
  const elsewhere = ["new", "choose", "products", "add", "source"].includes(route.at) || (route.at === "people" && server);
  const onDeployer = server ? undefined : start("deployer");
  return (
    <Shell rail={<Rail target={null} current={null} view={null} canOpen={never} onOpen={noop} onHome={elsewhere ? back : null} links={links} who={who} version={version} />}>
      {route.at === "source" ? (
        page
          ? <Source key="source" api={api} name={products.find(({ id }) => id === page.product)?.name ?? ""} source={page} onSource={setSource} onBack={toProducts} />
          : <p className="loading" role="status">Loading…</p>
      ) : route.at === "new" || (route.at === "choose" && products.length === 0) ? (
        <p className="loading" role="status">Loading…</p>
      ) : route.at === "choose" ? (
        <ChooseProduct key="choose" runner={runner} offers={offers} onChoose={(product) => void choose(product)} onAdd={() => go({ at: "add", from: "choose" })} onBack={back} />
      ) : route.at === "products" ? (
        <Products
          key="products" api={api} runner={runner} offers={offers} sources={sources} onAdd={() => go({ at: "add" })} onBack={back}
          onSource={(product) => go({ at: "source", product })} onStart={(product) => void choose(product)} onChanged={() => quiet(loadProducts())}
        />
      ) : route.at === "add" ? (
        <AddProduct
          key="add" api={api}
          {...(route.from ? { onAdded: ({ id }: ProductInfo) => start(id)(), onBack: startAny } : { onAdded: toProducts, onBack: toProducts })}
        />
      ) : route.at === "people" && server ? (
        <People key="people" api={api} session={server} onBack={back} />
      ) : home ? (
        <Home
          api={api} runner={runner} source={homeSource(views, sources)} onSource={setSource} notice={notice} onOpen={(id) => go({ at: "open", id })} onNew={startAny} onDeployer={onDeployer}
          views={[...views.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))}
        />
      ) : (
        <Welcome api={api} runner={runner} notice={notice} onStart={startAny} onDeployer={onDeployer} />
      )}
    </Shell>
  );
}

/** The one to tell about when a page speaks for all: a problem first, then the look that is longest ago. */
function homeSource(views: ReadonlyMap<string, DeploymentView>, sources: Readonly<Record<ProductId, SourceView>>): SourceView | null {
  const used = [...new Set([...views.values()].map((view) => sourceKey(view.product)))].flatMap((product) => sources[product] ?? []);
  return used.find((source) => source.problem) ?? used.sort((a, b) => (a.checkedAt ?? "").localeCompare(b.checkedAt ?? ""))[0] ?? null;
}

const never = () => false;
const noop = () => {};

function Shell({ rail, announce, children }: { rail: React.ReactNode; announce?: string; children: React.ReactNode }) {
  return (
    <div className="shell">
      {rail}
      <main>{children}</main>
      <div className="sr-only" role="status" aria-live="polite">{announce}</div>
    </div>
  );
}

/** What a screen reader hears as the work moves on. */
export function announcement(view: DeploymentView): string {
  switch (view.stage) {
    case "planning":
    case "applying":
    case "removing": return view.progress.find((s) => s.state === "active")?.label ?? "";
    case "review": return "The plan is ready.";
    case "ready": return "Your server is ready.";
    case "finishing": {
      const { dns, install, site } = view.finishing ?? {};
      const parts = [
        dns?.state === "resolved" ? "The address works." : dns?.problem ? "The app could not write the address record." : dns?.state === "proxied" ? "Waiting for the site to open through Cloudflare." : dns?.state === "wrong" ? "The address points somewhere else." : "Waiting for the address.",
        install?.state === "done" ? `${whatOf(view).Name} is installed.` : `Installing ${whatOf(view).name}.`,
      ];
      return [...parts, site?.state === "done" ? "The site is up." : ""].join(" ").trim();
    }
    default: return "";
  }
}

/** The provider's pick lists for the region in the form. Late answers for another region are dropped. */
function useOptions(api: DeployerApi, id: string, wanted: boolean, region: string, connection: number): OptionsState {
  const [state, setState] = useState<{ value: TargetOptions | null; region: string; connection: number; error: UserError | null }>(
    { value: null, region: "", connection: 0, error: null },
  );
  const [attempt, setAttempt] = useState(0);
  // Another account has other domains, regions and sizes.
  const value = state.connection === connection ? state.value : null;
  const current = value !== null && (region === state.region || region === "");
  const need = wanted && !current;
  useEffect(() => {
    if (!need) return;
    let live = true;
    setState((s) => ({ ...s, error: null }));
    const failed = (error: UserError) => live && setState((s) => ({ ...s, error }));
    api.options(id, region || undefined).then(
      (result) => {
        if (!live) return;
        if (result.ok) setState({ value: result.value, region: region || result.value.defaults.region, connection, error: null });
        else failed(result.error);
      },
      () => failed({ title: "The choices could not be loaded.", hint: "Check your internet connection, then try again." }),
    );
    return () => { live = false; };
  }, [api, id, need, region, connection, attempt]);
  return { value, current, loading: need && state.error === null, error: need ? state.error : null, retry: () => setAttempt((n) => n + 1) };
}

function Deployment({ api, view, info, source, onSource, who, onHome, onReplace, replacing }: {
  api: DeployerApi; view: DeploymentView; info: AppInfo | null; source: SourceView | null; onSource: (source: SourceView) => void;
  who?: { name: string; onSignOut: () => void }; onHome: () => void;
  onReplace: (target: TargetId) => Promise<void>; replacing: Runner;
}) {
  const { id, target, stage } = view;
  const runner = useRunner();
  const { setError } = runner;
  const [visit, setVisit] = useState<Visit | null>(() => (stage === "draft" ? { step: firstIncomplete(view) } : null));
  const [edits, setEdits] = useState<Partial<SettingsInput>>({});
  const [errors, setErrors] = useState<FieldErrors>({});
  const [deleting, setDeleting] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [connection, setConnection] = useState(0);

  // Once the app is at work, whatever screen was open is over.
  const working = stage === "planning" || stage === "applying" || stage === "removing";
  useEffect(() => {
    if (!working) return;
    setVisit(null);
    setEdits({});
    setErrors({});
    setDeleting(false);
    setAbandoning(false);
    setError(null);
  }, [working, setError]);

  const screen = screenFor(view, visit);
  const connected = view.credentials !== "missing";
  const options = useOptions(
    api, id, target !== "server" && connected && !working && ["address", "server", "signin", "review"].includes(screen),
    edits.region ?? view.settings.region, connection,
  );
  const form = useMemo(() => mergeSettings(view, edits, options.value), [view, edits, options.value]);

  // The server step has no fields until the lists are there.
  useFocusInvalid(errors, `${screen} ${options.value !== null}`);

  const go = (next: Visit | null) => {
    setError(null);
    // Edits only travel between the setup steps; the review shows what is saved.
    if (!next || next.step === "review") setEdits({});
    setVisit(next);
  };
  const leave = (step: ConfigStep) => {
    const next = neighbour(target, step, 1);
    go(visit?.then !== undefined ? visit.then : next && { step: next });
  };
  const connectFirst = (then: Visit | null) => go({ step: "connect", then });
  /** The server's choices come from the account, and so does the address record the app creates. */
  const needsAccount = (step: ConfigStep) =>
    step === "server" || (step === "address" && target !== "server" && view.settings.dnsZone !== "");
  const visitStep = (next: Visit) => (needsAccount(next.step) && !connected ? connectFirst(next) : go(next));

  /** Shows field errors on the step that owns them. */
  const showErrors = (fields: FieldErrors, error: UserError, then: Visit | null = { step: "review" }) => {
    const { step, unknown } = sortErrors(target, fields);
    if (unknown.length > 0) setError({ ...error, hint: unknown.join(" ") });
    setErrors(fields);
    if (step && step !== screen) setVisit({ step, then });
  };

  /** Runs something that needs the account, or goes to connect first and comes back without running it. */
  const act = async (name: string, work: () => Promise<Result<null>>, back: Visit | null = null) => {
    if (!connected) return connectFirst(back);
    const result = await runner.call(name, work, true);
    if (!result || result.ok || !result.fields) return;
    setError(result.error);
    showErrors(result.fields, result.error, back);
  };

  const save = async (step: ConfigStep, change: Partial<SettingsInput> = {}) => {
    const next = { ...edits, ...change };
    setEdits(next);
    setErrors({});
    const input = withClientSecret(view, mergeSettings(view, next, options.current ? options.value : null));
    const wrong = numberErrors(target, input);
    const result: Result<DeploymentView> | undefined = Object.keys(wrong).length > 0
      ? { ok: false, error: { title: "Some settings need your attention.", hint: "Correct the marked fields, then save again." }, fields: wrong }
      : await runner.call("save", () => api.saveSettings(id, input), true);
    if (!result) return;
    if (result.ok) {
      setEdits({});
      leave(step);
      return;
    }
    if (!result.fields) return;
    const { step: owner, unknown } = sortErrors(target, result.fields);
    // On the way through setup, a later step's blanks are not this step's problem.
    if (owner && unknown.length === 0 && isBefore(target, step, owner) && visit?.then === undefined) leave(step);
    else showErrors(result.fields, result.error);
  };

  const plan = () => act("plan", () => api.plan(id), screen === "failed" ? null : { step: "review" });
  const setSsh = (open: boolean) => act("ssh", () => api.setSsh(id, open));
  const setLimit = (on: boolean) => act("limit", () => api.setWebLimit(id, on));

  /** Drops the plan, and with it the changes to a running server that were not deployed. */
  const discard = async () => {
    if ((await runner.call("discard", () => api.discardPlan(id)))?.ok) go(null);
  };

  const open = (step: ConfigStep) => {
    if (step === "review") return go({ step });
    visitStep({ step, then: stage === "draft" && screen !== "review" ? visit?.then : { step: "review" } });
  };

  const current = railStep(view, screen);
  const canOpen = (step: StepId) => {
    if (runner.busy !== null || working || step === "deploy" || step === "finish") return false;
    if (step === "where" && view.hasResources) return false;
    const steps = stepsFor(target);
    return current === null || steps.indexOf(current) > steps.indexOf(step);
  };

  const previous = (step: ConfigStep) => {
    if (visit?.then !== undefined) {
      const { then } = visit;
      return { label: "Cancel", onClick: () => { setErrors({}); go(then); } };
    }
    const before = neighbour(target, step, -1);
    if (!before) return { label: "Back", onClick: onHome };
    if (before === "where" && view.hasResources) return undefined;
    return { label: "Back", onClick: () => { setError(null); setErrors({}); setVisit({ step: before }); } };
  };

  const settings = (step: ConfigStep): SettingsProps => ({
    api, runner, view, form, options, errors, back: previous(step),
    edit: (change) => setEdits((now) => ({ ...now, ...change })),
    saveLabel: runner.busy === "save" ? "Saving…" : visit?.then !== undefined ? "Save" : "Continue",
    onSave: (change) => void save(step, change),
  });

  const askDelete = () => (connected ? (setError(null), setDeleting(true)) : connectFirst(null));
  const askAbandon = () => { setError(null); setAbandoning(true); };
  const shared = { api, runner, view };

  const content = () => {
    switch (screen) {
      case "where":
        return (
          <Where
            runner={replacing} product={view.about} initial={target} back={previous("where")}
            onChoose={(chosen) => (chosen === target ? leave("where") : void onReplace(chosen))}
          />
        );
      case "connect": return <Connect {...shared} info={info} back={previous("connect")} onDone={() => { setConnection((n) => n + 1); leave("connect"); }} />;
      case "address": return <Address {...settings("address")} info={info} />;
      case "server": return <Server {...settings("server")} />;
      case "signin": return <SignIn {...settings("signin")} source={source} />;
      case "review":
        return (
          <Review
            {...shared} options={options.value} onEdit={open} onPlan={() => void plan()}
            onDeploy={() => void act("apply", () => api.apply(id), { step: "review" })}
            back={stage === "review"
              ? { label: view.hasResources ? "Cancel the changes" : "Back", onClick: () => void discard(), disabled: runner.busy !== null }
              : stage === "draft" ? { label: "Back", onClick: () => go({ step: "signin" }) }
              : { label: "Cancel", onClick: () => go(null) }}
          />
        );
      case "deploy": return <Deploying {...shared} />;
      case "finish": return <Finish {...shared} info={info} onChange={() => go({ step: "review" })} onDelete={askDelete} onDiscard={() => void discard()} onAbandon={askAbandon} />;
      case "removing": return <Removing {...shared} />;
      case "failed":
        return (
          <Failed
            {...shared} onChange={() => go({ step: "review" })} onDelete={askDelete} onAbandon={askAbandon}
            info={info} onAllow={() => void setSsh(true)} onOpen={() => void setLimit(false)} onDiscard={() => void discard()} onConnect={() => connectFirst(null)}
            onRetry={() => (view.removalFailed ? askDelete() : view.finishing ? void runner.call("resume", () => api.resume(id)) : void plan())}
          />
        );
      case "manage":
        return (
          <Manage
            {...shared} info={info} source={source} onSource={onSource} onChange={() => go({ step: "review" })} onDelete={askDelete} onAbandon={askAbandon}
            onSsh={(on) => void setSsh(on)} onLimit={(on) => void setLimit(on)} onUpgrade={() => void act("upgrade", () => api.upgrade(id))}
            onDiscard={() => void discard()}
          />
        );
    }
  };

  return (
    <Shell
      announce={announcement(view)}
      rail={(
        <Rail
          target={target} current={current} view={view} failed={screen === "failed"} canOpen={canOpen} onOpen={(s) => open(s as ConfigStep)}
          onHome={onHome} who={who} version={info?.version ?? ""}
        />
      )}
    >
      <div className="screen" key={screen}>{content()}</div>
      {deleting && <DeleteDialog {...shared} onClose={() => setDeleting(false)} />}
      {abandoning && <AbandonDialog {...shared} onClose={() => setAbandoning(false)} />}
    </Shell>
  );
}
