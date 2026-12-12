import { createHash } from "node:crypto";

export type OptionalPdfFontFamily = "cjk" | "emoji";

export interface PdfFontAsset {
  readonly id: string;
  readonly family: OptionalPdfFontFamily | "license";
  readonly filename: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly license: "SIL Open Font License 1.1";
  readonly upstreamCommit: string;
  readonly upstreamPath: string;
}

export const PDF_FONT_ASSETS: readonly PdfFontAsset[] = [
  {
    id: "noto-sans-cjk-jp-regular",
    family: "cjk",
    filename: "NotoSansCJKjp-Regular.otf",
    url: "https://raw.githubusercontent.com/notofonts/noto-cjk/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf",
    bytes: 16_467_736,
    sha256: "68a3fc98800b2a27b371f2fb79991daf3633bd89309d4ffaa6946fd587f375b5",
    license: "SIL Open Font License 1.1",
    upstreamCommit: "f8d157532fbfaeda587e826d4cd5b21a49186f7c",
    upstreamPath: "Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf",
  },
  {
    id: "noto-emoji-variable",
    family: "emoji",
    filename: "NotoEmoji[wght].ttf",
    url: "https://raw.githubusercontent.com/google/fonts/23e54b51ddffbc7713c583748e3bd86f62b1fa4a/ofl/notoemoji/NotoEmoji%5Bwght%5D.ttf",
    bytes: 1_982_596,
    sha256: "de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551",
    license: "SIL Open Font License 1.1",
    upstreamCommit: "23e54b51ddffbc7713c583748e3bd86f62b1fa4a",
    upstreamPath: "ofl/notoemoji/NotoEmoji[wght].ttf",
  },
  {
    id: "noto-cjk-license",
    family: "license",
    filename: "OFL-NotoSansCJK.txt",
    url: "https://raw.githubusercontent.com/notofonts/noto-cjk/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/LICENSE",
    bytes: 4_301,
    sha256: "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2",
    license: "SIL Open Font License 1.1",
    upstreamCommit: "f8d157532fbfaeda587e826d4cd5b21a49186f7c",
    upstreamPath: "Sans/LICENSE",
  },
  {
    id: "noto-emoji-license",
    family: "license",
    filename: "OFL-NotoEmoji.txt",
    url: "https://raw.githubusercontent.com/google/fonts/23e54b51ddffbc7713c583748e3bd86f62b1fa4a/ofl/notoemoji/OFL.txt",
    bytes: 4_330,
    sha256: "500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b",
    license: "SIL Open Font License 1.1",
    upstreamCommit: "23e54b51ddffbc7713c583748e3bd86f62b1fa4a",
    upstreamPath: "ofl/notoemoji/OFL.txt",
  },
] as const;

export const PDF_FONT_MANIFEST = {
  schema: 1,
  regionalCjkDefault: "Japanese",
  emojiAppearance: "monochrome",
  assets: PDF_FONT_ASSETS,
} as const;

export const PDF_FONT_MANIFEST_JSON = JSON.stringify(PDF_FONT_MANIFEST, null, 2) + "\n";
export const PDF_FONT_MANIFEST_DIGEST = createHash("sha256").update(PDF_FONT_MANIFEST_JSON).digest("hex");

export function pdfFontAsset(family: OptionalPdfFontFamily): PdfFontAsset {
  const asset = PDF_FONT_ASSETS.find((candidate) => candidate.family === family);
  if (asset === undefined) throw new Error(`PDF font manifest has no ${family} asset`);
  return asset;
}
