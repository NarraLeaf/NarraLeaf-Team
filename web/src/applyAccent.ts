import { resolveAccent } from "./accent";

/**
 * Publish an accent, and the inks derived from it, on the document root.
 *
 * The stylesheet selects the ink for the current theme, so a theme switch does not call this
 * again. An unreadable value falls back to the brand anchor inside `resolveAccent`.
 */
export function applyAccent(value: unknown): void {
  const accent = resolveAccent(value);
  const style = document.documentElement.style;
  style.setProperty("--nl-primary", accent.channels);
  style.setProperty("--nl-on-primary", accent.foregroundChannels);
  style.setProperty("--nl-primary-ink-on-dark", accent.inkOnDarkChannels);
  style.setProperty("--nl-primary-ink-on-light", accent.inkOnLightChannels);
}
