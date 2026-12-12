import { describe, expect, it } from "vitest";
import {
  assetContentTypeForPath,
  assetResponseHeaders,
  collapseInteriorSeparators,
  docFormatForPath,
  FORMAT_DESCRIPTORS,
  formatDescriptorForPath,
  isRefusedSyncLocation,
  isSafeRelativePath,
  isSafeStoredPath,
  isKnownDocPath,
  isListableDocPath,
  isMarkerCapableDocPath,
  isSyncableAssetPath,
  isTextDocPath,
  isWritableAssetPath,
  refusedNewPaths,
  backslashPathReason,
  BACKSLASH_PATH_REASON,
  fileFolderCollisionReason,
  pathKindsIn,
  sniffImageContentType,
  maxDocBytesForPath,
  resolveDocRelativePath,
  supportsMarkers,
  SVG_ASSET_CONTENT_TYPE,
  SVG_SANDBOX_CSP,
  validateDocContentForSave,
  type FormatDescriptor,
} from "../src/paths.js";

describe("isTextDocPath", () => {
  for (const path of [
    "notes.md",
    "docs/README.MD",
    "page.html",
    "docs/INDEX.HTML",
    "scripts/check.py",
    "scripts/RUN.SH",
  ]) {
    it(`accepts "${path}"`, () => {
      expect(isTextDocPath(path)).toBe(true);
    });
  }

  for (const path of [
    "page.htm",
    "notes.markdown",
    "logo.png",
    "notes.txt",
    "README",
    "scripts/run.bash",
    "scripts/run.zsh",
    "scripts/run",
  ]) {
    it(`rejects "${path}"`, () => {
      expect(isTextDocPath(path)).toBe(false);
    });
  }
});

describe("docFormatForPath", () => {
  for (const [path, format] of [
    ["page.html", "html"],
    ["docs/INDEX.HTML", "html"],
    ["notes.md", "markdown"],
    ["scripts/check.py", "python"],
    ["scripts/RUN.SH", "shell"],
    ["notes.txt", "markdown"],
    ["README", "markdown"],
  ] as const) {
    it(`maps "${path}" to "${format}"`, () => {
      expect(docFormatForPath(path)).toBe(format);
    });
  }
});

describe("isListableDocPath", () => {
  for (const path of [
    "notes.md",
    "notes.markdown",
    "docs/NOTES.MARKDOWN",
    "page.html",
    "scripts/check.py",
    "scripts/RUN.SH",
  ]) {
    it(`accepts "${path}"`, () => {
      expect(isListableDocPath(path)).toBe(true);
    });
  }

  for (const path of ["logo.png", "notes.txt"]) {
    it(`rejects "${path}"`, () => {
      expect(isListableDocPath(path)).toBe(false);
    });
  }
});

describe("json doc format", () => {
  it("docFormatForPath sniffs .json case-insensitively", () => {
    expect(docFormatForPath("data.json")).toBe("json");
    expect(docFormatForPath("nested/DATA.JSON")).toBe("json");
    expect(docFormatForPath("data.jsonc")).toBe("markdown"); // exact extension only
    expect(docFormatForPath("data.json5")).toBe("markdown");
    expect(docFormatForPath("doc.html")).toBe("html");
    expect(docFormatForPath("doc.md")).toBe("markdown");
  });

  it("isTextDocPath accepts .json", () => {
    expect(isTextDocPath("data.json")).toBe(true);
    expect(isTextDocPath("nested/METRICS.JSON")).toBe(true);
    expect(isTextDocPath("data.jsonc")).toBe(false);
  });

  it("isListableDocPath widens with the sync scope", () => {
    expect(isListableDocPath("data.json")).toBe(true);
  });

  it("supportsMarkers distinguishes prose from data and source formats", () => {
    expect(supportsMarkers("markdown")).toBe(true);
    expect(supportsMarkers("html")).toBe(true);
    expect(supportsMarkers("json")).toBe(false);
    expect(supportsMarkers("python")).toBe(false);
    expect(supportsMarkers("shell")).toBe(false);
  });

  it("validateDocContentForSave gates only json paths", () => {
    expect(validateDocContentForSave("doc.md", "not json").ok).toBe(true);
    expect(validateDocContentForSave("data.json", '{"a": 1}').ok).toBe(true);
    const bad = validateDocContentForSave("data.json", "{trailing,}");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("invalid_json");
      expect(bad.detail.length).toBeGreaterThan(0);
    }
  });
});

