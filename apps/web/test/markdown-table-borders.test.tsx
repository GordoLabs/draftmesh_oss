// @vitest-environment jsdom
//
// WEB-013: GFM tables in the markdown render surface must show visible cell +
// outer borders so tabular data reads as a table, not an ambiguous run of text.
//
// Two groups, because jsdom does NOT apply or compute styles from imported
// stylesheets (getComputedStyle returns only inline styles + UA defaults):
//   A. Render structure — prove the surface the CSS targets actually emits
//      semantic table/thead/th/tbody/td under .prose-dm (and that non-table
//      prose emits no table at all).
//   B. CSS source contract — read styles.css as text and assert the border /
//      padding / header rules exist, are scoped under .prose-dm, and that no
//      broad selector leaked in that would restyle non-table prose.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProseMarkdown } from "../src/ui/markdown-view";

const __dirname = dirname(fileURLToPath(import.meta.url));

afterEach(cleanup);

const TABLE_DOC = "| Name | Role |\n| --- | --- |\n| Maya | Lead |\n| Sam | Eng |\n";

describe("WEB-013 table render structure", () => {
  it("emits semantic table/thead/th/tbody/td under .prose-dm for a GFM table", () => {
    const { container } = render(<ProseMarkdown content={TABLE_DOC} />);
    const table = container.querySelector(".prose-dm table");
    expect(table).not.toBeNull();
    // The box the wide canvas lines up with the prose (e2e/table-alignment.spec.ts).
    expect(table!.parentElement!.className).toBe("dm-table-wrap");
    expect(table!.querySelector("thead")).not.toBeNull();
    expect(table!.querySelector("tbody")).not.toBeNull();

    const headers = Array.from(table!.querySelectorAll("th")).map((th) => th.textContent);
    expect(headers).toEqual(["Name", "Role"]);

    const cells = Array.from(table!.querySelectorAll("td")).map((td) => td.textContent);
    expect(cells).toEqual(["Maya", "Lead", "Sam", "Eng"]);
    // NOTE: we deliberately do NOT assert getComputedStyle border/padding here —
    // jsdom does not apply the imported styles.css, so those values are meaningless.
    // The CSS contract is verified from source text in the group below.
  });

  it("emits no table for plain (non-table) prose", () => {
    const { container } = render(<ProseMarkdown content={"# Heading\n\nA paragraph."} />);
    expect(container.querySelector("table")).toBeNull();
  });
});

describe("WEB-013 styles.css table-border contract", () => {
  // Collapse whitespace so selector/declaration matching is robust to formatting.
  // Resolve relative to this test file (test/ is a sibling of src/ under apps/web/).
  const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8").replace(/\s+/g, " ");

  it("gives .prose-dm table an outer border and collapsed cell borders", () => {
    expect(css).toMatch(/\.prose-dm table \{[^}]*border-collapse: collapse/);
    expect(css).toMatch(/\.prose-dm table \{[^}]*border: 1px solid/);
  });

  it("gives .prose-dm th/td a visible border and non-zero padding", () => {
    expect(css).toMatch(/\.prose-dm th,\s*\.prose-dm td \{[^}]*border: 1px solid/);
    expect(css).toMatch(/\.prose-dm th,\s*\.prose-dm td \{[^}]*padding: 0\.375rem 0\.75rem/);
  });

  it("visually distinguishes the header (.prose-dm th)", () => {
    expect(css).toMatch(/\.prose-dm th \{[^}]*background-color:/);
  });

  it("introduces no broad selector that would restyle non-table prose", () => {
    // No descendant wildcard under .prose-dm.
    expect(css).not.toMatch(/\.prose-dm \*/);
    // Every table-element rule must be CLASS-SCOPED: a table-element name
    // directly before `{` is only allowed as a descendant of some scope class
    // (`.prose-dm table {`, `.prose-comment th, .prose-comment td {`, …), i.e.
    // the space before it must itself follow an identifier character. A bare
    // `table {` / `th {` / `td {` — at the start, after `}` or `,`, or any
    // non-selector prefix — would restyle prose globally and must not appear.
    //
    // #406: the second lookbehind is the fix for a CLASS whose name merely ENDS
    // in a table-element word (`.dm-m-th { … }`, the phone thread row). `\b`
    // fires after the hyphen, and the scope lookbehind passes because there is
    // no space before `th`, so the old pattern read a class as a bare element
    // rule. Requiring that no identifier character precedes the word keeps the
    // real invariant — a bare `table {` is still preceded by `}`, `,` or the
    // start of the file — without whitelisting any class by name.
    //
    // #1341: a class-scoped scope may reach the cell through a CHILD combinator
    // (`tr.dm-suggest-added-row > td {`, #1172 Unit 6's suggested-row tint) —
    // that is as class-scoped as the descendant form, so the scope lookbehind
    // accepts an optional `> ` between the scope class and the element.
    const BARE_TABLE_RULE = /(?<!\.[\w-]+ (?:> )?)(?<![-\w])(table|thead|tbody|th|td)\s*\{/;
    expect(css).not.toMatch(BARE_TABLE_RULE);
    // Positive control: the tightened boundary still rejects a genuine bare
    // element rule, so a future leak cannot pass by accident.
    expect("} th, td { border: 0; }").toMatch(BARE_TABLE_RULE);
    expect("} > td { border: 0; }").toMatch(BARE_TABLE_RULE);
    expect("} tr > td { border: 0; }").toMatch(BARE_TABLE_RULE);
    // Negative control: the class-scoped child form is allowed.
    expect("} tr.dm-x > td { border: 0; }").not.toMatch(BARE_TABLE_RULE);
    // The document scope is still specifically .prose-dm — comment bodies get
    // their own .prose-comment scope and must not borrow .prose-dm's rules.
    expect(css).toMatch(/\.prose-comment table \{/);
  });
});
