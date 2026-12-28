// Where new servers and updates get DraftMesh from.
import { useState } from "react";
import type { DeployerApi, FieldErrors, SourceView } from "../../shared/contract";
import { RELEASE_BRANCH, RELEASE_REPOSITORY } from "../../shared/release";
import { Button, Checkbox, ErrorPanel, Page, Panel, TextField, useFocusInvalid, useRunner, type Runner } from "../ui";

const PUBLIC = { repository: RELEASE_REPOSITORY, branch: RELEASE_BRANCH };

/** "GordoLabs/draftmesh_oss", with the host in front when it is not github.com. */
export const shortRepository = (repository: string): string => repository.replace(/^https:\/\/(github\.com\/)?/, "");

/** Reads the branch now, not at the next hourly look. Every deployment hears of a newer version by itself. */
export function CheckForUpdates({ api, runner, onSource, disabled }: {
  api: DeployerApi; runner: Runner; onSource: (source: SourceView) => void; disabled?: boolean;
}) {
  const check = async () => {
    onSource(await api.checkSource());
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

export function Source({ api, source, onSource, onBack }: {
  api: DeployerApi; source: SourceView; onSource: (source: SourceView) => void; onBack: () => void;
}) {
  const runner = useRunner();
  const [repository, setRepository] = useState(source.repository);
  const [branch, setBranch] = useState(source.branch);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saved, setSaved] = useState(false);
  useFocusInvalid(errors);
  const busy = runner.busy !== null;
  const save = async (input: { repository: string; branch: string; token?: string }) => {
    setErrors({});
    setSaved(false);
    const result = await runner.call("save", () => api.saveSource(input), true);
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
  const same = repository.trim() === source.repository;
  return (
    <Page
      title="Where DraftMesh comes from" error={runner.error} back={{ label: "Back", onClick: onBack }}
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
        <CheckForUpdates api={api} runner={runner} onSource={onSource} />
      </Panel>
      <TextField
        label="Repository" value={repository} error={errors.repository} onChange={setRepository}
        hint="Such as your-organization/draftmesh_oss on github.com, or the whole address on your GitHub Enterprise server."
      />
      <TextField label="Branch" value={branch} error={errors.branch} onChange={setBranch} />
      <TextField
        label="Access token (only for a private repository)" secret value={token ?? ""} error={errors.token}
        hint={`${source.token === "saved" && same ? "A token is saved. Leave this empty to keep it. " : ""}Create a fine-grained token on GitHub that may only read the contents of this one repository. Each server you deploy keeps a copy, to download DraftMesh.`}
        onChange={(value) => setToken(value || undefined)}
      />
      {source.token !== "none" && same && !token && (
        <Checkbox label="Remove the saved token" hint="For a repository that is public now." checked={token === ""} onChange={(remove) => setToken(remove ? "" : undefined)} />
      )}
      {!source.isDefault && (
        <Button onClick={() => { setRepository(PUBLIC.repository); setBranch(PUBLIC.branch); void save({ ...PUBLIC, token: "" }); }} disabled={busy}>
          Use the public DraftMesh repository
        </Button>
      )}
    </Page>
  );
}
