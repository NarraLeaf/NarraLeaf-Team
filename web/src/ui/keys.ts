/** Whether this is a Mac, an iPhone or an iPad, whose keyboards write a shortcut with ⌘. */
export function isApple(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** A shortcut with the main modifier, as this machine's keyboard writes it: ⌘K on a Mac, Ctrl+K elsewhere. */
export function modKey(key: string, platform = navigator.platform): string {
  if (isApple(platform)) return `⌘${key === "Enter" ? "↵" : key}`;
  return `Ctrl+${key}`;
}
