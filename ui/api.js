// HTTP 层：所有请求相对 document.baseURI（可能挂在反向代理的路径前缀下），带口令头。

import { emit } from "./store.js";
import { t } from "./i18n.js";

function readSession() {
  const metas = document.querySelectorAll('meta[name="fplab-key"]');
  for (const meta of [...metas].reverse()) {
    const key = meta.getAttribute("content");
    if (key) return { key, instance: meta.dataset.instance };
  }
  return {};
}

const { key: KEY = "", instance: INSTANCE } = readSession();
const BASE = new URL("api/", document.baseURI);

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function urlOf(path, query) {
  const url = new URL(path, BASE);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

// 事件流断线时先用公开的实例标识确认服务是否重启，避免带旧口令重连。
export let sessionExpired = false;
let restartCheck = null;
let waitingForPrimary = false;
let pendingWrites = 0;
let lostWrite = false;

function expire(instance) {
  if (sessionExpired) return;
  sessionExpired = true;
  emit("sessionExpired", { instance, interrupted: pendingWrites > 0 || lostWrite });
}

async function checkRestart(signal) {
  const response = await fetch(urlOf("ping"), { cache: "no-store", signal });
  if (!response.ok) return;
  const info = await response.json().catch(() => null);
  if (signal.aborted || info?.service !== "magpie-fingerprint-lab" || typeof info.instance !== "string" || !info.instance) return;
  // ping 在启动完成前就会响应；两次探测之间也不能带旧口令发送业务请求。
  if (info.role === "starting" || info.role === "secondary") {
    waitingForPrimary = true;
    return;
  }
  if (info.role !== "primary") return;
  waitingForPrimary = false;
  if (info.instance !== INSTANCE) expire(info.instance);
  else lostWrite = false; // 原实例仍在，之前的网络错误不应在下一次无关的重启时提示。
}

// 普通请求可能比事件流先发现失效。不能把反向代理或其他接口的 401 当成重启。
function checkSession(status, data) {
  if (status !== 401 || data?.error !== "unauthorized: send the x-fplab-key header") return false;
  expire();
  return true;
}

export async function request(method, path, options) {
  // 只记是否有未确认的操作，不保存请求内容或重放请求。取题和画廊查询也使用 POST。
  const write = method !== "GET" && path !== "challenges" && path !== "caps/gallery";
  if (write) pendingWrites++;
  try {
    return await send(method, path, options);
  } catch (error) {
    // 请求先断开、随后才发现重启时，写入可能已经生效。只记标志，不重发。
    if (write && error?.status === 0) lostWrite = true;
    throw error;
  } finally {
    if (write) pendingWrites--;
  }
}

async function send(method, path, { body, query, signal } = {}) {
  // 唤醒页面时轮询和用户操作可能同时到达，等正在进行的检查，不额外发 ping。
  if (restartCheck) await restartCheck;
  if (sessionExpired) throw new ApiError(t("conn.expired"), 401);
  if (waitingForPrimary) throw new ApiError(t("conn.retry"), 503);
  const headers = { "x-fplab-key": KEY, accept: "application/json" };
  const init = { method, headers, signal, cache: "no-store" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response, text;
  try {
    response = await fetch(urlOf(path, query), init);
    text = await response.text();
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError("network", 0);
  }
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (checkSession(response.status, data)) throw new ApiError(t("conn.expired"), 401);
  if (!response.ok) throw new ApiError((data && data.error) || `HTTP ${response.status}`, response.status);
  return data;
}

const get = (path, query, signal) => request("GET", path, { query, signal });
const post = (path, body = {}) => request("POST", path, { body });
const patch = (path, body) => request("PATCH", path, { body });
const del = (path) => request("DELETE", path);
const enc = encodeURIComponent;

export const api = {
  bootstrap: () => get("bootstrap"),
  patchSettings: (part) => patch("settings", part),
  getNotify: () => get("notify"),
  saveNotify: (body) => request("PUT", "notify", { body }),
  testNotify: (channel) => post("notify/test", { channel }),
  testProxy: (body) => post("proxy-test", body),
  getAutoOff: () => get("autooff"),
  saveAutoOff: (body) => request("PUT", "autooff", { body }),
  testAutoOff: (adminKey) => post("autooff/test", adminKey ? { adminKey } : {}),
  autoOffEntry: (id, action) => post(`autooff/entries/${enc(id)}/${action}`),
  caps: () => get("caps"),
  capRun: (id) => get(`caps/${enc(id)}`),
  startCaps: (body) => post("caps", body),
  cancelCaps: (id) => post(`caps/${enc(id)}/cancel`),
  deleteCaps: (ids) => post("caps/delete", { ids }),
  capsGallery: (filter) => post("caps/gallery", filter),
  deleteCapsArt: (ids) => post("caps/art-delete", { ids }),
  saveCapsBank: (bank) => request("PUT", "caps/bank", { body: bank }),
  qqOpenid: (body, signal) => request("POST", "notify/qq-openid", { body, signal }),

  syncProviders: () => post("providers/sync"),
  createProvider: (body) => post("providers", body),
  updateProvider: (id, body) => patch(`providers/${enc(id)}`, body),
  deleteProvider: (id) => del(`providers/${enc(id)}`),
  pullModels: (id) => post(`providers/${enc(id)}/models`),
  // order: 供应商 id 的完整顺序；null = 恢复跟随 magpie。
  setProviderOrder: (order) => request("PUT", "providers/order", { body: { order } }),

  challenges: (body) => post("challenges", body),

  startRuns: (body) => post("runs", body),
  listRuns: (query, signal) => get("runs", query, signal),
  getRun: (id) => get(`runs/${enc(id)}`),
  cancelRun: (id) => post(`runs/${enc(id)}/cancel`),
  resumeRun: (id) => post(`runs/${enc(id)}/resume`),
  resample: (id, body) => post(`runs/${enc(id)}/resample`, body),
  verify: (id) => post(`runs/${enc(id)}/verify`),
  deleteRuns: (ids) => post("runs/delete", { ids }),
  // 由本地服务写到导出目录，返回 { path, dir }。
  saveExport: (ids) => post("export/save", { ids }),

  board: () => get("board"),
  checkup: (body) => post("checkup", body),
  trends: (query) => get("trends", query),

  listPresets: () => get("presets"),
  createPreset: (body) => post("presets", body),
  updatePreset: (id, body) => patch(`presets/${enc(id)}`, body),
  deletePreset: (id) => del(`presets/${enc(id)}`),
  restorePresets: () => post("presets/restore"),

  listOverrides: () => get("overrides"),
  createOverride: (body) => post("overrides", body),
  updateOverride: (id, body) => patch(`overrides/${enc(id)}`, body),
  deleteOverride: (id) => del(`overrides/${enc(id)}`),
  setOverrideOrder: (order) => request("PUT", "overrides/order", { body: { order } }),

  listSchedules: () => get("schedules"),
  createSchedule: (body) => post("schedules", body),
  updateSchedule: (id, body) => patch(`schedules/${enc(id)}`, body),
  deleteSchedule: (id) => del(`schedules/${enc(id)}`),
  runSchedule: (id) => post(`schedules/${enc(id)}/run`),

  bank: () => get("bank"),
  updateBank: (force) => post("bank/update", { force: Boolean(force) }),

  syncClients: () => post("clients/sync"),
  updateClient: (id, body) => patch(`clients/${enc(id)}`, body),
  resetClients: () => post("clients/reset"),

  exportRuns: (ids) => get("export", { ids: ids.join(",") }),
};

// 接口没有约定列表类响应的包装名：数组、{ <name>: [...] }、单个对象都认。
export function listOf(data, name) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data[name])) return data[name];
  return null;
}

