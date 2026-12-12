// @vitest-environment jsdom
//
// root.tsx after the entry collapse: one application. Every pathname renders
// the account app (known path) or its unknown-path state; the retired guest,
// ops and phone-surface entries are no longer branches, so their old URLs
// reach the account app like any other address.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Root, isKnownAccountPath } from "../src/root";
import * as rootModule from "../src/root";

vi.mock("../src/main-app", () => ({
  MainApp: (props: { unknownPath: boolean }) => (
    <div data-testid="main-app" data-unknown-path={String(props.unknownPath)}>
      account
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

async function mounted(): Promise<HTMLElement> {
  return screen.findByTestId("main-app");
}

describe("Root", () => {
  it("renders the account app at /", async () => {
    render(<Root pathname="/" />);
    expect((await mounted()).dataset["unknownPath"]).toBe("false");
  });

  it("renders the account app's unknown-path state for a retired guest link", async () => {
    render(<Root pathname="/guest/abc" />);
    expect((await mounted()).dataset["unknownPath"]).toBe("true");
    expect(document.body.textContent).not.toMatch(/guest/i);
  });

  it.each(["/?ops=console", "/?ops=takedowns", "/?ops=deletions", "/?surface=mobile"])(
    "renders the account app for %s (no ops or phone surface remains)",
    async (url) => {
      window.history.replaceState(null, "", url);
      render(<Root />);
      expect((await mounted()).dataset["unknownPath"]).toBe("false");
    }
  );

  it("reads the pathname from the window when none is passed", async () => {
    window.history.replaceState(null, "", "/mistyped");
    render(<Root />);
    expect((await mounted()).dataset["unknownPath"]).toBe("true");
  });

  it("exports no guest, ops or surface entry points", () => {
    expect(Object.keys(rootModule).sort()).toEqual(["Root", "isKnownAccountPath"]);
  });
});

describe("isKnownAccountPath", () => {
  it("recognizes only the account root; document deep links keep that pathname", () => {
    expect(isKnownAccountPath("/")).toBe(true);
    expect(isKnownAccountPath("/mistyped")).toBe(false);
    expect(isKnownAccountPath("/guest/abc")).toBe(false);
    expect(isKnownAccountPath("")).toBe(false);
  });
});
