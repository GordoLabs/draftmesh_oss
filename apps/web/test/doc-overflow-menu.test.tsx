// @vitest-environment jsdom
//
// #759 L4: the overflow menu carries the document mode as a radio group, and
// roving focus counts the group's rows.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { DocOverflowMenu, type DocOverflowItem } from "../src/ui/doc-overflow-menu";

afterEach(() => {
  cleanup();
});

function Harness(props: { items: DocOverflowItem[]; onOpenChange?: (o: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <DocOverflowMenu
      open={open}
      onOpenChange={(o) => {
        props.onOpenChange?.(o);
        setOpen(o);
      }}
      items={props.items}
    />
  );
}

function makeItems(log: string[]): DocOverflowItem[] {
  return [
    { kind: "row", id: "first", label: "First row", onSelect: () => log.push("first") },
    {
      kind: "group",
      id: "mode",
      label: "Document mode",
      items: [
        { kind: "radio", id: "mode-view", label: "Read", checked: true, onSelect: () => log.push("view") },
        { kind: "radio", id: "mode-suggest", label: "Suggest", checked: false, onSelect: () => log.push("suggest") },
        {
          kind: "radio",
          id: "mode-edit",
          label: "Edit",
          checked: false,
          disabled: true,
          title: "Blocked",
          onSelect: () => log.push("edit"),
        },
      ],
    },
    { kind: "separator", id: "sep" },
    { kind: "row", id: "source", label: "View markdown source", onSelect: () => log.push("source") },
  ];
}

function trigger(): HTMLButtonElement {
  return document.querySelector("[data-dm-overflow-trigger]") as HTMLButtonElement;
}
function menu(): HTMLElement {
  return screen.getByRole("menu", { name: "Document actions" });
}

describe("DocOverflowMenu — groups and radio rows (#759)", () => {
  it("the trigger carries data-dm-overflow-trigger and the name More actions", () => {
    render(<Harness items={makeItems([])} />);
    expect(screen.getByRole("button", { name: "More actions" })).toBe(trigger());
    expect(trigger().hasAttribute("data-dm-doc-overflow")).toBe(true);
  });

  it("renders a group named by its label with menuitemradio rows and aria-checked", () => {
    render(<Harness items={makeItems([])} />);
    fireEvent.click(trigger());
    const group = within(menu()).getByRole("group", { name: "Document mode" });
    expect(group.getAttribute("data-dm-overflow-group")).toBe("mode");
    const radios = within(group).getAllByRole("menuitemradio") as HTMLButtonElement[];
    expect(radios.map((r) => r.textContent)).toEqual(["Read", "Suggest", "Edit"]);
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(radios.map((r) => r.getAttribute("data-dm-overflow-row"))).toEqual([
      "mode-view",
      "mode-suggest",
      "mode-edit",
    ]);
    const edit = radios[2]!;
    expect(edit.disabled).toBe(true);
    expect(edit.getAttribute("title")).toBe("Blocked");
    // Ordinary rows are still menuitems (e2e helpers find this one by role).
    expect(screen.getByRole("menuitem", { name: "View markdown source" })).toBeTruthy();
  });

  it("ArrowDown from the first row reaches the radios in document order", () => {
    render(
      <Harness
        items={makeItems([]).map((i) =>
          i.kind === "group"
            ? { ...i, items: i.items.map((r) => ({ ...r, disabled: false })) }
            : i
        )}
      />
    );
    fireEvent.click(trigger());
    const first = screen.getByRole("menuitem", { name: "First row" });
    expect(document.activeElement).toBe(first);
    const order = ["Read", "Suggest", "Edit"];
    for (const name of order) {
      fireEvent.keyDown(menu(), { key: "ArrowDown" });
      expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name }));
    }
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "View markdown source" }));
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
  });

  it("End lands on the last focusable row and Home on the first, across the group", () => {
    render(<Harness items={makeItems([])} />);
    fireEvent.click(trigger());
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Read" }));
    fireEvent.keyDown(menu(), { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "View markdown source" }));
    fireEvent.keyDown(menu(), { key: "Home" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "First row" }));
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "View markdown source" }));
  });

  it("activating a radio closes the menu, then calls onSelect", () => {
    const log: string[] = [];
    render(<Harness items={makeItems(log)} onOpenChange={(o) => log.push(`open:${String(o)}`)} />);
    fireEvent.click(trigger());
    log.length = 0;
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Suggest" }));
    expect(log).toEqual(["open:false", "suggest"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("a disabled radio does not select", () => {
    const log: string[] = [];
    const onOpenChange = vi.fn();
    render(<Harness items={makeItems(log)} onOpenChange={onOpenChange} />);
    fireEvent.click(trigger());
    onOpenChange.mockClear();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Edit" }));
    expect(log).toEqual([]);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("Escape closes and refocuses the trigger", () => {
    render(<Harness items={makeItems([])} />);
    fireEvent.click(trigger());
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});

describe("DocOverflowMenu with a disabled first row (#759 L4, pmSerializeFailed)", () => {
  it("opens onto the first enabled row and arrow/Home/End skip disabled rows", () => {
    const items: DocOverflowItem[] = [
      {
        kind: "group",
        id: "mode",
        label: "Document mode",
        items: [
          { kind: "radio", id: "mode-view", label: "Read", checked: false, disabled: true, onSelect: () => {} },
          { kind: "radio", id: "mode-edit", label: "Edit", checked: true, onSelect: () => {} },
        ],
      },
      { kind: "separator", id: "sep" },
      { kind: "row", id: "review", label: "Review", onSelect: () => {} },
      { kind: "row", id: "source", label: "View markdown source", disabled: true, onSelect: () => {} },
    ];
    render(<Harness items={items} />);
    fireEvent.click(trigger());
    const row = (id: string) => document.querySelector(`[data-dm-overflow-row="${id}"]`);
    expect(document.activeElement).toBe(row("mode-edit"));
    expect(row("mode-edit")?.getAttribute("tabindex")).toBe("0");

    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(row("review"));
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(row("mode-edit"));
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(row("review"));
    fireEvent.keyDown(menu(), { key: "Home" });
    expect(document.activeElement).toBe(row("mode-edit"));
    fireEvent.keyDown(menu(), { key: "End" });
    expect(document.activeElement).toBe(row("review"));
  });
});

describe("DocOverflowMenu — checkbox rows (#1186 U3)", () => {
  it("a checkbox row toggles on click and Space without closing the menu, and is reachable by arrow keys", () => {
    const log: string[] = [];
    function CheckboxHarness() {
      const [open, setOpen] = useState(false);
      const [checked, setChecked] = useState(false);
      const items: DocOverflowItem[] = [
        { kind: "row", id: "export-docx", label: "Export to Word…", onSelect: () => log.push("docx") },
        {
          kind: "checkbox",
          id: "export-record",
          label: "Include the sign-off record",
          checked,
          onToggle: () => {
            log.push("toggle");
            setChecked((c) => !c);
          },
        },
        { kind: "row", id: "copy-link", label: "Copy link", onSelect: () => log.push("link") },
      ];
      return (
        <DocOverflowMenu
          open={open}
          onOpenChange={(o) => {
            log.push(`open:${String(o)}`);
            setOpen(o);
          }}
          items={items}
        />
      );
    }
    render(<CheckboxHarness />);
    fireEvent.click(trigger());
    log.length = 0;
    const box = () => screen.getByRole("menuitemcheckbox", { name: "Include the sign-off record" });
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(box().getAttribute("data-dm-overflow-row")).toBe("export-record");

    // Reachable by the roving index: ArrowDown from the first row, End/Home around it.
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Export to Word…" }));
    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(box());
    expect(box().getAttribute("tabindex")).toBe("0");

    // Click toggles and the menu stays open.
    fireEvent.click(box());
    expect(log).toEqual(["toggle"]);
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menu")).toBeTruthy();

    // Space toggles back, still open; Enter too.
    fireEvent.keyDown(box(), { key: " " });
    expect(box().getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(log).toEqual(["toggle", "toggle", "toggle"]);
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.keyDown(menu(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy link" }));
    fireEvent.keyDown(menu(), { key: "ArrowUp" });
    expect(document.activeElement).toBe(box());

    // An ordinary row still closes on select.
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(log.slice(-2)).toEqual(["open:false", "link"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
