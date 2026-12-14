// ---------------------------------------------------------------------------
// The published `draftmesh` package.json, as a pure function so its shape is
// testable without a full build, plus the constants and bin snippets the build
// shares (p7-interfaces §1, §2).
//
// The package is self-hosted DraftMesh: the CLI, the host it starts, the web
// UI and the PDF fonts, in one code-split bundle and a bin. npm resolves
// NOTHING when it installs: the bundle flattens every dependency it uses, and
// the packages it leaves external (optional-packages.mjs) are OPTIONAL peers,
// which npm does not install. Never a shrinkwrap or bundleDependencies (#1178:
// both are inflated at reify without a platform check).
// ---------------------------------------------------------------------------

/**
 * The oldest Node the published package runs on: the first Node 24 LTS
 * release (p7-interfaces §1). node:sqlite (the MetaStore) is unflagged there
 * and has its `timeout` option.
 */
export const NODE_FLOOR = "24.11.0";

/**
 * Later release lines that are above NODE_FLOOR by number but older by
 * feature: [major, first minor that works]. None above 24.11.
 */
export const NODE_FLOOR_GAPS = [];

/** npm trusted publishing refuses a package whose repository.url does not name the publishing repo exactly. */
export const REPOSITORY_URL = "git+https://github.com/GordoLabs/draftmesh_oss.git";

/**
 * The repository's browsable https URL, from REPOSITORY_URL's npm form
 * (`git+https://…/<owner>/<repo>.git` → `https://…/<owner>/<repo>`).
 *
 * @param {string} [repositoryUrl]
 */
export function repositoryWebUrl(repositoryUrl = REPOSITORY_URL) {
  return repositoryUrl.replace(/^git\+/u, "").replace(/\.git$/u, "").replace(/\/+$/u, "");
}

/** A link target that already names a place on its own: a scheme, `//host`, or an in-page `#anchor`. */
const SELF_CONTAINED_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu;

/**
 * The README as the npm package page shows it. The repository README links
 * `docs/…`, `docker-compose.yml` and `examples/…` relative to the repository
 * root; on the package page those resolve against nothing (or against
 * `repository.directory`), so every relative link and image is made absolute
 * to the repository at `ref`: links to `<web>/blob/<ref>/<path>` (`tree/` for
 * a path written with a trailing slash), images to the raw file. Absolute, `mailto:` and `#anchor`
 * targets, fenced code and inline code spans are left exactly as written; a
 * target that climbs out of the repository (`../`) is left too.
 *
 * @param {string} markdown the repository README
 * @param {{ repositoryUrl?: string, ref?: string }} [options] `ref` is a branch
 *   or the full commit the package was built from (default `main`)
 * @returns {string}
 */
export function publishedReadme(markdown, { repositoryUrl = REPOSITORY_URL, ref = "main" } = {}) {
  const web = repositoryWebUrl(repositoryUrl);
  const raw = web.startsWith("https://github.com/")
    ? `https://raw.githubusercontent.com/${web.slice("https://github.com/".length)}/${ref}`
    : `${web}/raw/${ref}`;

  /** @param {string} target @param {boolean} image */
  const absolute = (target, image) => {
    if (target === "" || SELF_CONTAINED_TARGET.test(target)) return target;
    const cut = target.search(/[?#]/u);
    const pathPart = cut === -1 ? target : target.slice(0, cut);
    const suffix = cut === -1 ? "" : target.slice(cut);
    const segments = [];
    for (const segment of pathPart.replace(/^\/+/u, "").split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.length === 0) return target;
        segments.pop();
        continue;
      }
      segments.push(segment);
    }
    const resolved = segments.join("/");
    if (image) return `${raw}/${resolved}${suffix}`;
    if (resolved === "") return `${web}/tree/${ref}${suffix}`;
    // A trailing slash says directory; anything else is a file (GitHub
    // redirects a blob/ URL that names a directory to tree/).
    return pathPart.endsWith("/") ? `${web}/tree/${ref}/${resolved}/${suffix}` : `${web}/blob/${ref}/${resolved}${suffix}`;
  };

  // `[text](target "title")` and `![alt](target)`, the text allowed one level
  // of nested brackets so `[![badge](img)](link)` rewrites both targets.
  const INLINE = /(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\((\s*)(<[^>]*>|[^\s)]+)((?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*)\)/gu;
  /** @param {string} text */
  const rewriteInline = (text) =>
    text.replace(INLINE, (_match, bang, label, lead, target, tail) => {
      const image = bang === "!";
      const bracketed = target.startsWith("<") && target.endsWith(">");
      const bare = bracketed ? target.slice(1, -1) : target;
      const next = absolute(bare, image);
      return `${bang}[${rewriteInline(label)}](${lead}${bracketed ? `<${next}>` : next}${tail})`;
    });
  /** HTML `src`/`href` attributes; an `<img>` is an image. @param {string} text */
  const rewriteHtml = (text) =>
    text.replace(/<(img|a|source)\b[^>]*>/giu, (tag, name) =>
      tag.replace(/\b(src|href|srcset)=(["'])([^"']*)\2/giu, (_attr, attr, quote, value) =>
        `${attr}=${quote}${absolute(value, name.toLowerCase() !== "a")}${quote}`
      )
    );
  /** Rewrite one line outside fenced code, never inside a code span. @param {string} line */
  const rewriteLine = (line) => {
    const definition = /^( {0,3}\[[^\]]+\]:[ \t]*)(<[^>]*>|\S+)(.*)$/u.exec(line);
    if (definition !== null) {
      const [, head, target, rest] = definition;
      const bracketed = target.startsWith("<") && target.endsWith(">");
      const next = absolute(bracketed ? target.slice(1, -1) : target, false);
      return `${head}${bracketed ? `<${next}>` : next}${rest}`;
    }
    // Code spans are set aside first (a link's TEXT may hold one), then put back.
    const spans = [];
    const masked = line.replace(/(`+)[^`]*?\1/gu, (span) => `\u0000${spans.push(span) - 1}\u0000`);
    return rewriteHtml(rewriteInline(masked)).replace(/\u0000(\d+)\u0000/gu, (_m, index) => spans[Number(index)]);
  };

  let fence = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
      if (fence !== null) {
        if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        return line;
      }
      if (marker !== null) {
        fence = marker[1];
        return line;
      }
      return rewriteLine(line);
    })
    .join("\n");
}

