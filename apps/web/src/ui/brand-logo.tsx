// The DraftMesh logo, inline. Geometry is copied verbatim from the brand kit
// (draftmesh-v1): the symbol is `logos/mark-blue.svg` and the horizontal
// lockup is `logos/logo-ink.svg` — the same two stroked paths plus the
// outlined wordmark. Nothing here is re-drawn, and the width is always derived
// from the viewBox ratio so the artwork can never be stretched.
//
// Every instance is decorative (`aria-hidden`): the kit's own `role="img"` and
// `<title>` are deliberately dropped, because the accessible name belongs to
// the call site's own text (an `sr-only` "DraftMesh", a heading, a button
// label). An `aria-hidden` element that also claims an accessible name is a
// contradiction screen readers resolve badly.
//
// Colors go through `style` rather than SVG presentation attributes: `var()`
// resolves only in a CSS declaration, so `stroke="var(--dm-blue)"` would paint
// nothing. The fallbacks keep the mark correct before/without the token sheet.
//
// Kit minimums (README "Logo rules"): full lockup >= 150 CSS px wide, standalone
// symbol >= 24 px. `height` 29 gives a 154 px lockup — the smallest header-safe
// size, and what every lockup call site uses; marks are 24 px or larger.

import type { CSSProperties, JSX } from "react";

/**
 * The outlined wordmark from `source/wordmark-path.txt`, byte-for-byte. It is
 * drawn under the kit's own `translate(113 72) scale(0.85)`, which is what
 * seats it against the symbol inside the 510x96 lockup viewBox.
 */
