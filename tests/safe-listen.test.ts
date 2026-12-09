import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

async function loadSafeListenWithFakeTauri() {
  const res = await build({
    stdin: {
      contents: `export { safeListen } from "./src/safe-listen";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    plugins: [
      {
        name: "fake-tauri-event",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\/event$/ }, () => ({
            path: "fake-tauri-event",
            namespace: "fake",
          }));
          b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
            contents: `
              export function listen(event, cb, opts) {
                return globalThis.__fakeListen(event, cb, opts);
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  const code = res.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return (await import(url)) as typeof import("../src/safe-listen.ts");
}

test("safeListen：在 listen() 尚未返回就触发卸载时，返回后立即反注册且不触发回调", async () => {
  const { safeListen } = await loadSafeListenWithFakeTauri();
  let resolveListen!: (fn: () => void) => void;
  let unsubscribed = 0;
  let delivered = 0;
  let capturedCb: ((ev: { payload: string }) => void) | null = null;
  (globalThis as Record<string, unknown>).__fakeListen = (
    _event: string,
    cb: (ev: { payload: string }) => void,
  ) => {
    capturedCb = cb;
    return new Promise<() => void>((resolve) => {
      resolveListen = resolve;
    });
  };

  const stop = safeListen<string>("demo", () => {
    delivered += 1;
  });
  // 组件在 listen Promise 落定前就卸载
  stop();
  capturedCb?.({ payload: "late" });
  assert.equal(delivered, 0, "卸载后即便收到事件也不应触发回调");

  // 2ms 后 Tauri 返回取消函数：必须立刻调用，绝不泄露
  resolveListen(() => {
    unsubscribed += 1;
  });
  await Promise.resolve();
  assert.equal(unsubscribed, 1, "晚到的取消函数必须立即执行一次");
});

test("safeListen：正常挂载后卸载只反注册一次且幂等，错误只在未卸载时上报", async () => {
  const { safeListen } = await loadSafeListenWithFakeTauri();
  let unsubscribed = 0;
  const payloads: string[] = [];
  let capturedCb: ((ev: { payload: string }) => void) | null = null;
  (globalThis as Record<string, unknown>).__fakeListen = (
    _event: string,
    cb: (ev: { payload: string }) => void,
  ) => {
    capturedCb = cb;
    return Promise.resolve(() => {
      unsubscribed += 1;
    });
  };

  const stop = safeListen<string>("demo", (ev) => {
    payloads.push(ev.payload);
  });
  await Promise.resolve();
  capturedCb?.({ payload: "ok" });
  assert.deepEqual(payloads, ["ok"]);

  stop();
  stop();
  assert.equal(unsubscribed, 1, "重复清理应幂等只反注册一次");
  capturedCb?.({ payload: "after" });
  assert.deepEqual(payloads, ["ok"]);

  // 卸载后再 reject 不应弹报错
  let errCount = 0;
  (globalThis as Record<string, unknown>).__fakeListen = () => Promise.reject(new Error("boom"));
  const stop2 = safeListen("demo", () => {}, { onError: () => { errCount += 1; } });
  stop2();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(errCount, 0);
});
