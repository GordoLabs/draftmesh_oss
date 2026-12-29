import { foldersOf, type Product } from "../products";

/** One POSIX-shell word, whatever `value` holds. */
export const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Runs a script under sh, because the user's login shell may be fish or csh. Keep it on one line. */
export const sh = (script: string): string => `sh -c ${quote(script)}`;

/** The same, with $S set to what makes a command run as root: nothing, or a sudo that never prompts. */
export const rootSh = (script: string): string => sh(`S="sudo -n"; [ "$(id -u)" = 0 ] && S=; ${script}`);

export const composeOf = (product: Product): string => `$S docker compose --project-directory ${foldersOf(product).install}`;
