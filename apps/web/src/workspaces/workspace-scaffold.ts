// What each kind writes into a brand-new workspace (issue #257, D3).
//
// Pure: it returns documents, it does not save them. The caller writes each
// one through the ordinary create wire (doc-create.ts `createDoc`, an empty
// `baseVersionId`), so a scaffold document is an ordinary first version with
// ordinary history — never a special file the daemon materialises. A path
// that is already taken is left alone: registering an existing folder as a
// skill must not overwrite the SKILL.md it already has.
//
// ORDER MATTERS for a dashboard: `data.json` is written BEFORE `index.html`,
// because the bridge's `readJson` rejects `not_found` and `writeJson` refuses
// a file that does not exist — a page opened the instant after create would
// otherwise paint its error state.

import { skillSlugFromName, type WorkspaceKind } from "@draftmesh/contracts";

/** One document a scaffold writes. */
export interface ScaffoldDoc {
  /** Workspace-relative path, no leading slash. */
  path: string;
  content: string;
}

/**
 * The slug a scaffolded `SKILL.md` carries as its `name:`.
 *
 * `skillSlugFromName` returns "" for a name with no sluggable characters at
 * all ("日本語", "!!!") — deliberate there, wrong here: a scaffold must never
 * write a `name:` its own validity check would reject, so an empty slug falls
 * back to a valid, deterministic placeholder the author can rename.
 */
export const FALLBACK_SKILL_SLUG = "untitled-skill";

export function scaffoldSkillSlug(name: string): string {
  const slug = skillSlugFromName(name);
  return slug === "" ? FALLBACK_SKILL_SLUG : slug;
}

/** A YAML double-quoted scalar — safe for a description holding `:` or quotes. */
function yamlQuoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function skillDoc(name: string): ScaffoldDoc {
  const slug = scaffoldSkillSlug(name);
  const title = name.trim() === "" ? slug : name.trim();
  // Single-line frontmatter scalars on purpose: a folded `>` block is legal
  // in the spec but only just being taught to the map's frontmatter reader,
  // and a scaffold should be detectable as a skill on every host from the
  // moment it is written.
  const description =
    "Say what this skill does and when an agent should use it — replace this line before sharing it.";
  return {
    path: "SKILL.md",
    content: [
      "---",
      `name: ${slug}`,
      `description: ${yamlQuoted(description)}`,
      "---",
      "",
      `# ${title}`,
      "",
      "## What this skill does",
      "",
      "One paragraph an agent can act on.",
      "",
      "## When to use it",
      "",
      "The situations this applies to — and the ones it does not.",
      "",
      "## How to use it",
      "",
      "1. First step.",
      "2. Second step.",
      "",
    ].join("\n"),
  };
}

function dashboardDataDoc(name: string): ScaffoldDoc {
  const data = {
    title: name.trim() === "" ? "Dashboard" : name.trim(),
    metrics: [
      { label: "First metric", value: 0 },
      { label: "Second metric", value: 0 },
    ],
  };
  return { path: "data.json", content: `${JSON.stringify(data, null, 2)}\n` };
}

/** HTML-escape text going into the starter page. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function dashboardPageDoc(name: string): ScaffoldDoc {
  const title = escapeHtml(name.trim() === "" ? "Dashboard" : name.trim());
  return {
    path: "index.html",
    content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <style>
      body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; color: #18181b; }
      h1 { font-size: 20px; margin: 0 0 16px; }
      .metric { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #e4e4e7; }
      .value { font-variant-numeric: tabular-nums; font-weight: 600; }
      .status { margin-top: 16px; color: #71717a; font-size: 12px; }
    </style>
  </head>
  <body>
    <h1>${title}</h1>
    <div id="metrics">Loading…</div>
    <button type="button" id="bump">Add one to the first metric</button>
    <p class="status" id="status">Reading data.json…</p>
    <script>
      // The data lives in data.json — anyone, or any agent, can edit it and
      // this page refreshes itself. See Settings → Help → Data-driven pages.
      var state = null;

      function render(data) {
        state = data;
        var host = document.getElementById("metrics");
        host.textContent = "";
        (data.metrics || []).forEach(function (m) {
          var row = document.createElement("div");
          row.className = "metric";
          var label = document.createElement("span");
          label.textContent = m.label;
          var value = document.createElement("span");
          value.className = "value";
          value.textContent = String(m.value);
          row.appendChild(label);
          row.appendChild(value);
          host.appendChild(row);
        });
        document.getElementById("status").textContent = "Reading data.json";
      }

      function read() {
        window.draftmesh.readJson("data.json").then(render, function (err) {
          document.getElementById("status").textContent = "Could not read data.json (" + err.message + ")";
        });
      }

      function start() {
        read();
        window.draftmesh.onDataChange("data.json", read);
        document.getElementById("bump").onclick = function () {
          if (!state || !state.metrics || !state.metrics.length) return;
          var next = JSON.parse(JSON.stringify(state));
          next.metrics[0].value = Number(next.metrics[0].value || 0) + 1;
          // writeJson always ASKS: DraftMesh shows the exact JSON and you approve it.
          window.draftmesh.writeJson("data.json", next).then(
            function () { document.getElementById("status").textContent = "Saved."; },
            function (err) {
              document.getElementById("status").textContent =
                err.message === "denied" ? "Not saved." : "Could not save (" + err.message + ")";
            }
          );
        };
      }

      if (window.draftmesh) { start(); } else { window.addEventListener("draftmesh-ready", start); }
    </script>
  </body>
</html>
`,
  };
}

function prototypePageDoc(name: string): ScaffoldDoc {
  const title = escapeHtml(name.trim() === "" ? "Prototype" : name.trim());
  return {
    path: "index.html",
    content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <style>
      body { font: 14px/1.6 system-ui, sans-serif; margin: 24px; color: #18181b; }
      h1 { font-size: 20px; margin: 0 0 8px; }
      p { max-width: 60ch; }
      .muted { color: #71717a; }
    </style>
  </head>
  <body>
    <h1>${title}</h1>
    <p class="muted">A prototype is a page people review. Build the screens here, then ask for sign-off.</p>
    <p>Replace this with the first screen.</p>
  </body>
</html>
`,
  };
}

/**
 * The documents to write into a new workspace of `kind`, in write order.
 * A project scaffolds nothing — an empty folder is the honest starting point
 * (the map already treats a root `README.md` as the entry document if the
 * author writes one). `memory` is not a kind this server offers and scaffolds
 * as a project does.
 */
export function scaffoldDocsFor(kind: WorkspaceKind | null, name: string): ScaffoldDoc[] {
  if (kind === "skill") return [skillDoc(name)];
  if (kind === "dashboard") return [dashboardDataDoc(name), dashboardPageDoc(name)];
  if (kind === "prototype") return [prototypePageDoc(name)];
  return [];
}