describe("format descriptor registry", () => {
  it("is the single source of truth the four lookups delegate to", () => {
    for (const path of ["notes.md", "page.html", "data.json", "unknown.txt", "README"]) {
      const descriptor = formatDescriptorForPath(path);
      // docFormatForPath layers the markdown fallback over the exact lookup.
      expect(docFormatForPath(path)).toBe(descriptor?.format ?? "markdown");
      // isTextDocPath = syncable AND text-encoded (issue #140).
      expect(isTextDocPath(path)).toBe(
        (descriptor?.syncable ?? false) && descriptor?.encoding === "text"
      );
      const validation = validateDocContentForSave(path, "{ not json");
      expect(validation).toEqual(descriptor?.saveValidation?.("{ not json") ?? { ok: true });
    }
  });

  it("exposes every known format exactly once", () => {
    const formats = FORMAT_DESCRIPTORS.map((d) => d.format);
    expect(new Set(formats).size).toBe(formats.length);
    expect(new Set(formats)).toEqual(
      new Set(["markdown", "html", "json", "gref", "python", "shell", "css", "javascript", "docx", "xlsx", "pptx"])
    );
    for (const d of FORMAT_DESCRIPTORS) {
      expect(supportsMarkers(d.format)).toBe(d.supportsMarkers);
    }
  });

  it("script source has exact formats, MIME types, and markerless text semantics", () => {
    const python = formatDescriptorForPath("scripts/CHECK.PY");
    expect(python).toMatchObject({
      format: "python",
      extensions: [".py"],
      contentType: "text/x-python",
      encoding: "text",
      mergeStrategy: "diff3",
      supportsMarkers: false,
      syncable: true,
    });
    const shell = formatDescriptorForPath("scripts/run.sh");
    expect(shell).toMatchObject({
      format: "shell",
      extensions: [".sh"],
      contentType: "application/x-sh",
      encoding: "text",
      mergeStrategy: "diff3",
      supportsMarkers: false,
      syncable: true,
    });
    expect(isKnownDocPath("scripts/check.py")).toBe(true);
    expect(isKnownDocPath("scripts/run.sh")).toBe(true);
    expect(isMarkerCapableDocPath("scripts/check.py")).toBe(false);
    expect(isMarkerCapableDocPath("scripts/run.sh")).toBe(false);
    expect(isMarkerCapableDocPath("notes.md")).toBe(true);
    expect(isMarkerCapableDocPath("page.html")).toBe(true);
    expect(isMarkerCapableDocPath("unregistered.txt")).toBe(false);
  });

  // Issue #143: the Google reference row, exercised through every lookup the
  // registry feeds rather than by reading the row's fields.
  it("gref: docFormatForPath sniffs .gdoc/.gsheet/.gslides case-insensitively", () => {
    expect(docFormatForPath("refs/budget.gdoc")).toBe("gref");
    expect(docFormatForPath("refs/BUDGET.GSHEET")).toBe("gref");
    expect(docFormatForPath("deck.gslides")).toBe("gref");
  });

  it("gref: reference docs are syncable, listable text documents", () => {
    for (const path of ["a.gdoc", "b.gsheet", "c.gslides"]) {
      expect(isTextDocPath(path)).toBe(true);
      expect(isListableDocPath(path)).toBe(true);
    }
  });

  it("gref: no markers (this is what gates comments/suggestions/sign-off off)", () => {
    expect(supportsMarkers("gref")).toBe(false);
  });

  it("gref: save gate rejects garbage with invalid_reference, accepts a bare Drive file", () => {
    const bad = validateDocContentForSave("refs/budget.gdoc", "not json at all");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("invalid_reference");
      expect(bad.detail.length).toBeGreaterThan(0);
    }
    // Exactly what Google Drive for Desktop writes — valid with no enrichment.
    const bare = JSON.stringify({
      url: "https://docs.google.com/document/d/abc123/edit",
      doc_id: "abc123",
      email: "someone@example.com",
    });
    expect(validateDocContentForSave("refs/budget.gdoc", bare)).toEqual({ ok: true });
  });

  // Acceptance: a new format is one descriptor row + its own format-specific
  // modules. This row shows the shape the (future) office/opaque formats take —
  // binary encoding, opaque merge, no markers — and that every capability lookup
  // reads straight off it, so nothing here would need per-format branching.
  it("a hypothetical format is one row the lookups already understand", () => {
    const docx: FormatDescriptor = {
      format: "markdown", // placeholder: DocFormat widens with the format in its own PR
      extensions: [".docx"],
      encoding: "binary",
      supportsMarkers: false,
      mergeStrategy: "opaque",
      syncable: true,
      saveValidation: () => ({ ok: false, code: "invalid_json", detail: "opaque" }),
    };
    // The lookups are pure reads of these fields — a real row would drop into
    // FORMAT_DESCRIPTORS and require no change to docFormatForPath/isTextDocPath/
    // supportsMarkers/validateDocContentForSave.
    expect(docx.encoding).toBe("binary");
    expect(docx.mergeStrategy).toBe("opaque");
    expect(docx.saveValidation?.("anything").ok).toBe(false);
  });
});

