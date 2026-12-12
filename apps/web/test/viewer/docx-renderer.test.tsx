// @vitest-environment jsdom
//
// Issue #144, browser half: the .docx preview renderer converts a REAL Word
// document (built part-by-part in test/helpers/docx-fixture.ts, not a
// stand-in) to readable, sanitized DOM — and never throws, whatever the bytes.
//
// A NOTE ON WHICH mammoth THIS LOADS: the package's `browser` field swaps only
// its unzip module, and a Node test runner resolves the Node one. The renderer
// hands mammoth both input keys for exactly that reason (see mammothInput), so
// this suite exercises the real conversion; the only thing it cannot cover is
// which of the two three-line unzip modules opened the zip. Everything after
// the zip is opened — document reading, HTML generation, image data URIs,
// sanitization, React rendering — is the shipped path.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import DocxRenderer, { renderSanitizedHtml } from "../../src/viewer/renderers/docx-renderer";
import {
  ONE_PIXEL_PNG_BASE64,
  buildDocx,
  corruptDocxBytes,
} from "../../../../test/helpers/docx-fixture";

afterEach(() => {
  cleanup();
});

function mount(bytes: Uint8Array): void {
  render(<DocxRenderer bytes={bytes} path="report.docx" format="docx" />);
}

describe("DocxRenderer", () => {
  it("renders headings, paragraphs, lists and tables from a real .docx", async () => {
    const bytes = await buildDocx({
      heading: "Quarterly Summary",
      paragraphs: ["Revenue grew in the third quarter."],
      bullets: ["North region", "South region"],
      table: [
        ["Region", "Revenue"],
        ["North", "120"],
      ],
    });

    mount(bytes);

    const heading = await screen.findByRole("heading", { name: "Quarterly Summary" });
    expect(heading.tagName).toBe("H1");
    expect(screen.getByText("Revenue grew in the third quarter.")).toBeTruthy();

    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["North region", "South region"]);

    const table = screen.getByRole("table");
    expect(table.textContent).toContain("Revenue");
    expect(table.textContent).toContain("120");
  });

  it("renders an embedded image as a data: URI, never a network fetch", async () => {
    const bytes = await buildDocx({ paragraphs: ["With a picture."], image: true });

    mount(bytes);

    await screen.findByText("With a picture.");
    const img = document.querySelector("[data-dm-docx-body] img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(`data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`);
  });

  it("states what it could not map, and still shows that content's text", async () => {
    // An undefined paragraph style is mammoth's canonical "I could not map
    // this" message — the stand-in here for a text box or a chart.
    mount(await buildDocx({ paragraphs: ["Body."], unmappedStyleParagraph: "Sidebar text." }));

    // The content itself degrades to text rather than disappearing…
    await screen.findByText("Sidebar text.");
    // …and the omission is stated, not swallowed.
    const note = document.querySelector("[data-dm-docx-omissions]");
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("NotDefinedAnywhere");
  });

  it("states nothing when there was nothing to leave out", async () => {
    mount(await buildDocx({ heading: "Mapped", paragraphs: ["Body."] }));

    await screen.findByText("Body.");
    expect(document.querySelector("[data-dm-docx-omissions]")).toBeNull();
  });

  it("shows a stated dead end for bytes it cannot open — never a throw", async () => {
    mount(corruptDocxBytes());

    const panel = await screen.findByText("This Word document could not be previewed.");
    expect(panel).toBeTruthy();
    expect(document.querySelector("[data-dm-docx-body]")).toBeNull();
  });

  it("says so when a document has no text at all", async () => {
    mount(await buildDocx({}));

    await waitFor(() => {
      expect(document.querySelector("[data-dm-docx-empty]")).not.toBeNull();
    });
  });
});

describe("renderSanitizedHtml — the untrusted-markup boundary", () => {
  function html(markup: string): HTMLElement {
    const { container } = render(<div>{renderSanitizedHtml(markup)}</div>);
    return container;
  }

  it("drops script elements and their source text", () => {
    const container = html('<p>before</p><script>window.pwned = 1;</script><p>after</p>');
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toBe("beforeafter");
  });

  it("drops style elements rather than leaving CSS on screen", () => {
    const container = html("<p>x</p><style>body{display:none}</style>");
    expect(container.querySelector("style")).toBeNull();
    expect(container.textContent).toBe("x");
  });

  it("drops every event-handler attribute", () => {
    const container = html('<p onclick="steal()" onmouseover="steal()">text</p>');
    const p = container.querySelector("p");
    expect(p?.getAttribute("onclick")).toBeNull();
    expect(p?.getAttribute("onmouseover")).toBeNull();
  });

  it("does not let a document paste the app's own utility classes (UI redress)", () => {
    const container = html('<div class="fixed inset-0 z-50">overlay</div>');
    expect(container.querySelector("[class]")).toBeNull();
  });

  it("keeps javascript: and data: out of link hrefs", () => {
    const container = html(
      '<a href="javascript:alert(1)">a</a><a href="data:text/html,<b>x</b>">b</a>' +
        '<a href="https://example.com/ok">c</a>'
    );
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([null, null, "https://example.com/ok"]);
  });

  it("allows a data: URI on an image src — the only place embedded images can come from", () => {
    const container = html(`<img src="data:image/png;base64,${ONE_PIXEL_PNG_BASE64}" alt="pixel">`);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe(`data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`);
    expect(img?.getAttribute("alt")).toBe("pixel");
  });

  it("keeps iframes and forms out while keeping any text they wrapped", () => {
    const container = html("<iframe src=\"https://evil.example\"></iframe><form><p>kept</p></form>");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).toBe("kept");
  });
});
