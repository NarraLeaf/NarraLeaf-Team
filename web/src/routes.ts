/**
 * The console's addresses: which screens there are, what each one's address
 * is, and which of them a menu lists. A page can have an address and be in no
 * menu; a link somebody kept to it, or one Studio opens, still leads there.
 */

export type ProjectTab = "overview" | "discussion" | "story" | "blueprints" | "assets" | "todos" | "reviews" | "history" | "compare" | "progress" | "builds" | "settings";
export type ProjectSettingsSection = "general" | "members" | "requests" | "shares" | "webhooks";
export type ProgressSection = "stats" | "localization" | "glossary" | "voice" | "roadmap" | "templates";
/** A sub-page of the settings or the progress tab, named in the address. */
export type ProjectSection = ProjectSettingsSection | ProgressSection;
export type AdminSection = "accounts" | "requests" | "projects" | "storage" | "webhooks" | "brand" | "settings" | "backups" | "server" | "advanced" | "policies" | "security" | "documents";
export type PersonalSection = "profile" | "appearance" | "notifications" | "security" | "tokens" | "studio";

export const PROJECT_TABS: readonly ProjectTab[] = ["overview", "discussion", "story", "blueprints", "assets", "todos", "reviews", "history", "compare", "progress", "builds", "settings"];
/** The project's own page: what it is, how it got here, and what is waiting on review. */
export const PROJECT_MENU: readonly ProjectTab[] = ["overview", "discussion", "history", "reviews", "progress", "builds"];
/** Drawn in the workbench, Studio's layout, read-only. */
export const WORKBENCH_TABS: readonly ProjectTab[] = ["story", "blueprints", "assets", "todos"];
/** What the workbench's own strip lists. Blueprints open by address, and beside each other when two versions are compared. */
export const WORKBENCH_MENU: readonly ProjectTab[] = ["story", "assets", "todos"];
export const PROJECT_SETTINGS_SECTIONS: readonly ProjectSettingsSection[] = ["general", "members", "requests", "shares", "webhooks"];
export const PROGRESS_SECTIONS: readonly ProgressSection[] = ["stats", "localization", "glossary", "voice", "roadmap", "templates"];
/** What the progress page lists. Templates open by address. */
export const PROGRESS_MENU: readonly ProgressSection[] = PROGRESS_SECTIONS.filter((section) => section !== "templates");
/** The server pages' menu, in the groups its rules separate. Requests are listed only while one is waiting. */
export const ADMIN_MENU: readonly (readonly AdminSection[])[] = [
  ["accounts", "requests"],
  ["projects", "storage", "webhooks"],
  ["brand", "settings", "backups", "server"],
];
/** What few servers ever need, opened from the bottom of the server page. */
export const ADMIN_ADVANCED: readonly AdminSection[] = ["advanced", "policies", "security", "documents"];
export const ADMIN_SECTIONS: readonly AdminSection[] = [...ADMIN_MENU.flat(), ...ADMIN_ADVANCED];
/** One's own settings, in groups. Access tokens are opened from the bottom of the security page. */
export const PERSONAL_MENU: readonly (readonly PersonalSection[])[] = [["profile", "appearance", "notifications"], ["security"], ["studio"]];
export const PERSONAL_SECTIONS: readonly PersonalSection[] = [...PERSONAL_MENU.flat(), "tokens"];

/** Project pages that are gone, and the one that opens in their place. */
const MOVED_TABS: Readonly<Record<string, ProjectTab>> = { checks: "overview" };

export type Route =
  | { readonly screen: "home" }
  | { readonly screen: "projects" }
  | { readonly screen: "me" }
  | { readonly screen: "todos" }
  | { readonly screen: "notifications" }
  | { readonly screen: "admin"; readonly section: AdminSection }
  | { readonly screen: "settings"; readonly section?: PersonalSection }
  | { readonly screen: "notFound" }
  | {
      readonly screen: "project";
      readonly id: string;
      readonly tab: ProjectTab;
      readonly revision: string;
      readonly section?: ProjectSection;
      /** The compare page's `<from>...<to>`. */
      readonly range?: string;
    };

const PLAIN_SCREENS = ["projects", "me", "todos", "notifications", "settings"] as const;

/** A scene of a story, and the line in it when it is one line. */
export interface StoryPlace {
  readonly storyId?: string;
  readonly sceneId: string;
  readonly rowId?: string;
}

