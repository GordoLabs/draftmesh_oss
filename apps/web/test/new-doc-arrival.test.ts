import { describe, expect, it } from "vitest";
import { consumeNewDocFocus, consumeNewlyCreated, markNewlyCreated } from "../src/ui/new-doc-arrival";

describe("new document focus", () => {
  it("carries title focus once for the checkout document without changing ordinary creation", () => {
    markNewlyCreated("ws", "Untitled.md", "title");
    markNewlyCreated("ws", "Welcome.md");
    expect(consumeNewDocFocus("other", "Untitled.md")).toBeNull();
    expect(consumeNewDocFocus("ws", "Untitled.md")).toBe("title");
    expect(consumeNewDocFocus("ws", "Untitled.md")).toBeNull();
    expect(consumeNewDocFocus("ws", "Welcome.md")).toBe("body");
    expect(consumeNewlyCreated("ws", "Welcome.md")).toBe(false);
  });
});
