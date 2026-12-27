import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode,
} from "react";
import type { AppInfo, DeployerApi, LinkId, ProgressStep, Result, StepState, UserError } from "../shared/contract";
import { wordingFor } from "../shared/wording";

/** Which edition the pages belong to. */
export const Edition = createContext<AppInfo["edition"]>("app");
/** Says a sentence about "this computer" or "the app" as this edition means it. */
export const useSay = (): ((text: string) => string) => wordingFor(useContext(Edition));

// --- Calling the app -------------------------------------------------------

const crash = (cause: unknown, say: (text: string) => string): UserError => ({
  title: "Something went wrong inside this app.",
  hint: say("Try again. If it happens again, quit the app and open it again. Your deployments are kept."),
  detail: cause instanceof Error ? cause.message : String(cause),
});

export interface Runner {
  busy: string | null;
  error: UserError | null;
  setError(error: UserError | null): void;
  /** One call at a time. Failures become `error`; with `ownFields`, the caller shows field errors itself. */
  call<T>(name: string, work: () => Promise<Result<T>>, ownFields?: boolean): Promise<Result<T> | undefined>;
  /** For calls that answer nothing worth showing. */
  quiet(work: Promise<unknown>): void;
}

export function useRunner(): Runner {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<UserError | null>(null);
  const running = useRef(false);
  const edition = useContext(Edition);
  const call = useCallback(async <T,>(name: string, work: () => Promise<Result<T>>, ownFields = false) => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(name);
    setError(null);
    try {
      const result = await work();
      if (!result.ok && !(ownFields && result.fields)) setError(result.error);
      return result;
    } catch (cause) {
      setError(crash(cause, wordingFor(edition)));
      return undefined;
    } finally {
      running.current = false;
      setBusy(null);
    }
  }, [edition]);
  const quiet = useCallback((work: Promise<unknown>) => void work.catch((cause) => setError(crash(cause, wordingFor(edition)))), [edition]);
  return { busy, error, setError, call, quiet };
}

// --- Page ------------------------------------------------------------------

export interface PageAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

/** One screen: a heading that takes focus, the content, and the actions in their fixed place. */
export function Page(props: {
  title: string;
  lead?: ReactNode;
  error?: UserError | null;
  errorAction?: PageAction;
  primary?: PageAction;
  back?: PageAction;
  children?: ReactNode;
}) {
  const { title, lead, error, errorAction, primary, back, children } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (primary && !primary.disabled) primary.onClick();
  };
  return (
    <form className="page" onSubmit={submit} noValidate>
      <div className="page-scroll">
        <div className="column">
          <h1 ref={heading} tabIndex={-1}>{title}</h1>
          {lead && <p className="lead">{lead}</p>}
          {error && <ErrorPanel error={error} action={errorAction} />}
          {children}
        </div>
      </div>
      {(primary || back) && (
        <div className="actions">
          <div className="column actions-row">
            {back && <Button onClick={back.onClick} disabled={back.disabled}>{back.label}</Button>}
            {primary && <button type="submit" className="button primary" disabled={primary.disabled}>{primary.label}</button>}
          </div>
        </div>
      )}
    </form>
  );
}

export function Button(props: {
  onClick: () => void; children: ReactNode; disabled?: boolean; kind?: "plain" | "danger" | "link"; label?: string;
}) {
  return (
    <button
      type="button" className={`button ${props.kind ?? "plain"}`} onClick={props.onClick}
      disabled={props.disabled} aria-label={props.label}
    >
      {props.children}
    </button>
  );
}

export function ErrorPanel({ error, action }: { error: UserError; action?: PageAction }) {
  const box = useRef<HTMLDivElement>(null);
  // Braces matter: Chromium's scrollIntoView returns a promise, which React would call as a cleanup.
  useEffect(() => { box.current?.scrollIntoView?.({ block: "nearest" }); }, [error]);
  return (
    <div className="panel error" role="alert" ref={box}>
      <h2>{error.title}</h2>
      <p>{error.hint}</p>
      {error.detail && (
        <details>
          <summary>Show details</summary>
          <pre tabIndex={0}>{error.detail}</pre>
        </details>
      )}
      {action && <Button onClick={action.onClick} disabled={action.disabled}>{action.label}</Button>}
    </div>
  );
}

