// @vitest-environment jsdom
//
// Component tests for the MentionTextarea @-typeahead (threaded-replies spec
// 2026-07-04). Covers: filtered suggestions while typing an @token, no
// listbox without an active token, Enter/click picking a suggestion and
// replacing the token, and Escape dismissing suggestions.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import type { JSX } from "react";
import { useState } from "react";
import { MentionComposeContext, MentionTextarea } from "../src/ui/mention-textarea";
import type { MentionComposeContextValue } from "../src/ui/mention-textarea";
import type { PrincipalRef } from "@draftmesh/contracts";

const participants: PrincipalRef[] = [
  { name: "Maya", principalId: "01H" },
  { name: "Marco", principalId: "01M" },
  { name: "review-bot", principalKind: "agent" },
];

function Harness(props: { onValue?: (v: string) => void }): JSX.Element {
  const [value, setValue] = useState("");
  return (
    <MentionTextarea
      value={value}
      onChange={(v) => { setValue(v); props.onValue?.(v); }}
      participants={participants}
      ariaLabel="Comment text"
    />
  );
}

function typeInto(textarea: HTMLTextAreaElement, text: string): void {
  fireEvent.change(textarea, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
}

afterEach(() => {
  cleanup();
});

describe("MentionTextarea", () => {
  it("shows filtered suggestions while typing an @token", () => {
    render(<Harness />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    typeInto(ta, "hi @Ma");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Maya", "Marco"]);
  });

  it("no listbox without an active token", () => {
    render(<Harness />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    typeInto(ta, "hi Maya");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("Enter picks the highlighted suggestion and replaces the token", () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    typeInto(ta, "hi @Ma");
    fireEvent.keyDown(ta, { key: "ArrowDown" }); // highlight second (Marco)
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onValue).toHaveBeenLastCalledWith("hi @Marco ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("click picks a suggestion", () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    typeInto(ta, "@rev");
    fireEvent.mouseDown(screen.getByRole("option", { name: "review-bot" }));
    fireEvent.click(screen.getByRole("option", { name: "review-bot" }));
    expect(onValue).toHaveBeenLastCalledWith("@review-bot ");
  });

  it("Escape dismisses suggestions", () => {
    render(<Harness />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    typeInto(ta, "@Ma");
    fireEvent.keyDown(ta, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("picking with the caret mid-token replaces the whole word, not just the prefix", () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
    // Caret sits after "@Ma" but the full token text is already "@Marco"
    // (e.g. user typed "Marco" then moved the caret back to position 3).
    fireEvent.change(ta, { target: { value: "@Marco", selectionStart: 3, selectionEnd: 3 } });
    fireEvent.keyDown(ta, { key: "Enter" }); // picks highlighted first suggestion (Maya)
    expect(onValue).toHaveBeenLastCalledWith("@Maya ");
  });

  describe("sections", () => {
    it("renders People / Agents sections, options in flat order, and no Groups section", () => {
      render(<Harness />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@");
      const listbox = screen.getByRole("listbox");
      expect(within(listbox).getByRole("group", { name: "People" })).toBeTruthy();
      expect(within(listbox).getByRole("group", { name: "Agents" })).toBeTruthy();
      expect(within(listbox).queryByRole("group", { name: "Groups" })).toBeNull();
      const options = screen.getAllByRole("option");
      // Flat ids across sections keep aria-activedescendant honest.
      expect(options.map((o) => o.id)).toEqual(["dm-mention-opt-0", "dm-mention-opt-1", "dm-mention-opt-2"]);
    });

    it("agent participants land in the Agents section", () => {
      render(<Harness />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@rev");
      const agentsSection = screen.getByRole("group", { name: "Agents" });
      expect(within(agentsSection).getByRole("option", { name: "review-bot" })).toBeTruthy();
      expect(screen.queryByRole("group", { name: "People" })).toBeNull();
    });

    it("arrow keys walk the flat index across section boundaries", () => {
      const onValue = vi.fn();
      render(<Harness onValue={onValue} />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@"); // People: Marco, Maya · Agents: review-bot
      fireEvent.keyDown(ta, { key: "ArrowDown" });
      fireEvent.keyDown(ta, { key: "ArrowDown" }); // → review-bot (first agent)
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(onValue).toHaveBeenLastCalledWith("@review-bot ");
    });
  });

  describe("the portalled listbox (#1168)", () => {
    it("renders under document.body at a fixed position, outside the composer wrapper", () => {
      const { container } = render(<Harness />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@Ma");
      const listbox = screen.getByRole("listbox");
      expect(container.contains(listbox)).toBe(false);
      expect(listbox.parentElement).toBe(document.body);
      expect(listbox.style.position).toBe("fixed");
      expect(ta.getAttribute("aria-activedescendant")).toBe("dm-mention-opt-0");
    });

    it("opens above the textarea when there is too little room below", () => {
      render(<Harness />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      const tall = window.innerHeight;
      ta.getBoundingClientRect = () =>
        ({ top: tall - 120, bottom: tall - 60, left: 40, right: 300, width: 260, height: 60, x: 40, y: tall - 120, toJSON: () => ({}) }) as DOMRect;
      typeInto(ta, "@Ma");
      const listbox = screen.getByRole("listbox");
      expect(listbox.style.bottom).toBe(`${120 + 4}px`);
      expect(listbox.style.top).toBe("");
      expect(listbox.style.left).toBe("40px");
    });

    it("arrow keys, Enter, Escape and a mousedown pick still work through the portal", () => {
      const onValue = vi.fn();
      render(<Harness onValue={onValue} />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@Ma");
      fireEvent.keyDown(ta, { key: "ArrowDown" });
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(onValue).toHaveBeenLastCalledWith("@Marco ");
      typeInto(ta, "@Marco @Ma");
      fireEvent.keyDown(ta, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      typeInto(ta, "@Marco @May");
      fireEvent.mouseDown(screen.getByRole("option", { name: "Maya" }));
    fireEvent.click(screen.getByRole("option", { name: "Maya" }));
      expect(onValue).toHaveBeenLastCalledWith("@Marco @Maya ");
    });
  });

  describe("the unlinked-mention notice (#1168)", () => {
    const roster: PrincipalRef[] = [
      { name: "Maya", principalId: "01H" },
      { name: "Marco", principalId: "01M" },
      { name: "Raj Mehta", principalId: "01RAJ" },
    ];

    function Composer(props: {
      ctx?: Partial<MentionComposeContextValue>;
      onValue?: (v: string) => void;
    }): JSX.Element {
      const [value, setValue] = useState("");
      const textarea = (
        <MentionTextarea
          value={value}
          onChange={(v) => { setValue(v); props.onValue?.(v); }}
          participants={roster}
          ariaLabel="Comment text"
        />
      );
      if (props.ctx === undefined) return textarea;
      return (
        <MentionComposeContext.Provider
          value={{ rosterAvailable: true, rosterPartial: false, ...props.ctx }}
        >
          {textarea}
        </MentionComposeContext.Provider>
      );
    }

    it("names a typed @-name that matches no one on a loaded roster", () => {
      render(<Composer ctx={{}} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "hi @Pri ");
      const notice = screen.getByRole("status");
      expect(notice.hasAttribute("data-dm-mention-unlinked")).toBe(true);
      expect(notice.textContent).toContain(
        "“@Pri” isn't linked to anyone who can see this document, so no one will be emailed about it."
      );
      // Not inside the listbox: there is none.
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("shows nothing without a provider, or when the roster did not load", () => {
      render(<Composer />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "hi @Pri ");
      expect(screen.queryByRole("status")).toBeNull();
      cleanup();
      render(<Composer ctx={{ rosterAvailable: false }} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "hi @Pri ");
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("does not flag the token being typed while the picker offers matches", () => {
      render(<Composer ctx={{}} />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@Ma");
      expect(screen.getByRole("listbox")).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
      // An earlier unlinked name is still named while the picker is open.
      typeInto(ta, "@Pri and @Ma");
      expect(screen.getByRole("status").textContent).toContain("“@Pri”");
      expect(screen.getByRole("status").textContent).not.toContain("“@Ma”");
    });

    it("Use @Raj Mehta replaces the typed token", () => {
      const onValue = vi.fn();
      render(<Composer ctx={{}} onValue={onValue} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "thanks @Raj for this");
      fireEvent.click(screen.getByRole("button", { name: "Use @Raj Mehta" }));
      expect(onValue).toHaveBeenLastCalledWith("thanks @Raj Mehta for this");
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("Use @Raj Mehta leaves an earlier linked @Raj Mehta alone and keeps trailing punctuation", () => {
      const onValue = vi.fn();
      render(<Composer ctx={{}} onValue={onValue} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "@Raj Mehta and @Raj, thanks");
      expect(screen.getByRole("status").textContent).toContain("“@Raj”");
      fireEvent.click(screen.getByRole("button", { name: "Use @Raj Mehta" }));
      expect(onValue).toHaveBeenLastCalledWith("@Raj Mehta and @Raj Mehta, thanks");
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("offers no share prompt and no ask-the-owner line", () => {
      render(<Composer ctx={{}} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "hi @Pri ");
      const notice = screen.getByRole("status");
      expect(within(notice).queryByRole("button", { name: /share/i })).toBeNull();
      expect(notice.textContent ?? "").not.toMatch(/share|owner/i);
    });

    it("hedges when the roster is partial", () => {
      render(<Composer ctx={{ rosterPartial: true }} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "hi @Pri ");
      expect(screen.getByRole("status").textContent).toContain(
        "“@Pri” isn't linked to anyone who can see this document, so they may not be emailed about it."
      );
    });

    it("names three, then +N more", () => {
      render(<Composer ctx={{}} />);
      typeInto(screen.getByLabelText("Comment text") as HTMLTextAreaElement, "@Aa @Bb @Cc @Dd @Ee ");
      const notice = screen.getByRole("status");
      expect(notice.textContent).toContain("“@Cc”");
      expect(notice.textContent).not.toContain("“@Dd”");
      expect(notice.textContent).toContain("+2 more");
    });

    it("Enter and the arrow keys are unaffected by the notice", () => {
      const onValue = vi.fn();
      render(<Composer ctx={{}} onValue={onValue} />);
      const ta = screen.getByLabelText("Comment text") as HTMLTextAreaElement;
      typeInto(ta, "@Pri @Ma");
      fireEvent.keyDown(ta, { key: "ArrowDown" });
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(onValue).toHaveBeenLastCalledWith("@Pri @Marco ");
    });
  });

  // Not covered here: onSelect-driven resync when the caret moves without a
  // text change (e.g. arrow keys inside a token). Attempts to simulate this
  // under jsdom via fireEvent.select / keyUp with a manually-set
  // selectionStart did not reliably trigger React's onSelect polyfill (it
  // relies on native selection heuristics jsdom doesn't fully emulate), so
  // per the reviewer's guidance this case is left unverified by an automated
  // test rather than asserted against flaky behavior. The onSelect wiring
  // itself is still implemented in mention-textarea.tsx.
});
