// ---------------------------------------------------------------------------
// PowerPoint (.pptx) preview renderer (issue #146) — the browser half of
// PowerPoint support, plugged into the #141 opaque-viewer renderer slot.
//
// SLIDE CARDS, NOT A LAYOUT RENDER, and that is the issue's own decision
// rather than a shortcut: there is no good pure-client PresentationML layout
// engine, and a server-side LibreOffice render is a dependency the local
// daemon must not carry. So each slide becomes a card — its number, its
// title, its body text, its speaker notes (collapsed, because a deck is read
// for its slides), and its embedded images. Every card says "Layout
// approximate — Download for the original", because a reader who is shown
// text where the author drew a diagram has to know which they are looking at.
//
// WHAT IS ABSENT, and stated rather than hidden: all geometry and ordering
// within a slide, themes, fonts, colours, animation, transitions, charts and
// SmartArt (their drawn form; any text they carry as shapes still reads),
// linked-not-embedded pictures, and image formats no browser draws (EMF, WMF,
// TIFF — common in real decks). Each card counts what it left out.
//
// IMAGES ARE data: URLs, not blob: URLs. Both are allowed by the self-only CSP
// (`img-src 'self' data: blob:`), but a data URL has no revoke lifecycle to
// get wrong — a blob URL leaked on unmount pins the whole deck's media in
// memory for the tab's life. The reader's media ceilings (see zip.ts) are what
// make holding them affordable; unrenderable and oversized media never reach
// here at all.
//
// NOTHING HERE RENDERS UNTRUSTED MARKUP. Slide text is React text, never HTML
// — there is no sanitizer in this file because there is nothing to sanitize,
// and no `dangerouslySetInnerHTML` may ever be added. A deck that cannot be
// opened renders a stated dead end pointing at Download; the shell's
// PreviewBoundary would catch a throw, but a throw shows the generic "no
// preview" fallback, which is a worse answer than "this file is damaged".
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import type { JSX } from "react";
import { readPptx } from "@draftmesh/engine/docs/ooxml/pptx";
import type { PptxDeck, PptxImage, PptxSlide } from "@draftmesh/engine/docs/ooxml/pptx";
import type { OpaqueRendererProps } from "../renderer-registry";

/** Cards mounted per deck. A 400-slide deck is a scroll, not a hang. */
const MAX_SLIDES = 100;

type Parsed = { phase: "loading" } | { phase: "ready"; deck: PptxDeck } | { phase: "damaged" };

const numberFormat = new Intl.NumberFormat("en-US");

/** Bytes → a data: URL. Chunked, because spreading 3 MiB blows the stack. */
function dataUrl(image: PptxImage): string {
  let binary = "";
  const chunk = 0x8000;
  for (let at = 0; at < image.bytes.length; at += chunk) {
    binary += String.fromCharCode(...image.bytes.subarray(at, at + chunk));
  }
  return `data:${image.contentType};base64,${btoa(binary)}`;
}

/** What this card left out, in its own words. Empty when it left out nothing. */
function slideOmissions(slide: PptxSlide): string[] {
  const notes: string[] = [];
  if (slide.imagesOmitted > 0) {
    notes.push(
      slide.imagesOmitted === 1
        ? "1 picture on this slide is not shown (linked, too large, or in a format DraftMesh cannot draw)."
        : `${numberFormat.format(slide.imagesOmitted)} pictures on this slide are not shown (linked, too large, or in formats DraftMesh cannot draw).`
    );
  }
  return notes;
}