const WORDMARK_PATH =
  "M54.932 -71.875L54.932 -0.000L41.406 -0.000L41.406 -7.373Q38.428 -2.637 34.619 -0.488Q30.811 1.660 25.146 1.660Q15.820 1.660 9.448 -5.884Q3.076 -13.428 3.076 -25.244Q3.076 -38.867 9.351 -46.680Q15.625 -54.492 26.123 -54.492Q30.957 -54.492 34.717 -52.368Q38.477 -50.244 40.820 -46.484L40.820 -71.875ZM17.432 -26.270Q17.432 -18.896 20.361 -14.502Q23.242 -10.059 29.150 -10.059Q35.059 -10.059 38.135 -14.453Q41.211 -18.848 41.211 -25.830Q41.211 -35.596 36.279 -39.795Q33.252 -42.334 29.248 -42.334Q23.145 -42.334 20.288 -37.720Q17.432 -33.105 17.432 -26.270ZM91.836 -40.381Q83.438 -40.381 80.557 -34.912Q78.945 -31.836 78.945 -25.439L78.945 -0.000L64.932 -0.000L64.932 -53.223L78.213 -53.223L78.213 -43.945Q81.436 -49.268 83.828 -51.221Q87.734 -54.492 93.984 -54.492Q94.375 -54.492 94.644 -54.468Q94.912 -54.443 95.840 -54.395L95.840 -40.137Q94.521 -40.283 93.496 -40.332Q92.471 -40.381 91.836 -40.381ZM103.496 -47.461Q109.014 -54.492 122.441 -54.492Q131.182 -54.492 137.969 -51.025Q144.756 -47.559 144.756 -37.939L144.756 -13.525Q144.756 -10.986 144.854 -7.373Q145.000 -4.639 145.684 -3.662Q146.367 -2.686 147.734 -2.051L147.734 -0.000L132.598 -0.000Q131.963 -1.611 131.719 -3.027Q131.475 -4.443 131.328 -6.250Q128.447 -3.125 124.688 -0.928Q120.195 1.660 114.531 1.660Q107.305 1.660 102.593 -2.466Q97.881 -6.592 97.881 -14.160Q97.881 -23.975 105.449 -28.369Q109.600 -30.762 117.656 -31.787L122.393 -32.373Q126.250 -32.861 127.910 -33.594Q130.889 -34.863 130.889 -37.549Q130.889 -40.820 128.618 -42.065Q126.348 -43.311 121.953 -43.311Q117.021 -43.311 114.971 -40.869Q113.506 -39.062 113.018 -35.986L99.590 -35.986Q100.029 -42.969 103.496 -47.461ZM113.848 -10.059Q115.801 -8.447 118.633 -8.447Q123.125 -8.447 126.909 -11.084Q130.693 -13.721 130.840 -20.703L130.840 -25.879Q129.521 -25.049 128.179 -24.536Q126.836 -24.023 124.492 -23.584L121.367 -22.998Q116.973 -22.217 115.068 -21.094Q111.846 -19.189 111.846 -15.186Q111.846 -11.621 113.848 -10.059ZM179.561 -72.412L179.561 -61.084Q178.389 -61.230 175.630 -61.304Q172.871 -61.377 171.821 -60.083Q170.771 -58.789 170.771 -57.227L170.771 -52.734L179.902 -52.734L179.902 -42.920L170.771 -42.920L170.771 -0.000L156.904 -0.000L156.904 -42.920L149.141 -42.920L149.141 -52.734L156.758 -52.734L156.758 -56.152Q156.758 -64.697 159.639 -67.920Q162.666 -72.705 174.238 -72.705Q175.557 -72.705 176.631 -72.632Q177.705 -72.559 179.561 -72.412ZM209.775 -9.912L209.775 0.488L203.184 0.732Q193.320 1.074 189.707 -2.686Q187.363 -5.078 187.363 -10.059L187.363 -42.822L179.941 -42.822L179.941 -52.734L187.363 -52.734L187.363 -67.578L201.133 -67.578L201.133 -52.734L209.775 -52.734L209.775 -42.822L201.133 -42.822L201.133 -14.697Q201.133 -11.426 201.963 -10.620Q202.793 -9.814 207.041 -9.814Q207.676 -9.814 208.384 -9.839Q209.092 -9.863 209.775 -9.912ZM246.094 -38.574Q244.336 -42.432 239.209 -42.432Q233.252 -42.432 231.201 -38.574Q230.078 -36.377 230.078 -32.031L230.078 -0.000L215.967 -0.000L215.967 -53.125L229.492 -53.125L229.492 -45.361Q232.080 -49.512 234.375 -51.270Q238.428 -54.395 244.873 -54.395Q250.977 -54.395 254.736 -51.709Q257.764 -49.219 259.326 -45.312Q262.061 -50.000 266.113 -52.197Q270.410 -54.395 275.684 -54.395Q279.199 -54.395 282.617 -53.027Q286.035 -51.660 288.818 -48.242Q291.064 -45.459 291.846 -41.406Q292.334 -38.721 292.334 -33.545L292.236 -0.000L277.979 -0.000L277.979 -33.887Q277.979 -36.914 277.002 -38.867Q275.146 -42.578 270.166 -42.578Q264.404 -42.578 262.207 -37.793Q261.084 -35.254 261.084 -31.689L261.084 -0.000L247.070 -0.000L247.070 -31.689Q247.070 -36.426 246.094 -38.574ZM348.184 -15.625Q347.646 -10.889 343.252 -6.006Q336.416 1.758 324.111 1.758Q313.955 1.758 306.191 -4.785Q298.428 -11.328 298.428 -26.074Q298.428 -39.893 305.435 -47.266Q312.441 -54.639 323.623 -54.639Q330.264 -54.639 335.586 -52.148Q340.908 -49.658 344.375 -44.287Q347.500 -39.551 348.428 -33.301Q348.965 -29.639 348.867 -22.754L312.441 -22.754Q312.734 -14.746 317.471 -11.523Q320.352 -9.521 324.404 -9.521Q328.701 -9.521 331.387 -11.963Q332.852 -13.281 333.975 -15.625ZM334.414 -31.934Q334.072 -37.451 331.069 -40.308Q328.066 -43.164 323.623 -43.164Q318.789 -43.164 316.128 -40.137Q313.467 -37.109 312.783 -31.934ZM392.412 -50.781Q398.662 -46.777 399.590 -37.012L385.674 -37.012Q385.381 -39.697 384.160 -41.260Q381.865 -44.092 376.348 -44.092Q371.807 -44.092 369.878 -42.676Q367.949 -41.260 367.949 -39.355Q367.949 -36.963 370.000 -35.889Q372.051 -34.766 384.502 -32.031Q392.803 -30.078 396.953 -26.123Q401.055 -22.119 401.055 -16.113Q401.055 -8.203 395.171 -3.198Q389.287 1.807 376.982 1.807Q364.434 1.807 358.452 -3.491Q352.471 -8.789 352.471 -16.992L366.582 -16.992Q367.021 -13.281 368.486 -11.719Q371.074 -8.936 378.057 -8.936Q382.158 -8.936 384.575 -10.156Q386.992 -11.377 386.992 -13.818Q386.992 -16.162 385.039 -17.383Q383.086 -18.604 370.537 -21.582Q361.504 -23.828 357.793 -27.197Q354.082 -30.518 354.082 -36.768Q354.082 -44.141 359.868 -49.438Q365.654 -54.736 376.152 -54.736Q386.113 -54.736 392.412 -50.781ZM456.953 -31.250L456.953 -0.000L442.744 -0.000L442.744 -32.373Q442.744 -36.670 441.279 -39.307Q439.375 -43.018 434.053 -43.018Q428.535 -43.018 425.679 -39.331Q422.822 -35.645 422.822 -28.809L422.822 -0.000L408.955 -0.000L408.955 -71.729L422.822 -71.729L422.822 -46.289Q425.850 -50.928 429.829 -52.759Q433.809 -54.590 438.203 -54.590Q443.135 -54.590 447.163 -52.881Q451.191 -51.172 453.779 -47.656Q455.977 -44.678 456.465 -41.528Q456.953 -38.379 456.953 -31.250Z";