/**
 * The first statement of every published bin: refuse a Node below
 * NODE_FLOOR (or inside a NODE_FLOOR_GAPS line) by name. npm only warns on
 * `engines`, and an older Node would otherwise fail later, inside a bundled
 * dependency, with nothing to say why.
 */
export function nodeFloorGate(floor = NODE_FLOOR, gaps = NODE_FLOOR_GAPS) {
  const [major, minor] = floor.split(".").map(Number);
  const shown = `${major}.${minor}`;
  const gapTests = gaps.map(([gapMajor, gapMinor]) => ` || (major === ${gapMajor} && minor < ${gapMinor})`).join("");
  return `// The engines floor (#1136), enforced: npm only warns on it.
{
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < ${major} || (major === ${major} && minor < ${minor})${gapTests}) {
    process.stderr.write(
      \`DraftMesh needs Node.js ${shown} or newer; this is \${process.version}. Install the current LTS from https://nodejs.org/ and run it again.\\n\`
    );
    process.exit(1);
  }
}`;
}

/**
 * The bin's second statement: drop node:sqlite's ExperimentalWarning, and
 * nothing else. The same predicate as apps/daemon/src/oss/quiet-sqlite-warning.ts,
 * inlined because in a bundle the external `node:sqlite` import is hoisted
 * above every inlined module body, so the filter must be installed before the
 * CLI bundle loads. It sets the same process-wide flag, so the bundled module
 * sees it installed and adds no second wrapper.
 */
export function sqliteWarningFilter() {
  return `// node:sqlite's ExperimentalWarning, and only it, stays quiet (quiet-sqlite-warning.ts).
{
  const installed = Symbol.for("draftmesh.quietSqliteWarning");
  if (process[installed] !== true) {
    process[installed] = true;
    const original = process.emitWarning.bind(process);
    process.emitWarning = (warning, ...rest) => {
      let name;
      if (warning instanceof Error) name = warning.name;
      else if (typeof rest[0] === "string") name = rest[0];
      else if (typeof rest[0] === "object" && rest[0] !== null && typeof rest[0].type === "string") name = rest[0].type;
      const message = warning instanceof Error ? warning.message : typeof warning === "string" ? warning : "";
      if (name === "ExperimentalWarning" && /sqlite/i.test(message)) return;
      original(warning, ...rest);
    };
  }
}`;
}

/**
 * @param {{
 *   version: string,
 *   files: string[],
 *   gitHead?: string,
 *   peer: { peerDependencies: Record<string, string>, peerDependenciesMeta: Record<string, { optional: true }> },
 * }} input
 *   `gitHead` is the full commit the bundle was built from. Stamped into the
 *   manifest at build because the release publishes the packed tarball itself
 *   (#672), and npm records a tarball's gitHead only from its package.json.
 *   `peer` is peerDependencyRanges() (optional-packages.mjs).
 */
export function publishedManifest({ version, files, gitHead, peer }) {
  if (gitHead !== undefined && !/^[0-9a-f]{40}$/u.test(gitHead)) throw new Error("gitHead must be a full lowercase commit SHA");
  if (peer === undefined || peer === null) throw new Error("publishedManifest needs peer (peerDependencyRanges())");
  for (const name of new Set([...Object.keys(peer.peerDependencies), ...Object.keys(peer.peerDependenciesMeta)])) {
    if (typeof peer.peerDependencies[name] !== "string") throw new Error(`peer dependency ${name} has no version range`);
    if (peer.peerDependenciesMeta[name]?.optional !== true) throw new Error(`peer dependency ${name} must be optional`);
  }
  return {
    name: "draftmesh",
    // Independent of the monorepo's own versions, but tracked in the
    // workspace manifest so the publishable semver lives in one file.
    version,
    description: "Self-hosted DraftMesh: a markdown workspace where people and agents comment, suggest and approve.",
    license: "Apache-2.0",
    repository: { type: "git", url: REPOSITORY_URL, directory: "apps/daemon" },
    type: "module",
    // No leading "./": npm's bin validator rejects it (it silently strips the
    // whole `bin` field with only a warning on publish).
    bin: { draftmesh: "bin/draftmesh.js" },
    files,
    engines: { node: `>=${NODE_FLOOR}` },
    // Nothing for npm to resolve: the bundle flattens what it uses, and each
    // package it leaves external is an optional peer.
    dependencies: {},
    peerDependencies: { ...peer.peerDependencies },
    peerDependenciesMeta: Object.fromEntries(
      Object.keys(peer.peerDependencies).map((name) => [name, { optional: true }])
    ),
    ...(gitHead !== undefined ? { gitHead } : {}),
  };
}
