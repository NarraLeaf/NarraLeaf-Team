import { afterEach, expect, it, vi } from "vitest";

vi.mock("../web/src/i18n", () => ({ language: "zh", t: (key: string) => key }));
const hooks = vi.hoisted(() => ({ state: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(), useRef: () => ({ current: null }), useState: hooks.state,
}));
vi.mock("../web/src/Builds", () => ({ formatBytes: String }));
vi.mock("../web/src/Icon", () => ({ Icon: "i" }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("../web/src/ui", () => ({ FormDialog: "form", Flash: "aside", toast, toastError: vi.fn(), errorSentence: (reason: string) => reason }));

class Upload {
  upload = {};
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();
  status = 0;
  responseText = "";
  onload!: () => void;
  onabort!: () => void;
  onerror!: () => void;
  ontimeout!: () => void;
  abort() { this.onabort(); }
}

afterEach(() => { vi.unstubAllGlobals(); });

async function start() {
  const requests: Upload[] = [];
  vi.stubGlobal("XMLHttpRequest", class extends Upload {
    constructor() { super(); requests.push(this); }
  });
  const path = "../web/src/PackageImport.tsx";
  const { sendPackage } = await import(path);
  const { done, cancel } = sendPackage("demo", "概要", new Blob(["bytes"]), vi.fn());
  const request = requests[0]!;
  expect(request.open).toHaveBeenCalledWith("POST", "/api/team/v1/projects/import");
  expect(request.setRequestHeader).toHaveBeenCalledWith("x-project-description", encodeURIComponent("概要"));
  expect(request.send).toHaveBeenCalledTimes(1);
  return { done, cancel, request, requests };
}

it.each(["network", "timeout", "abort", "bad response"])("reports unknown on %s and sends no follow-up request", async (reason) => {
  const { done, cancel, request, requests } = await start();
  if (reason === "abort") cancel();
  else if (reason === "network") request.onerror();
  else if (reason === "timeout") request.ontimeout();
  else request.onload();
  await expect(done).rejects.toThrow(/结果未知.*项目列表.*历史/);
  expect(requests).toHaveLength(1);
});

it.each([
  [409, "retained", "已保留项目"],
  [409, "unknown", "结果未知"], [403, "cleaned", "已清理空项目"],
  [500, "cleaned", "已清理空项目"], [502, "unknown", "结果未知"],
] as const)("shows the %s %s result without a compensating delete", async (status, cleanup, message) => {
  const { done, request, requests } = await start();
  request.status = status;
  request.responseText = JSON.stringify({ error: "failed", cleanup, projectId: "a".repeat(32) });
  request.onload();
  await expect(done).rejects.toThrow(message);
  expect(requests).toHaveLength(1);
});

it.each([
  [400, "that package is damaged or incomplete"],
  [401, "sign in to do that"],
  [403, "this account cannot create projects"],
  [413, "that package is larger than this server takes"],
  [501, "this server does not take project packages"],
] as const)("keeps the %s refusal separate from the import outcome", async (status, error) => {
  const { done, request, requests } = await start();
  request.status = status;
  request.responseText = JSON.stringify({ error, cleanup: "not-created" });
  request.onload();
  await expect(done).rejects.toThrow(error);
  await expect(done).rejects.toThrow(/结果未知.*项目列表.*历史/);
  await expect(done).rejects.not.toThrow(/未创建|已创建|已清理|已保留|同名重试/);
  expect(requests).toHaveLength(1);
});

it.each([undefined, "invalid"])("reports an uncertain import on name conflict with heldRepositoryId %s", async (heldRepositoryId) => {
  const { done, request, requests } = await start();
  // A browser can replay the POST and deliver just the second response to XHR.
  request.status = 409;
  request.responseText = JSON.stringify({ error: "there is already a project called demo.", cleanup: "not-created", heldRepositoryId });
  request.onload();
  await expect(done).rejects.toThrow(/demo.*结果未知.*项目列表.*历史/);
  await expect(done).rejects.not.toThrow(/未创建新项目|同名重试/);
  await expect(done).rejects.toMatchObject({ held: undefined });
  expect(requests).toHaveLength(1);
});

it("offers recovery only for a confirmed leftover repository", async () => {
  const { done, request } = await start();
  const heldRepositoryId = "c".repeat(32);
  request.status = 409;
  request.responseText = JSON.stringify({ cleanup: "not-created", heldRepositoryId });
  request.onload();
  await expect(done).rejects.toMatchObject({ held: heldRepositoryId });
});

it("names a project by its file, and keeps a name the server does not take as the title", async () => {
  const path = "../web/src/PackageImport.tsx";
  const { nameFromFile, titleFromFile } = await import(path);
  expect([nameFromFile("Rain Letter.nlspkg"), titleFromFile("Rain Letter.nlspkg")]).toEqual(["rain-letter", "Rain Letter"]);
  expect([nameFromFile("雨停之前.nlspkg"), titleFromFile("雨停之前.nlspkg")]).toEqual(["", "雨停之前"]);
  const { request, connection, render } = await dialog();
  connection.call.mockResolvedValue({});
  render().children[1].props.children[1].props.onChange({ target: { value: "雨停之前" } });
  const sent = render().onSubmit();
  request.status = 200;
  request.responseText = JSON.stringify({ projectId: "b".repeat(32) });
  request.onload();
  await sent;
  expect(connection.call).toHaveBeenCalledWith("projects.update", { project: "b".repeat(32), title: "雨停之前" });
});

it("opens only a confirmed new project", async () => {
  const { done, request } = await start();
  const projectId = "b".repeat(32);
  request.status = 200;
  request.responseText = JSON.stringify({ projectId });
  request.onload();
  await expect(done).resolves.toBe(projectId);
});

async function dialog(file = { name: "demo.nlspkg", size: 32 }) {
  const request = new Upload();
  vi.stubGlobal("XMLHttpRequest", class { constructor() { return request; } });
  vi.stubGlobal("React", await import("react"));
  const path = "../web/src/PackageImport.tsx";
  const { PackageImportDialog } = await import(path);
  const connection = { call: vi.fn() };
  const state: unknown[] = [file, "demo"];
  const render = () => {
    let cursor = 0;
    hooks.state.mockImplementation((initial) => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value: unknown) => { state[index] = value; }];
    });
    return PackageImportDialog({ connection, operator: true, onClose: vi.fn(), onImported: vi.fn() }).props;
  };
  return { request, connection, render };
}

