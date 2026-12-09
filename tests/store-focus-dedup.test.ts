import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

/* 切回窗口静默刷新去重（2026-12-09 实测）：loadAll / loadSettings / loadProjects / loadRecentRepos
   数据未变时必须保持原引用且不触发 zustand 通知，避免切窗一次引发全站级联重绘 */
test("store 切窗刷新数据未变时沿用原引用且不触发订阅重绘，变化后正常更新", async () => {
  const built = await build({
    stdin: { contents: `export {useAppStore} from './src/store';`, resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"development"' },
  });
  const dom = new JSDOM("<div></div>", { url: "http://localhost/" });
  const restore: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
  })) {
    restore.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const origMatchMedia = dom.window.matchMedia;
  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      media: "(prefers-color-scheme: dark)",
      addEventListener() {},
      removeEventListener() {},
    }),
  });

  let theme = "light";
  let agentVersion = "1.0.0";
  let projects = [{ path: "/tmp/proj-a" }];
  let repos = [{ path: "/tmp/repo-a", name: "repo-a" }];

  Object.assign(dom.window, {
    __TAURI_INTERNALS__: {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      },
      invoke: async (command: string) => {
        if (command === "list_profiles") return [{ id: "p1", name: "Claude", agent: "claude-code" }];
        if (command === "detect_agents") return [{ id: "claude-code", installed: true, version: agentVersion }];
        if (command === "list_gateways") return [{ id: "gw1", name: "GW" }];
        if (command === "get_settings") return { theme, themeFollowSystem: false };
        if (command === "list_projects") return projects.map((p) => ({ ...p }));
        if (command === "list_repos") return repos.map((r) => ({ ...r }));
        return null;
      },
    },
  });

  try {
    const compiled = { exports: {} as Record<string, any> };
    new Function("require", "module", "exports", built.outputFiles[0].text)(
      createRequire(import.meta.url),
      compiled,
      compiled.exports,
    );
    const store = compiled.exports.useAppStore;

    // 首次冷加载
    await Promise.all([
      store.getState().loadAll(),
      store.getState().loadSettings(),
      store.getState().loadProjects(),
      store.getState().loadRecentRepos(),
    ]);

    const snapAgents = store.getState().agents;
    const snapProfiles = store.getState().profiles;
    const snapGateways = store.getState().gateways;
    const snapSettings = store.getState().settings;
    const snapProjects = store.getState().projectPaths;
    const snapRepos = store.getState().recentRepos;

    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });

    // 模拟切回窗口：数据完全未变，全部应零通知、零引用替换
    await Promise.all([
      store.getState().loadAll(),
      store.getState().loadSettings(),
      store.getState().loadProjects(),
      store.getState().loadRecentRepos(),
    ]);
    assert.equal(notifyCount, 0, "数据未变时切窗刷新不应触发任何 store 订阅通知");
    assert.strictEqual(store.getState().agents, snapAgents);
    assert.strictEqual(store.getState().profiles, snapProfiles);
    assert.strictEqual(store.getState().gateways, snapGateways);
    assert.strictEqual(store.getState().settings, snapSettings);
    assert.strictEqual(store.getState().projectPaths, snapProjects);
    assert.strictEqual(store.getState().recentRepos, snapRepos);

    // 相同 projectPaths 再次 setProjectPaths 也应零通知
    store.getState().setProjectPaths(["/tmp/proj-a"]);
    assert.equal(notifyCount, 0);

    // 数据真实变化后必须正常更新
    agentVersion = "1.1.0";
    theme = "dark";
    projects = [{ path: "/tmp/proj-a" }, { path: "/tmp/proj-b" }];
    repos = [{ path: "/tmp/repo-a", name: "repo-a" }, { path: "/tmp/repo-b", name: "repo-b" }];
    await Promise.all([
      store.getState().loadAll(),
      store.getState().loadSettings(),
      store.getState().loadProjects(),
      store.getState().loadRecentRepos(),
    ]);
    assert.ok(notifyCount >= 4, "四项变化后应正常触发更新");
    assert.notStrictEqual(store.getState().agents, snapAgents);
    assert.equal(store.getState().agents[0].version, "1.1.0");
    assert.equal(store.getState().settings.theme, "dark");
    assert.deepEqual(store.getState().projectPaths, ["/tmp/proj-a", "/tmp/proj-b"]);
    assert.equal(store.getState().recentRepos.length, 2);
    unsub();
  } finally {
    if (origMatchMedia) {
      Object.defineProperty(dom.window, "matchMedia", { configurable: true, value: origMatchMedia });
    }
    dom.window.close();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
