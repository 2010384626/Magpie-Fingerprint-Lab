// 参考库：样本库 + 检测器参数，放在 <dataDir>/bank/ 下。
// 解码和评分交给上游 SDK 的 loadDetector；这里负责「从哪里拿、什么时候换新」。
//
// 两个更新渠道，每次检查都两边一起探测，只装 built_at 更新的那个，绝不降级：
//   site   —— 网站样本库（SDK 的 DEFAULT_DATA_URLS：lm.ikale.io 及其镜像）。
//             取 bundle.json 比对；安装时让 SDK 下载并写成它的缓存文件 data.bin。
//   github —— 上游仓库 data/ 目录里的原始文件 unified_bank.json + shared_detector.bin。
//             unified_bank.json 有 15 MB，built_at 在最前面几百字节里，所以用 Range 请求只取开头。
//             安装时把两个文件下到目录 repo/，SDK 以本地目录为数据源载入。
// 所以当前生效的库有两种格式：缓存文件（data.bin）或目录（repo/），哪一种记在 meta.json 里。
//
// 每个渠道有好几个地址（github 的主机在一些网络里时通时不通）。探测时同一渠道的所有地址一起发，
// 各自限时；渠道的 built_at 取答上来的地址里最新的那个（镜像会滞后），并记住哪些地址报的是最新值、
// 谁答得快。全部地址都失败时隔一小会儿整体再试一次（DNS 偶尔抖一下）。安装只从报了最新值的地址下，
// 快的在前，一个不行换下一个。
//
// 上游 SDK 自己的刷新是 stale-while-revalidate（更新后的第一次载入仍返回旧数据）；这里改成确定性的：
// 新数据先落到临时位置、载入、试评一次分，通过了才原子换上，旧库留作备份，任何一步失败都回到旧库。
//
// 检查留下了出错的渠道时，bank.retryDue(now) 告诉调用方「该补一次检查了」：距上次探测满 5 分钟为真，
// 一轮里最多补 6 次，之后要等到某次检查全部成功，或者正常的检查周期（ttlMs）到了重新起算。
// 服务在自己的定时器里问它；retryDue 为真时普通的 check() 也不受 TTL 限制。
//
// data.bin 的格式（SDK 的 writeCache）：u32 小端长度 N + N 字节的 bundle.json（UTF-8）+ 检测器原始数据。
// Detector 对象不暴露模型列表：缓存文件从文件头读，目录格式在安装时抽出来存进 meta.json。

import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { sdkVersionOf } from "./sdk.mjs";

const DETECTOR_FILE = "shared_detector.bin";
const REPO_BANK_FILE = "unified_bank.json";
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
// 传给 SDK 的 ttl（秒）：足够大，让它永远不在后台自己刷新。
const NO_REFRESH_TTL = 10 * 365 * 24 * 60 * 60;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
// built_at 就在 unified_bank.json 的开头；服务器不支持 Range 时最多读这么多就放弃。
const PROBE_RANGE_BYTES = 1024;
const PROBE_READ_LIMIT = 64 * 1024;
const BUILT_AT = /"built_at"\s*:\s*"([^"]+)"/;
const RETRY_AFTER_MS = 5 * 60 * 1000;
const MAX_RETRIES = 6;

/** 渠道定义。site 的地址来自 SDK 的 DEFAULT_DATA_URLS，这里只有 github 的。 */
export const BANK_CHANNELS = [
  { id: "site", name: { zh: "网站样本库", en: "Website sample library" } },
  { id: "github", name: { zh: "GitHub 仓库", en: "GitHub repository" } },
];
// 后三个是 jsDelivr 及其国内镜像，可能比 raw 滞后；只取最新的那个，滞后无害。
export const BANK_GITHUB_URLS = [
  "https://raw.githubusercontent.com/Ikaleio/lm-detector/main/data/",
  "https://cdn.jsdmirror.com/gh/Ikaleio/lm-detector@main/data/",
  "https://fastly.jsdelivr.net/gh/Ikaleio/lm-detector@main/data/",
  "https://cdn.jsdelivr.net/gh/Ikaleio/lm-detector@main/data/",
];
export const BANK_LIMITS = { bankBytes: 64 * 1024 * 1024, detectorBytes: 32 * 1024 * 1024 };
/**
 * probeMs：探测时每个地址的限时。retryDelayMs：全部失败后隔多久整体再试一次。
 * 一个渠道最坏 probeMs × 2 + retryDelayMs ≈ 17.5 秒。
 * idleMs：下载时两个分片之间最多等多久（15 MB 的文件在慢线路上总时长说不准，所以限的是停顿）。
 * totalMs：下载的总时长上限，防止对方一直细水长流。
 */
export const BANK_TIMEOUTS = { probeMs: 8000, retryDelayMs: 1500, idleMs: 20000, totalMs: 15 * 60 * 1000 };