it.each([
  ["demo.zip", 32, "packageNotPackage"],
  ["demo.nlspkg", 8 * 1024 ** 3 + 1, "packageTooLarge"],
] as const)("rejects %s locally before uploading", async (name, size, error) => {
  const { request, render } = await dialog({ name, size });
  await expect(render().onSubmit()).rejects.toThrow(error);
  expect(request.send).not.toHaveBeenCalled();
});

it("shows the refusal and an unknown outcome when a replay loses permission after the first POST succeeded", async () => {
  const { request, connection, render } = await dialog();
  const finished = render().onSubmit();
  // XHR delivers only the replay's response when the original 200 was lost.
  request.status = 403;
  request.responseText = JSON.stringify({ cleanup: "not-created", error: "this account cannot create projects" });
  request.onload();
  expect(await finished).toBe(false);
  expect(render().children).toContainEqual(expect.objectContaining({
    type: "aside", props: expect.objectContaining({ children: expect.stringMatching(/this account cannot create projects.*结果未知.*项目列表.*历史/) }),
  }));
  expect(request.send).toHaveBeenCalledTimes(1);
  expect(connection.call).not.toHaveBeenCalled();
});

it.each(["conflict", "replay", "cancel", "network", "cleaned"])("shows %s in the dialog and never calls project deletion or removal", async (reason) => {
  const { request, connection, render } = await dialog();
  const finished = render().onSubmit();
  if (reason === "cancel") render().onClose();
  else if (reason === "network") request.onerror();
  else {
    request.status = reason === "cleaned" ? 500 : 409;
    const cleanup = reason === "replay" ? "not-created" : reason === "conflict" ? "retained" : "cleaned";
    request.responseText = JSON.stringify({ cleanup, error: "failure" });
    request.onload();
  }
  expect(await finished).toBe(false);
  const expected = reason === "conflict" ? "已保留项目" : reason === "cleaned" ? "已清理空项目" : "结果未知";
  if (reason === "cancel") expect(toast).toHaveBeenCalledWith(expect.stringContaining(expected));
  else expect(render().children).toContainEqual(expect.objectContaining({
    type: "aside", props: expect.objectContaining({ children: expect.stringContaining(expected) }),
  }));
  expect(connection.call).not.toHaveBeenCalled();
});