export function Panel({ title, children, tone }: { title?: string; children: ReactNode; tone?: "note" | "warn" }) {
  return (
    <section className={`panel ${tone ?? ""}`}>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

export function LinkButton({ api, link, runner, children }: {
  api: DeployerApi; link: LinkId; runner: Runner; children: ReactNode;
}) {
  const edition = useContext(Edition);
  return (
    <Button onClick={() => runner.quiet(api.openLink(link))}>
      {children}
      <svg className="external" viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2H2v8h8V8M7 2h3v3M10 2 5.5 6.5" /></svg>
      <span className="sr-only"> ({edition === "app" ? "opens your browser" : "opens a new tab"})</span>
    </Button>
  );
}

/** After a refused form, puts the user on the first marked field. */
export function useFocusInvalid(errors: Record<string, string>, screen?: string) {
  useEffect(() => {
    if (Object.keys(errors).length > 0) document.querySelector<HTMLElement>("main [aria-invalid=true], main [data-invalid=true]")?.focus();
  }, [errors, screen]);
}

// --- Fields ----------------------------------------------------------------

interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string;
}

/** Ids that tie the hint and the error to their control. */
function useDescription({ hint, error }: Pick<FieldProps, "hint" | "error">) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;
  return {
    id,
    control: { id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined },
    notes: (
      <>
        {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
        {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
      </>
    ),
  };
}

export function TextField({ label, hint, error, value, onChange, secret, suffix, ...input }: FieldProps & {
  value: string;
  onChange: (value: string) => void;
  secret?: boolean;
  suffix?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "id">) {
  const { id, control, notes } = useDescription({ hint, error });
  const [shown, setShown] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="control">
        <input
          autoComplete="off" autoCapitalize="none" spellCheck={false} {...input} {...control}
          type={secret && !shown ? "password" : input.type ?? "text"}
          value={value} onChange={(e) => onChange(e.target.value)}
        />
        {suffix && <span className="suffix">{suffix}</span>}
        {secret && (
          <button type="button" className="reveal" aria-pressed={shown} aria-label={`Show ${label}`} onClick={() => setShown(!shown)}>
            {shown ? "Hide" : "Show"}
          </button>
        )}
      </div>
      {notes}
    </div>
  );
}

export function SelectField({ label, hint, error, value, onChange, choices, disabled }: FieldProps & {
  value: string; onChange: (value: string) => void; choices: { value: string; label: string }[]; disabled?: boolean;
}) {
  const { id, control, notes } = useDescription({ hint, error });
  const known = choices.some((c) => c.value === value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select {...control} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
        {!known && <option value={value}>{value === "" ? "Choose one" : value}</option>}
        {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
      {notes}
    </div>
  );
}

export function FileField({ label, hint, error, fileName, onPick, disabled }: FieldProps & {
  fileName: string | null; onPick: () => void; disabled?: boolean;
}) {
  const { control, notes } = useDescription({ hint, error });
  const { "aria-invalid": invalid, ...rest } = control;
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="file">
        <button type="button" className="button plain" onClick={onPick} disabled={disabled} data-invalid={invalid} {...rest}>
          {fileName ? "Choose another file" : "Choose the file"}
        </button>
        <span className="file-name" role="status">{fileName ?? "No file chosen"}</span>
      </div>
      {notes}
    </div>
  );
}

export interface CardChoice<T extends string> {
  value: T;
  title: string;
  text?: ReactNode;
  aside?: string;
  badge?: string;
}

export function RadioCards<T extends string>({ legend, hideLegend, choices, value, onChange, error, hint, disabled, dense }: {
  legend: string; hideLegend?: boolean; choices: CardChoice<T>[]; value: T | ""; onChange: (value: T) => void;
  error?: string; hint?: ReactNode; disabled?: boolean; dense?: boolean;
}) {
  const { id, control, notes } = useDescription({ hint, error });
  return (
    <fieldset className={`cards ${dense ? "dense" : ""}`} disabled={disabled} aria-describedby={control["aria-describedby"]}>
      <legend className={hideLegend ? "sr-only" : ""}>{legend}</legend>
      <div className="card-list">
        {choices.map((c, i) => (
          <label key={c.value} className="card">
            <input
              type="radio" name={id} value={c.value} checked={value === c.value} onChange={() => onChange(c.value)}
              aria-invalid={error ? true : undefined} aria-labelledby={`${id}-${i}-t`} aria-describedby={`${id}-${i}-d`}
            />
            <span className="card-body">
              <span className="card-title"><span id={`${id}-${i}-t`}>{c.title}</span>{c.badge && <span className="badge">{c.badge}</span>}</span>
              <span className="card-text" id={`${id}-${i}-d`}>{c.text}{c.aside && dense && <span className="sr-only">, {c.aside}</span>}</span>
            </span>
            {c.aside && <span className="card-aside" aria-hidden="true">{c.aside}</span>}
          </label>
        ))}
      </div>
      {notes}
    </fieldset>
  );
}

export function Checkbox({ label, hint, checked, onChange, disabled }: {
  label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean;
}) {
  const { id, control, notes } = useDescription({ hint });
  return (
    <div className="checkbox">
      <input type="checkbox" {...control} checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} />
      <div>
        <label htmlFor={id}>{label}</label>
        {notes}
      </div>
    </div>
  );
}

// --- Pieces ----------------------------------------------------------------

export function CopyRow({ api, runner, label, value, copy = true }: {
  api: DeployerApi; runner: Runner; label: string; value: string; copy?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="copy-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
      {copy && (
        <Button label={`Copy ${label.toLowerCase()}`} onClick={() => runner.quiet(api.copyText(value).then(() => setCopied(true)))}>
          {copied ? "Copied" : "Copy"}
        </Button>
      )}
      <span className="sr-only" role="status">{copied ? `${label} copied` : ""}</span>
    </div>
  );
}

export const STATE_TEXT: Record<StepState, string> = {
  pending: "Not started", active: "In progress", done: "Done", failed: "Failed",
};

export function StateMark({ state }: { state: StepState }) {
  return (
    <span className={`mark ${state}`}>
      {state === "done" && <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2.5 6.5 2.5 2.5 4.5-5.5" /></svg>}
      {state === "failed" && <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9" /></svg>}
      <span className="sr-only">{STATE_TEXT[state]}</span>
    </span>
  );
}

/** `activeHint` is shown under the step that is running. */
export function Progress({ steps, activeHint }: { steps: ProgressStep[]; activeHint?: string }) {
  if (steps.length === 0) return <p className="muted">Starting…</p>;
  return (
    <ol className="strand">
      {steps.map((s) => (
        <li key={s.id} className={s.state}>
          <StateMark state={s.state} />
          <span className="strand-label">{s.label}{activeHint && s.state === "active" && <span className="strand-hint">{activeHint}</span>}</span>
          {s.note && <span className="strand-note">{s.note}</span>}
        </li>
      ))}
    </ol>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const before = document.activeElement;
    // jsdom has no showModal.
    if (element.showModal) element.showModal();
    else element.setAttribute("open", "");
    return () => {
      element.close?.();
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <h2 id={id}>{title}</h2>
      {children}
    </dialog>
  );
}

export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#315CF5" />
      <g transform="translate(2 2) scale(.29167)" fill="none" stroke="#fff" strokeWidth="10" strokeLinecap="square" strokeLinejoin="round">
        <path d="M20 16H48C67 16 80 29 80 48S67 80 48 80H20Z" /><path d="M20 35H41L54 48L41 61H20" />
      </g>
    </svg>
  );
}
