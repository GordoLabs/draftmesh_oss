// @vitest-environment jsdom
//
// #759 L2: the compact document-mode selector.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { DocModeMenu, type DocModeOption } from "../src/ui/doc-mode-menu";
import type { DocMode } from "../src/ui/doc-mode-memory";

afterEach(() => {
  cleanup();
});

const EDIT_REASON = "Can't edit while previewing a version or the latest server content";

const OPTIONS: DocModeOption[] = [
  { mode: "view", label: "Read" },
  { mode: "suggest", label: "Suggest" },
  { mode: "edit", label: "Edit", disabled: true, title: EDIT_REASON },
  { mode: "code", label: "Source" },
];

function Harness(props: {
  initialMode?: DocMode;
  initialOpen?: boolean;
  onSelect?: (m: DocMode) => void;
  onOpenChange?: (o: boolean) => void;
  options?: DocModeOption[];
}) {
  const [open, setOpen] = useState(props.initialOpen ?? false);
  const [mode, setMode] = useState<DocMode>(props.initialMode ?? "view");
  return (
    <div>
      <DocModeMenu
        mode={mode}
        options={props.options ?? OPTIONS}
        open={open}
        onOpenChange={(o) => {
          props.onOpenChange?.(o);
          setOpen(o);
        }}
        onSelect={(m) => {
          props.onSelect?.(m);
          setMode(m);
        }}
      />
      <button type="button">outside</button>
    </div>
  );
}

function trigger(): HTMLButtonElement {
  return document.querySelector("[data-dm-mode-menu-trigger]") as HTMLButtonElement;
}
function rows(): HTMLButtonElement[] {
  return screen.getAllByRole("menuitemradio") as HTMLButtonElement[];
}
function menu(): HTMLElement {
  return screen.getByRole("menu", { name: "Document mode" });
}

describe("DocModeMenu (#759 L2)", () => {
  it("names the trigger after the current mode and shows only its word", () => {
    render(<Harness />);
    const btn = screen.getByRole("button", { name: "Document mode: Read" });
    expect(btn).toBe(trigger());
    expect(btn.textContent).toBe("Read");
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.className).toContain("h-8");
  });

  it("falls back to the mode string when no option labels it", () => {
    render(<Harness options={[{ mode: "suggest", label: "Suggest" }]} />);
    expect(trigger().getAttribute("aria-label")).toBe("Document mode: view");
  });

  it("opens a menu of menuitemradio rows with the current one checked", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(menu()).toBeTruthy();
    const r = rows();
    expect(r.map((b) => b.textContent)).toEqual(["Read", "Suggest", "Edit", "Source"]);
    expect(r.map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    // Focus lands on the checked row.
    expect(document.activeElement).toBe(r[0]);
  });

  it("selecting a row closes the menu, then calls onSelect", () => {
    const calls: string[] = [];
    render(
      <Harness
        onSelect={(m) => calls.push(`select:${m}`)}
        onOpenChange={(o) => calls.push(`open:${String(o)}`)}
      />
    );
    fireEvent.click(trigger());
    calls.length = 0;
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Suggest" }));
    expect(calls).toEqual(["open:false", "select:suggest"]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger().getAttribute("aria-label")).toBe("Document mode: Suggest");
    // Reopening focuses the newly checked row.
    fireEvent.click(trigger());
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Suggest" }));
  });

  it("keeps a disabled row present with its reason, and it cannot be selected", () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    fireEvent.click(trigger());
    const edit = screen.getByRole("menuitemradio", { name: "Edit" }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    expect(edit.getAttribute("aria-disabled")).toBe("true");
    expect(edit.getAttribute("title")).toBe(EDIT_REASON);
    fireEvent.click(edit);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("roves focus with ArrowDown/ArrowUp/Home/End", () => {
    render(<Harness options={OPTIONS.map((o) => ({ mode: o.mode, label: o.label }))} />);
    fireEvent.click(trigger());
    const r = rows();
    expect(document.activeElement).toBe(r[0]);
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(r[1]);
    fireEvent.keyDown(menu(), { key: "End" });
    expect(document.activeElement).toBe(r[3]);
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(r[0]);
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(r[3]);
    fireEvent.keyDown(menu(), { key: "Home" });
    expect(document.activeElement).toBe(r[0]);
  });

  it("Escape closes and returns focus to the trigger", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("Tab closes the menu", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    fireEvent.keyDown(menu(), { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("a pointer-down outside closes; one on the trigger does not double-toggle", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    fireEvent.mouseDown(trigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("forwards triggerRef to the button", () => {
    const ref = { current: null as HTMLButtonElement | null };
    const fn = vi.fn();
    const { rerender } = render(
      <DocModeMenu mode="code" options={OPTIONS} open={false} onOpenChange={() => {}} onSelect={() => {}} triggerRef={ref} />
    );
    expect(ref.current).toBe(trigger());
    rerender(
      <DocModeMenu mode="code" options={OPTIONS} open={false} onOpenChange={() => {}} onSelect={() => {}} triggerRef={fn} />
    );
    expect(fn).toHaveBeenCalledWith(trigger());
    expect(trigger().textContent).toBe("Source");
  });
});

describe("DocModeMenu with a disabled checked row (#759 L2, pmSerializeFailed)", () => {
  it("opens onto the first enabled row and arrows skip disabled rows", () => {
    const options: DocModeOption[] = [
      { mode: "view", label: "Read", disabled: true },
      { mode: "suggest", label: "Suggest", disabled: true },
      { mode: "edit", label: "Edit" },
      { mode: "code", label: "Source", disabled: true },
    ];
    render(<Harness initialMode="suggest" options={options} />);
    fireEvent.click(trigger());
    const edit = document.querySelector('[data-dm-mode-menu-row="edit"]');
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(edit);
    fireEvent.keyDown(menu(), { key: "End" });
    expect(document.activeElement).toBe(edit);
  });

  it("arrow keys step over a disabled row in the middle", () => {
    render(<Harness initialMode="suggest" />);
    fireEvent.click(trigger());
    expect(document.activeElement).toBe(document.querySelector('[data-dm-mode-menu-row="suggest"]'));
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(document.querySelector('[data-dm-mode-menu-row="code"]'));
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(document.querySelector('[data-dm-mode-menu-row="suggest"]'));
  });
});

describe("DocModeMenu — no walkthrough anchors", () => {
  it("carries no data-dm-tour attribute now the walkthrough host is gone", () => {
    render(<Harness initialOpen />);
    expect(trigger()).not.toBeNull();
    expect(document.querySelector("[data-dm-tour]")).toBeNull();
  });
});
