import assert from "node:assert/strict";
import test from "node:test";
import { OneShotPrefetch, VersionedCache } from "../src/conversation-prefetch.ts";

test("接回身份预取：点开时拿走预取的那份，拿过一次就不再给", async () => {
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  const cache = new OneShotPrefetch<number>(10_000, () => 0);
  cache.prefetch("a", load);
  cache.prefetch("a", load); // 还新鲜：不重复取
  assert.equal(calls, 1);
  assert.equal(await cache.take("a", load), 1);
  // 用过就扔：Run 发第一句后才登记，不能拿旧的「没有 Run」再开一次
  assert.equal(await cache.take("a", load), 2);
});

test("接回身份预取：过期的不用，现取", async () => {
  let now = 0;
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  const cache = new OneShotPrefetch<number>(10_000, () => now);
  cache.prefetch("a", load);
  now = 10_000;
  assert.equal(await cache.take("a", load), 2);
});

test("记录页缓存：版本没变就复用，变了重取", async () => {
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  const cache = new VersionedCache<number>(4);
  assert.equal(await cache.get("f", "v1", load), 1);
  assert.equal(await cache.get("f", "v1", load), 1);
  assert.equal(await cache.get("f", "v2", load), 2);
});

test("记录页缓存：取失败的不留，下次重取", async () => {
  let fail = true;
  const load = () => (fail ? Promise.reject(new Error("x")) : Promise.resolve(7));
  const cache = new VersionedCache<number>(4);
  await assert.rejects(cache.get("f", "v", load));
  await Promise.resolve();
  fail = false;
  assert.equal(await cache.get("f", "v", load), 7);
});

test("记录页缓存：超过上限扔最久没用过的", async () => {
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  const cache = new VersionedCache<number>(2);
  await cache.get("a", "v", load); // 1
  await cache.get("b", "v", load); // 2
  await cache.get("a", "v", load); // 复用，a 变成最近用过
  await cache.get("c", "v", load); // 3，扔掉 b
  assert.equal(await cache.get("a", "v", load), 1);
  assert.equal(await cache.get("b", "v", load), 4);
});

test("记录页缓存：取回来之后能当场拿到（版本不对、还在取、取失败都拿不到）", async () => {
  let release: (v: number) => void = () => {};
  const cache = new VersionedCache<number>(4);
  const p = cache.get("f", "v1", () => new Promise<number>((r) => (release = r)));
  assert.equal(cache.peek("f", "v1"), undefined, "还在取");
  release(5);
  await p;
  assert.equal(cache.peek("f", "v1"), 5);
  assert.equal(cache.peek("f", "v2"), undefined);
  await assert.rejects(cache.get("g", "v", () => Promise.reject(new Error("x"))));
  await Promise.resolve();
  assert.equal(cache.peek("g", "v"), undefined);
});

test("接回身份预取（keepAfterTake）：TTL 内可同步 peek 并复用，drop 后立即失效重取", async () => {
  let now = 0;
  let calls = 0;
  const load = () => Promise.resolve(++calls);
  const cache = new OneShotPrefetch<number>(30_000, () => now, true);
  cache.prefetch("s1", load);
  assert.equal(cache.peek("s1"), undefined, "未 resolve 前 peek 为 undefined");
  assert.equal(await cache.take("s1", load), 1);
  assert.equal(cache.peek("s1"), 1, "已 resolve 且在 TTL 内可同步命中");
  assert.equal(await cache.take("s1", load), 1, "TTL 内重复点开直接复用");
  cache.drop("s1");
  assert.equal(cache.peek("s1"), undefined, "发送/启动失效后立即清掉");
  assert.equal(await cache.take("s1", load), 2);
  now = 30_000;
  assert.equal(cache.peek("s1"), undefined, "过期后自动失效");
});