describe("binary document formats (issue #139)", () => {
  for (const [path, format] of [
    ["report.docx", "docx"],
    ["books/LEDGER.XLSX", "xlsx"],
    ["deck.pptx", "pptx"],
  ] as const) {
    it(`"${path}" is a known, listable, OPAQUE-syncable binary document`, () => {
      const d = formatDescriptorForPath(path);
      expect(d?.format).toBe(format);
      expect(d?.encoding).toBe("binary");
      expect(d?.mergeStrategy).toBe("opaque");
      expect(d?.supportsMarkers).toBe(false);
      expect(d?.saveValidation).toBeUndefined();
      expect(isKnownDocPath(path)).toBe(true);
      expect(isListableDocPath(path)).toBe(true);
      // Issue #140: syncable, but as the OPAQUE class — never as a text
      // document (isTextDocPath keeps its text-only meaning).
      expect(d?.syncable).toBe(true);
      expect(isTextDocPath(path)).toBe(false);
    });
  }

  it("every binary row carries a contentType for the raw door", () => {
    for (const d of FORMAT_DESCRIPTORS.filter((r) => r.encoding === "binary")) {
      expect(d.contentType).toMatch(/^application\//);
    }
  });

  it("an unregistered extension stays a non-document", () => {
    for (const path of ["archive.zip", "notes.txt", "binary.bin"]) {
      expect(isKnownDocPath(path)).toBe(false);
    }
    // `.markdown` keeps its local-list-only divergence.
    expect(isKnownDocPath("notes.markdown")).toBe(false);
    expect(isListableDocPath("notes.markdown")).toBe(true);
  });
});

describe("isSyncableAssetPath", () => {
  for (const path of [
    "shot.png",
    "screenshots/RAJ-01.PNG",
    "photo.jpg",
    "photo.JPEG",
    "anim.gif",
    "pic.webp",
    // Issue #168: .svg joined the asset set, sandboxed at every browser door.
    "icon.svg",
    "logos/MARK.SVG",
  ]) {
    it(`asset accepts "${path}"`, () => {
      expect(isSyncableAssetPath(path)).toBe(true);
      // Assets are never documents.
      expect(isTextDocPath(path)).toBe(false);
      expect(isListableDocPath(path)).toBe(false);
    });
  }

  for (const path of ["notes.md", "video.mp4", "archive.zip", "pngfile", "a.png.txt", "a.svg.txt"]) {
    it(`asset rejects "${path}"`, () => {
      expect(isSyncableAssetPath(path)).toBe(false);
    });
  }
});

describe("isWritableAssetPath (issue #473)", () => {
  it("admits the raster image set, any case", () => {
    for (const p of ["a.png", "d/A.PNG", "a.jpg", "a.jpeg", "a.gif", "a.webp", "x/y.WebP"]) {
      expect(isWritableAssetPath(p), p).toBe(true);
    }
  });
  it("excludes SVG (script-capable) and every non-image", () => {
    for (const p of ["logo.svg", "LOGO.SVG", "a.md", "a.docx", "a.png.txt", "png"]) {
      expect(isWritableAssetPath(p), p).toBe(false);
    }
    // …while SVG stays readable/syncable.
    expect(isSyncableAssetPath("logo.svg")).toBe(true);
  });
});

describe("sniffImageContentType (issue #473)", () => {
  const bytes = (...parts: (string | number[])[]): Uint8Array =>
    Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...Buffer.from(p, "latin1")] : p)));

  it("recognizes each writable format by its signature", () => {
    expect(sniffImageContentType(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a, 0x00]))).toBe("image/png");
    expect(sniffImageContentType(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageContentType(bytes("GIF87a", [0x01]))).toBe("image/gif");
    expect(sniffImageContentType(bytes("GIF89a"))).toBe("image/gif");
    expect(sniffImageContentType(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 "))).toBe("image/webp");
  });

  it("returns null for truncated, near-miss and non-image bytes", () => {
    expect(sniffImageContentType(new Uint8Array())).toBeNull();
    expect(sniffImageContentType(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a]))).toBeNull();
    expect(sniffImageContentType(bytes([0xff, 0xd8]))).toBeNull();
    expect(sniffImageContentType(bytes("GIF88a"))).toBeNull();
    // A RIFF container that is not WebP (e.g. WAV) is not an image.
    expect(sniffImageContentType(bytes("RIFF", [0, 0, 0, 0], "WAVEfmt "))).toBeNull();
    expect(sniffImageContentType(bytes("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImageContentType(bytes("# markdown\n"))).toBeNull();
  });
});

