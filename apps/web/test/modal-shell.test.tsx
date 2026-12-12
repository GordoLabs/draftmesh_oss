// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { useModalShell } from "../src/ui/modal-shell";

function Harness({ onEscape, onOuterKey }: { onEscape: () => void; onOuterKey?: () => void }) {
  const { dialogRef, handleKeyDown } = useModalShell(onEscape);
  return (
    <div onKeyDown={onOuterKey}>
      <div role="dialog" ref={dialogRef} onKeyDown={handleKeyDown}>
        <button>first</button>
        <button disabled>skip</button>
        <button>last</button>
      </div>
    </div>
  );
}

afterEach(cleanup);

describe("useModalShell", () => {
  it("Escape calls onEscape and does not propagate", () => {
    const onEscape = vi.fn();
    const outer = vi.fn();
    render(<Harness onEscape={onEscape} onOuterKey={outer} />);
    fireEvent.keyDown(screen.getByText("first"), { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("Tab on the last focusable wraps to the first", () => {
    render(<Harness onEscape={() => {}} />);
    const last = screen.getByText("last");
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByText("first"));
  });

  it("Shift+Tab on the first focusable wraps to the last (skipping disabled)", () => {
    render(<Harness onEscape={() => {}} />);
    const first = screen.getByText("first");
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText("last"));
  });
});
