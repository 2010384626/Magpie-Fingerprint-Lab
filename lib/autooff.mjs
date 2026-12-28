// 自动禁用：检测出“声称模型的置信度不足”时，通过 magpie 的管理接口把对应渠道（密钥 / 订阅账号，可选整个供应商）
// 停用一段时间；停用期间指定这个渠道复测，置信度恢复后再启用。
//
// - 管理接口在网关的 /v1/magpie/admin/ 下，要一把开了“管理 magpie”的网关密钥（只存在 secrets.json）。
// - 管理接口拒绝任何带 Origin / Sec-Fetch-* 的请求；Node 自带的 fetch 会加 sec-fetch-mode，所以这里用 node:http。
// - 停用整把密钥 / 账号时一律带时长（hours）：magpie 到点自己启用，插件没在运行也不会让渠道一直关着。
// - 默认只停用出问题的那个模型（scope "model"）：用 provider/accountmodels 把它从这把密钥 / 这个账号的可用模型里去掉，
//   其他模型照常可用。这一步 magpie 不会到点自己恢复，由插件到点放回去（插件没运行时等下次启动）；
//   去掉后一个模型都不剩时，改为停用整把密钥 / 账号。
// - 只动插件自己停用的渠道：用户手动停用的不接管；插件停用后用户手动启用了，就放弃这一条。
import { request as httpRequest } from "node:http";
import { gatewayAddr, ACCOUNT_PREFIX, maskKey } from "./providers.mjs";

const SECRETS_KEY = "__autooff";
const ADMIN = "/v1/magpie/admin/";

export const DEFAULT_AUTOOFF = Object.freeze({
  enabled: false,
  threshold: 50, // 声称模型的置信度低于这个（%）算不足
  restoreAt: 75, // 复测时达到这个（%）算恢复
  strikes: 2, // 连续几次不足才停用（第一次不足时立刻补测一轮确认）
  mode: "recover", // recover：直到恢复；timed：停用固定时长
  hours: 6, // timed 的时长
  maxHours: 24, // recover 的最长停用：到点 magpie 自己启用
  recheckMinutes: 60, // recover 时每隔多久复测
  passes: 2, // 连续几次恢复才启用
  sources: { schedule: true, checkup: true, manual: false },
  protectLast: true, // 不停用供应商里最后一个在用的密钥 / 账号
  wholeProvider: false, // 经网关、没指定账号的检测：允许停用整个供应商
  notify: true, // 停用 / 恢复时发通知（走通知设置里打开了“异常”/“恢复”的渠道）
  scope: "model", // model：只从这把密钥 / 账号的可用模型里去掉出问题的模型；channel：停用整把密钥 / 账号
});

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value, min, max, fallback, int = true) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return int ? Math.round(n) : n;
};

function cleanSettings(input, base = DEFAULT_AUTOOFF) {
  const src = isObject(input) ? input : {};
  const out = {
    enabled: typeof src.enabled === "boolean" ? src.enabled : base.enabled,
    threshold: num(src.threshold, 1, 99, base.threshold),
    restoreAt: num(src.restoreAt, 1, 100, base.restoreAt),
    strikes: num(src.strikes, 1, 5, base.strikes),
    mode: src.mode === "timed" || src.mode === "recover" ? src.mode : base.mode,
    hours: num(src.hours, 0.25, 720, base.hours, false),
    maxHours: num(src.maxHours, 1, 720, base.maxHours, false),
    recheckMinutes: num(src.recheckMinutes, 10, 1440, base.recheckMinutes),
    passes: num(src.passes, 1, 5, base.passes),
    sources: { ...base.sources },
    protectLast: typeof src.protectLast === "boolean" ? src.protectLast : base.protectLast,
    wholeProvider: typeof src.wholeProvider === "boolean" ? src.wholeProvider : base.wholeProvider,
    notify: typeof src.notify === "boolean" ? src.notify : base.notify,
    scope: src.scope === "model" || src.scope === "channel" ? src.scope : base.scope,
  };
  if (isObject(src.sources)) for (const name of Object.keys(DEFAULT_AUTOOFF.sources)) if (typeof src.sources[name] === "boolean") out.sources[name] = src.sources[name];
  if (out.restoreAt < out.threshold) out.restoreAt = out.threshold;
  return out;
}

