// Global Vitest setup, applied to every test file (see vitest.config.ts).
//
// Web-app features persist to localStorage (e.g. the doc-list
// stale-while-revalidate cache in apps/web/src/workspaces/docs-cache.ts).
// jsdom keeps one Storage instance alive for a whole test FILE, so state
// written by one test leaks into the next — a later test that expects an
// empty tree instead renders the previous test's cached docs. Clearing after
// each test restores isolation. Node-environment tests have no Storage; the
// typeof guards make this a no-op there.
import { afterEach } from "vitest";

// Issue #1158: web dates render in the viewer's LOCAL calendar, so a fixture
// that asserts a literal YYYY-MM-DD depends on the host zone (no single UTC
// instant is the same calendar day from UTC-12 to UTC+14). Pin the suite to
// UTC; Node re-reads TZ on assignment. Tests that need another zone set
// process.env.TZ themselves and restore it (see local-date-display.test.ts).
process.env.TZ = "UTC";

// Issue #1045: Node 25 ships Web Storage on by default, and without
// `--localstorage-file` the global `localStorage` it installs is an object with
// no methods. It shadows jsdom's, so under jsdom every `setItem` throws a
// TypeError that the app's own guards (storage can be blocked in a browser)
// swallow: writes vanish without a trace, and this file's `clear()` below
// throws too. Put jsdom's working Storage back wherever the global is not one.
// A no-op on Node 22, where the global already is jsdom's, and in the node
// environment, which has no jsdom instance.
const jsdomWindow = (globalThis as { jsdom?: { window: Window } }).jsdom?.window;
if (jsdomWindow !== undefined) {
  for (const name of ["localStorage", "sessionStorage"] as const) {
    let usable = false;
    try { usable = typeof globalThis[name]?.setItem === "function"; } catch { /* a throwing getter is not usable either */ }
    if (!usable) Object.defineProperty(globalThis, name, { value: jsdomWindow[name], configurable: true, writable: true });
  }
}

afterEach(() => {
  try {
    if (typeof localStorage !== "undefined") localStorage.clear();
    if (typeof sessionStorage !== "undefined") sessionStorage.clear();
  } catch {
    // Storage may be blocked; isolation is best-effort.
  }
  // Issue #313: the ADDRESS BAR is now shell-managed state too. Both shells
  // mirror the open document into the URL with `replaceState`, and jsdom keeps
  // one Location per test FILE — so a test that opens a document leaves
  // `?openWs=&doc=` behind, and the NEXT test in that file boots as a deep
  // link: it auto-selects a workspace, opens a document, and issues doc
  // requests nobody asked for. Every suite that pushed a URL of its own
  // already reset it here by hand; this makes the guarantee ("each test starts
  // at /") global instead of something 50-odd shell suites have to remember.
  try {
    if (typeof window !== "undefined" && window.location.href !== `${window.location.origin}/`) {
      window.history.replaceState(null, "", "/");
    }
  } catch {
    // Some environments have no History API; isolation is best-effort.
  }
});
