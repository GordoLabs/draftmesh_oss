// What can be deployed, and where new servers and updates of it come from.
import { useState } from "react";
import type { DeployerApi, FieldErrors, ProductId, ProductInfo, Result, SourceInput, SourceView } from "../../shared/contract";
import { RELEASE_BRANCH, RELEASE_REPOSITORY } from "../../shared/release";
import { Button, Checkbox, ErrorPanel, Page, Panel, TextField, useFocusInvalid, useRunner, type Runner } from "../ui";

const PUBLIC = { repository: RELEASE_REPOSITORY, branch: RELEASE_BRANCH };

/** "GordoLabs/draftmesh_oss", with the host in front when it is not github.com. */
export const shortRepository = (repository: string): string => repository.replace(/^https:\/\/(github\.com\/)?/, "");

/** The Deployer as a server comes from the same place as DraftMesh. */
export const sourceKey = (product: ProductId): ProductId => (product === "deployer" ? "draftmesh" : product);

/** Reads the branch now, not at the next hourly look. Every deployment hears of a newer version by itself. */
export function CheckForUpdates({ api, runner, products, onSource, disabled }: {
  api: DeployerApi; runner: Runner; products: ProductId[]; onSource: (source: SourceView) => void; disabled?: boolean;
}) {
  const check = async () => {
    for (const product of new Set(products.map(sourceKey))) onSource(await api.checkSource(product));
    return { ok: true as const, value: null };
  };
  return (
    <Button onClick={() => void runner.call("updates", check)} disabled={disabled || runner.busy !== null}>
      {runner.busy === "updates" ? "Checking…" : "Check for updates"}
    </Button>
  );
}

/** What the last look found: `found`, or why there was no answer, and when that was. */
export function LastCheck({ source, found }: { source: SourceView | null; found: string }) {
  const at = source?.checkedAt && new Date(source.checkedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (source?.problem) return <p role="status">The last check did not work. {source.problem.title} {source.problem.hint}</p>;
  return <p role="status">{found}{at && ` Last checked ${at}.`}</p>;
}

/** The three fields that say where a product is. */
function SourceFields({ name, repository, branch, token, source, errors, onRepository, onBranch, onToken }: {
  name: string; repository: string; branch: string; token: string | undefined; source: SourceView | null; errors: FieldErrors;
  onRepository: (value: string) => void; onBranch: (value: string) => void; onToken: (value: string | undefined) => void;
}) {
  const same = repository.trim() === source?.repository;
  return (
    <>
      <TextField
        label="Repository" value={repository} error={errors.repository} onChange={onRepository}
        hint={`Such as your-organization/${source ? source.repository.split("/").at(-1) : "your-product"} on github.com, or the whole address on your GitHub Enterprise server.`}
      />
      <TextField label="Branch" value={branch} error={errors.branch} onChange={onBranch} />
      <TextField
        label="Access token (only for a private repository)" secret value={token ?? ""} error={errors.token}
        hint={`${source?.token === "saved" && same ? "A token is saved. Leave this empty to keep it. " : ""}Create a fine-grained token on GitHub that may only read the contents of this one repository. Each server you deploy keeps a copy, to download ${name}.`}
        onChange={(value) => onToken(value || undefined)}
      />
      {source && source.token !== "none" && same && !token && (
        <Checkbox label="Remove the saved token" hint="For a repository that is public now." checked={token === ""} onChange={(remove) => onToken(remove ? "" : undefined)} />
      )}
    </>
  );
}

export function Source({ api, name, source, onSource, onBack }: {
  api: DeployerApi; name: string; source: SourceView; onSource: (source: SourceView) => void; onBack: () => void;
}) {
  const runner = useRunner();
  const [repository, setRepository] = useState(source.repository);
  const [branch, setBranch] = useState(source.branch);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saved, setSaved] = useState(false);
  useFocusInvalid(errors);
  const busy = runner.busy !== null;
  const save = async (input: SourceInput) => {
    setErrors({});
    setSaved(false);
    const result = await runner.call("save", () => api.saveSource(input, source.product), true);
    if (!result) return;
    if (!result.ok) {
      runner.setError(result.error);
      return setErrors(result.fields ?? {});
    }
    setRepository(result.value.repository);
    setBranch(result.value.branch);
    setToken(undefined);
    setSaved(true);
    onSource(result.value);
  };
  return (
    <Page
      title={`Where ${name} comes from`} error={runner.error} back={{ label: "Back", onClick: onBack }}
      lead="New servers and updates are built from the newest version on one branch of a GitHub repository. Use your organization's own copy to decide yourself what gets deployed."
      primary={{ label: runner.busy === "save" ? "Checking the repository…" : "Save", onClick: () => void save({ repository, branch, token }), disabled: busy }}
    >
      {saved && <Panel tone="note"><p role="status">Saved. Servers that already run change with their next update, never by themselves.</p></Panel>}
      {!runner.error && source.problem && <ErrorPanel error={source.problem} />}
      <Panel title={source.commit ? `Newest version: ${source.commit.slice(0, 7)}` : "No version found yet"}>
        <p>
          From {shortRepository(source.repository)}, branch {source.branch}.
          {source.checkedAt ? ` Checked ${new Date(source.checkedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.` : source.commit ? " This is the one that came with the Deployer." : ""}
        </p>
        <CheckForUpdates api={api} runner={runner} products={[source.product]} onSource={onSource} />
      </Panel>
      <SourceFields
        name={name} repository={repository} branch={branch} token={token} source={source} errors={errors}
        onRepository={setRepository} onBranch={setBranch} onToken={setToken}
      />
      {source.product === "draftmesh" && !source.isDefault && (
        <Button onClick={() => { setRepository(PUBLIC.repository); setBranch(PUBLIC.branch); void save({ ...PUBLIC, token: "" }); }} disabled={busy}>
          Use the public DraftMesh repository
        </Button>
      )}
    </Page>
  );
}

