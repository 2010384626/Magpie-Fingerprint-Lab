import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { on } from "../ui/store.js";

const expired = () => Response.json({ error: "unauthorized: send the x-fplab-key header" }, { status: 401 });

// 同一测试可能模拟多次导航；只在测试结束时还原一次全局对象。
const original = { document: globalThis.document, window: globalThis.window };
afterEach(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  }
});

async function page(key) {
  globalThis.document = Object.assign(new EventTarget(), {
    baseURI: "https://example.invalid/lab/",
    querySelectorAll: () => [{ getAttribute: () => key, dataset: { instance: "original" } }],
  });
  return import(`../ui/api.js?page=${key}`);
}

test("并发鉴权失败只触发一次恢复，不重放写入；新页面能正常加载", async (t) => {
  const notices = [];
  t.after(on("sessionExpired", (notice) => notices.push(notice)));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(init.method);
    return init.headers["x-fplab-key"] === "new" ? Response.json({ ok: true }) : expired();
  });
  const old = await page("old");
  await Promise.all([
    assert.rejects(old.api.startRuns({}), { status: 401 }),
    assert.rejects(old.api.bootstrap(), { status: 401 }),
  ]);
  await assert.rejects(old.api.bootstrap(), { status: 401 });
  assert.deepEqual(notices, [{ instance: undefined, interrupted: true }]);
  assert.deepEqual(calls, ["POST", "GET"]);
  const fresh = await page("new");
  assert.deepEqual(await fresh.api.bootstrap(), { ok: true });
});

test("事件流遇到本地口令失效时通知页面，不再重连", async (t) => {
  t.mock.method(globalThis, "fetch", async () => expired());
  const lab = await page("events");
  const statuses = [];
  let notices = 0;
  t.after(on("sessionExpired", () => notices++));
  t.after(lab.connectEvents(() => {}, (status) => statuses.push(status)));
  await setImmediate();
  assert.equal(notices, 1);
  assert.deepEqual(statuses, []);
});

for (const changed of [true, false]) {
  test(changed ? "重连前发现服务重启，不用旧口令请求事件流" : "同一实例短暂断线只重连，不刷新页面", async (t) => {
    const lab = await page(`reconnect-${changed}`);
    const calls = [];
    const notices = [];
    t.after(on("sessionExpired", ({ instance }) => notices.push(instance)));
    t.mock.method(globalThis, "fetch", async (url) => {
      calls.push(url.pathname);
      if (url.pathname.endsWith("/ping")) {
        return Response.json({ service: "magpie-fingerprint-lab", role: "primary", instance: changed ? "next" : "original" });
      }
      return new Response(""); // 事件流打开后立即断开
    });
    let reconnect;
    t.mock.method(globalThis, "setTimeout", (fn, delay) => {
      if (delay < 1000) reconnect = fn;
    });
    t.after(lab.connectEvents(() => {}));
    await setImmediate();
    await reconnect();
    const events = "/lab/api/events";
    assert.deepEqual(calls, [events, "/lab/api/ping", ...(changed ? [] : [events])]);
    assert.deepEqual(notices, changed ? ["next"] : []);
  });
}

function visibility(hidden) {
  document.hidden = hidden;
  document.dispatchEvent(new Event("visibilitychange"));
}

const ping = (role = "primary", instance = "next") => Response.json({ service: "magpie-fingerprint-lab", role, instance });

test("挂起页面重新显示即检查，重连和普通请求共用一次无口令探测", async (t) => {
  const lab = await page("resume");
  const calls = [];
  const notices = [];
  t.after(on("sessionExpired", ({ instance }) => notices.push(instance)));
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", (url, init) => {
    calls.push([url.pathname, Boolean(init.headers?.["x-fplab-key"])]);
    return url.pathname.endsWith("/ping") ? pending.promise : new Response("");
  });
  let reconnect;
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    if (delay < 1000) reconnect = fn;
  });
  t.after(lab.connectEvents(() => {}));
  await setImmediate();
  visibility(true);
  assert.equal(calls.length, 1);
  visibility(false);
  assert.equal(calls.length, 2);
  const reconnecting = reconnect();
  const read = assert.rejects(lab.api.bootstrap(), { status: 401 });
  const write = assert.rejects(lab.api.startRuns({}), { status: 401 });
  pending.resolve(ping());
  await Promise.all([reconnecting, read, write]);
  assert.deepEqual(calls, [["/lab/api/events", true], ["/lab/api/ping", false]]);
  assert.deepEqual(notices, ["next"]);
});

