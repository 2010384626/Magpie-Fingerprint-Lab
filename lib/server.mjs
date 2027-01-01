// 本地 HTTP 服务：托管 ui/ 和 /api/*（JSON + SSE）。跑在 magpie 的 Bun 宿主里，也能用 node serve.mjs 独立跑。
//
// 安全边界：
//   · 只监听 127.0.0.1；Host 必须是实际监听端口上的 127.0.0.1 / localhost（挡 DNS 重新绑定）。
//   · /api/*（除 /api/ping）要带每次启动随机生成的口令 x-fplab-key；口令只写进交给“导航请求”的 index.html。
//   · Origin 只接受：无、字面量 null（magpie 的沙盒框架）、自身来源。
//   · 供应商密钥永不出现在响应、事件、日志、记录、导出里（见 providers.mjs / runs.mjs）。

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { BUILTIN_PRESET_IDS, builtinPresets, normalizeConfig, sanitizePatch, insertOverride } from "./presets.mjs";
import {
  HttpError,
  PROVIDER_OFF_NOTE,
  createManualProvider,
  cleanProviderOrder,
  deleteManualProvider,
  fetchUpstreamModels,
  gatewayAddr,
  isHiddenProvider,
  mergeModelIds,
  orderProviders,
  patchManualProvider,
  syncProviders,
} from "./providers.mjs";
import { createRunner } from "./runs.mjs";
import { createScheduler, normalizeSchedule } from "./scheduler.mjs";
import { createNotifier, publicNotify, saveNotify } from "./notify.mjs";
import { createAutoOff, publicAutoOff, saveAutoOff } from "./autooff.mjs";
import { board, filterRows, memberMatcher, trends } from "./stats.mjs";
import { defaultExportDir, ensureWritableDir, exportBaseName, normalizeExportDir, writeExport } from "./exportfile.mjs";
import { fetchSample, proxyChoice, sampleProxy } from "./engine/sample-transport.mjs";
import { createCaps } from "./caps/index.mjs";
import { createLock, newId, openStore, sanitizeSettings, validRunId } from "./store.mjs";

export const SERVICE = "magpie-fingerprint-lab";
export const DEFAULT_PORT = 3497;
const PROXY_PROBE_URL = "https://www.gstatic.com/generate_204";
export const KEY_HEADER = "x-fplab-key";

const MAX_BODY = 1024 * 1024;
const PROVIDER_SYNC_MS = 10 * 60 * 1000;
const PING_MS = 15 * 1000;
const BANK_RETRY_MS = 5 * 60 * 1000; // 服务端再限一次：参考库检查失败后，最多每 5 分钟重试一次
const AUTO_TICK_MS = 30 * 1000;
const SSE_BACKLOG = 8 * 1024 * 1024;

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = resolve(here, "..", "ui");
const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const JSON_TYPE = "application/json; charset=utf-8";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fail = (status, message) => new HttpError(status, message);
const messageOf = (error) => String(error?.message || error || "unknown error");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// magpie 的配置目录：调用方给的 → $XDG_CONFIG_HOME/magpie → ~/.config/magpie。
export function defaultConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && isAbsolute(xdg)) return join(xdg, "magpie");
  return join(os.homedir(), ".config", "magpie");
}