const cleanEntry = (raw) => ({
  id: String(raw.id),
  level: ["key", "account", "provider"].includes(raw.level) ? raw.level : "key",
  providerId: String(raw.providerId || ""),
  magpieId: String(raw.magpieId || raw.providerId || ""),
  providerName: String(raw.providerName || raw.providerId || ""),
  ref: String(raw.ref || ""),
  label: String(raw.label || ""),
  model: String(raw.model || ""),
  presetId: typeof raw.presetId === "string" ? raw.presetId : "",
  mode: raw.mode === "timed" ? "timed" : "recover",
  at: Number(raw.at) || 0,
  until: Number(raw.until) || 0,
  confidence: Number.isFinite(raw.confidence) ? raw.confidence : null,
  top: typeof raw.top === "string" ? raw.top : "",
  runId: typeof raw.runId === "string" ? raw.runId : "",
  passes: Number(raw.passes) || 0,
  nextCheckAt: Number(raw.nextCheckAt) || 0,
  // scope "model"：只去掉了这个模型。snapshot = 停用前这把密钥 / 账号的可用模型（null = 全部），offered = 当时 magpie 列出的模型。
  ...(raw.scope === "model" ? {
    scope: "model",
    snapshot: Array.isArray(raw.snapshot) ? raw.snapshot.filter((id) => typeof id === "string").slice(0, 2000) : null,
    offered: Array.isArray(raw.offered) ? raw.offered.filter((id) => typeof id === "string").slice(0, 2000) : [],
    ...(raw.lifted === true ? { lifted: true } : {}),
  } : {}),
  ...(Number(raw.lastCheckAt) ? { lastCheckAt: Number(raw.lastCheckAt) } : {}),
  ...(Number.isFinite(raw.lastConfidence) ? { lastConfidence: raw.lastConfidence } : {}),
  ...(typeof raw.lastRunId === "string" && raw.lastRunId ? { lastRunId: raw.lastRunId } : {}),
});

// state.json 里的 autoOff：设置 + 插件停用中的渠道 + 连续不足的计数。
export function repairAutoOff(raw) {
  const input = isObject(raw) ? raw : {};
  const entries = (Array.isArray(input.entries) ? input.entries : []).filter((entry) => isObject(entry) && typeof entry.id === "string" && entry.id && entry.providerId).map(cleanEntry);
  const counts = {};
  if (isObject(input.counts)) {
    for (const [key, value] of Object.entries(input.counts)) if (isObject(value) && Number(value.count) > 0) counts[key] = { count: Number(value.count), at: Number(value.at) || 0 };
  }
  return { ...cleanSettings(input), entries, counts };
}

const readKey = (store) => {
  const all = store.readSecrets();
  return isObject(all[SECRETS_KEY]) && typeof all[SECRETS_KEY].adminKey === "string" ? all[SECRETS_KEY].adminKey : "";
};

// 给界面看的：密钥只给掩码。
export function publicAutoOff(store) {
  const { counts, ...rest } = store.state.autoOff;
  const key = readKey(store);
  return { ...rest, keySaved: Boolean(key), keyHint: key ? maskKey(key) : "" };
}

export function saveAutoOff(store, body) {
  if (!isObject(body)) throw Object.assign(new Error("a JSON object is required"), { status: 400 });
  const current = store.state.autoOff;
  const settings = cleanSettings(body, current);
  if (typeof body.adminKey === "string" || body.clearKey === true) {
    const secrets = store.readSecrets();
    const value = typeof body.adminKey === "string" ? body.adminKey.trim() : "";
    if (value && value.length > 400) throw Object.assign(new Error("the key is too long"), { status: 400 });
    if (body.clearKey === true || value) {
      if (value) secrets[SECRETS_KEY] = { adminKey: value };
      else delete secrets[SECRETS_KEY];
      store.writeSecrets(secrets);
    }
  }
  Object.assign(current, settings);
  store.save();
  return publicAutoOff(store);
}

