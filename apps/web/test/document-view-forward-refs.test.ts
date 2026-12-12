/**
 * #1407 split 2 — the temporal-dead-zone gate for `DocumentView`.
 *
 * The split moves families of handlers out of `document-view.tsx` into hooks
 * and per-render factories, which turns hoisted `function` declarations into
 * destructured `const`s. A `const` read during render before its declaration
 * line throws a ReferenceError on the first render; a hoisted function read
 * the same way works, but only until the next move turns it into a `const`.
 *
 * So the rule this test holds: nothing in `DocumentView`'s body reads a
 * declaration made later in that body EAGERLY (outside a nested function).
 * Reads from inside a closure (an effect, a handler, a callback) run after the
 * render that declares the name and stay legal; they are not checked here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const VIEW = path.resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../src/ui/document-view.tsx",
);

type ForwardRef = { name: string; declLine: number; useLine: number; eager: boolean };

function forwardRefs(fileName: string, text: string, component: string): ForwardRef[] {
  const host = ts.createCompilerHost({});
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  host.getSourceFile = (name) => (name === fileName ? sf : undefined);
  const program = ts.createProgram([fileName], { noResolve: true, noLib: true, jsx: ts.JsxEmit.ReactJSX }, host);
  const checker = program.getTypeChecker();
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  let fn: ts.FunctionDeclaration | undefined;
  ts.forEachChild(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === component) fn = n;
  });
  if (!fn?.body) throw new Error(`${component} not found in ${fileName}`);
  const statements = fn.body.statements;

  const decls = new Map<ts.Symbol, { name: string; line: number; index: number }>();
  const addBinding = (b: ts.BindingName, index: number) => {
    if (ts.isIdentifier(b)) {
      const sym = checker.getSymbolAtLocation(b);
      if (sym) decls.set(sym, { name: b.text, line: line(b.getStart()), index });
      return;
    }
    for (const el of b.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name, index);
  };
  statements.forEach((s, index) => {
    if (ts.isFunctionDeclaration(s) && s.name) addBinding(s.name, index);
    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) addBinding(d.name, index);
  });

  const out: ForwardRef[] = [];
  statements.forEach((s, index) => {
    const visit = (n: ts.Node, deferred: boolean) => {
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const isMemberName =
          (ts.isPropertyAccessExpression(p) && p.name === n) ||
          (ts.isPropertyAssignment(p) && p.name === n) ||
          ts.isJsxAttribute(p);
        if (!isMemberName) {
          const sym =
            ts.isShorthandPropertyAssignment(p) && p.name === n
              ? checker.getShorthandAssignmentValueSymbol(p)
              : checker.getSymbolAtLocation(n);
          const d = sym ? decls.get(sym) : undefined;
          if (d && d.index > index) {
            out.push({ name: d.name, declLine: d.line, useLine: line(n.getStart()), eager: !deferred });
          }
        }
      }
      const opensClosure = ts.isFunctionLike(n) && n !== s;
      ts.forEachChild(n, (c) => visit(c, deferred || opensClosure));
    };
    visit(s, ts.isFunctionDeclaration(s));
  });
  return out;
}

describe("#1407: DocumentView reads no later declaration during render", () => {
  it("the analyser sees eager, shorthand and closure forward references", () => {
    const sample = [
      "function View() {",
      "  const early = { later };",
      "  const direct = laterConst;",
      "  const deferred = () => laterConst;",
      "  const laterConst = 1;",
      "  function later() { return 1; }",
      "  return null;",
      "}",
    ].join("\n");
    const refs = forwardRefs("sample.tsx", sample, "View");
    expect(refs.filter((r) => r.eager).map((r) => r.name).sort()).toEqual(["later", "laterConst"]);
    expect(refs.filter((r) => !r.eager).map((r) => r.name)).toEqual(["laterConst"]);
  });

  it("has no eager forward reference in document-view.tsx", () => {
    const refs = forwardRefs(VIEW, readFileSync(VIEW, "utf8"), "DocumentView");
    // Guard against a vacuous pass: the body does hold closure forward refs.
    expect(refs.some((r) => !r.eager)).toBe(true);
    const eager = refs
      .filter((r) => r.eager)
      .map((r) => `${r.name} (declared at ${r.declLine}, read at ${r.useLine})`);
    expect(eager).toEqual([]);
  });
});