const PLACEHOLDER = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fingerprint Lab</title>
<style>body{font:14px/1.6 system-ui,sans-serif;margin:48px;color:#202220;background:#fafaf8}code{font-family:ui-monospace,monospace}</style>
</head>
<body>
<h1>Fingerprint Lab</h1>
<p>The local service is running, but the interface files (<code>ui/index.html</code>) are not installed.</p>
<p>本地服务已启动，但界面文件（<code>ui/index.html</code>）不存在。</p>
</body>
</html>
`;

// 引擎载入失败时的替身：服务照常起来，界面能看到原因，检测类接口回 503。
function brokenEngine(reason) {
  const text = `the detection engine is unavailable: ${reason}`;
  const broken = () => {
    throw fail(503, text);
  };
  const brokenAsync = async () => broken();
  return {
    engine: {
      LANGS: [],
      defaultClients: () => [],
      readMagpieClientShapes: () => ({}),
      generateChallenges: broken,
      sampleOnce: brokenAsync,
      judge: broken,
      checkSdkUpdate: async () => ({ current: null, latest: null, updated: false, error: text }),
    },
    sdk: null,
    sdkVersion: null,
    bank: {
      info: () => ({ loaded: false, builtAt: null, sha256: null, models: [], checkedAt: null, updatedAt: null, source: null, sdkVersion: null, error: text }),
      check: async () => ({ changed: false, builtAt: null, previousBuiltAt: null, error: text }),
      analyze: brokenAsync,
      detector: brokenAsync,
    },
  };
}

// 导出时再过一遍：去掉地址里的主机、任何像密钥的串。
const KEY_LIKE = [
  /\b(?:sk|pk|rk|gsk|xai|ghp|gho|key|tok|api)[-_][A-Za-z0-9_-]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
];
function scrubText(text) {
  let out = text.replace(/\bhttps?:\/\/[^/\s"'<>]+/gi, "<host>");
  for (const pattern of KEY_LIKE) out = out.replace(pattern, "<redacted>");
  return out;
}
function scrubDeep(value) {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, scrubDeep(inner)]));
  return value;
}
export function exportRun(run) {
  const copy = JSON.parse(JSON.stringify(run));
  if (copy.target) {
    delete copy.target.keyId;
    delete copy.target.keyHint;
  }
  for (const round of copy.rounds || []) {
    for (const sample of round.samples || []) {
      if (!sample?.request || typeof sample.request.url !== "string") continue;
      try {
        sample.request.url = new URL(sample.request.url).pathname;
      } catch {
        sample.request.url = "";
      }
    }
  }
  return scrubDeep(copy);
}

function readBody(req) {
  return new Promise((done, reject) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) {
      reject(fail(413, "request body is larger than 1 MB"));
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        over = true;
        chunks.length = 0;
        reject(fail(413, "request body is larger than 1 MB"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) done(Buffer.concat(chunks));
    });
    req.on("error", (error) => reject(fail(400, `reading the request failed: ${messageOf(error)}`)));
    req.on("aborted", () => reject(fail(400, "the request was aborted")));
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw fail(400, "the request body is not valid JSON");
  }
}

export async function startService({
  port,
  configDir: givenConfigDir,
  dataDir: givenDataDir,
  standalone = false,
  log: givenLog,
  engine: givenEngine,
  fetch: givenFetch,
  now = Date.now,
  random = Math.random,
  tickMs,
  startDelayMs = 3000, // 监听之后过多久才开始定时检测和自动任务；测试传 0
  recheckMs = 5000, // 从实例多久看一次主实例还在不在
  reclaimMs = 1000, // 在临时端口待命时多久试一次想要的端口
  watchMs = 5000, // 主实例多久看一次 magpie 的 providers.json 变了没有
} = {}) {
  const log = (level, message) => {
    try {
      givenLog?.(level, String(message));
    } catch {
      // 日志写不进去不影响服务。
    }
  };
  const fetchImpl = givenFetch || ((...args) => fetch(...args));
  const configDir = givenConfigDir ? resolve(String(givenConfigDir)) : defaultConfigDir();
  const dataDir = givenDataDir ? resolve(String(givenDataDir)) : join(configDir, "fingerprint-lab");

  // ---- 事件（SSE）----
  const listeners = new Set();
  const emit = (name, data) => {
    if (!listeners.size) return;
    let frame;
    try {
      frame = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    } catch (error) {
      log("error", `event ${name} could not be serialised: ${messageOf(error)}`);
      return;
    }
    for (const listener of [...listeners]) listener(frame);
  };

  // ---- HTTP 基础 ----
  const KEY = randomBytes(24).toString("base64url");
  let actualPort = 0;
  let ORIGINS = new Set();
  let HOSTS = new Set();
  // 端口只增不减：从临时端口接管到想要的端口后，两边进来的请求都认。
  const own = (bound) => {
    actualPort = bound;
    for (const host of [`127.0.0.1:${bound}`, `localhost:${bound}`]) {
      HOSTS.add(host);
      ORIGINS.add(`http://${host}`);
    }
  };

  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase());
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    return origin === undefined || origin === "null" || ORIGINS.has(origin);
  };
  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    const headers = { vary: "Origin" };
    if (origin === "null") headers["access-control-allow-origin"] = "null";
    else if (origin && ORIGINS.has(origin)) headers["access-control-allow-origin"] = origin;
    return headers;
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers[KEY_HEADER] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const send = (req, res, status, body, { type = JSON_TYPE, cors = true, headers = {} } = {}) => {
    if (res.headersSent || res.writableEnded) return;
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(cors ? corsHeaders(req) : {}),
      ...headers,
    });
    res.end(req.method === "HEAD" ? undefined : data);
  };

  // ---- 静态文件 ----
  async function serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, { error: "method not allowed" }, { cors: false });
    let rel;
    try {
      rel = decodeURIComponent(pathname).replace(/^\/+/, "");
    } catch {
      return send(req, res, 400, { error: "bad path" }, { cors: false });
    }
    // 大小写不敏感的文件系统上 INDEX.HTML 也是同一个文件：一律按首页处理（要过导航检查、带 CSP）。
    if (!rel || rel.toLowerCase() === "index.html") rel = "index.html";
    const parts = rel.split(/[\\/]+/);
    if (rel.includes("\0") || parts.some((part) => part === ".." || part.startsWith("."))) {
      return send(req, res, 403, { error: "forbidden" }, { cors: false });
    }
    const file = resolve(UI_ROOT, rel);
    if (file !== UI_ROOT && !file.startsWith(UI_ROOT + sep)) return send(req, res, 403, { error: "forbidden" }, { cors: false });

    if (rel === "index.html") {
      // 注入了口令的 HTML 只交给导航；别的页面用 fetch 读不到它，也就拿不到口令。
      const mode = String(req.headers["sec-fetch-mode"] || "");
      if (mode && mode !== "navigate") return send(req, res, 403, { error: "this page is only served to navigation requests" }, { cors: false });
      const source = await readFile(file, "utf8").catch(() => PLACEHOLDER);
      const meta = `<meta name="fplab-key" content="${KEY}" data-instance="${INSTANCE}">`;
      const html = /<head[^>]*>/i.test(source) ? source.replace(/<head[^>]*>/i, (head) => `${head}\n${meta}`) : `${meta}\n${source}`;
      // 沙盒框架里是 opaque origin，WebKit 上 'self' 不匹配：
      //   · 桌面端直连本地回环地址时，靠 ${origin} 让 WebKit 放行；
      //   · WebUI 经 magpie 反向代理时，magpie 会把各指令里的 'self' 展开成代理根地址，让各浏览器（含 WebKit）都放行。
      const origin = `http://${String(req.headers.host).toLowerCase()}`;
      const csp = [
        "default-src 'none'",
        `script-src 'self' ${origin}`,
        `style-src 'self' ${origin} 'unsafe-inline'`,
        `img-src 'self' ${origin} data:`,
        `font-src 'self' ${origin}`,
        `connect-src 'self' ${origin}`,
        // 能力实测的画作在同源的 /art/ 页面里预览（那个页面自己是沙盒，见 serveArt）。
        `frame-src 'self' ${origin}`,
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; ");
      return send(req, res, 200, html, { type: MIME[".html"], cors: false, headers: { "content-security-policy": csp, "referrer-policy": "no-referrer" } });
    }

    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) return send(req, res, 404, "not found", { type: MIME[".txt"], cors: false });
    const data = await readFile(file);
    // 模块脚本一律按 CORS 取；沙盒框架的 Origin 是 null，所以静态文件也要回显 CORS 头。
    return send(req, res, 200, data, { type: MIME[extname(file).toLowerCase()] || "application/octet-stream" });
  }

  // ---- SSE ----
  const streams = new Set();
  function openEvents(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-content-type-options": "nosniff",
      "x-accel-buffering": "no",
      connection: "keep-alive",
      ...corsHeaders(req),
    });
    let timer = null;
    let open = true;
    const cleanup = () => {
      if (!open) return;
      open = false;
      if (timer) clearInterval(timer);
      listeners.delete(write);
      streams.delete(stream);
    };
    const write = (frame) => {
      if (!open) return;
      try {
        // 读得太慢的连接直接断开，让界面重连，不在内存里攒。
        if (res.writableLength > SSE_BACKLOG) {
          cleanup();
          res.destroy();
          return;
        }
        res.write(frame);
      } catch {
        cleanup();
      }
    };
    const stream = {
      end() {
        cleanup();
        try {
          res.end();
        } catch {
          // 连接已经没了。
        }
      },
    };
    const ping = () => write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
    listeners.add(write);
    streams.add(stream);
    timer = setInterval(ping, PING_MS);
    timer.unref?.();
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    ping();
  }

  // ---- 完整的服务（主实例才有）：存储、引擎、检测、定时、自动任务、接口 ----
  // 只在拿到 service.lock 之后调用：状态是这一刻从磁盘现读的。之后每次写盘前，存储都会确认锁仍归本实例。
  async function createCore() {
    const store = openStore({ dataDir, log, now, guard: () => lock.owns(), onLost: () => setTimeout(demote, 0) });
    const state = store.state;

    // ---- 引擎 ----
    let ctx;
    // SDK + 参考库。SDK 更新后再调一次，换成新版本。
    const loadEngine = async (engine) => {
      const loaded = await engine.loadSdk({ dataDir });
      // ttlMs：启动时的那次检查按“距上次检查满 bankCheckHours 才联网”算，频繁重启不会反复去问。
      const ttlMs = Math.max(1, Number(state.settings.bankCheckHours) || 6) * 3600 * 1000;
      const bank = await engine.openBank({ dataDir, sdk: loaded.sdk, sdkVersion: loaded.version, ttlMs, now, ...(givenFetch ? { fetch: givenFetch } : {}) });
      return { engine, sdk: loaded.sdk, sdkVersion: loaded.version ?? null, sdkSource: loaded.source ?? null, bank };
    };
    try {
      ctx = await loadEngine(givenEngine || (await import("./engine/index.mjs")));
    } catch (error) {
      log("error", `loading the detection engine failed: ${messageOf(error)}`);
      ctx = brokenEngine(messageOf(error));
    }
    const getEngine = () => ctx;

    const freshClients = () => {
      try {
        const clients = ctx.engine.defaultClients();
        return Array.isArray(clients) ? clients : [];
      } catch {
        return [];
      }
    };
    // 内置客户端预设的说明文字（note）一律以引擎当前的默认值为准，不用存下来的那份：
    // 引擎去掉了说明，旧 state.json 里的说明也跟着消失；同步请求头、恢复默认、手动修改都不会把它带回来。
    // 推理强度的档位（efforts）同理：它描述的是那个客户端本身，跟着引擎走。
    // 引擎新增的内置预设（如 Antigravity）补进旧列表，放在同类内置预设后面。
    const syncBuiltinNotes = () => {
      const fresh = freshClients();
      const defaults = new Map(fresh.map((client) => [client.id, client]));
      let touched = false;
      for (const client of state.clients) {
        const base = defaults.get(client.id);
        if (!base) continue;
        const note = typeof base.note === "string" && base.note ? base.note : undefined;
        if (client.note !== note) {
          if (note === undefined) delete client.note;
          else client.note = note;
          touched = true;
        }
        if (Array.isArray(base.efforts) && JSON.stringify(client.efforts) !== JSON.stringify(base.efforts)) {
          client.efforts = base.efforts;
          touched = true;
        }
        // Codex 预设旧版用 session_id（下划线），改成 codex 现在发的 session-id，并补上 thread-id。只迁移一次：
        // 迁移后不再有 session_id，用户之后删掉 thread-id 也不会被加回来。
        if (client.id === "codex" && client.headers && typeof client.headers === "object") {
          const oldKey = Object.keys(client.headers).find((name) => name.toLowerCase() === "session_id");
          if (oldKey !== undefined) {
            const value = client.headers[oldKey];
            const headers = {};
            for (const [name, v] of Object.entries(client.headers)) {
              if (name === oldKey) headers["session-id"] = value;
              else headers[name] = v;
            }
            if (!Object.keys(headers).some((name) => name.toLowerCase() === "thread-id")) headers["thread-id"] = value;
            client.headers = headers;
            touched = true;
          }
        }
        // 标准预设本来就是“所有协议”，新协议（gemini）要跟着补上。
        if (client.id === "standard" && Array.isArray(client.applies) && Array.isArray(base.applies)) {
          const missing = base.applies.filter((api) => !client.applies.includes(api));
          if (missing.length) {
            client.applies = [...client.applies, ...missing];
            touched = true;
          }
        }
      }
      const have = new Set(state.clients.map((client) => client.id));
      for (const base of fresh) {
        if (have.has(base.id)) continue;
        const lastBuiltin = state.clients.reduce((at, client, index) => (client.builtin ? index : at), -1);
        state.clients.splice(lastBuiltin + 1, 0, base);
        touched = true;
      }
      return touched;
    };
    if (!state.clients.length) {
      state.clients = freshClients();
      if (state.clients.length) store.save();
    } else if (syncBuiltinNotes()) store.save();

    const runner = createRunner({ store, getEngine, emit, log, now, configDir });
    // 能力实测：自己排队，不占检测的并发。
    const caps = createCaps({ store, runner, getEngine, emit, log, now, configDir });
    const scheduler = createScheduler({ store, runs: runner, caps, emit, log, now, random, tickMs });
    // 通知：一批检测结束后按设置发出去。fetch 用注入的（测试时可替换）。
    const notifier = createNotifier({ store, runs: runner, caps, emit, hasListeners: () => listeners.size > 0, log, fetchImpl, now });
    // 自动禁用：置信度不足时经 magpie 管理接口停用对应渠道，复测恢复后再启用。
    const autoOff = createAutoOff({ store, runs: runner, notifier, emit, log, now, configDir });

    // ---- 后台任务 ----
    let stopped = false;
    const magpie = { gateway: gatewayAddr(configDir), reachable: false };
    // -Infinity = 还没做过：启动后的第一拍立即做。
    const auto = { lastSync: -Infinity, lastBank: -Infinity, lastRetry: -Infinity };
    let syncing = null;
    let banking = null;

    const background = (label, work) => {
      try {
        Promise.resolve(work()).catch((error) => log("error", `${label} failed: ${messageOf(error)}`));
      } catch (error) {
        log("error", `${label} failed: ${messageOf(error)}`);
      }
    };

    // 发给界面的供应商列表：一律已排好序（跟随 magpie，或用户自定的 providerOrder）。
    const sortedProviders = () => orderProviders(state.providers, state.providerOrder);
    const providersPayload = () => ({ providers: sortedProviders(), magpie: { ...magpie }, providerOrder: state.providerOrder, groups: state.groups, hiddenProviders: state.hiddenProviders });
    const orderSignature = () => sortedProviders().map((provider) => provider.id).join("\u0000");

    function doSync() {
      if (syncing) return syncing;
      syncing = (async () => {
        const orderBefore = orderSignature();
        const groupsBefore = JSON.stringify(state.groups);
        const result = await syncProviders({ configDir, state, fetch: fetchImpl, now: now() });
        auto.lastSync = now();
        const reachChanged = magpie.reachable !== result.reachable || magpie.gateway !== result.gateway;
        magpie.gateway = result.gateway;
        magpie.reachable = result.reachable;
        store.save();
        // 只是顺序变了（用户在 magpie 里拖动了供应商）也要通知界面。
        if (result.changed || reachChanged || orderSignature() !== orderBefore || JSON.stringify(state.groups) !== groupsBefore) emit("providers", providersPayload());
        return result;
      })().finally(() => {
        syncing = null;
      });
      return syncing;
    }

    async function reloadSdk() {
      ctx = await loadEngine(ctx.engine);
    }

    const bankInfo = async () => {
      try {
        return (await ctx.bank.info()) || {};
      } catch (error) {
        return { loaded: false, models: [], error: messageOf(error) };
      }
    };

    // 检查参考库（withSdk 时先看 SDK 有没有新版）。同一时刻只跑一个。
    // announce：不管有没有变化都发 bank 事件（失败后的重试：界面要知道错误还在不在）。
    function doBankUpdate({ force = false, withSdk = true, announce = false } = {}) {
      if (banking) return banking;
      banking = (async () => {
        const sdk = { current: ctx.sdkVersion, latest: null, updated: false };
        if (withSdk) {
          try {
            const result = await ctx.engine.checkSdkUpdate({ dataDir, ...(givenFetch ? { fetch: givenFetch } : {}) });
            sdk.latest = result?.latest ?? null;
            sdk.updated = Boolean(result?.updated);
            if (result?.error) sdk.error = String(result.error);
            if (sdk.updated) await reloadSdk();
            sdk.current = ctx.sdkVersion ?? result?.current ?? null;
          } catch (error) {
            sdk.error = messageOf(error);
          }
        }
        let changed = false;
        let error = "";
        try {
          const result = await ctx.bank.check({ force: Boolean(force) });
          changed = Boolean(result?.changed);
          if (result?.error) error = String(result.error);
        } catch (caught) {
          error = messageOf(caught);
        }
        auto.lastBank = now();
        const info = await bankInfo();
        const bank = error && !info.error ? { ...info, error } : info;
        if (changed || sdk.updated || announce) emit("bank", { bank, sdk });
        return { bank, sdk, changed };
      })().finally(() => {
        banking = null;
      });
      return banking;
    }

    function autoTick() {
      if (stopped) return;
      const at = now();
      const settings = state.settings;
      if (settings.autoSyncProviders && at - auto.lastSync >= PROVIDER_SYNC_MS) {
        auto.lastSync = at;
        background("provider sync", doSync);
      }
      const every = Math.max(1, Number(settings.bankCheckHours) || 6) * 3600 * 1000;
      if ((settings.bankAutoUpdate || settings.sdkAutoUpdate) && at - auto.lastBank >= every) {
        // 启动时的第一次交给参考库自己的 TTL 决定要不要联网；之后的定期检查由这里的间隔说了算。
        const force = auto.lastBank !== -Infinity;
        auto.lastBank = at;
        background("reference bank check", async () => {
          if (settings.bankAutoUpdate) await doBankUpdate({ force, withSdk: settings.sdkAutoUpdate });
          else {
            // 只跟 SDK：不动参考库。
            const result = await ctx.engine.checkSdkUpdate({ dataDir, ...(givenFetch ? { fetch: givenFetch } : {}) });
            if (result?.updated) {
              await reloadSdk();
              emit("bank", { bank: await bankInfo(), sdk: { current: ctx.sdkVersion, latest: result.latest ?? null, updated: true } });
            }
          }
        });
      } else if (settings.bankAutoUpdate && at - auto.lastRetry >= BANK_RETRY_MS && bankRetryDue(at)) {
        // 上一次检查有渠道出错：不等下一个周期，过几分钟再试一次，并把结果告诉界面。
        auto.lastRetry = at;
        background("reference bank re-check", () => doBankUpdate({ withSdk: false, announce: true }));
      }
    }

    // 引擎的 bank.retryDue(now)：上次检查留下了错误、而且已经过了重试间隔。旧引擎没有这个方法。
    function bankRetryDue(at) {
      try {
        return typeof ctx.bank.retryDue === "function" && Boolean(ctx.bank.retryDue(at));
      } catch {
        return false;
      }
    }

    // ---- 路由 ----
    const findIn = (list, id, what) => {
      const item = list.find((entry) => entry.id === id);
      if (!item) throw fail(404, `${what} not found`);
      return item;
    };
    const text = (value, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) : "");
    const requireObject = (body) => {
      if (!isObject(body)) throw fail(400, "a JSON object is required");
      return body;
    };
    const providersChanged = () => emit("providers", providersPayload());

    async function bootstrap() {
      return {
        version: VERSION,
        settings: state.settings,
        providers: sortedProviders(),
        providerOrder: state.providerOrder,
        groups: state.groups,
        hiddenProviders: state.hiddenProviders,
        presets: state.presets,
        overrides: state.overrides,
        schedules: state.schedules,
        clients: state.clients,
        notify: publicNotify(store),
        autoOff: publicAutoOff(store),
        bank: await bankInfo(),
        exportDefaultDir: defaultExportDir(),
        sdk: { current: ctx.sdkVersion, source: ctx.sdkSource ?? null },
        langs: Array.isArray(ctx.engine.LANGS) ? ctx.engine.LANGS : [],
        magpie: { ...magpie },
        activeRuns: runner.activeRuns(),
        standalone: Boolean(standalone),
      };
    }

    function cleanClientPatch(body) {
      const out = {};
      if (body.name !== undefined) out.name = text(body.name, 80) || undefined;
      if (body.note !== undefined) out.note = text(body.note, 2000);
      if (body.applies !== undefined) {
        if (!Array.isArray(body.applies)) throw fail(400, "applies must be an array");
        out.applies = body.applies.filter((api) => ["messages", "responses", "chat_completions", "gemini"].includes(api));
      }
      if (body.headers !== undefined) {
        if (!isObject(body.headers)) throw fail(400, "headers must be an object");
        out.headers = {};
        for (const [name, value] of Object.entries(body.headers)) {
          if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw fail(400, `invalid header name: ${name.slice(0, 40)}`);
          if (typeof value !== "string" || /[\r\n]/.test(value)) throw fail(400, `invalid value for header ${name}`);
          out.headers[name] = value;
        }
      }
      if (body.removeHeaders !== undefined) {
        if (!Array.isArray(body.removeHeaders)) throw fail(400, "removeHeaders must be an array");
        out.removeHeaders = body.removeHeaders.filter((name) => typeof name === "string" && name).map((name) => name.slice(0, 100));
      }
      if (body.query !== undefined) {
        if (!isObject(body.query)) throw fail(400, "query must be an object");
        out.query = Object.fromEntries(Object.entries(body.query).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value)));
      }
      if (body.body !== undefined) {
        if (!isObject(body.body)) throw fail(400, "body must be an object with lite / full patches");
        out.body = { lite: isObject(body.body.lite) ? body.body.lite : {}, full: isObject(body.body.full) ? body.body.full : {} };
      }
      for (const name of Object.keys(out)) if (out[name] === undefined) delete out[name];
      return out;
    }

    // 返回要回给客户端的 JSON；抛 HttpError 表示带状态码的错误。
    async function api(req, url, seg, res) {
      const method = req.method;
      const [head, id, action] = seg;
      const body = async () => requireObject(await readJsonBody(req));
      const is = (m, length) => method === m && seg.length === length;

      switch (head) {
        case "bootstrap":
          if (is("GET", 1)) return bootstrap();
          break;

        case "settings": {
          if (is("GET", 1)) return state.settings;
          if (is("PATCH", 1)) {
            const patch = sanitizeSettings(await body());
            if (patch.defaultPresetId !== undefined && patch.defaultPresetId !== "" && !state.presets.some((preset) => preset.id === patch.defaultPresetId)) {
              throw fail(400, "defaultPresetId does not name an existing preset");
            }
            if (patch.exportDir !== undefined) {
              const dir = normalizeExportDir(patch.exportDir);
              if (dir === null) throw fail(400, "exportDir must be an absolute path");
              if (dir) {
                try {
                  ensureWritableDir(dir);
                } catch (error) {
                  throw fail(400, `exportDir is not writable: ${error.code || error.message}`);
                }
              }
              patch.exportDir = dir;
            }
            // 绘图输出目录：同导出目录的规则（绝对路径、能写）；空 = 下载文件夹。
            if (patch.artDir !== undefined) {
              const dir = normalizeExportDir(patch.artDir);
              if (dir === null) throw fail(400, "artDir must be an absolute path");
              if (dir) {
                try {
                  ensureWritableDir(dir);
                } catch (error) {
                  throw fail(400, `artDir is not writable: ${error.code || error.message}`);
                }
              }
              patch.artDir = dir;
            }
            if (patch.proxyMode === "custom" && !(patch.proxyUrl ?? state.settings.proxyUrl)) {
              throw fail(400, "proxyUrl is required when proxyMode is custom");
            }
            const artBefore = state.settings.artDir || defaultExportDir();
            Object.assign(state.settings, patch);
            store.save();
            // 绘图输出目录变了：已有的画作一起搬过去（画作只存这一份）。
            if (patch.artDir !== undefined && (state.settings.artDir || defaultExportDir()) !== artBefore) {
              const result = caps.relocate(state.settings.artDir);
              log("info", `moved ${result.moved} drawings to ${state.settings.artDir || defaultExportDir()}${result.failed ? ` (${result.failed} failed)` : ""}`);
            }
            if (patch.concurrency !== undefined) {
              runner.pump();
              caps.pump();
            }
            if (patch.keepRuns !== undefined) store.prune().forEach((gone) => emit("row", { id: gone, deleted: true }));
            return state.settings;
          }
          break;
        }

        // 检测代理的连通测试：按传来的（可能还没保存的）设置，经代理请求一次。
        // 有 providerId 且是直连的供应商就请求它的地址（任何 HTTP 状态都算通），否则请求一个公共的 204 地址。
        case "proxy-test": {
          if (is("POST", 1)) {
            const input = await body();
            const draft = sanitizeSettings({ ...state.settings, ...input });
            const providerId = typeof input.providerId === "string" ? input.providerId : "";
            const provider = providerId ? state.providers.find((item) => item.id === providerId) : null;
            const choice = proxyChoice(draft, provider?.kind === "key" ? providerId : "");
            let target = PROXY_PROBE_URL;
            if (provider?.kind === "key") {
              const base = Object.values(provider.endpoints || {}).find((value) => typeof value === "string" && /^https?:\/\//.test(value));
              if (base) target = base;
            }
            const started = Date.now();
            let via = "direct";
            try {
              via = (await sampleProxy(new URL(target), process.env, undefined, choice)) ? "proxy" : "direct";
              const response = await fetchSample(target, { method: "GET", headers: { accept: "*/*" }, signal: AbortSignal.timeout(10000) }, choice);
              try {
                await response.body?.cancel?.();
              } catch {
                // 不需要响应体。
              }
              return { ok: true, status: response.status, ms: Date.now() - started, via, target: new URL(target).origin };
            } catch (error) {
              return { ok: false, error: String(error?.cause?.message || error?.message || error).slice(0, 300), ms: Date.now() - started, via, target: new URL(target).origin };
            }
          }
          break;
        }

        case "caps":
          return caps.api(method, seg, body);

        case "notify": {
          if (is("GET", 1)) return publicNotify(store);
          if (is("PUT", 1)) {
            const saved = saveNotify(store, await body());
            emit("notifySettings", { settings: saved });
            return saved;
          }
          // 发送测试：用示例数据发到一个渠道（可以是还没保存的草稿）。失败时把原因带回去，不算接口错误。
          // QQ 官方机器人：等用户给机器人发一句话，返回 openid。页面关掉 / 取消就断开。
          if (seg[1] === "qq-openid" && is("POST", 2)) {
            const input = await body();
            const abort = new AbortController();
            const onClose = () => abort.abort();
            res?.on("close", onClose);
            try {
              return { ok: true, ...(await notifier.qqOpenid(input, abort.signal)) };
            } catch (error) {
              return { ok: false, error: String(error?.message || error).slice(0, 300) };
            } finally {
              res?.off("close", onClose);
            }
          }
          if (seg[1] === "test" && is("POST", 2)) {
            const input = await body();
            const channel = input.channel;
            if (!channel || typeof channel !== "object" || typeof channel.type !== "string") throw fail(400, "channel is required");
            try {
              await notifier.test(channel);
              return { ok: true };
            } catch (error) {
              return { ok: false, error: String(error?.message || error).slice(0, 300) };
            }
          }
          break;
        }

        case "autooff": {
          if (is("GET", 1)) return publicAutoOff(store);
          if (is("PUT", 1)) {
            const saved = saveAutoOff(store, await body());
            emit("autoOff", { autoOff: saved });
            return saved;
          }
          if (seg[1] === "test" && is("POST", 2)) {
            const input = await body();
            return autoOff.test(isObject(input) ? input.adminKey : undefined);
          }
          if (seg[1] === "entries" && seg[2] && is("POST", 4)) {
            if (seg[3] === "restore") return autoOff.restoreNow(seg[2]);
            if (seg[3] === "recheck") return autoOff.recheckNow(seg[2]);
            if (seg[3] === "forget") return autoOff.forget(seg[2]);
          }
          break;
        }

        case "providers": {
          if (is("GET", 1)) return providersPayload();
          // 自定顺序；{ order: null } 回到跟随 magpie。
          if (is("PUT", 2) && id === "order") {
            state.providerOrder = cleanProviderOrder(await body(), state.providers, state.hiddenProviders);
            store.save();
            providersChanged();
            return { providers: sortedProviders(), providerOrder: state.providerOrder };
          }
          if (is("POST", 2) && id === "sync") {
            const result = await doSync();
            return { providers: sortedProviders(), added: result.added, updated: result.updated, removed: result.removed, magpie: { ...magpie }, providerOrder: state.providerOrder, groups: state.groups, hiddenProviders: state.hiddenProviders };
          }
          if (is("POST", 1)) {
            const provider = createManualProvider(store, await body());
            providersChanged();
            return provider;
          }
          if (is("PATCH", 2)) {
            const provider = patchManualProvider(store, id, await body());
            providersChanged();
            return provider;
          }
          if (is("DELETE", 2)) {
            deleteManualProvider(store, id);
            providersChanged();
            return { ok: true };
          }
          if (is("POST", 3) && action === "models") {
            let provider = findIn(state.providers, id, "provider");
            if (provider.source === "manual") {
              // 拉模型列表也按检测代理走（测试注入了 fetch 时用注入的）。
              const choice = proxyChoice(state.settings, provider.id);
              const viaProxy = givenFetch ? fetchImpl : (address, init) => fetchSample(address, init, choice);
              const ids = await fetchUpstreamModels({ provider, configDir, store, fetch: viaProxy });
              mergeModelIds(provider, ids);
              store.save();
              providersChanged();
            } else {
              // magpie 来源的模型表以 magpie / 网关为准：重新同步一次。
              await doSync();
              provider = findIn(state.providers, id, "provider");
            }
            return { models: provider.models };
          }
          break;
        }

        case "challenges": {
          if (is("POST", 1)) {
            const input = await body();
            const count = input.count === undefined ? 3 : Number(input.count);
            if (!Number.isInteger(count) || count < 1 || count > 3) throw fail(400, "count must be 1, 2 or 3");
            // 提示词语言永远随机：请求里的 lang 不看。每条提示词实际的语言由引擎判定后放在 challenge.lang 里。
            const excludeCounts = Array.isArray(input.excludeCounts) ? input.excludeCounts.map(Number).filter(Number.isInteger) : [];
            // excludeLangs：换一条提示词时，避开另外两条已经用了的语言（一组三条要是三种语言）。不认识的语言码不理。
            let excludeLangs = [];
            if (input.excludeLangs !== undefined && input.excludeLangs !== null) {
              if (!Array.isArray(input.excludeLangs) || input.excludeLangs.length > 5 || input.excludeLangs.some((code) => typeof code !== "string" || code.length > 12)) {
                throw fail(400, "excludeLangs must be an array of at most 5 language codes");
              }
              const known = new Set((Array.isArray(ctx.engine.LANGS) ? ctx.engine.LANGS : []).map((item) => item?.code));
              excludeLangs = [...new Set(input.excludeLangs.filter((code) => known.has(code)))];
            }
            const challenges = await ctx.engine.generateChallenges({ sdk: ctx.sdk, count, lang: undefined, excludeCounts, excludeLangs });
            return { challenges };
          }
          break;
        }

        case "runs": {
          if (is("GET", 1)) {
            const query = url.searchParams;
            return filterRows(store.rows(), {
              providerId: query.get("providerId") || "",
              keyId: query.get("keyId") || "",
              model: query.get("model") || "",
              verdict: query.get("verdict") || "",
              origin: query.get("origin") || "",
              groupId: query.get("groupId") || "",
              before: query.get("before") || "",
              from: query.get("from") || "",
              to: query.get("to") || "",
              limit: query.get("limit") || 100,
            });
          }
          if (is("POST", 1)) {
            const input = await body();
            return runner.createRuns({
              targets: input.targets,
              presetId: typeof input.presetId === "string" && input.presetId ? input.presetId : undefined,
              config: input.config,
              challenges: input.challenges,
              sampleIndex: input.sampleIndex,
              origin: input.origin === undefined ? "manual" : input.origin,
              sharePrompts: input.sharePrompts !== false,
            });
          }
          if (is("POST", 2) && id === "delete") {
            const input = await body();
            if (!Array.isArray(input.ids)) throw fail(400, "ids must be an array");
            return { ok: true, deleted: runner.remove(input.ids.filter(validRunId)) };
          }
          if (seg.length >= 2 && !validRunId(id)) throw fail(404, "run not found");
          if (is("GET", 2)) {
            const run = runner.getRun(id);
            if (!run) throw fail(404, "run not found");
            return run;
          }
          if (is("DELETE", 2)) {
            if (runner.isActive(id)) throw fail(409, "the run is still active; cancel it first");
            if (!store.row(id)) throw fail(404, "run not found");
            return { ok: true, deleted: runner.remove([id]) };
          }
          if (is("POST", 3) && action === "cancel") return runner.cancel(id);
          if (is("POST", 3) && action === "resume") return runner.resume(id);
          if (is("POST", 3) && action === "resample") {
            const input = await body();
            return runner.resample(id, input.round ?? 0, input.index, input.challenge).run;
          }
          if (is("POST", 3) && action === "verify") return runner.verify(id);
          break;
        }

        case "checkup": {
          if (is("POST", 1)) {
            const input = await body();
            const presetId = typeof input.presetId === "string" && input.presetId ? input.presetId : undefined;
            // 体检一个路由分组：它的每个成员各测一次。
            if (typeof input.groupId === "string" && input.groupId) {
              findIn(state.groups, input.groupId, "group");
              return runner.createRuns({ targets: [{ groupId: input.groupId, members: input.members, includeOff: input.includeOff }], presetId, origin: "checkup" });
            }
            if (!state.providers.some((item) => item.id === input.providerId) && isHiddenProvider(state, input.providerId)) throw fail(400, PROVIDER_OFF_NOTE);
            const provider = findIn(state.providers, input.providerId, "provider");
            const wanted = Array.isArray(input.models) && input.models.length ? input.models.filter((model) => typeof model === "string" && model) : provider.models.map((model) => model.id);
            if (!wanted.length) throw fail(400, "the provider has no models to check");
            // 密钥：keyId 指定一把；keyIds 在勾选的几把间轮流；spreadKeys 把模型轮流分给启用的各把密钥（降低单把密钥的并发）；都不给就用第一把可用的。
            const usableKeys = (provider.keys || []).filter((key) => !key.off && (provider.kind === "key" || key.account));
            let keyFor = () => undefined;
            if (typeof input.keyId === "string" && input.keyId) {
              if (!usableKeys.some((key) => key.id === input.keyId)) throw fail(400, `the selected key of ${provider.name} does not exist or is off`);
              keyFor = () => input.keyId;
            } else if (Array.isArray(input.keyIds) && input.keyIds.length) {
              // 体检里勾选的几把密钥：模型按顺序轮流分给它们。
              const picked = [...new Set(input.keyIds.filter((id) => typeof id === "string" && id))];
              const missing = picked.filter((id) => !usableKeys.some((key) => key.id === id));
              if (missing.length) throw fail(400, `some selected keys of ${provider.name} do not exist or are off`);
              keyFor = (index) => picked[index % picked.length];
            } else if (input.spreadKeys === true && usableKeys.length > 1) {
              keyFor = (index) => usableKeys[index % usableKeys.length].id;
            }
            // eachKey（订阅账号）：勾选的每个账号都把所选模型测一遍，而不是轮流分。
            const eachKeys = input.eachKey === true && Array.isArray(input.keyIds) ? [...new Set(input.keyIds.filter((id) => usableKeys.some((key) => key.id === id)))] : [];
            const result = await runner.createRuns({
              targets: eachKeys.length > 1
                ? eachKeys.flatMap((keyId) => [...new Set(wanted)].map((model) => ({ providerId: provider.id, model, keyId })))
                : [...new Set(wanted)].map((model, index) => {
                  const keyId = keyFor(index);
                  return { providerId: provider.id, model, ...(keyId ? { keyId } : {}) };
                }),
              presetId,
              origin: "checkup",
            });
            // 点名了已不在模型表里的模型（下线了）：照测，但提醒一句。
            const delisted = provider.models.length ? [...new Set(wanted)].filter((model) => !provider.models.some((item) => item.id === model)) : [];
            return delisted.length ? { ...result, notice: { delisted, text: `这些模型已不在 ${provider.name} 的模型表里（可能已下线），仍按要求检测：${delisted.join("、")}` } } : result;
          }
          break;
        }

        case "board":
          if (is("GET", 1)) return board(store.rows(), sortedProviders(), now(), { hiddenIds: state.hiddenProviders.map((entry) => entry.id), groups: state.groups, gray: state.settings.offProviders === "gray" ? state.hiddenProviders : [] });
          break;

        case "trends": {
          if (is("GET", 1)) {
            const query = url.searchParams;
            const days = query.get("days") || 30;
            // 按路由分组（可再限定到一个成员）看：记录的归属规则和看板一样。
            const groupId = query.get("groupId");
            if (groupId) {
              const group = findIn(state.groups, groupId, "group");
              const ref = query.get("memberRef");
              const members = ref ? group.members.filter((member) => member.ref === ref) : group.members;
              if (ref && !members.length) throw fail(404, "group member not found");
              const matchers = members.map(memberMatcher);
              return trends(store.rows(), { days, now: now(), match: (row) => matchers.some((matches) => matches(row)) });
            }
            return trends(store.rows(), { providerId: query.get("providerId") || "", keyId: query.get("keyId") || "", model: query.get("model") || "", days, now: now() });
          }
          break;
        }

        case "presets": {
          if (is("GET", 1)) return { presets: state.presets };
          if (is("POST", 2) && id === "restore") {
            const have = new Set(state.presets.map((preset) => preset.id));
            const missing = builtinPresets().filter((preset) => !have.has(preset.id));
            state.presets.push(...missing);
            if (!state.presets.some((preset) => preset.id === state.settings.defaultPresetId)) state.settings.defaultPresetId = state.presets[0]?.id || "";
            store.save();
            return { presets: state.presets, restored: missing.length };
          }
          if (is("POST", 1)) {
            const input = await body();
            const preset = { id: newId("preset"), name: text(input.name, 80) || "新预设", builtin: false, config: normalizeConfig(input.config) };
            state.presets.push(preset);
            store.save();
            return preset;
          }
          if (is("PATCH", 2)) {
            const preset = findIn(state.presets, id, "preset");
            const input = await body();
            if (input.name !== undefined) preset.name = text(input.name, 80) || preset.name;
            if (input.config !== undefined) preset.config = normalizeConfig(input.config, preset.config);
            store.save();
            return preset;
          }
          if (is("DELETE", 2)) {
            findIn(state.presets, id, "preset");
            state.presets = state.presets.filter((preset) => preset.id !== id);
            if (state.settings.defaultPresetId === id) state.settings.defaultPresetId = state.presets[0]?.id || "";
            store.save();
            return { ok: true, settings: state.settings };
          }
          break;
        }

        case "overrides": {
          if (is("GET", 1)) return { overrides: state.overrides };
          if (is("POST", 1)) {
            const input = await body();
            const providerId = text(input.providerId);
            if (!providerId) throw fail(400, "providerId is required");
            const rule = { id: newId("ovr"), providerId, model: text(input.model), patch: sanitizePatch(input.patch) };
            if (text(input.note, 500)) rule.note = text(input.note, 500);
            state.overrides = insertOverride(state.overrides, rule);
            store.save();
            return rule;
          }
          // 自定顺序：{ order: [规则 id…] }，没列到的按原来的先后接在后面。
          if (is("PUT", 2) && id === "order") {
            const input = await body();
            if (!Array.isArray(input.order)) throw fail(400, "order must be an array of override ids");
            const byId = new Map(state.overrides.map((rule) => [rule.id, rule]));
            const ordered = [...new Set(input.order.filter((item) => typeof item === "string" && byId.has(item)))].map((item) => byId.get(item));
            state.overrides = [...ordered, ...state.overrides.filter((rule) => !ordered.includes(rule))];
            store.save();
            return { overrides: state.overrides };
          }
          if (is("PATCH", 2)) {
            const rule = findIn(state.overrides, id, "override");
            const input = await body();
            if (input.providerId !== undefined) {
              if (!text(input.providerId)) throw fail(400, "providerId must not be empty");
              rule.providerId = text(input.providerId);
            }
            if (input.model !== undefined) rule.model = text(input.model);
            if (input.patch !== undefined) rule.patch = sanitizePatch(input.patch);
            if (input.note !== undefined) {
              if (text(input.note, 500)) rule.note = text(input.note, 500);
              else delete rule.note;
            }
            store.save();
            return rule;
          }
          if (is("DELETE", 2)) {
            findIn(state.overrides, id, "override");
            state.overrides = state.overrides.filter((rule) => rule.id !== id);
            store.save();
            return { ok: true };
          }
          break;
        }

        case "schedules": {
          const changed = (schedule) => {
            store.save();
            emit("schedule", { schedule, schedules: state.schedules });
          };
          if (is("GET", 1)) return { schedules: state.schedules };
          if (is("POST", 1)) {
            const schedule = normalizeSchedule(await body(), null, { now: now(), random });
            state.schedules.push(schedule);
            changed(schedule);
            return schedule;
          }
          if (is("PATCH", 2)) {
            const existing = findIn(state.schedules, id, "schedule");
            const schedule = normalizeSchedule(await body(), existing, { now: now(), random });
            state.schedules[state.schedules.indexOf(existing)] = schedule;
            changed(schedule);
            return schedule;
          }
          if (is("DELETE", 2)) {
            findIn(state.schedules, id, "schedule");
            state.schedules = state.schedules.filter((schedule) => schedule.id !== id);
            changed(null);
            return { ok: true };
          }
          if (is("POST", 3) && action === "run") return scheduler.runNow(id);
          break;
        }

        case "bank": {
          if (is("GET", 1)) return { bank: await bankInfo(), sdk: { current: ctx.sdkVersion, latest: null, updated: false }, changed: false };
          if (is("POST", 2) && id === "update") {
            const input = await body();
            return doBankUpdate({ force: Boolean(input.force), withSdk: true });
          }
          break;
        }

        case "clients": {
          if (is("GET", 1)) return { clients: state.clients };
          if (is("POST", 2) && id === "sync") {
            const shapes = ctx.engine.readMagpieClientShapes(configDir) || {};
            let synced = [];
            if (typeof ctx.engine.mergeClientShapes === "function") {
              const merged = ctx.engine.mergeClientShapes(state.clients, shapes, now());
              state.clients = merged.clients;
              synced = merged.updated || [];
            } else {
              for (const client of state.clients) {
                const shape = shapes[client.id];
                if (!isObject(shape) || !Object.keys(shape).length) continue;
                client.headers = { ...(client.headers || {}), ...shape };
                client.syncedAt = now();
                synced.push(client.id);
              }
            }
            syncBuiltinNotes();
            store.save();
            return { clients: state.clients, synced };
          }
          if (is("POST", 2) && id === "reset") {
            state.clients = freshClients();
            syncBuiltinNotes();
            store.save();
            return { clients: state.clients };
          }
          if (is("PATCH", 2)) {
            const client = findIn(state.clients, id, "client");
            Object.assign(client, cleanClientPatch(await body()));
            syncBuiltinNotes();
            store.save();
            return client;
          }
          break;
        }

        case "export": {
          if (is("GET", 1)) {
            const ids = (url.searchParams.get("ids") || "").split(",").map((item) => item.trim()).filter(validRunId);
            if (!ids.length) throw fail(400, "ids is required (comma separated run ids)");
            const runs = [...new Set(ids)].slice(0, 500).map((runId) => runner.getRun(runId)).filter(Boolean).map(exportRun);
            return { exportedAt: now(), version: VERSION, service: SERVICE, runs };
          }
          // 写到导出目录（默认是“下载”文件夹），返回保存的完整路径。
          if (is("POST", 2) && id === "save") {
            const input = await body();
            const ids = (Array.isArray(input.ids) ? input.ids : []).filter(validRunId);
            if (!ids.length) throw fail(400, "ids is required");
            const picked = [...new Set(ids)].slice(0, 500).map((runId) => runner.getRun(runId)).filter(Boolean);
            if (!picked.length) throw fail(404, "no such runs");
            const at = now();
            const data = { exportedAt: at, version: VERSION, service: SERVICE, runs: picked.map(exportRun) };
            const dir = state.settings.exportDir || defaultExportDir();
            try {
              const path = writeExport(dir, exportBaseName(picked, at), JSON.stringify(data, null, 2));
              return { path, dir };
            } catch (error) {
              throw fail(500, `could not save the export: ${error.code || error.message}`);
            }
          }
          break;
        }

        default:
          break;
      }
      throw fail(seg.length && ["bootstrap", "settings", "providers", "challenges", "runs", "checkup", "board", "trends", "presets", "overrides", "schedules", "bank", "clients", "export", "events", "notify", "autooff"].includes(head) ? 405 : 404, "not found");
    }

    // magpie 的 providers.json 变了（比如用户拖动了供应商的顺序）：不等 10 分钟那一轮，马上重新同步。
    const providersFile = join(configDir, "providers.json");
    const fileSignature = () => {
      try {
        const info = statSync(providersFile);
        return `${info.mtimeMs}:${info.size}`;
      } catch {
        return "missing";
      }
    };
    let watched = "";
    function watchTick() {
      if (stopped) return;
      const current = fileSignature();
      if (current === watched) return;
      watched = current;
      if (state.settings.autoSyncProviders) background("provider sync", doSync);
    }

    let autoTimer = null;
    let startTimer = null;
    let watchTimer = null;
    return {
      store,
      runner,
      scheduler,
      caps,
      api,
      // 定时检测和自动任务（供应商同步、参考库检查）晚一点再开始：
      // 一条 magpie 命令行起的宿主一秒内就退出，不该为此去同步、联网、触发定时任务。
      start() {
        const begin = () => {
          startTimer = null;
          if (stopped) return;
          scheduler.start();
          autoTimer = setInterval(autoTick, tickMs ?? AUTO_TICK_MS);
          autoTimer.unref?.();
          watched = fileSignature();
          watchTimer = setInterval(watchTick, Math.max(10, Number(watchMs) || 5000));
          watchTimer.unref?.();
          autoTick();
        };
        const delay = Number(startDelayMs);
        if (!(delay > 0)) return begin();
        startTimer = setTimeout(begin, delay);
        startTimer.unref?.();
        return undefined;
      },
      // abandon：数据目录已经归别的实例，什么都不再写。
      stop({ abandon = false } = {}) {
        if (stopped) return;
        stopped = true;
        if (startTimer) clearTimeout(startTimer);
        if (autoTimer) clearInterval(autoTimer);
        if (watchTimer) clearInterval(watchTimer);
        scheduler.stop();
        notifier.close();
        autoOff.close();
        caps.close();
        if (abandon) store.abandon();
        runner.close();
        store.close();
      },
    };
  }

  // ---- 主 / 从 ----
  // 同一个数据目录只有一个实例能写（主实例，持有 service.lock）。magpie 的每条命令行、桌面端旁边的 magpie web
  // 都会各起一个宿主、各起一份本服务：它们是从实例，不碰任何状态，只把页面引到主实例；主实例没了就地接任。
  const INSTANCE = randomBytes(9).toString("base64url");
  let role = "starting"; // starting → primary | secondary
  let core = null;
  let primaryPort = 0;
  let closed = false;
  let lock = null;
  let recheckTimer = null;
  let rechecking = null;

  // → 对方 ping 应答里的 instance；答了但不是本服务 → ''；没应答 → null。
  const probeInstance = async (target) => {
    try {
      const response = await fetch(`http://127.0.0.1:${target}/api/ping`, { signal: AbortSignal.timeout(1000) });
      if (!response.ok) return "";
      const reply = await response.json();
      return reply?.service === SERVICE && typeof reply.instance === "string" ? reply.instance : "";
    } catch {
      return null;
    }
  };

  async function becomePrimary() {
    let made;
    try {
      made = await createCore();
    } catch (error) {
      lock.release();
      throw error;
    }
    if (closed) {
      made.stop();
      lock.release();
      return;
    }
    core = made;
    role = "primary";
    primaryPort = 0;
    made.start();
  }

  function startRecheck() {
    if (recheckTimer || closed) return;
    recheckTimer = setInterval(() => {
      recheck().catch((error) => log("error", `checking the primary instance failed: ${messageOf(error)}`));
    }, Math.max(20, Number(recheckMs) || 5000));
    recheckTimer.unref?.();
  }

  // 从实例：主实例还在吗？不在了就抢锁，抢到的那个就地变成主实例。
  function recheck() {
    if (closed || role !== "secondary") return Promise.resolve(role);
    rechecking ??= (async () => {
      const got = await lock.acquire(actualPort);
      if (closed) {
        if (got.primary) lock.release();
        return role;
      }
      if (!got.primary) {
        primaryPort = got.port;
        return role;
      }
      await becomePrimary();
      if (role === "primary") {
        if (recheckTimer) clearInterval(recheckTimer);
        recheckTimer = null;
        log("info", `the primary instance is gone; this instance (port ${actualPort}) took over the data directory`);
      }
      return role;
    })().finally(() => {
      rechecking = null;
    });
    return rechecking;
  }

  // 主实例发现锁被别人拿走了（比如自己卡住太久被判定为失效）：让位，变回从实例。
  function demote() {
    if (closed || role !== "primary" || !core) return;
    const old = core;
    core = null;
    role = "secondary";
    primaryPort = lock.read()?.port ?? 0;
    log("warn", `another instance now owns the data directory; this instance (port ${actualPort}) stepped down`);
    try {
      old.stop({ abandon: true });
    } catch (error) {
      log("error", `stepping down failed: ${messageOf(error)}`);
    }
    for (const stream of [...streams]) stream.end();
    startRecheck();
  }

  const onRequest = (req, res) => {
    handle(req, res).catch((error) => {
      // 走到这里说明 handle 自己的兜底也出了问题：只记日志，绝不让异常冒到宿主进程。
      log("error", `request handler crashed: ${messageOf(error)}`);
      try {
        if (!res.headersSent) send(req, res, 500, { error: "internal error" });
        else res.destroy();
      } catch {
        // 连接已经没了。
      }
    });
  };
  const makeServer = () => {
    const made = createServer(onRequest);
    made.on("clientError", (_error, socket) => {
      try {
        socket.destroy();
      } catch {
        // 已经断开。
      }
    });
    return made;
  };
  // 平时只有一个；临时端口上的待命实例接管想要的端口时会多开一个（随后关掉临时的那个）。
  let server = makeServer();
  const servers = [server];

  // 模型画的 HTML / SVG：放进 CSP 沙盒（不同源、不能联网、不能提交表单），只允许它自己的内联脚本和样式。
  // 地址里的 id 是随机的 20 个字符，不需要口令；页面只在主实例上提供。
  // 页面里看画时要等比缩放：给画作页补一段小脚本，排版完把内容的实际宽高告诉父页面（只用于显示，磁盘上的文件不动）。
  // 只有一张 SVG 的页面先改成撑满宽度、按 viewBox 比例排版，这样量出来的就是画本身的比例。
  const ART_FIT = `<style>html,body{overflow:hidden!important}</style><script>(function(){var D=document;
function svgOnly(){var b=D.body;if(!b)return;var k=[].filter.call(b.children,function(n){var t=n.tagName.toLowerCase();return t!=="script"&&t!=="style"});
if(k.length!==1||k[0].tagName.toLowerCase()!=="svg")return;var s=k[0];if(!s.getAttribute("viewBox")){var w=parseFloat(s.getAttribute("width")),h=parseFloat(s.getAttribute("height"));if(w>0&&h>0)s.setAttribute("viewBox","0 0 "+w+" "+h);}
s.style.cssText+=";width:100%;height:auto;max-width:none;max-height:none;display:block;margin:0";b.style.cssText+=";display:block;height:auto;margin:0";D.documentElement.style.height="auto";}
function size(){var b=D.body;if(!b)return;var h=0,all=b.getElementsByTagName("*"),n=Math.min(all.length,4000),y=window.scrollY||0;
for(var i=0;i<n;i++){var r=all[i].getBoundingClientRect();if(r.width||r.height){if(r.bottom+y>h)h=r.bottom+y;}}
var cs=getComputedStyle(b);h+=parseFloat(cs.marginBottom)||0;if(h<40)h=D.documentElement.scrollHeight;
parent.postMessage({fplArt:1,w:Math.max(D.documentElement.clientWidth,1),h:Math.ceil(h)},"*");}
var timer=0;function later(ms){clearTimeout(timer);timer=setTimeout(size,ms);}
function go(){svgOnly();size();setTimeout(size,400);setTimeout(size,1500);}
if(D.readyState==="complete")go();else addEventListener("load",go);addEventListener("resize",function(){later(80);});})();<\/script>`;
  function withArtFit(html) {
    const text = String(html);
    const at = text.search(/<\/body\s*>/i);
    return at >= 0 ? text.slice(0, at) + ART_FIT + text.slice(at) : text + ART_FIT;
  }

  function serveArt(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, { error: "method not allowed" }, { cors: false });
    const raw = core?.caps.art(pathname.slice(5, -5));
    if (raw === null || raw === undefined) return send(req, res, 404, { error: "not found" }, { cors: false });
    const html = withArtFit(raw);
    const csp = [
      "sandbox allow-scripts",
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data: blob:",
      "font-src data:",
      "media-src data: blob:",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; ");
    return send(req, res, 200, html, { type: MIME[".html"], cors: false, headers: { "content-security-policy": csp, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "cache-control": "no-store" } });
  }

  async function handle(req, res) {
    res.on("error", () => {});
    try {
      if (!hostAllowed(req)) return send(req, res, 403, { error: "invalid host" }, { cors: false });
      if (!originAllowed(req)) return send(req, res, 403, { error: "cross-origin requests are not allowed" }, { cors: false });
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
      const pathname = url.pathname;
      const isApi = pathname === "/api" || pathname.startsWith("/api/");

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...corsHeaders(req),
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers": `content-type, ${KEY_HEADER}`,
          "access-control-max-age": "86400",
          "cache-control": "no-store",
        });
        return res.end();
      }
      // ping 不等任何东西：别的实例靠它判断这把锁的持有者还活着没有。
      if (pathname === "/api/ping") {
        const reply = { ok: true, service: SERVICE, version: VERSION, port: actualPort, instance: INSTANCE, role };
        if (role === "secondary") reply.primary = { port: primaryPort };
        return send(req, res, 200, reply);
      }
      if (booting) await booting.catch(() => {});
      // 页面导航到从实例时先确认主实例还在（一次回环 ping）：它刚退出的话就地接任，免得把页面引到一个死端口上。
      if (role === "secondary" && !isApi) await recheck().catch(() => {});

      if (role !== "primary" || !core) {
        // 从实例不提供界面和接口：页面跳到主实例（路径和查询串原样带过去），接口回 409。
        if (!isApi) {
          if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, { error: "method not allowed" }, { cors: false });
          if (!primaryPort) return send(req, res, 503, { error: "the service is starting; try again in a moment" }, { cors: false, headers: { "retry-after": "1" } });
          return send(req, res, 302, "", { type: MIME[".txt"], cors: false, headers: { location: `http://127.0.0.1:${primaryPort}${pathname}${url.search}` } });
        }
        return send(req, res, 409, { error: "this instance is a standby; the data directory is served by another running instance", primaryPort: primaryPort || null });
      }

      if (!isApi && /^\/art\/[A-Za-z0-9_-]+\.html$/.test(pathname)) return serveArt(req, res, pathname);
      if (!isApi) return await serveStatic(req, res, pathname);
      if (!keyOk(req)) return send(req, res, 401, { error: `unauthorized: send the ${KEY_HEADER} header` });

      let seg;
      try {
        seg = pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
      } catch {
        return send(req, res, 400, { error: "bad path" });
      }
      if (seg.length === 1 && seg[0] === "events") {
        if (req.method !== "GET") return send(req, res, 405, { error: "method not allowed" });
        return openEvents(req, res);
      }
      const result = await core.api(req, url, seg, res);
      return send(req, res, 200, result ?? { ok: true });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (status >= 500 && status !== 502 && status !== 503) log("error", `${req.method} ${String(req.url).split("?")[0]} failed: ${messageOf(error)}`);
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // 连接已经没了。
        }
        return undefined;
      }
      return send(req, res, status, { error: messageOf(error) }, { headers: status === 413 ? { connection: "close" } : {} });
    }
  }

  // ---- 端口 ----
  let wanted = DEFAULT_PORT;
  if (port !== undefined && port !== null && port !== "") {
    const value = Number(port);
    if (Number.isInteger(value) && value >= 0 && value <= 65535) wanted = value;
  }

  const bindOnce = (target, on = server) => new Promise((done, reject) => {
    const onListening = () => {
      on.removeListener("error", onError);
      own(on.address().port);
      done(true);
    };
    const onError = (error) => {
      on.removeListener("listening", onListening);
      if (error.code === "EADDRINUSE" || error.code === "EACCES") done(false);
      else reject(error);
    };
    on.once("listening", onListening);
    on.once("error", onError);
    on.listen(target, "127.0.0.1");
  });

  const probe = async (target) => {
    try {
      const response = await fetch(`http://127.0.0.1:${target}/api/ping`, { signal: AbortSignal.timeout(800) });
      if (!response.ok) return false;
      const reply = await response.json();
      return reply?.service === SERVICE;
    } catch {
      return false;
    }
  };

  // 端口被占：
  //   · 是本服务的旧实例（magpie 重启或回收插件宿主时，旧宿主会带着在途请求再活一阵，最多十来分钟）：
  //     先在临时端口上待命，每秒试一次想要的端口，旧实例一退就接管；不报错，免得旧实例退出后没人监听。
  //   · 是别的程序：报错。
  let pendingPort = 0;
  let reclaimTimer = null;
  let claiming = false;

  async function bind() {
    if (await bindOnce(wanted)) return;
    const started = Date.now();
    let ours = false;
    for (;;) {
      if (!ours && await probe(wanted)) ours = true;
      if (Date.now() - started > (ours ? 3000 : 2000)) break;
      await sleep(250);
      if (await bindOnce(wanted)) {
        log("info", `took over port ${wanted} after ${Date.now() - started} ms`);
        return;
      }
    }
    if (ours && wanted !== 0 && await bindOnce(0)) {
      pendingPort = wanted;
      return;
    }
    throw new Error(
      ours
        ? `port ${wanted} is still held by another running Fingerprint Lab service — stop it, or change the plugin's "port" option`
        : `port ${wanted} is in use by another program — free it, or change the plugin's "port" option`,
    );
  }

  async function claimPort() {
    if (closed || !pendingPort || claiming) return;
    claiming = true;
    try {
      const extra = makeServer();
      if (!(await bindOnce(pendingPort, extra))) return;
      if (closed) {
        extra.close();
        return;
      }
      const temporary = server;
      const from = temporary.address()?.port;
      server = extra;
      servers.push(extra);
      log("info", `took over port ${pendingPort} (was waiting on port ${from})`);
      pendingPort = 0;
      if (reclaimTimer) clearInterval(reclaimTimer);
      reclaimTimer = null;
      if (role === "primary" && lock) {
        try {
          lock.retarget(actualPort);
        } catch (error) {
          log("error", `updating service.lock failed: ${messageOf(error)}`);
        }
      }
      // 临时端口没人会再来：停止接新连接，已有的连接自然结束。
      temporary.close();
      servers.splice(servers.indexOf(temporary), 1);
      // 想要的端口空出来了，多半是旧实例退了：马上看看能不能接任，不等下一轮。
      if (role === "secondary") await recheck().catch(() => {});
    } catch (error) {
      log("error", `taking over port ${pendingPort} failed: ${messageOf(error)}`);
    } finally {
      claiming = false;
    }
  }

  function startReclaim() {
    if (reclaimTimer || closed || !pendingPort) return;
    reclaimTimer = setInterval(() => {
      claimPort();
    }, Math.max(20, Number(reclaimMs) || 1000));
    reclaimTimer.unref?.();
  }

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (recheckTimer) clearInterval(recheckTimer);
    recheckTimer = null;
    if (reclaimTimer) clearInterval(reclaimTimer);
    reclaimTimer = null;
    // 正在接任的话等它落定（它看到 closed 会自己收拾）。
    if (rechecking) await rechecking.catch(() => {});
    const old = core;
    core = null;
    try {
      old?.stop();
    } catch (error) {
      log("error", `stopping the service failed: ${messageOf(error)}`);
    }
    // 存储已经 flush 完才放锁：下一个实例读到的是完整的状态。
    lock?.release();
    for (const stream of [...streams]) stream.end();
    await Promise.all(servers.filter((one) => one.listening).map((one) => new Promise((done) => {
      one.close(() => done());
      try {
        one.closeAllConnections?.();
      } catch {
        // 老运行时没有这个方法。
      }
    })));
  };

  // 先占端口（锁文件里要写端口），再决定主从。这段时间进来的请求等 booting 落定。
  let booting = null;
  try {
    await bind();
    booting = (async () => {
      mkdirSync(dataDir, { recursive: true });
      lock = createLock({ dataDir, instance: INSTANCE, probe: probeInstance, now });
      const got = await lock.acquire(actualPort);
      if (got.primary) {
        await becomePrimary();
      } else {
        primaryPort = got.port;
        role = "secondary";
        startRecheck();
      }
    })();
    await booting;
    startReclaim();
  } catch (error) {
    await shutdown();
    throw error;
  } finally {
    booting = null;
  }

  log("info", (role === "primary"
    ? `listening on http://127.0.0.1:${actualPort}/ (data: ${dataDir})`
    : `listening on http://127.0.0.1:${actualPort}/ as a standby: the data directory is served by the instance on port ${primaryPort}`)
    + (pendingPort ? `; port ${pendingPort} is still held by the previous instance, taking it over once it exits` : ""));
  return {
    get port() {
      return actualPort;
    },
    get url() {
      return `http://127.0.0.1:${actualPort}/`;
    },
    close: shutdown,
    // 以下只给测试用。
    key: KEY,
    instance: INSTANCE,
    dataDir,
    configDir,
    recheck,
    get role() {
      return role;
    },
    get scheduler() {
      return core?.scheduler ?? null;
    },
    get runner() {
      return core?.runner ?? null;
    },
    get store() {
      return core?.store ?? null;
    },
  };
}