const REASON = { dns: "DNS 解析失败", reset: "连接被重置", refused: "连接被拒绝", timeout: "超时", tls: "TLS 握手失败", network: "网络错误" };
const REASON_BY_CODE = {
  ENOTFOUND: REASON.dns,
  EAI_AGAIN: REASON.dns,
  ECONNRESET: REASON.reset,
  EPIPE: REASON.reset,
  UND_ERR_SOCKET: REASON.reset,
  ECONNREFUSED: REASON.refused,
  ETIMEDOUT: REASON.timeout,
  UND_ERR_CONNECT_TIMEOUT: REASON.timeout,
  UND_ERR_HEADERS_TIMEOUT: REASON.timeout,
  UND_ERR_BODY_TIMEOUT: REASON.timeout,
  ABORT_ERR: REASON.timeout,
  EPROTO: REASON.tls,
};

const message = (error) => (error instanceof Error ? error.message : String(error));
const withSlash = (url) => (String(url).endsWith("/") ? String(url) : `${url}/`);
const token = () => randomBytes(6).toString("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
};

/** 本模块自己判定的失败，reason 是已经写好的一句短话。 */
class BankError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const timeoutError = () => Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });

/**
 * 把一次失败变成一句人能看懂的短原因。fetch 的错误通常只说 "fetch failed"，真正的原因在 cause 里，
 * 所以沿着 cause 链找错误码；找不到就退回错误码本身或消息的前 60 个字符（其中的网址只留主机名）。
 */
export function failureReason(error) {
  const chain = [];
  const visit = (item, depth) => {
    if (item === undefined || item === null || depth > 5) return;
    chain.push(item);
    if (Array.isArray(item.errors)) for (const inner of item.errors) visit(inner, depth + 1);
    visit(item.cause, depth + 1);
  };
  visit(error, 0);
  for (const item of chain) if (item instanceof BankError) return item.reason;
  const codes = chain.map((item) => item?.code).filter((code) => typeof code === "string" && code);
  for (const code of codes) {
    if (REASON_BY_CODE[code]) return REASON_BY_CODE[code];
    if (/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED)/.test(code)) return REASON.tls;
  }
  if (chain.some((item) => item?.name === "TimeoutError" || item?.name === "AbortError")) return REASON.timeout;
  // 没有可用的错误码（比如 Bun 的 fetch）：从文字里认。
  const text = chain.map((item) => `${item?.code ?? ""} ${item?.message ?? item}`).join(" ").toLowerCase();
  if (/getaddrinfo|\bdns\b|name resolution/.test(text)) return REASON.dns;
  if (/certificate|\btls\b|\bssl\b/.test(text)) return REASON.tls;
  if (/timed? ?out|timeout/.test(text)) return REASON.timeout;
  if (/refused/.test(text)) return REASON.refused;
  if (/reset|socket hang up|connection closed/.test(text)) return REASON.reset;
  if (codes.length) return codes[0];
  const last = chain.at(-1);
  const plain = String(last?.message ?? last ?? "")
    .replace(/^lmfpd: /, "")
    .replace(/https?:\/\/[^\s)]+/g, (url) => hostOf(url))
    .replace(/\s+/g, " ")
    .trim();
  if (!plain || /^fetch failed$/i.test(plain)) return REASON.network;
  return plain.length > 60 ? plain.slice(0, 60) : plain;
}

/** [{host, reason}] -> 「连接失败：a.example（超时）、b.example（DNS 解析失败）」。不带完整网址。 */
const describe = (prefix, tried) => `${prefix}：${tried.map((item) => `${item.host}（${item.reason}）`).join("、") || "没有可用的地址"}`;

/**
 * 给一段工作加上限时。超时后既中止信号、也让返回的 promise 立刻失败——
 * 注入的 fetch 或某些运行时不一定响应中止信号。
 */
function withTimeout(run, ms) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError());
      controller.abort();
    }, ms);
  });
  const work = Promise.resolve().then(() => run(controller.signal));
  work.catch(() => {});
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/**
 * built_at 转成可比较的毫秒数（小数部分保留到微秒）。上游是 Python 的 ISO 格式，带 6 位小数；
 * 不同运行时的 Date.parse 对超过 3 位的小数处理不一，所以自己拆。读不懂返回 NaN。
 */
export function builtAtStamp(value) {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(String(value ?? "").trim());
  if (!match) return Number.NaN;
  const zone = !match[4] || /^z$/i.test(match[4]) ? "Z" : match[4].includes(":") ? match[4] : `${match[4].slice(0, 3)}:${match[4].slice(3)}`;
  const base = Date.parse(`${match[1]}T${match[2]}${zone}`);
  return Number.isNaN(base) ? Number.NaN : base + Number(`0.${match[3] ?? "0"}`) * 1000;
}

