import { describe, expect, it } from "vitest";

import { accentInk, normalizeHexColor, resolveAccent } from "../web/src/accent.js";

/** WCAG AA for body text, the figure `accentInk` clamps to. */
const AA_CONTRAST = 4.5;

type Channels = readonly [number, number, number];

function linear(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

function luminance([red, green, blue]: Channels): number {
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function parse(value: string): Channels {
  const [red, green, blue] = value.trim().split(/\s+/).map(Number);
  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`not channels: ${value}`);
  }
  return [red, green, blue];
}

function contrast(first: Channels, second: Channels): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const DARK_SURFACE: Channels = [15, 17, 21];
const LIGHT_SURFACE: Channels = [238, 240, 244];

describe("the accent's derived ink", () => {
  it("keeps the brand anchor readable on both themes", () => {
    const accent = resolveAccent("#40a8c4");
    expect(accent.channels).toBe("64 168 196");
    expect(accent.foregroundChannels).toBe("255 255 255");
    expect(accent.inkOnDarkChannels).toBe("64 168 196");
    expect(accent.inkOnLightChannels).toBe("45 118 138");
  });

  it("clears AA against each theme's surface, whatever the accent", () => {
    for (const hex of ["#f3f0a0", "#fafafa", "#ffffff", "#101010", "#000000", "#1a0033", "#7a5cff", "#ff0000"]) {
      expect(contrast(parse(accentInk(hex, "dark")), DARK_SURFACE)).toBeGreaterThanOrEqual(AA_CONTRAST);
      expect(contrast(parse(accentInk(hex, "light")), LIGHT_SURFACE)).toBeGreaterThanOrEqual(AA_CONTRAST);
    }
  });

  it("puts dark ink on a pale accent and white on an ordinary one", () => {
    expect(resolveAccent("#f3f0a0").foregroundChannels).toBe("27 33 41");
    expect(resolveAccent("#40a8c4").foregroundChannels).toBe("255 255 255");
  });

  it("leaves an accent already inside the band untouched", () => {
    const accent = resolveAccent("#40a8c4");
    expect(accent.inkOnDarkChannels).toBe(accent.channels);
  });

  it("lifts a near-black accent on the dark theme and lowers a pale one on the light theme", () => {
    const dim = resolveAccent("#101010");
    expect(dim.inkOnDarkChannels).not.toBe(dim.channels);
    expect(dim.inkOnLightChannels).toBe(dim.channels);

    const pale = resolveAccent("#f3f0a0");
    expect(pale.inkOnLightChannels).not.toBe(pale.channels);
    expect(pale.inkOnDarkChannels).toBe(pale.channels);
  });

  it("falls back to the brand anchor for anything it cannot read", () => {
    expect(resolveAccent("not a colour")).toEqual(resolveAccent("#40a8c4"));
    expect(resolveAccent(undefined)).toEqual(resolveAccent("#40a8c4"));
  });

  it("normalizes short hex", () => {
    expect(normalizeHexColor("#abc")).toBe("#aabbcc");
    expect(normalizeHexColor("40a8c4")).toBe("#40a8c4");
  });
});