test("停止监听会取消唤醒检查，迟到的响应不会让页面失效", async (t) => {
  const lab = await page("stopped");
  const pending = Promise.withResolvers();
  const signals = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    if (url.pathname.endsWith("/events")) return new Response("");
    signals.push(init.signal);
    return pending.promise;
  });
  const stop = lab.connectEvents(() => {});
  visibility(false);
  stop();
  visibility(false);
  pending.resolve(ping());
  await setImmediate();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
  assert.equal(lab.sessionExpired, false);
});

for (const role of ["starting", "secondary"]) {
  test(`服务为 ${role} 时继续等待，成为主实例后才恢复`, async (t) => {
    const lab = await page(role);
    const calls = [];
    t.mock.method(globalThis, "fetch", (url) => {
      calls.push(url.pathname);
      if (url.pathname.endsWith("/ping")) return ping(calls.length === 2 ? role : "primary");
      return new Response("");
    });
    const retries = [];
    t.mock.method(globalThis, "setTimeout", (fn, delay) => {
      if (delay < 2000) retries.push(fn);
    });
    t.after(lab.connectEvents(() => {}));
    await setImmediate();
    await retries.shift()();
    assert.equal(lab.sessionExpired, false);
    // 两次探测之间的轮询或点击也不能带旧口令请求尚未就绪的服务。
    await assert.rejects(lab.api.bootstrap(), { status: 503 });
    await assert.rejects(lab.api.startRuns({}), { status: 503 });
    await retries.shift()();
    assert.equal(lab.sessionExpired, true);
    assert.deepEqual(calls, ["/lab/api/events", "/lab/api/ping", "/lab/api/ping"]);
  });
}

test("唤醒时旧事件流仍挂起，发现服务未就绪后主动重试，同实例恢复正常请求", async (t) => {
  const lab = await page("wake-starting");
  const paths = [];
  let retry;
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    if (delay < 1000) retry = fn;
  });
  t.mock.method(globalThis, "fetch", (url, { signal }) => {
    paths.push(url.pathname);
    if (url.pathname.endsWith("/ping")) return paths.length === 2 ? ping("starting") : ping("primary", "original");
    if (url.pathname.endsWith("/events")) {
      return new Response(new ReadableStream({
        start(stream) { signal.addEventListener("abort", () => stream.error(signal.reason)); },
      }));
    }
    return Response.json({ ok: true });
  });
  t.after(lab.connectEvents(() => {}));
  await setImmediate();
  visibility(false);
  await setImmediate();
  await assert.rejects(lab.api.bootstrap(), { status: 503 });
  assert.equal(typeof retry, "function");
  retry();
  await setImmediate();
  assert.deepEqual(await lab.api.bootstrap(), { ok: true });
  assert.deepEqual(paths, ["/lab/api/events", "/lab/api/ping", "/lab/api/ping", "/lab/api/events", "/lab/api/bootstrap"]);
});

for (const path of ["runs", "challenges", "caps/gallery"]) {
  test(`重启前 ${path} 的响应丢失，不重发，只对写操作提示检查结果`, async (t) => {
    const lab = await page(`lost-${path}`);
    const notices = [];
    const calls = [];
    t.after(on("sessionExpired", (notice) => notices.push(notice)));
    t.mock.method(globalThis, "fetch", (url, init) => {
      if (init.method === "POST") {
        calls.push(url.pathname);
        throw new TypeError("offline");
      }
      return url.pathname.endsWith("/ping") ? ping() : new Response("");
    });
    t.after(lab.connectEvents(() => {}));
    await assert.rejects(lab.request("POST", path), { status: 0 });
    visibility(false);
    await setImmediate();
    assert.deepEqual(calls, [`/lab/api/${path}`]);
    assert.deepEqual(notices, [{ instance: "next", interrupted: path === "runs" }]);
  });
}

