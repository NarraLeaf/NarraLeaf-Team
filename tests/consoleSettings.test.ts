/**
 * The console's settings pages against the settings the server has: a choice
 * the page offers is one the server takes, and none is left without a name.
 */
import { describe, expect, it, vi } from "vitest";

import { COLLABORATION_MODES, PROJECT_ACCESSES, PROJECT_CREATORS, PROJECT_DELETERS, PUBLISH_LINEAGE_RULES } from "../src/identity/settings.js";
import { POLICIES } from "../src/identity/policy.js";

vi.mock("../web/src/i18n", () => ({ t: (key: string) => key }));
vi.mock("../web/src/Icon", () => ({ Icon: "i" }));
vi.mock("../web/src/ui", () => ({}));

interface Page {
  readonly SETTING_PHRASE: Record<string, string>;
  readonly CHOICES: Record<string, readonly { value: string }[]>;
  readonly SWITCHES: Record<string, readonly [string, string]>;
  readonly MAIN_SETTINGS: readonly string[];
}
const path = "../web/src/AdminSettings.tsx";
const page = (await import(path)) as Page;
const words = (label: string) => page.CHOICES[label]?.map((choice) => choice.value);

describe("the console's server settings", () => {
  it("offers exactly the words the server takes", () => {
    expect(words("who makes projects")).toEqual([...PROJECT_CREATORS]);
    expect(words("who removes projects")).toEqual([...PROJECT_DELETERS]);
    expect(words("others in a new project")).toEqual([...PROJECT_ACCESSES]);
    expect(words("repeat publishes")).toEqual([...PUBLISH_LINEAGE_RULES]);
    expect(page.SWITCHES["collaboration"]).toEqual([...COLLABORATION_MODES]);
  });

  it("draws every on/off setting as a switch, and names every setting", () => {
    for (const policy of POLICIES) {
      expect(page.SETTING_PHRASE[policy.label], policy.label).toBeDefined();
      if (policy.kind === "switch") expect(page.SWITCHES[policy.label], policy.label).toEqual(["on", "off"]);
    }
  });

  it("puts on the main page only settings that exist", () => {
    for (const label of page.MAIN_SETTINGS) expect(page.SETTING_PHRASE[label], label).toBeDefined();
  });
});
