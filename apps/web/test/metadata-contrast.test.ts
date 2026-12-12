import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8"
);

function colorToken(name: string): string {
  const value = new RegExp(`--color-${name}:\\s*(#[0-9a-f]{6})`, "i").exec(css)?.[1];
  if (value === undefined) throw new Error(`Missing --color-${name} in styles.css`);
  return value;
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
  const [red = 0, green = 0, blue = 0] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("issue #776 muted metadata contrast", () => {
  it.each(["zinc-400", "zinc-500"])(
    "%s meets WCAG AA for small text on every neutral app surface",
    (foregroundToken) => {
      const foreground = colorToken(foregroundToken);
      for (const backgroundToken of ["zinc-50", "zinc-100", "zinc-200"]) {
        expect(
          contrastRatio(foreground, colorToken(backgroundToken)),
          `${foregroundToken} on ${backgroundToken}`
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  );
});
