/**
 * The console's addresses. A page may leave a menu, and one may be gone, but an
 * address somebody kept still opens something.
 */
import { describe, expect, it } from "vitest";

import { ADMIN_ADVANCED, ADMIN_MENU, pathOf, PERSONAL_MENU, routeOf, WORKBENCH_MENU, WORKBENCH_TABS } from "../web/src/routes.js";

const at = (path: string) => {
  const url = new URL(path, "https://team.test");
  return routeOf({ pathname: url.pathname, search: url.search });
};

describe("the console's addresses", () => {
  it("opens the overview at the address the checks page had", () => {
    expect(at("/console/p/demo/checks")).toEqual({ screen: "project", id: "demo", tab: "overview", revision: "head" });
  });

  it("says an address it does not know is not one", () => {
    expect(at("/console/p/demo/nothing")).toEqual({ screen: "notFound" });
    expect(at("/console/p/demo/constructor")).toEqual({ screen: "notFound" });
    expect(at("/console/admin/nothing")).toEqual({ screen: "notFound" });
  });

  it("reads back every address it writes", () => {
    for (const path of ["/console/", "/console/projects", "/console/admin", "/console/admin/backups", "/console/settings/security", "/console/p/demo/history", "/console/p/demo/progress/voice", "/console/p/demo/compare/a...b", "/console/p/demo/story?rev=abc"]) {
      expect(pathOf(at(path))).toBe(path);
    }
  });
});

describe("pages with an address and no menu entry", () => {
  it("opens blueprints by address, and does not list them in the workbench", () => {
    expect(at("/console/p/demo/blueprints")).toMatchObject({ screen: "project", tab: "blueprints" });
    expect(WORKBENCH_TABS).toContain("blueprints");
    expect(WORKBENCH_MENU).not.toContain("blueprints");
  });

  it("opens the server pages under Advanced, which the menu does not list", () => {
    for (const section of ["advanced", "policies", "security", "documents"] as const) {
      expect(at(`/console/admin/${section}`)).toEqual({ screen: "admin", section });
      expect(ADMIN_ADVANCED).toContain(section);
      expect(ADMIN_MENU.flat()).not.toContain(section);
    }
  });

  it("opens one's access tokens by address, and does not list them", () => {
    expect(at("/console/settings/tokens")).toEqual({ screen: "settings", section: "tokens" });
    expect(PERSONAL_MENU.flat()).not.toContain("tokens");
  });
});
