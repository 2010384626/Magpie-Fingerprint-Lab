// 存储：state.json（设置、供应商、预设、覆盖、定时、客户端预设、通知）、secrets.json（手动供应商的密钥）、
// runs/<id>.json（每次检测一份）和 runs-index.json（摘要行）。
// 写入一律“临时文件 + rename”；state 和索引合并到 ≤250ms 一次，close 时 flush。

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BUILTIN_PRESET_IDS, builtinPresets, normalizeConfig, sanitizePatch } from "./presets.mjs";
import { repairNotify } from "./notify.mjs";
import { repairAutoOff } from "./autooff.mjs";
import { repairCaps } from "./caps/bank.mjs";

export const SCHEMA = 1;
export const SAVE_DELAY_MS = 250;

export const DEFAULT_SETTINGS = Object.freeze({
  theme: "auto",
  lang: "auto",
  autoSyncProviders: true,
  bankAutoUpdate: true,
  sdkAutoUpdate: true,
  bankCheckHours: 6,
  keepRuns: 2000,
  defaultPresetId: BUILTIN_PRESET_IDS[0],
  concurrency: 2,
  retries: 0, // 上游临时出错时每个样本自动重试几次，0 = 不重试（默认关）
  bankField: "index",
  exportDir: "", // 空 = 电脑的“下载”文件夹
  offProviders: "hide", // 在 magpie 里停用的供应商：hide 不列出（默认）、gray 置灰列出（只能看，不能测）
});

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const validRunId = (id) => typeof id === "string" && RUN_ID.test(id);
export const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${randomBytes(5).toString("hex")}`;

const ACTIVE = new Set(["queued", "running"]);
const ACCEPTED = new Set(["done", "capped"]);
export const sampleAccepted = (sample) => Boolean(sample && ACCEPTED.has(sample.state));

// 只收认识的设置项；值不合法就忽略那一项。
export function proxyUrlOk(value) {
  if (typeof value !== "string" || value.length > 512) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function sanitizeSettings(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  if (["auto", "light", "dark"].includes(input.theme)) out.theme = input.theme;
  if (["auto", "zh", "en"].includes(input.lang)) out.lang = input.lang;
  if (["index", "moire", "fall"].includes(input.bankField)) out.bankField = input.bankField;
  if (["hide", "gray"].includes(input.offProviders)) out.offProviders = input.offProviders;
  for (const name of ["autoSyncProviders", "bankAutoUpdate", "sdkAutoUpdate"]) {
    if (typeof input[name] === "boolean") out[name] = input[name];
  }
  const number = (name, min, max, integer = true) => {
    if (input[name] === undefined) return;
    const value = Number(input[name]);
    if (!Number.isFinite(value) || value < min || value > max) return;
    out[name] = integer ? Math.round(value) : value;
  };
  number("bankCheckHours", 1, 720, false);
  number("keepRuns", 10, 100000);
  number("concurrency", 1, 16);
  number("retries", 0, 3);
  // 导出目录在 server 里单独校验（要能建、能写），这里只收字符串。
  if (typeof input.exportDir === "string" && input.exportDir.length <= 1024) out.exportDir = input.exportDir;
  if (typeof input.artDir === "string" && input.artDir.length <= 1024) out.artDir = input.artDir;
  if (typeof input.defaultPresetId === "string" && input.defaultPresetId.length <= 80) out.defaultPresetId = input.defaultPresetId;
  // 检测代理：env 跟随环境变量（默认）、custom 用 proxyUrl、off 直连。对插件全局生效（旧版的 proxyOverrides 不再读取）。
  if (["env", "custom", "off"].includes(input.proxyMode)) out.proxyMode = input.proxyMode;
  if (typeof input.proxyUrl === "string" && (input.proxyUrl === "" || proxyUrlOk(input.proxyUrl))) out.proxyUrl = input.proxyUrl;
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

let serial = 0;
// Windows 上目标文件被别的进程（杀毒、索引）短暂占用时 rename 会失败：重试几次，最后退回直接写。
function writeAtomic(file, text, mode) {
  const temp = `${file}.${process.pid}.${serial++}.tmp`;
  const options = mode ? { encoding: "utf8", mode } : { encoding: "utf8" };
  writeFileSync(temp, text, options);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(temp, file);
      return;
    } catch {
      // 再试。
    }
  }
  try {
    writeFileSync(file, text, options);
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* 留一个临时文件不要紧 */ }
  }
}

const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);

function repairPreset(preset) {
  return {
    ...preset,
    id: String(preset.id || newId("preset")),
    name: String(preset.name || "预设"),
    builtin: Boolean(preset.builtin),
    config: normalizeConfig(preset.config),
  };
}

// 补齐缺的字段、丢掉形状不对的条目；旧版本或手改过的 state.json 也能读。
export function repairState(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const state = {
    schema: SCHEMA,
    seeded: Boolean(input.seeded),
    settings: { ...DEFAULT_SETTINGS, ...sanitizeSettings(input.settings) },
    providers: list(input.providers).filter((p) => typeof p.id === "string" && p.id),
    // 供应商的显示顺序：null = 跟随 magpie；数组 = 用户在插件里自定的顺序（供应商 id）。
    providerOrder: Array.isArray(input.providerOrder) ? [...new Set(input.providerOrder.filter((id) => typeof id === "string" && id))] : null,
    // 在 magpie 里停用、因而不列出的供应商（同步时重建）：[{ id, name }]。
    hiddenProviders: list(input.hiddenProviders).filter((entry) => typeof entry.id === "string" && entry.id).map((entry) => ({
      id: entry.id,
      name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
      kind: entry.kind === "key" ? "key" : "gateway",
      models: Array.isArray(entry.models) ? entry.models.filter((id) => typeof id === "string" && id).slice(0, 2000) : [],
    })),
    // magpie 的路由分组（同步时重建，只有数据）。
    groups: list(input.groups).filter((g) => typeof g.id === "string" && g.id && Array.isArray(g.members)),
    presets: list(input.presets).map(repairPreset),
    overrides: list(input.overrides).map((rule) => ({
      ...rule,
      id: String(rule.id || newId("ovr")),
      providerId: String(rule.providerId || ""),
      model: String(rule.model || ""),
      patch: sanitizePatch(rule.patch),
    })),
    // 覆盖规则按列表顺序从上到下叠加（"list"）。旧版本先叠供应商级、再叠模型级：第一次读到时按这个先后稳定地排一次，效果不变。
    overrideOrder: "list",
    schedules: list(input.schedules).filter((s) => typeof s.id === "string" && s.id),
    clients: list(input.clients).filter((c) => typeof c.id === "string" && c.id),
    // 通知设置（不含密钥，密钥在 secrets.json）；默认关闭。
    notify: repairNotify(input.notify),
    // 能力实测的自定义题库（内置题目不存这里）。
    caps: repairCaps(input.caps),
    // 自动禁用：设置、插件停用中的渠道、连续不足的计数（管理密钥在 secrets.json）。
    autoOff: repairAutoOff(input.autoOff),
  };
  if (input.overrideOrder !== "list") state.overrides = [...state.overrides.filter((rule) => !rule.model), ...state.overrides.filter((rule) => rule.model)];
  for (const provider of state.providers) {
    provider.keys = list(provider.keys).map((key) => ({ id: String(key.id || ""), name: String(key.name || ""), hint: String(key.hint || ""), off: Boolean(key.off),
      ...(Number.isInteger(key.concurrency) && key.concurrency > 0 ? { concurrency: key.concurrency } : {}),
      // 订阅账号（acct:<邮箱>）：重启后也要认得出来，不然没开自动同步时账号选择会消失。
      ...(key.account === true ? { account: true } : {}),
      ...(typeof key.plan === "string" && key.plan ? { plan: key.plan.slice(0, 40) } : {}) }));
    provider.models = list(provider.models).filter((m) => typeof m.id === "string");
    provider.endpoints = provider.endpoints && typeof provider.endpoints === "object" ? provider.endpoints : {};
    provider.off = Boolean(provider.off);
  }
  // 内置预设只在第一次运行时放进去；之后被删掉的不会自己回来。
  if (!state.seeded) {
    const have = new Set(state.presets.map((preset) => preset.id));
    for (const preset of builtinPresets()) if (!have.has(preset.id)) state.presets.push(preset);
    state.seeded = true;
  }
  if (!state.presets.some((preset) => preset.id === state.settings.defaultPresetId)) {
    state.settings.defaultPresetId = state.presets[0]?.id || "";
  }
  return state;
}

const firstError = (run) => {
  for (const round of run.rounds || []) {
    for (const sample of round.samples || []) if (sample?.error) return String(sample.error);
  }
  return "";
};

// Run → 摘要行。看板、列表、趋势只读这个。
export function rowOf(run) {
  const samples = (run.rounds || []).flatMap((round) => round.samples || []);
  const top = run.verdict?.top || null;
  const started = run.startedAt ?? run.createdAt;
  const row = {
    id: run.id,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? null,
    status: run.status,
    origin: run.origin,
    scheduleId: run.scheduleId ?? null,
    batchId: run.batchId ?? null,
    providerId: run.target?.providerId ?? "",
    providerName: run.target?.providerName ?? "",
    model: run.target?.model ?? "",
    api: run.api ?? "",
    client: run.client ?? "",
    presetName: run.presetName ?? "",
    rounds: run.config?.rounds ?? (run.rounds || []).length,
    verdict: run.verdict?.verdict ?? null,
    // 上游说模型不存在（疑似下线）时为 "model-gone"。
    cause: run.verdict?.cause ?? null,
    top: top?.model ?? run.analysis?.prediction ?? null,
    topName: top?.display_name ?? run.analysis?.prediction_name ?? "",
    probability: run.verdict?.probability ?? run.analysis?.probability ?? null,
    validSamples: samples.filter(sampleAccepted).length,
    elapsedMs: run.finishedAt && started ? Math.max(0, run.finishedAt - started) : null,
    bankBuiltAt: run.bank?.builtAt ?? null,
    // 用的是哪把密钥（编号，不是密钥）：分组里点名了密钥的成员只认同一把密钥的记录。
    keyId: run.target?.keyId ?? null,
    // 作为路由分组的成员被检测时：哪个分组、哪个成员。普通检测为 null。
    groupId: run.group?.id ?? null,
    groupName: run.group?.name ?? null,
    memberRef: run.group?.ref ?? null,
  };
  // 没有排名（不可评分、不像模型的回答）时 SDK 的 prediction_name 是一句说明，不是模型名。
  if (!row.top) {
    row.top = null;
    row.topName = "";
  }
  const error = run.error || (row.verdict === "failed" ? run.verdict?.reason || firstError(run) : "");
  if (error) row.error = String(error).slice(0, 500);
  if (run.protocolIssue) row.protocolIssue = run.protocolIssue;
  return row;
}

// guard：返回“这个数据目录现在是否仍由本实例写入”（服务用 service.lock 判定）。一旦答否，本存储永久只读，并回调 onLost 一次。
// 存储只在拿到锁之后才打开，所以内存里的状态一定是当上主实例之后从磁盘现读的，不会把别人当主实例时读到的旧缓存写回去。
export function openStore({ dataDir, log = () => {}, now = Date.now, guard, onLost }) {
  if (guard && !guard()) throw new Error("the data directory is owned by another running instance");
  let readonly = false;
  const canWrite = () => {
    if (readonly) return false;
    if (!guard || guard()) return true;
    readonly = true;
    log("warn", "another instance took over the data directory; this one stopped writing");
    try {
      onLost?.();
    } catch {
      // 回调出错不影响这里。
    }
    return false;
  };
  const stateFile = join(dataDir, "state.json");
  const secretsFile = join(dataDir, "secrets.json");
  const indexFile = join(dataDir, "runs-index.json");
  const runsDir = join(dataDir, "runs");
  mkdirSync(runsDir, { recursive: true });

  const runFile = (id) => join(runsDir, `${id}.json`);

  // ---- state.json ----
  let rawState = readJson(stateFile);
  if (rawState === undefined && existsSync(stateFile)) {
    // 读不出来：留一份原件，从头开始。
    const kept = `${stateFile}.corrupt-${now()}`;
    try { renameSync(stateFile, kept); } catch { /* 留不下来也继续 */ }
    log("warn", `state.json could not be read; starting fresh (the old file was kept as ${kept})`);
  }
  const state = repairState(rawState);

  let stateTimer = null;
  let indexTimer = null;
  let closed = false;
  // 只有真的改过才落盘：一个什么都没做就退出的实例不该重写文件。
  let stateDirty = false;
  let indexDirty = false;

  const writeState = () => {
    stateDirty = false;
    if (!canWrite()) return;
    try {
      writeAtomic(stateFile, JSON.stringify(state, null, 1), 0o600);
    } catch (error) {
      log("error", `saving state.json failed: ${error?.message || error}`);
    }
  };
  const save = () => {
    stateDirty = true;
    if (closed) return writeState();
    if (stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      writeState();
    }, SAVE_DELAY_MS);
    stateTimer.unref?.();
  };

  // ---- runs-index.json ----
  let rows = [];
  const byId = new Map();
  const setRows = (next) => {
    rows = next;
    byId.clear();
    for (const row of rows) byId.set(row.id, row);
  };
  const writeIndex = () => {
    indexDirty = false;
    if (!canWrite()) return;
    try {
      writeAtomic(indexFile, JSON.stringify(rows));
    } catch (error) {
      log("error", `saving runs-index.json failed: ${error?.message || error}`);
    }
  };
  const saveIndex = () => {
    indexDirty = true;
    if (closed) return writeIndex();
    if (indexTimer) return;
    indexTimer = setTimeout(() => {
      indexTimer = null;
      writeIndex();
    }, SAVE_DELAY_MS);
    indexTimer.unref?.();
  };

  const getRun = (id) => {
    if (!validRunId(id)) return null;
    const run = readJson(runFile(id));
    return run && typeof run === "object" && run.id === id ? run : null;
  };

  const loadedIndex = readJson(indexFile);
  if (Array.isArray(loadedIndex)) {
    setRows(loadedIndex.filter((row) => row && validRunId(row.id)));
  } else {
    // 索引没了或坏了：从逐条记录重建。
    const rebuilt = [];
    let names = [];
    try { names = readdirSync(runsDir); } catch { /* 空目录 */ }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const run = getRun(name.slice(0, -5));
      if (run) rebuilt.push(rowOf(run));
    }
    rebuilt.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    setRows(rebuilt);
    if (rebuilt.length || existsSync(indexFile)) {
      log("warn", `runs-index.json was missing or unreadable; rebuilt ${rebuilt.length} rows from run files`);
      writeIndex();
    }
  }

  const upsertRow = (row) => {
    const at = byId.has(row.id) ? rows.findIndex((item) => item.id === row.id) : -1;
    if (at >= 0) rows[at] = row;
    else rows.push(row);
    byId.set(row.id, row);
    saveIndex();
  };

  const deleteRuns = (ids) => {
    const gone = new Set();
    for (const id of ids) {
      if (!validRunId(id) || !byId.has(id)) continue;
      if (canWrite()) {
        try { rmSync(runFile(id), { force: true }); } catch { /* 文件删不掉也把行去掉 */ }
      }
      gone.add(id);
    }
    if (gone.size) {
      setRows(rows.filter((row) => !gone.has(row.id)));
      saveIndex();
    }
    return [...gone];
  };

  // 超过 keepRuns 的旧记录删掉；还在排队 / 进行的不动。
  const prune = () => {
    const keep = state.settings.keepRuns;
    if (rows.length <= keep) return [];
    const sorted = [...rows].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const drop = [];
    for (const row of sorted) {
      if (rows.length - drop.length <= keep) break;
      if (!ACTIVE.has(row.status)) drop.push(row.id);
    }
    return deleteRuns(drop);
  };

  const saveRun = (run) => {
    if (!validRunId(run?.id)) throw new Error("invalid run id");
    if (canWrite()) writeAtomic(runFile(run.id), JSON.stringify(run));
    const row = rowOf(run);
    upsertRow(row);
    return row;
  };

  // 上次没跑完就退出的检测：标成“中断”。
  const interrupted = [];
  for (const row of [...rows]) {
    if (!ACTIVE.has(row.status)) continue;
    const run = getRun(row.id);
    if (!run) {
      upsertRow({ ...row, status: "interrupted", finishedAt: row.finishedAt ?? now() });
      continue;
    }
    run.status = "interrupted";
    run.finishedAt = run.finishedAt ?? now();
    for (const round of run.rounds || []) {
      round.samples = (round.samples || []).map((sample) => (
        sample && !["done", "capped", "rejected", "stopped"].includes(sample.state)
          ? { ...sample, state: "stopped", error: sample.error || "interrupted: the service stopped before this sample finished" }
          : sample
      ));
    }
    try {
      saveRun(run);
      interrupted.push(run.id);
    } catch (error) {
      log("error", `marking run ${run.id} as interrupted failed: ${error?.message || error}`);
    }
  }
  if (interrupted.length) log("info", `${interrupted.length} unfinished run(s) from the previous session were marked interrupted`);

  // ---- secrets.json ----
  const readSecrets = () => {
    const raw = readJson(secretsFile);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  };
  const writeSecrets = (secrets) => {
    if (!canWrite()) throw new Error("another instance owns the data directory");
    writeAtomic(secretsFile, JSON.stringify(secrets, null, 1), 0o600);
  };

  // 第一次运行，或修复改动了内容（补字段、把旧值归一化）：写回去。
  if (rawState === undefined || JSON.stringify(rawState) !== JSON.stringify(state)) writeState();

  return {
    dataDir,
    state,
    save,
    rows: () => rows,
    row: (id) => byId.get(id) || null,
    getRun,
    saveRun,
    deleteRuns,
    prune,
    readSecrets,
    writeSecrets,
    interrupted,
    flush() {
      if (stateTimer) { clearTimeout(stateTimer); stateTimer = null; }
      if (indexTimer) { clearTimeout(indexTimer); indexTimer = null; }
      if (stateDirty) writeState();
      if (indexDirty) writeIndex();
    },
    close() {
      this.flush();
      closed = true;
    },
    // 数据目录已经归别的实例：不再写任何东西（包括 close 时的 flush）。
    abandon() {
      readonly = true;
    },
    get readonly() {
      return readonly;
    },
  };
}

// ---- 单写者锁 ----
// <dataDir>/service.lock = { pid, port, startedAt, instance }（永不含接口口令）。同一个数据目录同一时刻只有一个实例能写。
// 存活判定靠 ping：持有者的 /api/ping 回应的是本服务的服务名、且 instance 相同才算存活。不设定时续期。
// probe(port) → 应答里的 instance 字符串；回应了但不是本服务 → ''；没应答 → null。
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// Windows 上刚删掉、别的进程还开着句柄的文件，紧接着创建会报这些错：稍后再试，不算失败。
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

export function createLock({ dataDir, instance, probe, now = Date.now }) {
  const file = join(dataDir, "service.lock");
  const takeover = `${file}.takeover`;

  // undefined = 没有锁文件；null = 读不懂（别人正写到一半，或是坏文件）；否则 { pid, port, startedAt, instance, raw }。
  const read = () => {
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      return error?.code === "ENOENT" ? undefined : null;
    }
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data.instance !== "string" || !data.instance || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return null;
      return { pid: data.pid, port: data.port, startedAt: data.startedAt, instance: data.instance, raw };
    } catch {
      return null;
    }
  };

  const alive = async (held) => {
    // 进程都不在了就不用问了（省掉连一个死端口的那一两秒）。
    if (Number.isInteger(held.pid) && held.pid > 0) {
      try {
        process.kill(held.pid, 0);
      } catch (error) {
        if (error?.code === "ESRCH") return false;
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const got = await probe(held.port);
      if (got === held.instance) return true;
      if (got !== null) return false; // 那个端口上现在是别的实例（或别的程序）
      if (attempt === 0) await pause(150);
    }
    return false;
  };

  // 替换一把失效的锁。同一时刻只让一个实例做“确认还是那把旧锁 → 删 → 建”这三步：
  // 否则 A 删旧建新之后，B 可能把 A 的新锁当成旧锁删掉。
  const replaceStale = (staleRaw, mine) => {
    try {
      writeFileSync(takeover, String(process.pid), { flag: "wx" });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      // 别人正在替换。替换只要几毫秒；放了 10 秒以上的是崩溃留下的，清掉。
      try {
        if (Date.now() - statSync(takeover).mtimeMs > 10000) rmSync(takeover, { force: true });
      } catch {
        // 已经被清掉了。
      }
      return false;
    }
    try {
      let current;
      try {
        current = readFileSync(file, "utf8");
      } catch {
        current = undefined;
      }
      if (current !== undefined && current !== staleRaw) return false; // 已经被别人换成新锁了：回去重新判断
      rmSync(file, { force: true });
      try {
        writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
        return true;
      } catch (error) {
        if (error?.code === "EEXIST" || TRANSIENT.has(error?.code)) return false;
        throw error;
      }
    } finally {
      try {
        rmSync(takeover, { force: true });
      } catch {
        // 留下的话 10 秒后会被清掉。
      }
    }
  };

  return {
    file,
    read,
    owns: () => read()?.instance === instance,
    // 持锁的实例换了端口（从临时端口接管到了想要的端口）：把锁里的端口改过来，别的实例才会把页面引到这里。
    retarget(port) {
      const held = read();
      if (!held || held.instance !== instance || held.port === port) return false;
      writeFileSync(file, JSON.stringify({ pid: process.pid, port, startedAt: held.startedAt, instance }), { mode: 0o600 });
      return true;
    },
    // → { primary: true } 或 { primary: false, port: <主实例的端口> }。谁的 'wx' 创建成功谁赢。
    async acquire(port) {
      const mine = JSON.stringify({ pid: process.pid, port, startedAt: now(), instance });
      let unreadable = 0;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
          return { primary: true };
        } catch (error) {
          if (TRANSIENT.has(error?.code) && attempt < 39) {
            await pause(40);
            continue;
          }
          if (error?.code !== "EEXIST") throw error;
        }
        const held = read();
        if (held === undefined) continue; // 刚好被删了：马上再抢
        let staleRaw;
        if (held === null) {
          // 可能正写到一半：等一等；一直读不懂就当坏文件处理。
          if (++unreadable < 5) {
            await pause(40);
            continue;
          }
          try {
            staleRaw = readFileSync(file, "utf8");
          } catch {
            continue;
          }
        } else {
          unreadable = 0;
          if (held.instance === instance) return { primary: true };
          if (await alive(held)) return { primary: false, port: held.port };
          staleRaw = held.raw;
        }
        if (replaceStale(staleRaw, mine)) return { primary: true };
        await pause(40 + Math.floor(Math.random() * 80));
      }
      const held = read();
      if (held && held.instance !== instance) return { primary: false, port: held.port };
      throw new Error("could not acquire service.lock in the data directory");
    },
    // 锁仍归本实例时才删除。
    release() {
      try {
        if (read()?.instance === instance) rmSync(file, { force: true });
      } catch {
        // 删不掉：下一个实例会发现它失效并替换。
      }
    },
  };
}