function SlideCard({ slide }: { slide: PptxSlide }): JSX.Element {
  const omissions = slideOmissions(slide);
  return (
    <section
      data-dm-pptx-slide
      data-dm-pptx-slide-number={slide.number}
      aria-label={`Slide ${slide.number}`}
      className="mb-4 rounded border border-zinc-200 bg-white p-4"
    >
      <p className="dm-section-label">
        Slide {slide.number}
      </p>

      {slide.unread ? (
        <p data-dm-pptx-unread className="mt-2 text-sm text-zinc-500">
          This slide is too large to preview. Download the file to open it in PowerPoint.
        </p>
      ) : (
        <>
          {slide.title === undefined ? null : (
            <h3 data-dm-pptx-title className="mt-1 text-lg font-semibold text-zinc-900">
              {slide.title}
            </h3>
          )}

          {slide.body.length === 0 ? null : (
            <ul data-dm-pptx-body className="mt-2 list-disc pl-5 text-sm text-zinc-800">
              {slide.body.map((line, at) => (
                <li key={`${at}-${line.slice(0, 24)}`}>{line}</li>
              ))}
            </ul>
          )}

          {slide.title === undefined && slide.body.length === 0 ? (
            <p data-dm-pptx-no-text className="mt-2 text-sm text-zinc-500">
              This slide has no text DraftMesh can read.
            </p>
          ) : null}

          {slide.images.length === 0 ? null : (
            <div data-dm-pptx-images className="mt-3 flex flex-wrap gap-2">
              {slide.images.map((image) => (
                <img
                  key={image.path}
                  src={dataUrl(image)}
                  // A slide image carries no author-written alternative text in
                  // any part this reader touches; naming the slide is the most
                  // honest label available, and beats inventing a description.
                  alt={`Picture from slide ${slide.number}`}
                  className="max-h-48 max-w-full rounded border border-zinc-200 object-contain"
                />
              ))}
            </div>
          )}

          {slide.notes.length === 0 ? null : (
            <details data-dm-pptx-notes className="mt-3 text-sm">
              <summary className="cursor-pointer text-zinc-500">Speaker notes</summary>
              <div className="mt-1 space-y-1 text-zinc-700">
                {slide.notes.map((line, at) => (
                  <p key={`${at}-${line.slice(0, 24)}`}>{line}</p>
                ))}
              </div>
            </details>
          )}

          {omissions.length === 0 ? null : (
            <ul data-dm-pptx-slide-notes className="mt-3 list-disc pl-5 text-xs text-zinc-500">
              {omissions.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** Everything the deck as a whole left out or could not compute. */
function deckOmissions(deck: PptxDeck): string[] {
  const notes: string[] = [];
  if (deck.slidesOmitted > 0) {
    notes.push(
      `${numberFormat.format(deck.slidesOmitted)} further slides are not shown; this preview stops at ${numberFormat.format(MAX_SLIDES)}.`
    );
  }
  if (deck.truncated) {
    notes.push("Some of this deck was too large to read; parts of it may be missing here.");
  }
  notes.push(
    "Layout is approximate: text is listed in reading order, not placed as it is on the slide."
  );
  notes.push("Themes, animations, transitions and charts are not shown.");
  return notes;
}

/**
 * The preview. Parsing is synchronous but runs in an EFFECT, not in render:
 * that keeps the first paint the "Preparing preview…" one rather than a
 * blocked frame on a large deck, and gives the run a cancellation seam when
 * the bytes change or the view unmounts.
 */
export default function PptxRenderer({ bytes }: OpaqueRendererProps): JSX.Element {
  const [state, setState] = useState<Parsed>({ phase: "loading" });

  useEffect(() => {
    let live = true;
    setState({ phase: "loading" });
    // A microtask, so the loading state paints before the parse blocks.
    void Promise.resolve().then(() => {
      if (!live) return;
      try {
        const deck = readPptx(bytes, { maxSlides: MAX_SLIDES, includeImages: true });
        if (live) setState({ phase: "ready", deck });
      } catch {
        // Corrupt zip, or not actually a deck: a stated dead end, never a
        // throw and never bytes rendered as text.
        if (live) setState({ phase: "damaged" });
      }
    });
    return () => {
      live = false;
    };
  }, [bytes]);

  if (state.phase === "loading") {
    return (
      <p data-dm-pptx-loading className="text-sm text-zinc-500">
        Preparing preview…
      </p>
    );
  }

  if (state.phase === "damaged") {
    return (
      <div data-dm-pptx-damaged role="status" className="text-sm text-zinc-700">
        <p className="font-medium">This presentation could not be previewed.</p>
        <p className="mt-1 text-zinc-500">
          It may be damaged, or saved in a format DraftMesh cannot read. Download it to open in
          PowerPoint.
        </p>
      </div>
    );
  }

  const { deck } = state;
  if (deck.slides.length === 0) {
    return (
      <p data-dm-pptx-empty className="text-sm text-zinc-500">
        This presentation has no slides to preview.
      </p>
    );
  }

  return (
    <div data-dm-pptx-preview>
      {deck.slides.map((slide) => (
        <SlideCard key={slide.number} slide={slide} />
      ))}

      <div data-dm-pptx-deck-notes className="mt-2 border-t border-zinc-200 pt-3 text-xs text-zinc-500">
        <ul className="list-disc pl-5">
          {deckOmissions(deck).map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
        <p className="mt-1">Layout approximate — Download for the original.</p>
      </div>
    </div>
  );
}