test("保存响应在读取正文时中断，确认同一服务恢复后不再误报旧操作", async (t) => {
  const lab = await page("lost-body");
  const notices = [];
  let instance = "original";
  t.after(on("sessionExpired", (notice) => notices.push(notice)));
  t.mock.method(globalThis, "fetch", (url, init) => {
    if (init.method === "PATCH") return new Response(new ReadableStream({
      start(stream) { stream.error(new TypeError("disconnected")); },
    }));
    return url.pathname.endsWith("/ping") ? ping("primary", instance) : new Response("");
  });
  t.after(lab.connectEvents(() => {}));
  await assert.rejects(lab.api.patchSettings({}), { status: 0 });
  visibility(false);
  await setImmediate();
  assert.equal(lab.sessionExpired, false);
  instance = "later";
  visibility(false);
  await setImmediate();
  assert.deepEqual(notices, [{ instance: "later", interrupted: false }]);
});

for (const mode of ["timeout", "proxy"]) {
  test(`ping 不可用（${mode}）时仍重连，用本地 401 兜底`, async (t) => {
    const lab = await page(mode + "-ping");
    let events = 0;
    let reconnect, timeout;
    t.mock.method(globalThis, "setTimeout", (fn, delay) => {
      if (delay < 1000) reconnect = fn;
      if (delay === 4000) timeout = fn;
    });
    t.mock.method(globalThis, "fetch", (url, { signal }) => {
      if (url.pathname.endsWith("/events")) return ++events === 1 ? new Response("") : expired();
      if (mode === "proxy") return new Response("not found", { status: 404 });
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    t.after(lab.connectEvents(() => {}));
    await setImmediate();
    const waiting = reconnect();
    if (mode === "timeout") timeout();
    await waiting;
    assert.equal(events, 2);
    assert.equal(lab.sessionExpired, true);
  });
}

test("自动恢复从历史条目取回一次草稿，重复失效不会循环刷新", async () => {
  const history = { state: { host: 1 }, replaceState(value) { this.state = structuredClone(value); } };
  let reloads = 0;
  globalThis.window = { history, location: { reload() { reloads++; } } };
  const old = await import("../ui/recovery.js?before");
  const target = { model: "old" };
  old.trackModel(target, { isConnected: true, pendingValue: () => "draft" });
  const views = { history: old.snapshotModel(target), caps: { tests: new Set(["tool"]) } };
  assert.equal(views.history.model, "draft");
  assert.equal(target.model, "old");
  assert.equal(old.reloadForRestart({ instance: "next", interrupted: true }, () => views), true);
  assert.equal(old.reloading, true);
  const fresh = await import("../ui/recovery.js?after");
  assert.equal(fresh.interrupted, true);
  assert.deepEqual(fresh.restored, views);
  assert.deepEqual(history.state, { host: 1 });
  assert.equal(fresh.reloadForRestart({ instance: "next" }, () => ({})), false);
  assert.equal(fresh.reloadForRestart({}, () => ({})), false);
  assert.equal(reloads, 1);
  assert.equal(fresh.reloadForRestart({ instance: "another" }, () => views), true);
});

test("短时间内不同实例轮换也限制自动刷新，超时丢弃旧草稿", async (t) => {
  const history = { state: null, replaceState(value) { this.state = structuredClone(value); } };
  let now = 1000;
  let reloads = 0;
  t.mock.method(Date, "now", () => now);
  globalThis.window = { history, location: { reload() { reloads++; } } };
  const snapshot = () => ({ history: { model: "draft" } });
  for (let i = 0; i < 3; i++) {
    const recovery = await import(`../ui/recovery.js?cycle=${i}`);
    assert.equal(recovery.reloadForRestart({ instance: `instance-${i}` }, snapshot), true);
    now += 500;
  }
  const last = await import("../ui/recovery.js?cycle=after");
  assert.equal(last.reloadForRestart({ instance: "too-soon" }, snapshot), false);
  assert.equal(reloads, 3);
  now += 61000;
  assert.equal(last.reloadForRestart({ instance: "later" }, snapshot), true);
  now += 61000;
  const stale = await import("../ui/recovery.js?cycle=expired");
  assert.deepEqual(stale.restored, {});
  assert.deepEqual(history.state, {});
});

test("历史条目不可写时不强制刷新", async () => {
  let reloads = 0;
  globalThis.window = { history: { replaceState() { throw new Error("blocked"); } }, location: { reload() { reloads++; } } };
  const recovery = await import("../ui/recovery.js?blocked");
  assert.equal(recovery.reloadForRestart({ instance: "next" }, () => ({})), false);
  assert.equal(reloads, 0);
});

test("导航被拒绝时移除临时草稿，保留宿主状态", async () => {
  const history = { state: { host: 1 }, replaceState(value) { this.state = structuredClone(value); } };
  globalThis.window = { history, location: { reload() { throw new Error("blocked"); } } };
  const recovery = await import("../ui/recovery.js?navigation-blocked");
  assert.equal(recovery.reloadForRestart({ instance: "next" }, () => ({ board: { q: "draft" } })), false);
  assert.equal(recovery.reloading, false);
  assert.deepEqual(history.state, { host: 1 });
});

test("恢复只取目标标识、模型和检测配置，不复制凭据和表单", async () => {
  const recovery = await import("../ui/recovery.js?selection");
  const target = { providerId: "p", keyId: "id", model: "old", key: "excluded" };
  recovery.trackModel(target, { isConnected: true, pendingValue: () => "draft" });
  const group = { kind: "group", groupId: "g", refs: ["member"] };
  const snapshot = recovery.snapshotTargets({
    targets: [target, { ...group, headers: { private: true } }], presetId: "preset", folded: true,
    config: { rounds: 2, stream: false, proxyUrl: "excluded" }, promptEdits: new Map(),
  });
  assert.deepEqual(snapshot, {
    targets: [{ providerId: "p", keyId: "id", model: "draft" }, group], presetId: "preset", folded: true,
    config: { rounds: 2, stream: false },
  });
});

test("对话框关闭后再判断输入，未保存的密钥和数值不进入快照", async () => {
  const recovery = await import("../ui/recovery.js?editing");
  const dialog = new EventTarget();
  const secret = { value: "" };
  const number = Object.assign(new EventTarget(), { matches: () => true });
  recovery.trackEdits(number);
  globalThis.document = {
    querySelector: () => dialog,
    querySelectorAll: () => [secret],
    activeElement: number,
  };
  const manual = [];
  let snapshots = 0;
  const recover = () => recovery.recoverSession({}, () => { snapshots++; }, (reason) => manual.push(reason));
  recover();
  assert.deepEqual(manual, []);
  document.querySelector = () => null;
  secret.value = "unsaved";
  dialog.dispatchEvent(new Event("close"));
  assert.deepEqual(manual, [{ unsaved: true }]);
  secret.value = "";
  number.dispatchEvent(new Event("input"));
  recover();
  assert.deepEqual(manual, [{ unsaved: true }, { unsaved: true }]);
  assert.equal(snapshots, 0);
});

test("仅聚焦、已提交或可恢复的模型输入不打断自动恢复", async () => {
  const recovery = await import("../ui/recovery.js?focus");
  let reloads = 0;
  globalThis.window = { history: { replaceState() {} }, location: { reload() { reloads++; } } };
  const field = Object.assign(new EventTarget(), { value: "120", matches: () => true });
  recovery.trackEdits(field);
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], activeElement: field };
  const recover = () => recovery.recoverSession({}, () => ({}), () => assert.fail("unexpected manual reload"));
  recover();
  field.dispatchEvent(new Event("input"));
  field.dispatchEvent(new Event("change"));
  recover();
  field.matches = () => false; // 模型名由 combobox 的快照恢复。
  field.dispatchEvent(new Event("input"));
  recover();
  assert.equal(reloads, 3);
});

