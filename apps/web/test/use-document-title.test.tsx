// @vitest-environment jsdom
//
// The effect half of #313: useDocumentTitle owns `document.title` while its
// caller is mounted. The unmount assertion is the load-bearing one — the
// hook restores the CONSTANT, not the title it found at mount, so two
// mounted callers cannot restore each other's stale document name.

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TITLE } from "../src/workspaces/document-title";
import { useDocumentTitle } from "../src/workspaces/use-document-title";

afterEach(() => {
  document.title = DEFAULT_TITLE;
});

describe("useDocumentTitle", () => {
  it("sets document.title on mount", () => {
    renderHook(() => useDocumentTitle("auth-design.md \u2014 DraftMesh"));
    expect(document.title).toBe("auth-design.md \u2014 DraftMesh");
  });

  it("follows a title change", () => {
    const { rerender } = renderHook(({ title }: { title: string }) => useDocumentTitle(title), {
      initialProps: { title: "a.md \u2014 DraftMesh" },
    });
    expect(document.title).toBe("a.md \u2014 DraftMesh");
    rerender({ title: "b.md \u2014 DraftMesh" });
    expect(document.title).toBe("b.md \u2014 DraftMesh");
  });

  it("restores the default title on unmount", () => {
    document.title = "something a previous caller left behind";
    const { unmount } = renderHook(() => useDocumentTitle("a.md \u2014 DraftMesh"));
    unmount();
    expect(document.title).toBe(DEFAULT_TITLE);
  });
});
