/**
 * The accent colour, and the inks derived from it.
 *
 * An operator may pick any hex for the team's accent. The console uses it both as a fill, with
 * text on top (`--nl-primary`, `--nl-on-primary`), and as a glyph or hairline on an ordinary
 * surface (`--nl-primary-ink-*`). Two derivations make any colour safe; both are ported from
 * NarraLeaf Studio's `src/shared/constants/accent.ts`, so the console and Studio agree:
 *
 *   - `accentForeground` picks the ink that sits on the accent. The threshold is 0.5 rather than
 *     the contrast optimum, so the brand anchor and every ordinary accent keep white text; only a
 *     genuinely pale colour flips to dark ink.
 *   - `accentInk` clamps the accent to WCAG AA against each theme's surface, lifting a near-black
 *     accent on the dark ladder and lowering a pale one on the light ladder. Both themes are
 *     published because the stylesheet, not this module, decides which one is current.
 *
 * Colours are space-separated RGB channels, the form the design tokens are written in.
 */

export const BRAND_ACCENT = "#40a8c4";

/** Dark ink on a light accent: the light theme's `--nl-fg`, so it matches ink everywhere else. */
const INK_ON_LIGHT_ACCENT = "27 33 41";
const WHITE = "255 255 255";

/** The neutral surface each ladder is measured against: `--nl-surface` in the design tokens. */
const SURFACE_ON_DARK = "#0f1115";
const SURFACE_ON_LIGHT = "#eef0f4";

/** WCAG AA for body text. */
const AA_CONTRAST = 4.5;

/** Granularity of the mix below: 1/1024 of the way to black or white per step. */
const MIX_STEPS = 1024;

const HEX_PATTERN = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Expand `#abc` and bare `abc123` to a canonical lowercase `#aabbcc`. */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = HEX_PATTERN.exec(value.trim());
  if (match === null) return null;
  const digits = match[1];
  if (digits === undefined) return null;
  const full = digits.length === 3 ? digits.replace(/./g, (digit) => digit + digit) : digits;
  return `#${full}`;
}

function hexChannels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function hexToChannels(hex: string): string {
  return hexChannels(hex).join(" ");
}

function linearChannel(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of RGB channels, 0 (black) to 1 (white). */
function channelLuminance([red, green, blue]: readonly [number, number, number]): number {
  return 0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue);
}

function relativeLuminance(hex: string): number {
  return channelLuminance(hexChannels(hex));
}

/**
 * Ink to put ON the accent: what `--nl-on-primary` resolves to.
 *
 * The threshold is 0.5, not the ~0.18 where black overtakes white on pure contrast. The brand
 * anchor and every ordinary accent sit below it and keep white text, because white-on-accent is
 * the product's look; a pale custom colour is the case this rescues.
 */
export function accentForeground(hex: string): string {
  return relativeLuminance(hex) > 0.5 ? INK_ON_LIGHT_ACCENT : WHITE;
}

/** Lowest luminance that still clears AA as the lighter half of a pair with `surface`. */
function aaFloorAgainst(surface: string): number {
  return AA_CONTRAST * (relativeLuminance(surface) + 0.05) - 0.05;
}

/** Highest luminance that still clears AA as the darker half of a pair with `surface`. */
function aaCeilingAgainst(surface: string): number {
  return (relativeLuminance(surface) + 0.05) / AA_CONTRAST - 0.05;
}

const INK_FLOOR_ON_DARK = aaFloorAgainst(SURFACE_ON_DARK);
const INK_CEILING_ON_LIGHT = aaCeilingAgainst(SURFACE_ON_LIGHT);

/** `channels` with `steps / MIX_STEPS` of `toward` (black or white) mixed in. */
function mixToward(
  channels: readonly [number, number, number],
  toward: number,
  steps: number,
): [number, number, number] {
  const amount = steps / MIX_STEPS;
  return [
    Math.round(channels[0] + (toward - channels[0]) * amount),
    Math.round(channels[1] + (toward - channels[1]) * amount),
    Math.round(channels[2] + (toward - channels[2]) * amount),
  ];
}

/**
 * The colour moved along the black-to-white axis until it is inside the band, and not one step
 * further. Mixing every channel toward the same endpoint scales the differences between them
 * uniformly, so the hue stays where the operator put it.
 */
function clampLuminance(
  channels: readonly [number, number, number],
  bound: number,
  lighten: boolean,
): [number, number, number] {
  const inside = (candidate: readonly [number, number, number]): boolean =>
    lighten ? channelLuminance(candidate) >= bound : channelLuminance(candidate) <= bound;
  if (inside(channels)) {
    return [channels[0], channels[1], channels[2]];
  }
  const toward = lighten ? 255 : 0;
  let low = 0;
  let high = MIX_STEPS;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (inside(mixToward(channels, toward, mid))) high = mid;
    else low = mid + 1;
  }
  return mixToward(channels, toward, low);
}

/**
 * Ink for the accent used as a foreground on a neutral surface: what `--nl-primary-ink-*`
 * resolves to. Both ladders are returned because the stylesheet picks one, so a theme switch
 * needs nothing from this module.
 */
export function accentInk(hex: string, ladder: "dark" | "light"): string {
  const channels = hexChannels(hex);
  const clamped = ladder === "dark"
    ? clampLuminance(channels, INK_FLOOR_ON_DARK, true)
    : clampLuminance(channels, INK_CEILING_ON_LIGHT, false);
  return clamped.join(" ");
}

export interface AccentChannels {
  /** `--nl-primary` channels. */
  readonly channels: string;
  /** `--nl-on-primary` channels. */
  readonly foregroundChannels: string;
  /** `--nl-primary-ink-on-dark` channels. */
  readonly inkOnDarkChannels: string;
  /** `--nl-primary-ink-on-light` channels. */
  readonly inkOnLightChannels: string;
}

/** Resolve a stored value to a usable accent; anything unreadable becomes the brand anchor. */
export function resolveAccent(value: unknown): AccentChannels {
  const hex = normalizeHexColor(value) ?? BRAND_ACCENT;
  return {
    channels: hexToChannels(hex),
    foregroundChannels: accentForeground(hex),
    inkOnDarkChannels: accentInk(hex, "dark"),
    inkOnLightChannels: accentInk(hex, "light"),
  };
}