test("密钥框切到明文后又清空，不再提示复制", async () => {
  const recovery = await import("../ui/recovery.js?cleared");
  const field = Object.assign(new EventTarget(), { value: "", matches: () => true });
  recovery.trackEdits(field);
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [field], activeElement: field };
  let reloads = 0;
  globalThis.window = { history: { replaceState() {} }, location: { reload() { reloads++; } } };
  field.dispatchEvent(new Event("input"));
  recovery.recoverSession({}, () => ({}), () => assert.fail("empty password input"));
  assert.equal(reloads, 1);
});

test("历史记录不可写、导航失败或防循环时只提供重载，不提示复制", async () => {
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  const manual = [];
  for (const mode of ["history", "navigation", "loop"]) {
    const history = {
      state: mode === "loop" ? { fplabRecovery: { at: Date.now(), count: 1, instance: "next" } } : null,
      replaceState(value) {
        if (mode === "history") throw new Error("blocked");
        this.state = value;
      },
    };
    let attempts = 0;
    globalThis.window = { history, location: { reload() { attempts++; throw new Error("blocked"); } } };
    const recovery = await import(`../ui/recovery.js?manual=${mode}`);
    recovery.recoverSession({ instance: "next" }, () => ({}), (reason) => manual.push(reason));
    assert.equal(attempts, mode === "navigation" ? 1 : 0);
    assert.equal(recovery.reloading, false);
  }
  assert.deepEqual(manual, [{ unsaved: false }, { unsaved: false }, { unsaved: false }]);
});