/** Everything the Deployer can set up. The Deployer itself is offered on the first page. */
export function Products({ api, products, sources, onSource, onAdd, onStart, onChanged, onBack }: {
  api: DeployerApi; products: ProductInfo[]; sources: Readonly<Record<ProductId, SourceView>>;
  onSource: (product: ProductId) => void; onAdd: () => void; onStart: (product: ProductId) => void; onChanged: () => void; onBack: () => void;
}) {
  const runner = useRunner();
  const busy = runner.busy !== null;
  const remove = async (product: ProductId) => {
    if ((await runner.call("remove", () => api.removeProduct(product)))?.ok) onChanged();
  };
  return (
    <Page
      title="Products" error={runner.error} back={{ label: "Back", onClick: onBack }}
      lead="What this Deployer can put on a server. Any product whose repository has a deployer.json can be added."
      primary={{ label: "Add a product", onClick: onAdd, disabled: busy }}
    >
      <ul className="deployments">
        {products.filter(({ id }) => id !== "deployer").map(({ id, name, summary }) => {
          const source = sources[id];
          return (
            <li key={id} className="panel">
              <div>
                <h2>{name}</h2>
                <p>{summary}</p>
                {source && <p className="muted">{shortRepository(source.repository)}, branch {source.branch}</p>}
                {source?.problem && <p className="deployment-problem"><b>{source.problem.title}</b> {source.problem.hint}</p>}
              </div>
              <div className="deployment-actions">
                {id !== "draftmesh" && <Button kind="link" label={`Remove ${name}`} disabled={busy} onClick={() => void remove(id)}>Remove</Button>}
                <Button label={`${name} source`} onClick={() => onSource(id)} disabled={busy || !source}>Source</Button>
                <Button label={`Set up ${name}`} onClick={() => onStart(id)} disabled={busy}>Set up</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}

export function AddProduct({ api, onAdded, onBack }: { api: DeployerApi; onAdded: (product: ProductInfo) => void; onBack: () => void }) {
  const runner = useRunner();
  const [input, setInput] = useState<SourceInput>({ repository: "", branch: "main" });
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);
  const add = async () => {
    setErrors({});
    const result: Result<ProductInfo> | undefined = await runner.call("add", () => api.addProduct(input), true);
    if (result?.ok) return onAdded(result.value);
    if (!result) return;
    runner.setError(result.error);
    setErrors(result.fields ?? {});
  };
  return (
    <Page
      title="Add a product" error={runner.error} back={{ label: "Back", onClick: onBack, disabled: runner.busy !== null }}
      lead="The Deployer reads the product's deployer.json, which says how to install it and what to ask."
      primary={{ label: runner.busy === "add" ? "Reading the repository…" : "Add", onClick: () => void add(), disabled: runner.busy !== null }}
    >
      <Panel tone="warn" title="Only add software you trust">
        <p>Its developers decide what runs on the servers you set up for it, with full control over those servers.</p>
      </Panel>
      <SourceFields
        name="the product" repository={input.repository} branch={input.branch} token={input.token} source={null} errors={errors}
        onRepository={(repository) => setInput({ ...input, repository })} onBranch={(branch) => setInput({ ...input, branch })}
        onToken={(token) => setInput({ ...input, token })}
      />
    </Page>
  );
}