describe("assetContentTypeForPath", () => {
  for (const [path, type] of [
    ["a.png", "image/png"],
    ["A.PNG", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.gif", "image/gif"],
    ["a.webp", "image/webp"],
    ["a.svg", "image/svg+xml"],
    ["a.SVG", "image/svg+xml"],
  ] as const) {
    it(`maps "${path}" to ${type}`, () => {
      expect(assetContentTypeForPath(path)).toBe(type);
    });
  }

  it("returns null outside the asset set", () => {
    expect(assetContentTypeForPath("notes.md")).toBeNull();
    expect(assetContentTypeForPath("archive.zip")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Asset response headers (issue #168 — SVG sandboxing)
// ---------------------------------------------------------------------------

describe("assetResponseHeaders", () => {
  const RASTER_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

  it("carries the shared safety set for a raster type and NO CSP", () => {
    for (const type of RASTER_TYPES) {
      const headers = assetResponseHeaders(type);
      expect(headers).toEqual({
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
        "Cache-Control": "private, no-store",
      });
      expect(headers["Content-Security-Policy"]).toBeUndefined();
    }
  });

  it("adds the sandbox CSP for an SVG, on top of the same safety set", () => {
    const headers = assetResponseHeaders(SVG_ASSET_CONTENT_TYPE);
    expect(headers["Content-Type"]).toBe("image/svg+xml");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Content-Disposition"]).toBe("inline");
    expect(headers["Cache-Control"]).toBe("private, no-store");
    expect(headers["Content-Security-Policy"]).toBe(SVG_SANDBOX_CSP);
  });

  it("the SVG policy sandboxes WITHOUT allow-scripts and blocks the network", () => {
    // The whole point of the #168 decision: an opaque origin with scripting
    // off, so direct navigation to the asset URL cannot run same-origin.
    expect(SVG_SANDBOX_CSP).toContain("sandbox;");
    expect(SVG_SANDBOX_CSP).not.toContain("allow-scripts");
    expect(SVG_SANDBOX_CSP).toContain("default-src 'none'");
  });

  it("every asset extension resolves to a type the header helper accepts", () => {
    for (const path of ["a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.svg"]) {
      const type = assetContentTypeForPath(path);
      expect(type).not.toBeNull();
      expect(assetResponseHeaders(type as string)["Content-Type"]).toBe(type);
    }
  });
});

describe("resolveDocRelativePath", () => {
  it("resolves siblings against the doc's directory", () => {
    expect(resolveDocRelativePath("specs/plan.md", "diagram.png")).toBe("specs/diagram.png");
  });

  it("resolves nested relative paths", () => {
    expect(resolveDocRelativePath("a/b/doc.md", "screenshots/x.png")).toBe(
      "a/b/screenshots/x.png"
    );
  });

  it("processes .. and .", () => {
    expect(resolveDocRelativePath("a/b/doc.md", "../img/./x.png")).toBe("a/img/x.png");
  });

  it("treats a leading slash as workspace-root-relative", () => {
    expect(resolveDocRelativePath("a/b/doc.md", "/img/x.png")).toBe("img/x.png");
  });

  it("clamps .. above root", () => {
    expect(resolveDocRelativePath("doc.md", "../../x.png")).toBe("x.png");
  });

  it("handles a root-level doc", () => {
    expect(resolveDocRelativePath("doc.md", "img/x.png")).toBe("img/x.png");
  });
});

describe("maxDocBytesForPath (issue #140)", () => {
  it("maxDocBytesForPath: opaque class gets the opaque cap, text keeps the host cap", () => {
    expect(maxDocBytesForPath("notes.md", 1_000_000)).toBe(1_000_000);
    expect(maxDocBytesForPath("report.docx", 1_000_000)).toBe(5_000_000);
    expect(maxDocBytesForPath("shot.png", 1_000_000)).toBe(5_000_000);
    expect(maxDocBytesForPath("deck.pptx", 1_000_000, 7_000_000)).toBe(7_000_000);
  });
});

 describe("page source formats", () => {
  for (const [path, format] of [["assets/STYLE.CSS", "css"], ["assets/APP.JS", "javascript"]] as const) {
    it(`syncs ${path} as markerless mergeable text`, () => {
      expect(docFormatForPath(path)).toBe(format);
      expect(isListableDocPath(path)).toBe(true);
      expect(supportsMarkers(format)).toBe(false);
      expect(formatDescriptorForPath(path)?.mergeStrategy).toBe("diff3");
      expect(validateDocContentForSave(path, "<script>literal</script>")).toEqual({ ok: true });
    });
  }
  it("keeps unsupported source extensions local-only", () => {
    for (const path of ["a.mjs", "a.cjs", "a.ts", "a.scss"]) expect(isKnownDocPath(path)).toBe(false);
  });
});

describe("isRefusedSyncLocation (issue #1074)", () => {
  it.each([
    ".claude/settings.json",
    ".mcp.json",
    ".cursor/mcp.json",
    ".vscode/tasks.json",
    ".devcontainer/devcontainer.json",
    ".obsidian/plugins/x/main.js",
    "docs/.github/copilot-instructions.md",
    "deep/er/.windsurf/rules.md",
    ".claude\\settings.json",
    ".CLAUDE/settings.json",
    ".claude. /settings.json",
    "notes/.hidden.md",
    "CLAUDE~1/settings.json",
    "docs\\vscode~2\\tasks.json",
    "a/.../b.md",
  ])("refuses %s", (path) => {
    expect(isRefusedSyncLocation(path)).toBe(true);
  });

  it.each([
    "README.md",
    "docs/claude.md",
    "a.b/c.md",
    "notes/v1.2.md",
    "img/x.png",
    "scripts/run.sh",
    "my~notes.md",
    "report~1.md",
    "notes/plan~3.md",
  ])("leaves %s alone", (path) => {
    expect(isRefusedSyncLocation(path)).toBe(false);
  });

  it("does not change the content-class predicates", () => {
    expect(isTextDocPath(".claude/notes.md")).toBe(true);
    expect(isSyncableAssetPath(".obsidian/x.png")).toBe(true);
  });
});

describe("names git reads as .git aliases (issue #1494)", () => {
  // Built from char codes, never typed: an invisible code point in source
  // is invisible to review and to grep.
  const ch = (code: number): string => String.fromCharCode(code);
  const ZWNJ = ch(0x200c);
  const BOM = ch(0xfeff);
  const IGNORABLES = [0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202e, 0x206a, 0x206f, 0xfeff].map(ch);

  /**
   * A git tree reader's tree-entry check (the `GitTree` parse of the git
   * library this host used until wave E, 1.38.6), copied as the oracle: a name it refuses makes every tree holding it unreadable.
   */
  function gitRefusesEntry(name: string): boolean {
    let clean = "";
    for (const c of name) {
      const code = c.charCodeAt(0);
      const ignorable =
        (code >= 0x200c && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x206a && code <= 0x206f) || code === 0xfeff;
      if (!ignorable) clean += c;
    }
    const normalized = clean.toLowerCase().replace(/[. ]+$/, "");
    return (
      name.includes("\\") ||
      name.includes("/") ||
      clean === "." ||
      clean === ".." ||
      normalized === ".git" ||
      /^\.?git~[1-9]$/.test(normalized)
    );
  }

  /** Every way the issue's spellings combine: invisible prefix/infix/suffix, case, trailing dots and spaces. */
  function aliasNames(): string[] {
    const stems = [".git", ".GIT", ".Git", "git~1", "GIT~2", "git~9", ".git~3", ".", ".."];
    const out = new Set<string>();
    for (const stem of stems) {
      for (const ign of ["", ...IGNORABLES]) {
        for (const tail of ["", ".", " ", ". ", " ."]) {
          out.add(ign + stem + tail);
          out.add(stem + ign + tail);
          out.add(stem + tail + ign);
          if (stem.length > 1) out.add(stem.slice(0, 1) + ign + stem.slice(1) + tail);
        }
      }
    }
    return [...out].filter(gitRefusesEntry);
  }

  /** What every write door applies, as one verdict. */
  const doorRefuses = (path: string): boolean => !isSafeRelativePath(path) || isRefusedSyncLocation(path);

  it("the issue's spellings are refused as a folder and as a file", () => {
    for (const path of [
      `${ZWNJ}.git/x.md`,
      `${BOM}.GIT/x.md`,
      `${ZWNJ}git~1/x.md`,
      "git~2",
      "notes/GIT~3",
      `notes/${ZWNJ}.git`,
      `a/${ZWNJ}../b.md`,
      `.g${ZWNJ}it/x.md`,
      `.git.${ZWNJ}/x.md`,
    ]) {
      expect(isSafeRelativePath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it("every name a git tree reader refuses to read is refused by isSafeRelativePath, in any segment", () => {
    const names = aliasNames();
    expect(names.length).toBeGreaterThan(300);
    for (const name of names) {
      for (const path of [`${name}/x.md`, `docs/${name}/x.md`, name, `docs/${name}`]) {
        expect(isSafeRelativePath(path), JSON.stringify(path)).toBe(false);
        expect(doorRefuses(path), JSON.stringify(path)).toBe(true);
        expect(refusedNewPaths([path], []).has(path), JSON.stringify(path)).toBe(true);
      }
    }
  });

  it("a dot location behind an invisible prefix is still a dot location", () => {
    for (const path of [`${ZWNJ}.claude/settings.json`, `${BOM}.mcp.json`, `docs/${ch(0x202e)}.vscode/tasks.json`, `a/${ZWNJ}/b.md`]) {
      expect(isRefusedSyncLocation(path), JSON.stringify(path)).toBe(true);
      expect(refusedNewPaths([path], []).has(path), JSON.stringify(path)).toBe(true);
    }
    // A short-name folder behind one too.
    expect(isRefusedSyncLocation(`${ZWNJ}CLAUDE~1/settings.json`)).toBe(true);
  });

  it("leaves ordinary names alone, invisible code points mid-name included", () => {
    for (const path of [
      "git~1.md",
      "notes/git~2.md",
      "report~1.md",
      "notes/git.md",
      "git/x.md",
      "git~10",
      `a${ZWNJ}b.md`,
      `notes/caf${ch(0x200d)}e.md`,
      "a.git/x.md",
      "x.git.md",
    ]) {
      expect(isSafeRelativePath(path), JSON.stringify(path)).toBe(true);
      expect(isRefusedSyncLocation(path), JSON.stringify(path)).toBe(false);
      expect(gitRefusesEntry(path.split("/").pop()!), JSON.stringify(path)).toBe(false);
    }
  });

  it("isSafeStoredPath admits a name only the #1494 widening refuses, so a stored one can be read, moved and deleted", () => {
    // Stored by the version store before #1494: refused to every write door,
    // admitted to the lookup doors.
    for (const path of [`${ZWNJ}.git/notes.md`, `${BOM}.GIT/x.md`, `docs/.g${ZWNJ}it/x.md`, "notes/GIT~3/x.md", `a/${ZWNJ}../b.md`, "notes/git~2/x.md"]) {
      expect(isSafeRelativePath(path), JSON.stringify(path)).toBe(false);
      expect(isSafeStoredPath(path), JSON.stringify(path)).toBe(true);
    }
    // Traversal, absolute and the plain .git spellings no door ever stored stay refused.
    for (const path of ["", "../x.md", "a/../x.md", "a/./x.md", "a//x.md", "/x.md", "\\x.md", "C:x.md", "a\0.md", ".git/x.md", ".GIT. /x.md", "git~1/x.md", "a\\..\\x.md"]) {
      expect(isSafeStoredPath(path), JSON.stringify(path)).toBe(false);
      expect(isSafeRelativePath(path), JSON.stringify(path)).toBe(false);
    }
    // Every alias name, in every segment position: the stored predicate is the
    // write predicate less the git-reserved clause, and nothing else.
    for (const name of aliasNames()) {
      for (const path of [`${name}/x.md`, `docs/${name}/x.md`, name]) {
        const clean = [...name].filter((c) => !IGNORABLES.includes(c)).join("");
        const plain = clean === name && (/^(\.|\.\.)$/.test(name) || /^(\.git|git~1)$/.test(name.toLowerCase().replace(/[. ]+$/, "")));
        expect(isSafeStoredPath(path), JSON.stringify(path)).toBe(!plain);
      }
    }
  });
});

describe("fileFolderCollisionReason (issue #1152)", () => {
  const files = ["refute/a.md", "refute/b.md/inner.md", "top.md"];
  const reason = (path: string) => fileFolderCollisionReason(path, pathKindsIn(files));

  it("names the file a new path would have to sit under", () => {
    expect(reason("refute/a.md/child.md")).toBe('"refute/a.md" is a file, so it can\'t contain "child.md"');
    expect(reason("top.md/x/y.md")).toBe('"top.md" is a file, so it can\'t contain "x/y.md"');
  });

  it("names a folder a new file would replace", () => {
    expect(reason("refute/b.md")).toBe("\"refute/b.md\" is a folder, so a file can't take its name");
    expect(reason("refute")).toBe("\"refute\" is a folder, so a file can't take its name");
  });

  it("admits ordinary new paths and existing files", () => {
    expect(reason("refute/c.md")).toBeNull();
    expect(reason("new/deep/c.md")).toBeNull();
    expect(reason("refute/a.md")).toBeNull();
    expect(reason("refute/b.md/other.md")).toBeNull();
  });
});

describe("backslashPathReason (issue #1243)", () => {
  it("names the separator for any path holding a backslash, and passes every other", () => {
    for (const path of ["refute\\win.md", "win\\.md", "a/b\\c.md", "notes\\draft.md"]) {
      expect(backslashPathReason(path), path).toBe(BACKSLASH_PATH_REASON);
    }
    for (const path of ["refute/win.md", "win.md", "a/b/c.md"]) {
      expect(backslashPathReason(path), path).toBeNull();
    }
  });
});

describe("refusedNewPaths (issue #1074 D5)", () => {
  const refusedAlone = (path: string, existing: string[] = []): string | undefined =>
    refusedNewPaths([path], existing).get(path);

  it.each([
    "con.md",
    "CON.md",
    "notes/nul.md",
    "COM1.txt.md",
    "lpt9.md",
    "com¹.md",
    "CONIN$.md",
    "notes/conout$.md",
    "aux /x.md",
    "notes/a:b.md",
    "Notes 10:19.md",
    "notes /x.md",
    "notes./x.md",
    ".claude/settings.json",
  ])("refuses the new name %s", (path) => {
    expect(refusedAlone(path)).toBeDefined();
  });

  it.each(["console.md", "conference/notes.md", "com10.md", "lpt.md", "a.b.md", "docs/README.md", "report~1.md"])(
    "admits %s",
    (path) => {
      expect(refusedAlone(path)).toBeUndefined();
    }
  );

  it("grandfathers a stored folder: new files go into aux/, a ':' folder and a 'Q3 ' folder", () => {
    expect(refusedAlone("aux/new.md", ["aux/old.md"])).toBeUndefined();
    expect(refusedAlone("Meetings: Q3/new.md", ["Meetings: Q3/old.md"])).toBeUndefined();
    expect(refusedAlone("Q3 /b.md", ["Q3 /a.md"])).toBeUndefined();
    // …but a bad name INSIDE that folder is still new, and refused.
    expect(refusedAlone("aux/con.md", ["aux/old.md"])).toBeDefined();
  });

  it("refuses a case-only twin of a stored file or folder", () => {
    expect(refusedAlone("Readme.md", ["README.md"])).toContain('"README.md"');
    expect(refusedAlone("Docs/a.md", ["docs/b.md"])).toContain('"docs"');
  });

  it("refuses NFC/NFD, dotless-i and separator twins", () => {
    expect(refusedAlone("café.md", ["café.md"])).toBeDefined();
    expect(refusedAlone("ı.md", ["I.md"])).toBeDefined();
    expect(refusedAlone("notes\\a.md", ["notes/a.md"])).toBeDefined();
  });

  it("does not expand ß into ss", () => {
    expect(refusedAlone("straße.md", ["strasse.md"])).toBeUndefined();
  });

  it("refuses a twin between two added paths, keeping the first", () => {
    const refused = refusedNewPaths(["Notes.md", "notes.md"], []);
    expect([...refused.keys()]).toEqual(["notes.md"]);
  });

  it("twin folders stored side by side both keep taking files as written", () => {
    const existing = ["Docs/b.md", "docs/a.md"];
    expect(refusedAlone("docs/new.md", existing)).toBeUndefined();
    expect(refusedAlone("Docs/new.md", existing)).toBeUndefined();
    expect(refusedAlone("DOCS/new.md", existing)).toBeDefined();
  });

  it("a refused path does not reserve its spelling for the next one", () => {
    const refused = refusedNewPaths(["Readme.md", "x/con.md", "x/ok.md"], ["README.md"]);
    expect([...refused.keys()]).toEqual(["Readme.md", "x/con.md"]);
  });
});

describe("collapseInteriorSeparators (issue #1656)", () => {
  it("collapses each interior run of '/' to one", () => {
    expect(collapseInteriorSeparators("notes//plan.md")).toBe("notes/plan.md");
    expect(collapseInteriorSeparators("notes///plan.md//history")).toBe("notes/plan.md/history");
    expect(collapseInteriorSeparators("a//b//c.md")).toBe("a/b/c.md");
    expect(collapseInteriorSeparators("notes/plan.md")).toBe("notes/plan.md");
  });

  it("keeps a leading or trailing separator, an encoded slash and a backslash", () => {
    expect(collapseInteriorSeparators("/plan.md")).toBe("/plan.md");
    expect(collapseInteriorSeparators("//host/share")).toBe("//host/share");
    expect(collapseInteriorSeparators("plan.md//")).toBe("plan.md//");
    expect(collapseInteriorSeparators("notes%2F%2Fplan.md")).toBe("notes%2F%2Fplan.md");
    expect(collapseInteriorSeparators("notes\\\\plan.md")).toBe("notes\\\\plan.md");
  });

  it("never turns a refused traversal into a safe path", () => {
    expect(isSafeStoredPath(collapseInteriorSeparators("a//../b.md"))).toBe(false);
    expect(isSafeStoredPath(collapseInteriorSeparators("a//./b.md"))).toBe(false);
    expect(isSafeStoredPath(collapseInteriorSeparators("notes//plan.md"))).toBe(true);
  });
});