// 声称的模型的置信度（0–1）；判断不了（失败、不在库内、模型下线、没有置信度）时 null，不计入。
export function claimedConfidence(run) {
  const verdict = run?.verdict;
  if (!verdict || run.status !== "done" || verdict.cause === "model-gone") return null;
  if (verdict.verdict === "match" || verdict.verdict === "weak") return typeof verdict.probability === "number" ? verdict.probability : null;
  if (verdict.verdict === "family" || verdict.verdict === "mismatch") return typeof verdict.claimedProbability === "number" ? verdict.claimedProbability : 0;
  return null;
}

const strikeKey = (run) => `${run.target.providerId}|${run.target.model}|${run.target.keyId || ""}`;
const pct = (value) => (value === null || value === undefined ? "—" : `${Math.round(value * 100)}%`);

export function createAutoOff({ store, runs, notifier = null, emit = () => {}, log = () => {}, now = Date.now, configDir, request = httpRequest, tickMs = 30000 } = {}) {
  const state = () => store.state;
  const conf = () => state().autoOff;
  const pending = new Map(); // 复测检测 id → { kind: "confirm" | "recheck", entryId?, strike? }
  const busy = new Set(); // 正在处理的渠道（避免同一渠道并发停用 / 启用）

  // ---- 管理接口 ----
  function admin(method, path, body, keyOverride) {
    const key = keyOverride || readKey(store);
    if (!key) return Promise.reject(Object.assign(new Error("未设置管理密钥"), { code: "no-key" }));
    const [host, port] = splitAddr(gatewayAddr(configDir));
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = request({
        host, port, method, path: `${ADMIN}${path}`,
        headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) },
        timeout: 15000,
      }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            // 不是 JSON。
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
          const message = json?.error?.message || json?.message || json?.error || text || `HTTP ${res.statusCode}`;
          reject(Object.assign(new Error(String(message).slice(0, 300)), { status: res.statusCode, code: json?.error?.code || json?.code || "" }));
        });
      });
      req.on("timeout", () => req.destroy(new Error("magpie 管理接口超时")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function test(keyOverride) {
    try {
      await admin("GET", "providers", undefined, typeof keyOverride === "string" && keyOverride.trim() ? keyOverride.trim() : undefined);
      return { ok: true };
    } catch (error) {
      const reason = error.code === "no-key" ? "no-key" : error.status === 401 ? "unauthorized" : error.status === 403 ? "forbidden" : error.status === 404 ? "unsupported" : "error";
      return { ok: false, reason, error: String(error.message || error).slice(0, 300) };
    }
  }

  // ---- 渠道 ----
  // 一次检测对应的 magpie 渠道：{ level, providerId, magpieId, providerName, ref, label } 或 { skip }。
  function channelOf(run) {
    const provider = state().providers.find((item) => item.id === run.target.providerId);
    if (!provider) return { skip: "provider-unknown" };
    if (provider.source !== "magpie") return { skip: "not-magpie" };
    const base = { providerId: provider.id, magpieId: provider.magpieId || provider.id, providerName: provider.name || provider.id };
    const keyId = run.target.keyId;
    if (provider.kind === "key") {
      if (!keyId) return { skip: "no-key" };
      return { ...base, level: "key", ref: keyId, label: run.target.keyHint || keyId };
    }
    if (keyId && keyId.startsWith(ACCOUNT_PREFIX)) return { ...base, level: "account", ref: keyId.slice(ACCOUNT_PREFIX.length), label: keyId.slice(ACCOUNT_PREFIX.length) };
    if (conf().wholeProvider) return { ...base, level: "provider", ref: "", label: "" };
    return { skip: "no-account" };
  }
  const channelId = (channel) => `${channel.level}|${channel.magpieId}|${channel.ref}`;

  // 这个渠道在插件看来是不是停用着（以最近一次同步为准）。
  function isOff(channel) {
    const provider = state().providers.find((item) => item.id === channel.providerId);
    if (channel.level === "provider") return !provider || (state().hiddenProviders || []).some((entry) => entry.id === channel.providerId);
    if (!provider) return false;
    const key = (provider.keys || []).find((item) => (channel.level === "account" ? item.id === `${ACCOUNT_PREFIX}${channel.ref}` : item.id === channel.ref));
    return Boolean(key?.off);
  }

  function lastOneOn(channel) {
    const provider = state().providers.find((item) => item.id === channel.providerId);
    const same = (provider?.keys || []).filter((key) => (channel.level === "account" ? key.account : !key.account));
    return same.filter((key) => !key.off).length <= 1;
  }

  // ---- 只停用一个模型（provider/accountmodels） ----
  const lower = (value) => String(value ?? "").trim().toLowerCase();
  const sameModel = (a, b) => lower(a) === lower(b);
  const uniq = (list) => {
    const seen = new Set();
    return list.filter((id) => typeof id === "string" && id && !seen.has(lower(id)) && seen.add(lower(id)));
  };
  async function adminProvider(magpieId) {
    const data = await admin("GET", "providers");
    const list = Array.isArray(data?.providers) ? data.providers : Array.isArray(data) ? data : [];
    return list.find((item) => item && item.id === magpieId) || null;
  }
  // magpie 里这把密钥 / 这个账号的可用模型；null = 没限制（全部可用）。
  const allowOf = (provider, ref) => {
    const map = provider?.accountModels && typeof provider.accountModels === "object" ? provider.accountModels : {};
    const list = map[lower(ref)] ?? map[ref];
    return Array.isArray(list) && list.length ? list : null;
  };
  const setModels = (entry, allow) => admin("POST", "provider/accountmodels", { id: entry.magpieId, account: entry.ref, allow, offered: entry.offered || [] });

  // 把模型从可用列表里去掉（以 magpie 现在的列表为准，用户期间改过的别的模型不动）。返回 false = 去掉后一个不剩。
  async function narrow(entry) {
    const provider = await adminProvider(entry.magpieId);
    if (!provider) throw new Error(`magpie 里找不到供应商 ${entry.magpieId}`);
    const base = allowOf(provider, entry.ref) ?? entry.snapshot ?? entry.offered;
    const allow = base.filter((id) => !sameModel(id, entry.model));
    if (!allow.length) return false;
    if (allow.length !== base.length || !allowOf(provider, entry.ref)) await setModels(entry, allow);
    return true;
  }
  // 把模型放回去。停用前本来没限制、放回去后又是全部模型时，恢复成“没限制”。
  async function lift(entry) {
    const provider = await adminProvider(entry.magpieId);
    if (!provider) throw new Error(`magpie 里找不到供应商 ${entry.magpieId}`);
    const current = allowOf(provider, entry.ref);
    if (!current || current.some((id) => sameModel(id, entry.model))) return;
    const allow = uniq([...current, entry.model]);
    const all = entry.snapshot === null && (entry.offered || []).every((id) => allow.some((item) => sameModel(item, id)));
    await setModels(entry, all ? [] : allow);
  }
  // 用户在 magpie 里自己把模型放回去了（或去掉了限制）。
  async function modelBack(entry) {
    const provider = await adminProvider(entry.magpieId);
    if (!provider) return false;
    const current = allowOf(provider, entry.ref);
    return !current || current.some((id) => sameModel(id, entry.model));
  }

  function call(channel, on, hours) {
    if (channel.scope === "model") return on ? lift(channel) : narrow(channel).then((ok) => {
      if (!ok) throw new Error("model-scope-empty");
    });
    const action = on ? "on" : "off";
    const extra = on ? {} : { hours };
    if (channel.level === "key") return admin("POST", `keys/${action}`, { id: channel.magpieId, ref: channel.ref, ...extra });
    if (channel.level === "account") return admin("POST", `login/${action}`, { agent: channel.magpieId, user: channel.ref, ...extra });
    return admin("POST", `provider/${action}`, { id: channel.magpieId, ...extra });
  }

  const changed = () => {
    store.save();
    emit("autoOff", { autoOff: publicAutoOff(store) });
  };

  const labelOf = (entry) => `${entry.providerName}${entry.label ? `（${entry.label}）` : ""} / ${entry.model}`;

  function announce(kind, entry, detail) {
    if (!conf().notify || !notifier?.custom) return;
    notifier.custom(kind, { label: labelOf(entry), ...detail }).catch((error) => log("warn", `auto-disable notify failed: ${error?.message || error}`));
  }

  // ---- 停用 ----
  async function disable(run, channel, confidence) {
    const id = channelId(channel);
    if (busy.has(id) || conf().entries.some((entry) => channelId(entry) === id)) return;
    if (isOff(channel)) {
      log("info", `auto-disable: ${channel.providerName} ${channel.label} is already off in magpie; leaving it to the user`);
      return;
    }
    if (conf().scope === "model" && channel.level !== "provider") {
      busy.add(id);
      let fallback = false;
      try {
        // true：已去掉；null：用户自己已经去掉了，不接管；false：去掉后一个不剩，改为整把停用。
        fallback = (await disableModel(run, channel, confidence)) === false;
      } catch (error) {
        log("warn", `auto-disable: taking ${run.target.model} off ${channel.providerName} ${channel.label} failed: ${error?.message || error}`);
        emit("autoOffError", { message: String(error?.message || error).slice(0, 300) });
        return;
      } finally {
        busy.delete(id);
      }
      if (!fallback) return;
      // 这把密钥 / 账号只剩这一个模型：照常停用整把（下面的流程）。
    }
    if (conf().protectLast && channel.level !== "provider" && lastOneOn(channel)) {
      log("info", `auto-disable: ${channel.providerName} ${channel.label} is the last one on; not disabled`);
      emit("autoOffSkipped", { providerId: channel.providerId, ref: channel.ref, reason: "last-one" });
      return;
    }
    busy.add(id);
    try {
      const settings = conf();
      const hours = settings.mode === "timed" ? settings.hours : settings.maxHours;
      await call(channel, false, hours);
      const at = now();
      const entry = cleanEntry({
        id: `ao_${at.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        ...channel, model: run.target.model, presetId: run.presetId || "", mode: settings.mode,
        at, until: at + hours * 3600000, confidence, top: run.verdict?.top?.display_name || run.verdict?.top?.model || "", runId: run.id,
        passes: 0,
        // timed：到期前 10 分钟复测一次；recover：按间隔复测。
        nextCheckAt: settings.mode === "timed" ? Math.max(at + 60000, at + hours * 3600000 - 600000) : at + settings.recheckMinutes * 60000,
      });
      settings.entries.push(entry);
      delete settings.counts[strikeKey(run)];
      markOff(channel, true);
      log("info", `auto-disable: turned off ${labelOf(entry)} for up to ${hours}h (confidence ${pct(confidence)})`);
      changed();
      announce("off", entry, { confidence, top: entry.top, until: entry.until });
    } catch (error) {
      log("warn", `auto-disable: turning off ${channel.providerName} ${channel.label} failed: ${error?.message || error}`);
      emit("autoOffError", { message: String(error?.message || error).slice(0, 300) });
    } finally {
      busy.delete(id);
    }
  }

  // 只去掉一个模型。返回 false = 去掉后一个都不剩，交给整把停用；null = 用户自己已经去掉了，不接管。
  async function disableModel(run, channel, confidence) {
    const provider = await adminProvider(channel.magpieId);
    if (!provider) throw new Error(`magpie 里找不到供应商 ${channel.magpieId}`);
    const model = run.target.model;
    const current = allowOf(provider, channel.ref);
    if (current && !current.some((id) => sameModel(id, model))) {
      log("info", `auto-disable: ${model} is already off ${channel.providerName} ${channel.label}; leaving it to the user`);
      return null;
    }
    const local = state().providers.find((item) => item.id === channel.providerId);
    const listed = uniq([...(Array.isArray(provider.models) ? provider.models.map((item) => item?.id) : []), ...(local?.models || []).map((item) => item.id)]);
    const offered = uniq([...listed, ...Object.values(provider.accountModels || {}).flat(), model]);
    const base = current ?? listed;
    const allow = base.filter((id) => !sameModel(id, model));
    if (!allow.length) return false;
    const settings = conf();
    const hours = settings.mode === "timed" ? settings.hours : settings.maxHours;
    const at = now();
    const entry = cleanEntry({
      id: `ao_${at.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      ...channel, model, presetId: run.presetId || "", mode: settings.mode,
      at, until: at + hours * 3600000, confidence, top: run.verdict?.top?.display_name || run.verdict?.top?.model || "", runId: run.id,
      passes: 0,
      nextCheckAt: settings.mode === "timed" ? Math.max(at + 60000, at + hours * 3600000 - 600000) : at + settings.recheckMinutes * 60000,
      scope: "model", snapshot: current ? [...current] : null, offered,
    });
    await setModels(entry, allow);
    settings.entries.push(entry);
    delete settings.counts[strikeKey(run)];
    log("info", `auto-disable: took ${model} off ${channel.providerName} ${channel.label} for up to ${hours}h (confidence ${pct(confidence)})`);
    changed();
    announce("off", entry, { confidence, top: entry.top, until: entry.until });
    return true;
  }

  // 同步前先在本地标上，界面立刻看得到；下次同步会按 magpie 的实际状态覆盖。
  function markOff(channel, off) {
    if (channel.scope === "model") return;
    const provider = state().providers.find((item) => item.id === channel.providerId);
    if (!provider || channel.level === "provider") return;
    const key = (provider.keys || []).find((item) => (channel.level === "account" ? item.id === `${ACCOUNT_PREFIX}${channel.ref}` : item.id === channel.ref));
    if (key) key.off = off;
  }

  // ---- 启用 ----
  async function restore(entry, reason, { call: callMagpie = true } = {}) {
    const id = channelId(entry);
    if (busy.has(id)) return false;
    busy.add(id);
    try {
      if (callMagpie) await call(entry, true);
      markOff(entry, false);
      conf().entries = conf().entries.filter((item) => item.id !== entry.id);
      log("info", `auto-disable: ${labelOf(entry)} back on (${reason})`);
      changed();
      if (reason === "recovered" || reason === "manual") announce("on", entry, { confidence: entry.lastConfidence ?? null, reason });
      return true;
    } catch (error) {
      log("warn", `auto-disable: turning on ${labelOf(entry)} failed: ${error?.message || error}`);
      emit("autoOffError", { message: String(error?.message || error).slice(0, 300) });
      return false;
    } finally {
      busy.delete(id);
    }
  }

  async function extend(entry) {
    const hours = conf().mode === "timed" ? conf().hours : conf().maxHours;
    try {
      await call(entry, false, hours);
      entry.until = now() + hours * 3600000;
      entry.passes = 0;
      entry.nextCheckAt = entry.mode === "timed" ? Math.max(now() + 60000, entry.until - 600000) : now() + conf().recheckMinutes * 60000;
      changed();
    } catch (error) {
      log("warn", `auto-disable: extending ${labelOf(entry)} failed: ${error?.message || error}`);
    }
  }

  // ---- 复测 ----
  async function probe(target, presetId, meta) {
    try {
      const { runs: made } = await runs.createRuns({
        targets: [{ providerId: target.providerId, model: target.model, ...(target.keyId ? { keyId: target.keyId } : {}) }],
        presetId: presetId && state().presets.some((preset) => preset.id === presetId) ? presetId : undefined,
        origin: "recheck",
      });
      for (const run of made) pending.set(run.id, meta);
      return made[0] || null;
    } catch (error) {
      log("warn", `auto-disable: re-check of ${target.providerId}/${target.model} could not start: ${error?.message || error}`);
      return null;
    }
  }

  const entryTarget = (entry) => ({
    providerId: entry.providerId, model: entry.model,
    keyId: entry.level === "key" ? entry.ref : entry.level === "account" ? `${ACCOUNT_PREFIX}${entry.ref}` : undefined,
  });

  async function tick() {
    const settings = conf();
    if (!settings.entries.length) return;
    const at = now();
    for (const entry of [...settings.entries]) {
      if (busy.has(channelId(entry))) continue;
      // 到点了：整把停用的 magpie 已经自己启用；只去掉模型的要插件放回去。
      if (entry.until && at >= entry.until + (entry.scope === "model" ? 0 : 60000)) {
        await restore(entry, "expired", { call: entry.scope === "model" });
        continue;
      }
      // 上次为复测临时放回的模型（复测中途插件重启等）：没有复测在跑就重新去掉。
      if (entry.scope === "model" && entry.lifted && ![...pending.values()].some((meta) => meta.entryId === entry.id)) {
        await relock(entry);
        continue;
      }
      if (entry.scope === "model") {
        // 用户在 magpie 里自己把模型放回去了：放弃这一条。每两分钟看一次。
        if (!entry.lifted && at - entry.at > 120000 && at - (entry.seenAt || 0) > 120000) {
          entry.seenAt = at;
          if (await modelBack(entry).catch(() => false)) {
            await restore(entry, "user", { call: false });
            continue;
          }
        }
      } else
      // 用户在 magpie 里手动启用了：放弃这一条。（停用后要等同步把 off 读回来才判断，所以给两分钟。）
      // 整个供应商停用后它会从列表里消失，判断不了，只等到期。
      if (entry.level !== "provider" && at - entry.at > 120000 && !isOff(entry) && state().providers.some((item) => item.id === entry.providerId)) {
        await restore(entry, "user", { call: false });
        continue;
      }
      if (!settings.enabled) continue;
      if (entry.nextCheckAt && at >= entry.nextCheckAt && ![...pending.values()].some((meta) => meta.entryId === entry.id)) {
        entry.nextCheckAt = at + settings.recheckMinutes * 60000;
        entry.lastCheckAt = at;
        // 整个供应商停用时它不在列表里、也没法经网关测：只等 magpie 到点启用。
        if (entry.level === "provider") {
          entry.nextCheckAt = 0;
          continue;
        }
        const run = await startRecheck(entry);
        if (run) entry.lastRunId = run.id;
        changed();
      }
    }
  }

  // 订阅账号去掉了模型后经网关就测不到它：复测前临时放回去，测完按结果再去掉或保留。
  // 直连的密钥复测不经过 magpie，不用放回。
  const needsLift = (entry) => entry.scope === "model" && entry.level === "account";
  async function startRecheck(entry) {
    if (needsLift(entry)) {
      try {
        await lift(entry);
        entry.lifted = true;
        changed();
      } catch (error) {
        log("warn", `auto-disable: putting ${labelOf(entry)} back for a re-check failed: ${error?.message || error}`);
        return null;
      }
    }
    const run = await probe(entryTarget(entry), entry.presetId, { kind: "recheck", entryId: entry.id });
    if (!run && entry.lifted) await relock(entry);
    return run;
  }
  async function relock(entry) {
    try {
      if (!(await narrow(entry))) log("warn", `auto-disable: ${labelOf(entry)} would have no models left; leaving the model on`);
      delete entry.lifted;
      changed();
    } catch (error) {
      log("warn", `auto-disable: taking ${labelOf(entry)} off again failed: ${error?.message || error}`);
    }
  }

  async function onRecheck(run, meta) {
    await judgeRecheck(run, meta);
    const entry = conf().entries.find((item) => item.id === meta.entryId);
    if (entry?.lifted) await relock(entry);
  }

  async function judgeRecheck(run, meta) {
    const entry = conf().entries.find((item) => item.id === meta.entryId);
    if (!entry) return;
    const confidence = claimedConfidence(run);
    if (confidence === null) return; // 没测成（含路由对不上）：下一轮再说
    entry.lastConfidence = confidence;
    entry.lastCheckAt = now();
    if (confidence * 100 >= conf().restoreAt) {
      entry.passes += 1;
      if (entry.passes >= conf().passes || entry.mode === "timed") {
        await restore(entry, "recovered");
        return;
      }
      // 还差几次：稍后再测，不用等满一个间隔。
      entry.nextCheckAt = now() + Math.min(conf().recheckMinutes, 10) * 60000;
    } else {
      entry.passes = 0;
      if (entry.mode === "timed") await extend(entry);
    }
    changed();
  }

  async function onResult(run) {
    const settings = conf();
    if (!settings.enabled || !readKey(store)) return;
    if (!settings.sources[run.origin]) return;
    const confidence = claimedConfidence(run);
    if (confidence === null) return;
    const key = strikeKey(run);
    if (confidence * 100 >= settings.threshold) {
      if (settings.counts[key]) {
        delete settings.counts[key];
        store.save();
      }
      return;
    }
    const channel = channelOf(run);
    if (channel.skip) return;
    const count = (settings.counts[key]?.count || 0) + 1;
    settings.counts[key] = { count, at: now() };
    store.save();
    if (count >= settings.strikes) {
      await disable(run, channel, confidence);
      return;
    }
    // 还不够：马上对同一个渠道补测一轮确认，不等下一次定时。
    if (![...pending.values()].some((meta) => meta.kind === "confirm" && meta.strike === key)) {
      await probe({ providerId: run.target.providerId, model: run.target.model, keyId: run.target.keyId }, run.presetId, { kind: "confirm", strike: key, origin: run.origin });
    }
  }

  async function onConfirm(run, meta) {
    const settings = conf();
    if (!settings.enabled) return;
    const confidence = claimedConfidence(run);
    if (confidence === null) return;
    if (confidence * 100 >= settings.threshold) {
      delete settings.counts[meta.strike];
      store.save();
      return;
    }
    const channel = channelOf(run);
    if (channel.skip) return;
    const count = (settings.counts[meta.strike]?.count || 0) + 1;
    settings.counts[meta.strike] = { count, at: now() };
    store.save();
    if (count >= settings.strikes) await disable(run, channel, confidence);
    else await probe({ providerId: run.target.providerId, model: run.target.model, keyId: run.target.keyId }, run.presetId, meta);
  }

  const unsubscribe = runs.onSettled((item) => {
    const meta = pending.get(item.id);
    if (meta) pending.delete(item.id);
    const run = runs.getRun(item.id);
    if (!run || run.status !== "done") {
      // 复测没跑完（取消、中断）：临时放回的模型重新去掉。
      const entry = meta?.kind === "recheck" ? conf().entries.find((one) => one.id === meta.entryId) : null;
      if (entry?.lifted) relock(entry).catch(() => {});
      return;
    }
    const work = meta?.kind === "recheck" ? onRecheck(run, meta) : meta?.kind === "confirm" ? onConfirm(run, meta) : run.origin === "recheck" ? null : onResult(run);
    Promise.resolve(work).catch((error) => log("error", `auto-disable failed: ${error?.message || error}`));
  });

  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    tick().catch((error) => log("error", `auto-disable tick failed: ${error?.message || error}`)).finally(() => {
      ticking = false;
    });
  }, tickMs);
  timer.unref?.();

  return {
    test,
    tick,
    // 界面上的“立即启用”。
    async restoreNow(id) {
      const entry = conf().entries.find((item) => item.id === id);
      if (!entry) throw Object.assign(new Error("not found"), { status: 404 });
      const ok = await restore(entry, "manual");
      if (!ok) throw Object.assign(new Error("magpie 没能启用它，看看管理密钥和 magpie 的状态"), { status: 502 });
      return publicAutoOff(store);
    },
    // 只把记录去掉、不动 magpie（magpie 里已经不存在或用户想自己处理时）。
    forget(id) {
      conf().entries = conf().entries.filter((item) => item.id !== id);
      changed();
      return publicAutoOff(store);
    },
    // 立即复测一个停用中的渠道。
    async recheckNow(id) {
      const entry = conf().entries.find((item) => item.id === id);
      if (!entry) throw Object.assign(new Error("not found"), { status: 404 });
      if (entry.level === "provider") throw Object.assign(new Error("整个供应商停用时没法单独复测"), { status: 400 });
      const run = await startRecheck(entry);
      if (!run) throw Object.assign(new Error("复测没能开始"), { status: 500 });
      entry.lastRunId = run.id;
      entry.lastCheckAt = now();
      changed();
      return { runId: run.id };
    },
    channelOf,
    close() {
      clearInterval(timer);
      unsubscribe();
    },
  };
}

function splitAddr(addr) {
  const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(addr);
  return match ? [match[1], Number(match[2])] : ["127.0.0.1", 3425];
}
