# PDF export fonts

DejaVu Sans 2.37 — Book, Bold, Oblique and BoldOblique — and DejaVu Sans Mono
Book, unmodified, from the upstream 2.37 release as republished by the
`dejavu-fonts-ttf@2.37.3` npm package (checksums below). `LICENSE` is DejaVu's
own (the Bitstream Vera terms plus public-domain additions) and ships wherever
the fonts do, as it requires.

`pdf-renderer.ts` resolves this directory as `new URL("./fonts/", import.meta.url)`,
so it has to sit beside the renderer in the source tree **and** beside the
daemon bundle in the published package: `apps/daemon/build.mjs` copies it to
`dist/fonts/` and lists it in `files`. Adding a cut means adding it to
`FONT_FILES` in the renderer; nothing else lists these files. A missing
directory makes every PDF export throw, by design, rather than fall back to
pdfkit's standard-14 fonts, which draw every character outside Windows-1252
as an unrelated Latin glyph (#626).

Why DejaVu: one TrueType file per cut with Latin, Greek, Cyrillic, Armenian,
Georgian, most of Hebrew and Arabic, box drawing, geometric shapes and the
symbols the renderer emits itself (☐ ☑ • □), at about 3 MB for the five cuts.
It has no CJK, Indic, Thai or colour-emoji glyphs; the renderer shows those
as □ and says so on the first page. `unicover.txt` in the npm package lists
the coverage per Unicode block.

| File | sha256 |
| ---- | ------ |
| DejaVuSans.ttf | 7da195a74c55bef988d0d48f9508bd5d849425c1770dba5d7bfc6ce9ed848954 |
| DejaVuSans-Bold.ttf | e6476c1b80502924294eed40894c5b18e06c181444ca953e5334262df9c27724 |
| DejaVuSans-Oblique.ttf | 4af75fa16ee6d3ad43e1ecec41862c24954af26a55c6bb1ebb27bd486a50f5f4 |
| DejaVuSans-BoldOblique.ttf | eb436dca0c2594b73d8b603b892e374fdfd8d885d25ffb4f18df4c4c0b49e50f |
| DejaVuSansMono.ttf | b4a6c3e4faab8773f4ff761d56451646409f29abedd68f05d38c2df667d3c582 |