/**
 * SSE：EventSource 不能带请求头，这里用 fetch + ReadableStream 读，断了按退避重连。
 * onEvent(name, data)；onStatus('open' | 'retry' | 'closed')。返回 stop()。
 */
export function connectEvents(onEvent, onStatus) {
  let stopped = false;
  let controller = null;
  let attempt = 0;
  let opens = 0;
  let timer = 0;
  let watchdog = 0;

  const schedule = () => {
    if (stopped || sessionExpired) return;
    onStatus?.("retry");
    const wait = Math.min(15000, 500 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 300);
    attempt += 1;
    timer = setTimeout(open, wait);
  };

  const arm = () => {
    clearTimeout(watchdog);
    // 服务每 15 秒发一次 ping；40 秒没动静就当连接死了。
    watchdog = setTimeout(() => controller?.abort(), 40000);
  };

  function dispatch(frame) {
    let name = "message";
    const lines = [];
    for (const line of frame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const at = line.indexOf(":");
      const field = at < 0 ? line : line.slice(0, at);
      let value = at < 0 ? "" : line.slice(at + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") name = value;
      else if (field === "data") lines.push(value);
    }
    if (!lines.length && name === "message") return;
    let data = null;
    const raw = lines.join("\n");
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    }
    try {
      onEvent(name, data);
    } catch (error) {
      console.error("[fplab] event handler", error);
    }
  }

  // 重连与重新显示页面共用一次检查。代理不支持 ping 时仍按原方式重连。
  let probe = null;
  const probeRestart = () => {
    if (!INSTANCE || stopped || sessionExpired) return;
    if (probe) return restartCheck;
    const current = new AbortController();
    probe = current;
    const timeout = setTimeout(() => current.abort(), 4000);
    const pending = checkRestart(current.signal).catch(() => {}).finally(() => {
      clearTimeout(timeout);
      if (restartCheck === pending) restartCheck = null;
      probe = null;
    });
    restartCheck = pending;
    return pending;
  };

  async function open() {
    if (stopped || sessionExpired) return;
    controller = new AbortController();
    try {
      if (attempt > 0) await probeRestart();
      if (stopped || sessionExpired) return;
      if (waitingForPrimary) return schedule();
      const response = await fetch(urlOf("events"), {
        headers: { "x-fplab-key": KEY, accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (stopped || sessionExpired) return;
      if (response.status === 401) {
        const error = await response.json();
        if (stopped || sessionExpired || checkSession(401, error)) return;
      }
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      attempt = 0;
      opens += 1;
      onStatus?.("open", { first: opens === 1 });
      arm();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        let cut = buffer.indexOf("\n\n");
        while (cut >= 0) {
          dispatch(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
          cut = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // 落到下面统一重连。
    }
    clearTimeout(watchdog);
    if (!stopped) schedule();
  }

  // 后台标签页的定时器可能被冻结；重新可见时不用等 SSE 看门狗超时。
  const page = document;
  const resume = async () => {
    if (page.hidden) return;
    await probeRestart();
    // 旧连接可能还挂着。中止它，让原来的退避重连继续检查主实例。
    if (!stopped && waitingForPrimary) controller?.abort();
  };
  page.addEventListener("visibilitychange", resume);
  open();
  return () => {
    stopped = true;
    page.removeEventListener("visibilitychange", resume);
    probe?.abort();
    clearTimeout(timer);
    clearTimeout(watchdog);
    controller?.abort();
    onStatus?.("closed");
  };
}