// 两种来源的模型行都用 id；评分结果里的 model 是同一个值。
const modelRows = (rows) =>
  (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row === "object")
    .map((row) => ({
      model: String(row.model ?? row.id ?? row.display_name ?? ""),
      display_name: String(row.display_name ?? row.model ?? row.id ?? ""),
      family: String(row.family ?? ""),
      family_name: String(row.family_name ?? row.family ?? ""),
    }));

function parseBundle(bundle) {
  const sha256 = bundle?.files?.[DETECTOR_FILE]?.sha256;
  if (typeof sha256 !== "string" || !sha256) return null;
  return { builtAt: typeof bundle.built_at === "string" ? bundle.built_at : null, sha256, models: modelRows(bundle.models) };
}

/** 只读缓存文件开头的 bundle.json，不把几 MB 的检测器数据读进来。读不懂返回 null。 */
export function readBankHeader(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(4);
    if (readSync(fd, head, 0, 4, 0) !== 4) return null;
    const length = head.readUInt32LE(0);
    if (!length || length > MAX_HEADER_BYTES) return null;
    const json = Buffer.alloc(length);
    if (readSync(fd, json, 0, length, 4) !== length) return null;
    return parseBundle(JSON.parse(json.toString("utf8")));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 读目录格式的库（unified_bank.json + shared_detector.bin）的摘要。要解析整个 15 MB 的 JSON，
 * 所以只在 meta.json 丢了的时候用；平时摘要存在 meta.json 里。读不懂返回 null。
 */
export function readBankDir(dir) {
  try {
    const bank = JSON.parse(readFileSync(join(dir, REPO_BANK_FILE), "utf8"));
    if (typeof bank?.built_at !== "string" || !Array.isArray(bank.models)) return null;
    return { builtAt: bank.built_at, sha256: createHash("sha256").update(readFileSync(join(dir, DETECTOR_FILE))).digest("hex"), models: modelRows(bank.models) };
  } catch {
    return null;
  }
}

// 固定的伪随机数字：换上新数据前先让它评一次分，确认检测器真的能用。
function selfTest(detector) {
  let seed = 20261120;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return 1 + (seed % 355);
  };
  const outputs = [0, 1, 2].map(() => ({ text: Array.from({ length: 300 }, next).join(", "), expected_count: 300 }));
  const analysis = detector.analyze(outputs, { strict: false });
  if (!analysis || typeof analysis.decision !== "string") throw new BankError("新数据评不了分");
}

// Windows 上杀毒软件或索引服务会短暂占住刚写完的文件，改名偶尔要重试一下。
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (cause) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(cause?.code)) throw cause;
      await sleep(60 * (attempt + 1));
    }
  }
}

const remove = (path) => rm(path, { recursive: true, force: true }).catch(() => {});

/** 读响应的开头，直到出现 built_at 或读够上限为止，然后丢掉剩下的。 */
async function readBuiltAt(response) {
  if (!response.body) return BUILT_AT.exec(await response.text())?.[1] ?? null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < PROBE_READ_LIMIT) {
      const { done, value } = await reader.read();
      if (value) {
        bytes += value.length;
        text += decoder.decode(value, { stream: true });
      }
      const found = BUILT_AT.exec(text);
      if (found) return found[1];
      if (done) break;
    }
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * 把一个 URL 流式写进文件，超过 limit 字节就中止。返回 { bytes, sha256 }。
 * 限的是停顿（等响应头、等下一个分片各不超过 idleMs），不是总时长。
 */
async function downloadFile(doFetch, url, path, limit, timing) {
  const controller = new AbortController();
  const total = setTimeout(() => controller.abort(), timing.totalMs);
  const idle = (promise) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(timeoutError());
        controller.abort();
      }, timing.idleMs);
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (cause) => {
          clearTimeout(timer);
          reject(cause);
        },
      );
    });
  let reader;
  let handle;
  try {
    const response = await idle(doFetch(url, { signal: controller.signal, redirect: "follow", cache: "no-store" }));
    if (!response.ok) throw new BankError(`HTTP ${response.status}`);
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > limit) throw new BankError("文件过大");
    if (!response.body) throw new BankError("响应是空的");
    reader = response.body.getReader();
    handle = await open(path, "w");
    const digest = createHash("sha256");
    let bytes = 0;
    for (;;) {
      const { done, value } = await idle(reader.read());
      if (done) break;
      bytes += value.length;
      if (bytes > limit) throw new BankError("文件过大");
      digest.update(value);
      await handle.write(value);
    }
    if (!bytes) throw new BankError("文件是空的");
    return { bytes, sha256: digest.digest("hex") };
  } finally {
    clearTimeout(total);
    if (handle) await handle.close().catch(() => {});
    if (reader) reader.cancel().catch(() => {});
  }
}