/** What the story page's address says to show, or undefined when it names no scene. */
export function placeIn(search: string): StoryPlace | undefined {
  const query = new URLSearchParams(search);
  const sceneId = query.get("scene");
  if (sceneId === null) return undefined;
  const storyId = query.get("story");
  const rowId = query.get("row");
  return { sceneId, ...(storyId === null ? {} : { storyId }), ...(rowId === null ? {} : { rowId }) };
}

/** The query of an address with another place in it, or with none; what else it says is kept. */
export function withPlace(search: string, place: StoryPlace | undefined): string {
  const query = new URLSearchParams(search);
  for (const key of ["story", "scene", "row"]) query.delete(key);
  if (place?.storyId !== undefined) query.set("story", place.storyId);
  if (place !== undefined) query.set("scene", place.sceneId);
  if (place?.rowId !== undefined) query.set("row", place.rowId);
  return query.size === 0 ? "" : `?${query.toString()}`;
}

/**
 * The story line a comment hangs on. A comment written in Studio or here names
 * its story as `story:<id>` and its line as `<scene>/<line>`; undefined for one
 * on the whole project, or on something the story page cannot show.
 */
export function placeOfAnchor(anchor: { readonly document?: string; readonly element?: string }): StoryPlace | undefined {
  if (anchor.document?.startsWith("story:") !== true) return undefined;
  const storyId = anchor.document.slice("story:".length);
  const [sceneId = "", rowId = ""] = (anchor.element ?? "").split("/");
  return sceneId === "" || sceneId === "*" ? undefined : { storyId, sceneId, ...(rowId === "" ? {} : { rowId }) };
}

/** The screen an address names; one that names nothing is "not found", never quietly the home page. */
export function routeOf(location: { readonly pathname: string; readonly search: string }): Route {
  const rest = location.pathname.replace(/^\/console\/?/, "").replace(/\/+$/, "");
  const parts = rest === "" ? [] : rest.split("/");
  const [first, second, third, ...more] = parts;
  if (first === undefined) return { screen: "home" };
  if (first === "p" && second !== undefined) {
    const tab = third === undefined ? "overview" : (PROJECT_TABS.find((key) => key === third) ?? (Object.hasOwn(MOVED_TABS, third) ? MOVED_TABS[third] : undefined));
    const section = more[0];
    if (tab === undefined) return { screen: "notFound" };
    const revision = new URLSearchParams(location.search).get("rev") ?? "head";
    const base = { screen: "project", id: decodeURIComponent(second), tab, revision } as const;
    if (section === undefined) return more.length === 0 ? base : { screen: "notFound" };
    if (tab === "compare") return more.length > 1 ? { screen: "notFound" } : { ...base, range: decodeURIComponent(section) };
    const known: ProjectSection | undefined =
      tab === "settings"
        ? PROJECT_SETTINGS_SECTIONS.find((key) => key === section)
        : tab === "progress"
          ? PROGRESS_SECTIONS.find((key) => key === section)
          : undefined;
    return known === undefined || more.length > 1 ? { screen: "notFound" } : { ...base, section: known };
  }
  if (first === "admin" && third === undefined) {
    const section = second === undefined ? "accounts" : ADMIN_SECTIONS.find((key) => key === second);
    return section === undefined ? { screen: "notFound" } : { screen: "admin", section };
  }
  const plain = PLAIN_SCREENS.find((key) => key === first);
  if (plain !== undefined && second === undefined) return { screen: plain };
  if (first === "settings" && third === undefined) {
    const section = PERSONAL_SECTIONS.find((key) => key === second);
    return section === undefined ? { screen: "notFound" } : { screen: "settings", section };
  }
  return { screen: "notFound" };
}

export function pathOf(route: Route): string {
  if (route.screen === "project") {
    const query = route.revision === "head" ? "" : `?rev=${encodeURIComponent(route.revision)}`;
    const section =
      (route.tab === "settings" && route.section !== undefined && route.section !== "general") ||
      (route.tab === "progress" && route.section !== undefined && route.section !== "stats")
        ? `/${route.section ?? ""}`
        : route.tab === "compare" && route.range !== undefined
          ? `/${encodeURIComponent(route.range).replaceAll("%2E", ".")}`
          : "";
    return `/console/p/${encodeURIComponent(route.id)}/${route.tab}${section}${query}`;
  }
  if (route.screen === "admin") return route.section === "accounts" ? "/console/admin" : `/console/admin/${route.section}`;
  if (route.screen === "settings" && route.section !== undefined && route.section !== "profile") return `/console/settings/${route.section}`;
  return route.screen === "home" || route.screen === "notFound" ? "/console/" : `/console/${route.screen}`;
}