test("后台唤醒发现新实例时无需点击，自动导航一次并恢复筛选草稿", async (t) => {
  const lab = await page("automatic");
  const history = { state: null, replaceState(value) { this.state = structuredClone(value); } };
  let reloads = 0;
  globalThis.window = { history, location: { reload() { reloads++; } } };
  document.querySelector = () => null;
  document.querySelectorAll = () => [];
  const recovery = await import("../ui/recovery.js?automatic");
  const views = { history: { model: "draft" }, board: { q: "filter" } };
  const calls = [];
  t.mock.method(globalThis, "fetch", (url) => {
    calls.push(url.pathname);
    return url.pathname.endsWith("/ping") ? ping() : new Response("");
  });
  const stop = lab.connectEvents(() => {});
  t.after(on("sessionExpired", (notice) => {
    stop();
    recovery.recoverSession(notice, () => views, () => assert.fail("unexpected manual reload"));
  }));
  visibility(false);
  await setImmediate();
  visibility(false);
  assert.equal(reloads, 1);
  assert.deepEqual(calls, ["/lab/api/events", "/lab/api/ping"]);
  // 按新文档的加载顺序，验证视图确实采用了恢复状态，而不只是写入了历史条目。
  const records = await import("../ui/views/history.js");
  const board = await import("../ui/views/board.js");
  const next = await import("../ui/recovery.js");
  assert.equal(next.interrupted, false);
  assert.deepEqual(next.restored, views);
  assert.equal(records.snapshot().model, "draft");
  assert.equal("selected" in records.snapshot(), false);
  assert.equal(board.snapshot().q, "filter");
  assert.deepEqual(history.state, {});
});

test("其他 401 保留原错误，事件流仍按原策略重试", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "proxy" }, { status: 401 }));
  const lab = await page("proxy");
  await assert.rejects(lab.api.bootstrap(), { message: "proxy", status: 401 });
  const statuses = [];
  t.after(lab.connectEvents(() => {}, (status) => statuses.push(status)));
  await setImmediate();
  assert.equal(lab.sessionExpired, false);
  assert.deepEqual(statuses, ["retry"]);
});

test("短暂断网不会使页面口令失效", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
  const lab = await page("offline");
  await assert.rejects(lab.api.bootstrap(), { status: 0 });
  const statuses = [];
  t.after(lab.connectEvents(() => {}, (status) => statuses.push(status)));
  await setImmediate();
  assert.equal(lab.sessionExpired, false);
  assert.deepEqual(statuses, ["retry"]);
});