const proxyFromEnv = () => (["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].some((name) => process.env[name] || process.env[name.toLowerCase()]) ? "env" : "none");

/**
 * openBank({ dataDir, sdk, sdkVersion?, fetch?, ttlMs?, now?, githubUrls?, limits?, timeouts? }) -> bank
 * sdk 是 loadSdk 返回的 sdk 模块（把 loadSdk 的整个返回值传进来也行）。
 * fetch 用于探测两个渠道和下载 github 渠道的文件；site 渠道的数据本体由 SDK 自己下载。ttlMs 默认 6 小时。
 */
export function openBank({ dataDir, sdk: sdkInput, sdkVersion, fetch: fetchImpl, ttlMs = DEFAULT_TTL_MS, now = Date.now, githubUrls = BANK_GITHUB_URLS, limits, timeouts } = {}) {
  const wrapped = sdkInput && typeof sdkInput.sdk === "object" && typeof sdkInput.version === "string";
  const sdk = wrapped ? sdkInput.sdk : sdkInput;
  if (!dataDir) throw new Error("openBank: dataDir is required.");
  if (typeof sdk?.loadDetector !== "function") throw new Error("openBank: sdk is required.");
  const version = sdkVersion ?? (wrapped ? sdkInput.version : sdkVersionOf(sdk));
  const caps = { ...BANK_LIMITS, ...(limits ?? {}) };
  const timing = { ...BANK_TIMEOUTS, ...(timeouts ?? {}) };
  const dir = join(String(dataDir), "bank");
  const metaFile = join(dir, "meta.json");
  // 两种格式各自的位置和备份位置。
  const place = {
    cache: { path: join(dir, "data.bin"), backup: join(dir, "data.bin.bak") },
    dir: { path: join(dir, "repo"), backup: join(dir, "repo.bak") },
  };
  const urls = {
    site: () => (Array.isArray(sdk.DEFAULT_DATA_URLS) ? sdk.DEFAULT_DATA_URLS.map(withSlash) : []),
    github: () => (Array.isArray(githubUrls) ? githubUrls.map(withSlash) : []),
  };
  const nameOf = (id) => BANK_CHANNELS.find((channel) => channel.id === id)?.name.zh ?? id;
  const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

  let detector = null;
  let loading = null;
  let checking = null;
  let error = null;
  let meta = { checkedAt: null, updatedAt: null, source: null, channel: null, format: null, header: null, channels: {}, retry: null };
  try {
    const saved = JSON.parse(readFileSync(metaFile, "utf8"));
    const state = (value) => ({
      url: typeof value?.url === "string" ? value.url : null,
      builtAt: typeof value?.builtAt === "string" ? value.builtAt : null,
      checkedAt: Number.isFinite(value?.checkedAt) ? value.checkedAt : null,
      error: typeof value?.error === "string" ? value.error : null,
      tried: (Array.isArray(value?.tried) ? value.tried : []).filter((item) => typeof item?.host === "string").map((item) => ({ host: item.host, reason: String(item.reason ?? "") })),
      via: typeof value?.via === "string" ? value.via : null,
      ms: Number.isFinite(value?.ms) ? value.ms : null,
    });
    meta = {
      checkedAt: Number.isFinite(saved?.checkedAt) ? saved.checkedAt : null,
      updatedAt: Number.isFinite(saved?.updatedAt) ? saved.updatedAt : null,
      source: typeof saved?.source === "string" ? saved.source : null,
      channel: BANK_CHANNELS.some((channel) => channel.id === saved?.channel) ? saved.channel : null,
      format: saved?.format === "cache" || saved?.format === "dir" ? saved.format : null,
      header: typeof saved?.header?.builtAt === "string" && Array.isArray(saved.header.models) ? { builtAt: saved.header.builtAt, sha256: saved.header.sha256 ?? null, models: modelRows(saved.header.models) } : null,
      channels: Object.fromEntries(BANK_CHANNELS.filter((channel) => saved?.channels?.[channel.id]).map((channel) => [channel.id, state(saved.channels[channel.id])])),
      retry: Number.isFinite(saved?.retry?.count) && Number.isFinite(saved?.retry?.since) && Number.isFinite(saved?.retry?.at) ? { count: saved.retry.count, since: saved.retry.since, at: saved.retry.at } : null,
    };
  } catch {
    // 还没有记录。
  }

  // 当前生效的库：以 meta.json 记的格式为准；记录丢了就看磁盘上有什么。
  const dirPresent = () => existsSync(join(place.dir.path, REPO_BANK_FILE)) && existsSync(join(place.dir.path, DETECTOR_FILE));
  const readActive = (kind) => (kind === "cache" ? readBankHeader(place.cache.path) : dirPresent() ? (meta.format === "dir" && meta.header ? meta.header : readBankDir(place.dir.path)) : null);
  let format = null;
  let header = null;
  for (const kind of meta.format === "dir" ? ["dir", "cache"] : ["cache", "dir"]) {
    header = readActive(kind);
    if (header) {
      format = kind;
      break;
    }
  }
  meta = { ...meta, format, header: format === "dir" ? header : null };
  // 缓存文件只可能来自 site 渠道（旧版本装的库没有记渠道）。
  if (format && !meta.channel) meta.channel = format === "cache" ? "site" : "github";
  if (!format) meta = { ...meta, channel: null, source: null };
  if (format && meta.updatedAt === null) {
    try {
      meta.updatedAt = Math.round(statSync(format === "cache" ? place.cache.path : join(place.dir.path, REPO_BANK_FILE)).mtimeMs);
    } catch {
      // 读不到修改时间就留空。
    }
  }

  /** 原子写 meta.json。must=true 时写不进去要抛出（换库时它是指向新库的指针）。 */
  const saveMeta = (must = false) => {
    try {
      mkdirSync(dir, { recursive: true });
      const staging = `${metaFile}.tmp-${token()}`;
      writeFileSync(staging, `${JSON.stringify(meta, null, 2)}\n`);
      try {
        renameSync(staging, metaFile);
      } catch (cause) {
        rmSync(staging, { force: true });
        throw cause;
      }
    } catch (cause) {
      // 平时记录写不进去不影响检测，只是下次启动会重新检查。
      if (must) throw cause;
    }
  };

  const stampOf = (value) => builtAtStamp(value);
  /** 上一次探测里 built_at 最新的渠道（并列时 site 在前）。 */
  const newestChannels = () => {
    const ranked = BANK_CHANNELS.map((channel) => ({ id: channel.id, stamp: stampOf(meta.channels[channel.id]?.builtAt) })).filter((entry) => !Number.isNaN(entry.stamp));
    const top = Math.max(...ranked.map((entry) => entry.stamp));
    return ranked.filter((entry) => entry.stamp === top).map((entry) => entry.id);
  };
  const channelList = () => {
    const newest = newestChannels();
    return BANK_CHANNELS.map((channel) => {
      const state = meta.channels[channel.id];
      return {
        id: channel.id,
        name: { ...channel.name },
        url: state?.url ?? urls[channel.id]()[0] ?? null,
        builtAt: state?.builtAt ?? null,
        checkedAt: state?.checkedAt ?? null,
        error: state?.error ?? null,
        newest: newest.includes(channel.id),
        // tried：没答上来的地址和原因（渠道整体成功时也可能有）；via：给出最新结果的主机；ms：它用了多久。
        tried: (state?.tried ?? []).map((item) => ({ ...item })),
        via: state?.via ?? null,
        ms: state?.ms ?? null,
      };
    });
  };

  /** 问一个地址：site 取 bundle.json；github 只取 unified_bank.json 的开头，从里面找 built_at。 */
  const askBase = async (id, base, signal) => {
    if (id === "site") {
      const response = await doFetch(`${base}bundle.json`, { signal, redirect: "follow", cache: "no-store" });
      if (!response.ok) throw new BankError(`HTTP ${response.status}`);
      const parsed = parseBundle(await response.json());
      if (!parsed) throw new BankError("bundle.json 里没有检测器哈希");
      if (Number.isNaN(stampOf(parsed.builtAt))) throw new BankError("bundle.json 里没有 built_at");
      return { builtAt: parsed.builtAt, sha256: parsed.sha256 };
    }
    const response = await doFetch(`${base}${REPO_BANK_FILE}`, {
      // identity：分段请求如果被压缩，拿到的是半截压缩流，解不出来。
      headers: { Range: `bytes=0-${PROBE_RANGE_BYTES - 1}`, "Accept-Encoding": "identity" },
      signal,
      redirect: "follow",
      cache: "no-store",
    });
    // 支持 Range 的回 206；不支持的回 200 和整个文件，那就读到 built_at 为止。
    if (!response.ok) throw new BankError(`HTTP ${response.status}`);
    const builtAt = await readBuiltAt(response);
    if (!builtAt || Number.isNaN(stampOf(builtAt))) throw new BankError("文件开头没有 built_at");
    return { builtAt, sha256: null };
  };

  const probeBase = async (id, base) => {
    const started = performance.now();
    try {
      const value = await withTimeout((signal) => askBase(id, base, signal), timing.probeMs);
      return { ok: true, base, ms: performance.now() - started, stamp: stampOf(value.builtAt), ...value };
    } catch (cause) {
      return { ok: false, base, host: hostOf(base), reason: failureReason(cause) };
    }
  };

  /**
   * 探测一个渠道：所有地址一起问，取答上来的里面最新的 built_at。
   * bases 是报了最新值的地址，快的在前；tried 是没答上来的地址。全部失败时整体再试一次。
   */
  const probeChannel = async (id) => {
    const bases = urls[id]();
    const round = () => Promise.all(bases.map((base) => probeBase(id, base)));
    let results = await round();
    if (bases.length && !results.some((result) => result.ok)) {
      await sleep(timing.retryDelayMs);
      results = await round();
    }
    const tried = results.filter((result) => !result.ok).map(({ host, reason }) => ({ host, reason }));
    const answered = results.filter((result) => result.ok);
    if (!answered.length) return { id, ok: false, tried };
    const top = Math.max(...answered.map((result) => result.stamp));
    const fastest = answered.filter((result) => result.stamp === top).sort((a, b) => a.ms - b.ms);
    // site 的各地址还要哈希一致才算同一版。
    const winners = fastest.filter((result) => result.sha256 === fastest[0].sha256);
    return { id, ok: true, builtAt: fastest[0].builtAt, stamp: top, sha256: fastest[0].sha256, bases: winners.map((result) => result.base), ms: Math.round(fastest[0].ms), tried };
  };

  /** 两个渠道一起探测；失败的渠道记下错误，不参与比较。返回探测成功的，最新的在前，并列时 site 在前。 */
  const probeAll = async () => {
    const results = await Promise.all(BANK_CHANNELS.map((channel) => probeChannel(channel.id)));
    const stamp = now();
    const channels = { ...meta.channels };
    for (const result of results) {
      channels[result.id] = result.ok
        ? { url: result.bases[0], builtAt: result.builtAt, checkedAt: stamp, error: null, tried: result.tried, via: hostOf(result.bases[0]), ms: result.ms }
        : { url: urls[result.id]()[0] ?? null, builtAt: null, checkedAt: stamp, error: describe("连接失败", result.tried), tried: result.tried, via: null, ms: null };
    }
    meta = { ...meta, channels };
    return results.filter((result) => result.ok).sort((a, b) => b.stamp - a.stamp || (a.id === "site" ? -1 : 1));
  };

  /** 从 site 安装：SDK 下载并写成缓存文件；每个地址单独试，这样知道数据到底来自哪里。 */
  const stageSite = async (candidate) => {
    const staged = `${place.cache.path}.new-${token()}`;
    const tried = [];
    for (const base of candidate.bases) {
      try {
        await remove(staged);
        const loaded = await sdk.loadDetector({ source: base, cache: staged, ttl: NO_REFRESH_TTL });
        const stagedHeader = readBankHeader(staged);
        if (!stagedHeader) throw new BankError("下载的数据写不进磁盘");
        // 装下来的必须就是刚才探测到的那一版。
        if (stagedHeader.sha256 !== candidate.sha256) throw new BankError("不是探测到的那一版");
        selfTest(loaded);
        return { staged, format: "cache", detector: loaded, header: stagedHeader, source: base, tried };
      } catch (cause) {
        tried.push({ host: hostOf(base), reason: failureReason(cause) });
      }
    }
    await remove(staged);
    throw Object.assign(new Error(describe("安装失败", tried)), { tried });
  };

  /** 从 github 安装：两个原始文件下到临时目录，核对 built_at，SDK 以本地目录载入。 */
  const stageGithub = async (candidate) => {
    const tried = [];
    for (const base of candidate.bases) {
      const staged = join(dir, `repo.new-${token()}`);
      try {
        await mkdir(staged, { recursive: true });
        await downloadFile(doFetch, `${base}${REPO_BANK_FILE}`, join(staged, REPO_BANK_FILE), caps.bankBytes, timing);
        const binary = await downloadFile(doFetch, `${base}${DETECTOR_FILE}`, join(staged, DETECTOR_FILE), caps.detectorBytes, timing);
        let bank;
        try {
          bank = JSON.parse(await readFile(join(staged, REPO_BANK_FILE), "utf8"));
        } catch {
          throw new BankError("文件内容不完整");
        }
        if (!Array.isArray(bank?.models)) throw new BankError("文件里没有模型列表");
        // 探测和下载之间仓库可能又更新了，CDN 也可能给出旧文件：不是探测到的那一版就不要。
        if (bank.built_at !== candidate.builtAt) throw new BankError("不是探测到的那一版");
        const loaded = await sdk.loadDetector({ source: staged });
        selfTest(loaded);
        return { staged, format: "dir", detector: loaded, header: { builtAt: bank.built_at, sha256: binary.sha256, models: modelRows(bank.models) }, source: base, tried };
      } catch (cause) {
        tried.push({ host: hostOf(base), reason: failureReason(cause) });
        await remove(staged);
      }
    }
    throw Object.assign(new Error(describe("安装失败", tried)), { tried });
  };

  /**
   * 把准备好的新库换上。顺序：旧的同格式库改名成备份 → 新库就位 → 写 meta.json（它是指针）。
   * 任何一步失败都退回原状并抛出。成功后只留一份备份：刚被换下来的那个库。
   */
  const activate = async (next, channel) => {
    const target = place[next.format];
    const other = place[next.format === "cache" ? "dir" : "cache"];
    const sameFormat = format === next.format;
    let parked = false;
    if (existsSync(target.path)) {
      if (sameFormat) {
        await rm(target.backup, { recursive: true, force: true });
        await renameWithRetry(target.path, target.backup);
        parked = true;
      } else {
        // 另一种格式生效期间留在这里的旧文件，不是当前的库。
        await rm(target.path, { recursive: true, force: true });
      }
    }
    const restore = async () => {
      await remove(target.path);
      if (parked) await renameWithRetry(target.backup, target.path).catch(() => {});
    };
    try {
      await renameWithRetry(next.staged, target.path);
    } catch (cause) {
      await restore();
      throw cause;
    }
    const previousMeta = meta;
    const stamp = now();
    meta = { ...meta, checkedAt: stamp, updatedAt: stamp, source: next.source, channel, format: next.format, header: next.format === "dir" ? next.header : null };
    try {
      saveMeta(true);
    } catch (cause) {
      meta = previousMeta;
      await restore();
      throw cause;
    }
    // 以下只是整理备份，失败不影响已经生效的新库。
    if (format && !sameFormat) {
      await remove(target.backup);
      await remove(other.backup);
      await renameWithRetry(other.path, other.backup).catch(() => {});
    } else {
      await remove(other.backup);
      await remove(other.path);
    }
    format = next.format;
    header = next.header;
    detector = next.detector;
  };

  const retryDue = (at = now()) => {
    const retry = meta.retry;
    return Boolean(retry) && retry.count < MAX_RETRIES && Number(at) - retry.at >= RETRY_AFTER_MS;
  };

  /**
   * 一次真正的检查结束后更新补查计数：没有出错的渠道就清零；
   * 否则在同一轮里加一，距这一轮开始已经满一个正常周期（ttlMs）则重新起算。
   */
  const settleRetry = () => {
    const at = now();
    if (!BANK_CHANNELS.some((channel) => meta.channels[channel.id]?.error)) meta = { ...meta, retry: null };
    else if (!meta.retry || at - meta.retry.since >= ttlMs) meta = { ...meta, retry: { count: 0, since: at, at } };
    else meta = { ...meta, retry: { count: meta.retry.count + 1, since: meta.retry.since, at } };
  };

  /** 探测 + 按需安装；返回要并进结果里的字段。 */
  const perform = async () => {
    mkdirSync(dir, { recursive: true });
    const found = await probeAll();
    if (!found.length) {
      error = `无法检查参考库更新：${BANK_CHANNELS.map((channel) => `${channel.name.zh}${meta.channels[channel.id]?.error ?? "连接失败"}`).join("；")}`;
      return { channel: null, error };
    }
    // 只装比现有更新的；built_at 相同的话，只有 site 公布的检测器哈希与本地不同才重装。绝不降级。
    const installed = header ? stampOf(header.builtAt) : null;
    const eligible = found.filter((candidate) => {
      if (!header || Number.isNaN(installed)) return true;
      if (candidate.stamp > installed) return true;
      return candidate.stamp === installed && candidate.id === "site" && Boolean(header.sha256) && candidate.sha256 !== header.sha256;
    });
    if (!eligible.length) {
      meta = { ...meta, checkedAt: now() };
      error = null;
      return { channel: found[0].id };
    }

    const failures = [];
    for (const candidate of eligible) {
      let staged = null;
      try {
        const next = candidate.id === "site" ? await stageSite(candidate) : await stageGithub(candidate);
        staged = next.staged;
        await activate(next, candidate.id);
        staged = null;
        error = null;
        if (next.tried.length) {
          // 换了地址才装上：前面没成的地址也留给界面看。
          const state = meta.channels[candidate.id];
          meta = { ...meta, channels: { ...meta.channels, [candidate.id]: { ...state, tried: [...(state?.tried ?? []), ...next.tried] } } };
        }
        return { changed: true, channel: candidate.id };
      } catch (cause) {
        // 装不上也记在这个渠道上：界面看得到，retryDue 也会因此安排补查。
        const tried = Array.isArray(cause?.tried) ? cause.tried : [{ host: hostOf(candidate.bases[0]), reason: failureReason(cause) }];
        const text = describe("安装失败", tried);
        const state = meta.channels[candidate.id];
        meta = { ...meta, channels: { ...meta.channels, [candidate.id]: { ...state, error: text, tried: [...(state?.tried ?? []), ...tried] } } };
        failures.push(`${nameOf(candidate.id)}${text}`);
      } finally {
        if (staged) await remove(staged);
      }
    }
    // 失败的检查不刷新检查时间，下次还会再试。
    error = `参考库更新失败：${failures.join("；")}`;
    return { channel: found[0].id, error };
  };

  const runCheck = async (force) => {
    const previousBuiltAt = header?.builtAt ?? null;
    const outcome = (fields) => ({ changed: false, builtAt: header?.builtAt ?? null, previousBuiltAt, channel: newestChannels()[0] ?? null, channels: channelList(), ...fields });
    try {
      // 有渠道出错、到了补查时间的话，普通检查也不受 TTL 限制。
      if (header && !force && meta.checkedAt !== null && now() - meta.checkedAt < ttlMs && !retryDue()) return outcome({ skipped: true });
      const fields = await perform();
      settleRetry();
      saveMeta();
      return outcome(fields);
    } catch (cause) {
      error = failureReason(cause);
      return outcome({ error });
    }
  };

  const loadActive = async () => {
    mkdirSync(dir, { recursive: true });
    // 正在进行的检查可能马上就把库换掉：等它结束再读磁盘。
    if (checking) await checking;
    if (detector) return detector;
    if (format) {
      try {
        // 缓存文件：source 传空数组，这样文件坏了时 SDK 会报错，而不是自己悄悄去默认地址重新下载。
        const loaded = format === "cache" ? await sdk.loadDetector({ source: [], cache: place.cache.path, ttl: NO_REFRESH_TTL }) : await sdk.loadDetector({ source: place.dir.path });
        // 载入期间如果有一次检查换上了新库，以新库为准。
        detector ??= loaded;
        error = null;
        return detector;
      } catch {
        if (detector) return detector;
        // 磁盘上的库坏了：当作没装过，下面重新从两个渠道里挑。
        format = null;
        header = null;
      }
    }
    const result = await bank.check({ force: true });
    if (!detector) throw new Error(result.error || "参考库不可用");
    return detector;
  };

  const bank = {
    /**
     * 懒加载并缓存检测器。本地没有数据时先探测两个渠道，装较新的那个（几 MB 到十几 MB）。
     * 失败会抛出，下次调用重试。
     */
    detector() {
      if (detector) return Promise.resolve(detector);
      loading ??= loadActive()
        .catch((cause) => {
          error = message(cause);
          throw cause;
        })
        .finally(() => {
          loading = null;
        });
      return loading;
    },

    /**
     * 同步返回当前状态。loaded：检测器是否已在内存里；cached：磁盘上是否有可读的数据。
     * channel：当前的库来自哪个渠道；channels：两个渠道上一次探测的结果。
     * proxy：环境变量里有没有配代理（'env' | 'none'）。纯 Node 下全局 fetch 只有在进程启动时带了
     * NODE_USE_ENV_PROXY 才走代理，界面可以据此给提示；magpie 的 Bun 宿主本身就认 HTTPS_PROXY。
     */
    info() {
      return {
        loaded: Boolean(detector),
        cached: Boolean(header),
        builtAt: header?.builtAt ?? detector?.builtAt ?? null,
        sha256: header?.sha256 ?? null,
        models: (header?.models ?? []).map((row) => ({ ...row })),
        checkedAt: meta.checkedAt,
        updatedAt: meta.updatedAt,
        source: meta.source,
        sdkVersion: version ?? null,
        hasBackup: existsSync(place.cache.backup) || existsSync(place.dir.backup),
        channel: header ? meta.channel : null,
        format,
        channels: channelList(),
        proxy: proxyFromEnv(),
        ...(error ? { error } : {}),
      };
    },

    /**
     * 探测两个渠道，装 built_at 较新的那个（并列选 site，下载小）；不比现有的新就什么都不做。
     * 选中的渠道装不上时，另一个渠道如果也比现有的新就改用它；都不行则保留现有的库。
     * 同一时刻只跑一次检查，重复调用拿到同一个结果。不抛异常。
     * -> { changed, builtAt, previousBuiltAt, channel, channels, skipped?, error? }
     *    channel：这次装上的渠道；没有安装时是探测到最新的那个渠道；两个都探测失败为 null。
     */
    check({ force = false } = {}) {
      checking ??= runCheck(Boolean(force)).finally(() => {
        checking = null;
      });
      return checking;
    },

    /**
     * 上一次检查留下了出错的渠道、而且该补查了吗？（见文件头的说明。）
     * 参数是当前时间的毫秒数，不传则用 openBank 的 now()。
     */
    retryDue(at) {
      return retryDue(at === undefined || at === null ? now() : Number(at));
    },

    /**
     * 评分。检测器已载入时同步返回 Analysis；还没载入时返回 Promise<Analysis>（先载入再评分）。
     * 调用方统一写 `await bank.analyze(...)` 即可。outputs 不合法（不是 1–3 条）时抛出 SDK 的错误。
     */
    analyze(outputs, { strict = false } = {}) {
      const run = (loaded) => loaded.analyze(outputs, { strict: Boolean(strict) });
      return detector ? run(detector) : bank.detector().then(run);
    },
  };
  return bank;
}
