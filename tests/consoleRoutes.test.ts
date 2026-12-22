/**
 * The console's addresses. A page may leave a menu, and one may be gone, but an
 * address somebody kept still opens something.
 */
import { describe, expect, it } from "vitest";

import { pathOf, routeOf } from "../web/src/routes.js";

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
