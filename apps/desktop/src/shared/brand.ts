// GordoLabs' own artwork, from its brand kit. The app shows it as a picture, the sign-in pages of a Deployer server write it into the page.

/** Black and orange on light surfaces; on dark ones white and a lighter orange. */
const COLORS = { light: { ink: "#080808", accent: "#ff6000" }, dark: { ink: "#ffffff", accent: "#ff711c" } } as const;

const FLASK = "M80 80H160V96H144V128H160V144H176V160H192V176H208V208H192V224H48V208H32V176H48V160H64V144H80V128H96V96H80Z M112 96V144H96V160H80V176H64V192H48V208H192V192H176V176H160V160H144V144H128V96Z";
const BUBBLES_AND_FILL = "M132 16H156V40H132Z M108 44H128V64H108Z M64 208V192H80V176H112V160H144V176H160V192H176V208Z";
/** Each letter with where it starts. */
const LETTERS: [number, string][] = [
  [244, "M12 0H44L56 12V23H40V16H16V56H40V45H28V32H56V60L44 72H12L0 60V12Z"],
  [310, "M11 16H39L50 27V61L39 72H11L0 61V27Z M16 31V57H34V31Z"],
  [370, "M0 16H21V24L29 16H44L53 25V39H38V31H31L22 40V58H34V72H0V58H7V30H0Z"],
  [431, "M34 0H50V72H35V66L29 72H11L0 61V27L11 16H28L34 22Z M16 31V57H29L34 52V36L29 31Z"],
  [491, "M11 16H39L50 27V61L39 72H11L0 61V27Z M16 31V57H34V31Z"],
  [551, "M0 0H16V56H50V72H0Z"],
  [611, "M2 26L12 16H39L50 27V72H35V66L29 72H10L0 62V47L10 37H34V30H17V33H2Z M16 49V58H29L34 53V49Z"],
  [671, "M0 0H16V22L22 16H39L50 27V61L39 72H22L16 66V72H0Z M16 36V52L21 57H34V31H21Z"],
  [731, "M10 16H39L49 26V33H34V29H15V37H39L49 47V62L39 72H10L0 62V55H15V59H34V50H10L0 40V26Z"],
];

const svg = (viewBox: string, size: string, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" ${size} fill-rule="evenodd">${body}</svg>`;

const flaskIn = ({ ink, accent }: { ink: string; accent: string }): string => `<path fill="${ink}" d="${FLASK}"/><path fill="${accent}" d="${BUBBLES_AND_FILL}"/>`;

/** The flask and the name. At a quarter of its size, its pixels fall on whole ones. */
export const wordmark = (surface: keyof typeof COLORS): string => svg("32 16 752 208", 'width="188" height="52"',
  `<title>GordoLabs</title>${flaskIn(COLORS[surface])}${LETTERS.map(([x, d]) => `<path fill="${COLORS[surface].ink}" transform="translate(${x} 98)" d="${d}"/>`).join("")}`);

/** The flask alone, in one color. */
export const flask = (color: string): string => svg("32 16 176 208", 'width="176" height="208"', flaskIn({ ink: color, accent: color }));

export const asImage = (markup: string): string => `data:image/svg+xml,${encodeURIComponent(markup)}`;