/** The two strokes of the symbol, from `logos/mark-blue.svg` (96x96). */
const MARK_OUTER = "M20 16H48C67 16 80 29 80 48S67 80 48 80H20Z";
const MARK_INNER = "M20 35H41L54 48L41 61H20";

const BRAND_BLUE = "var(--dm-blue, #315CF5)";
const BRAND_INK = "var(--dm-ink, #172632)";

export type BrandLogoVariant = "lockup" | "mark";
export type BrandLogoTone = "brand" | "reverse";

/** viewBox width per variant; the height is 96 for both. */
const VIEWBOX_WIDTH: Record<BrandLogoVariant, number> = { lockup: 510, mark: 96 };
const VIEWBOX_HEIGHT = 96;

/** The symbol group — identical geometry in both variants. */
function MarkGroup(props: { stroke: string }): JSX.Element {
  return (
    <g
      fill="none"
      strokeWidth="10"
      strokeLinecap="square"
      strokeLinejoin="round"
      style={{ stroke: props.stroke }}
    >
      <path d={MARK_OUTER} />
      <path d={MARK_INNER} />
    </g>
  );
}

/**
 * The DraftMesh logo as inline SVG.
 *
 * @param variant `"lockup"` is symbol + wordmark (510x96); `"mark"` is the
 *   standalone symbol (96x96).
 * @param height Rendered height in CSS px. The width follows from the viewBox
 *   ratio — the artwork is never stretched, rotated or shadowed.
 * @param tone `"brand"` (default) is blue symbol + ink wordmark, for paper or
 *   white. `"reverse"` renders everything white, for ink or blue surfaces.
 */
export function BrandLogo(props: {
  variant: BrandLogoVariant;
  height: number;
  tone?: BrandLogoTone;
  className?: string;
}): JSX.Element {
  const { variant, height, tone = "brand", className } = props;
  const vbWidth = VIEWBOX_WIDTH[variant];
  const width = (height * vbWidth) / VIEWBOX_HEIGHT;
  const strokeColor = tone === "reverse" ? "#fff" : BRAND_BLUE;
  const wordmarkStyle: CSSProperties = {
    fill: tone === "reverse" ? "#fff" : BRAND_INK,
  };

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={width}
      height={height}
      viewBox={`0 0 ${vbWidth} ${VIEWBOX_HEIGHT}`}
      xmlns="http://www.w3.org/2000/svg"
      {...(className === undefined ? {} : { className })}
    >
      <MarkGroup stroke={strokeColor} />
      {variant === "lockup" ? (
        <g transform="translate(113 72) scale(0.85)">
          <path d={WORDMARK_PATH} style={wordmarkStyle} />
        </g>
      ) : null}
    </svg>
  );
}
