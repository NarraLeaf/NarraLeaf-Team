/**
 * Places in the story: a comment, a notification or a line found by the search
 * opens the line itself, in the form Studio and the console both write it.
 */
import { describe, expect, it } from "vitest";

import { placeIn, placeOfAnchor, withPlace } from "../web/src/routes.js";
import { modKey } from "../web/src/ui/keys.js";

describe("the line a comment is on", () => {
  it("reads the anchor Studio writes", () => {
    expect(placeOfAnchor({ document: "story:s1", element: "scene1/row9" })).toEqual({ storyId: "s1", sceneId: "scene1", rowId: "row9" });
  });

  it("knows a comment on the project, on a whole story and on something else as no line", () => {
    expect(placeOfAnchor({})).toBeUndefined();
    expect(placeOfAnchor({ document: "story:s1", element: "*" })).toBeUndefined();
    expect(placeOfAnchor({ document: "ui:main", element: "a/b" })).toBeUndefined();
  });
});

describe("a place in the address", () => {
  it("reads back what it writes, and keeps the revision", () => {
    const place = { storyId: "s1", sceneId: "scene 1", rowId: "r&1" };
    expect(placeIn(withPlace("?rev=abc", place))).toEqual(place);
    expect(withPlace("?rev=abc&scene=old&row=old", { sceneId: "new" })).toBe("?rev=abc&scene=new");
  });

  it("is taken out when another scene is picked, so that the next edit does not bring it back", () => {
    expect(withPlace("?story=s&scene=old&row=r", undefined)).toBe("");
    expect(placeIn("")).toBeUndefined();
  });
});

describe("shortcuts", () => {
  it("are written as the keyboard at hand has them", () => {
    expect(modKey("K", "Win32")).toBe("Ctrl+K");
    expect(modKey("Enter", "Linux x86_64")).toBe("Ctrl+Enter");
    expect(modKey("K", "MacIntel")).toBe("⌘K");
  });
});
