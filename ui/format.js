// 格式化与 Run / Sample 的只读推导。全是纯函数（除了读当前语言）。
import { t, getLang, hasKey } from "./i18n.js";
import { state } from "./store.js";

export const VERDICTS = ["match", "weak", "family", "mismatch", "unlisted", "failed"];
// 线宽档位 = 严重程度（看板色块、趋势线都用它）。
export const SEVERITY = { match: 1, weak: 2, family: 3, mismatch: 4, unlisted: 1, failed: 2 };
export const BAD = new Set(["family", "mismatch"]);
export const ABNORMAL = new Set(["weak", "family", "mismatch", "failed"]);
// 看板上算不算“异常”：已下线的格子、组里已不可用的成员、上游说模型不存在（疑似下线）的结论都不算。
export const isAbnormal = (item) => Boolean(item?.last) && ABNORMAL.has(item.last.verdict) && !item.delisted && item.known !== false && item.last.cause !== "model-gone";

export const toMs = (value) => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value) {
    const parsed = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const pad = (n) => String(n).padStart(2, "0");

export function fmtDate(value) {
  const ms = toMs(value);
  if (ms === null) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function fmtTime(value, { seconds = false } = {}) {
  const ms = toMs(value);
  if (ms === null) return "—";
  const d = new Date(ms);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ""}`;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return `${sameYear ? "" : `${d.getFullYear()}-`}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** 本地时间 YYYY-MM-DD HH:mm（参考库构建时间这类要看全的地方用）。 */
export function fmtFull(value) {
  const ms = toMs(value);
  if (ms === null) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 参考库的更新渠道名：服务端给了 { zh, en } 就用，否则按 id 取本地文案。
export function channelName(channel) {
  if (!channel) return "";
  const item = typeof channel === "string" ? { id: channel } : channel;
  const name = item.name && typeof item.name === "object" ? item.name[getLang()] || item.name.zh || item.name.en : "";
  if (name) return name;
  return hasKey(`bank.channel.${item.id}`) ? t(`bank.channel.${item.id}`) : String(item.id || "");
}

export function relTime(value, now = Date.now()) {
  const ms = toMs(value);
  if (ms === null) return "—";
  const diff = now - ms;
  const abs = Math.abs(diff);
  const key = diff >= 0 ? "ago" : "in";
  if (abs < 45000) return t(diff >= 0 ? "time.justNow" : "time.soon");
  if (abs < 3600000) return t(`time.${key}.min`, { n: Math.max(1, Math.round(abs / 60000)) });
  if (abs < 86400000) return t(`time.${key}.hour`, { n: Math.round(abs / 3600000) });
  if (abs < 86400000 * 30) return t(`time.${key}.day`, { n: Math.round(abs / 86400000) });
  return fmtDate(ms);
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${pad(total % 60)}s`;
}

export const fmtPct = (p, digits = 1) => (p === null || p === undefined || !Number.isFinite(p) ? "—" : `${(p * 100).toFixed(digits)}%`);

export function fmtInterval(minutes) {
  const n = Number(minutes) || 0;
  if (n >= 60 && n % 60 === 0) return t("unit.hours", { n: n / 60 });
  return t("unit.minutes", { n });
}

// 判定说明：优先用服务端按语言给的那句。
export function verdictReason(verdict) {
  if (!verdict) return "";
  const i18n = verdict.reasonI18n;
  if (i18n && typeof i18n === "object") return i18n[getLang()] || i18n.zh || i18n.en || "";
  return typeof verdict.reason === "string" ? verdict.reason : "";
}

export const minValid = (expected) => Math.max(80, Math.ceil((Number(expected) || 0) * 0.55));

const STATE_ALIASES = {
  queued: "idle", pending: "idle", idle: "idle",
  requesting: "requesting", waiting: "requesting", sending: "requesting", connecting: "requesting",
  streaming: "streaming", sampling: "streaming", running: "streaming",
  done: "done", complete: "done", completed: "done",
  capped: "capped", truncated: "capped",
  stopped: "stopped", cancelled: "stopped", canceled: "stopped", aborted: "stopped",
};

/** 样本卡片的状态键：idle / requesting / streaming / done / capped / short / error / stopped */
export function sampleStatus(sample) {
  if (!sample) return "idle";
  const alias = STATE_ALIASES[sample.state];
  if (alias) return alias;
  // rejected / failed：数字不够算“数字不足”，其余算出错。
  const expected = sample.expectedCount ?? sample.expected_count;
  const count = sample.count ?? 0;
  const floor = typeof sample.minimumCount === "number" ? sample.minimumCount : minValid(expected);
  const httpBad = typeof sample.httpStatus === "number" && sample.httpStatus >= 400;
  const text = String(sample.error || "");
  if (!httpBad && (/insufficient|数字不足|too few/i.test(text) || (count > 0 && expected && count < floor && !text))) return "short";
  if (!httpBad && count > 0 && expected && count < floor && /number|数字|count/i.test(text)) return "short";
  return "error";
}

export const isLiveStatus = (status) => status === "requesting" || status === "streaming";
export const isFailedSample = (sample) => ["error", "short"].includes(sampleStatus(sample));
export const isAccepted = (sample) => Boolean(sample && (sample.state === "done" || sample.state === "capped"));

/** 从文本里取 1–355 的整数；取样中时丢掉末尾还没写完的那一串数字。 */
export function parseNumbers(text, live = false) {
  const source = String(text || "");
  const out = [];
  const pattern = /\d+/g;
  let match;
  while ((match = pattern.exec(source))) {
    if (live && match.index + match[0].length === source.length) break;
    const value = Number(match[0]);
    if (value >= 1 && value <= 355) out.push(value);
  }
  return out;
}

export function numbersOf(sample) {
  if (!sample) return [];
  if (Array.isArray(sample.numbers) && sample.numbers.length) return sample.numbers;
  return parseNumbers(sample.text ?? sample.rawText ?? "", isLiveStatus(sampleStatus(sample)));
}

export function poolNumbers(run) {
  const out = [];
  for (const round of run?.rounds || []) {
    for (const sample of round.samples || []) {
      if (!sample) continue;
      for (const n of numbersOf(sample)) out.push(n);
    }
  }
  return out;
}

export function validSamples(run) {
  let valid = 0;
  let total = 0;
  for (const round of run?.rounds || []) {
    for (const sample of round.samples || []) {
      total += 1;
      if (isAccepted(sample)) valid += 1;
    }
  }
  return { valid, total: total || (run?.config?.rounds || 1) * 3 };
}

/**
 * 样本卡片底部那一行。格式固定：
 *   312 个数字 · 耗时 37.02s · 首字 27.99s · 40.5 tok/s
 *   312 numbers · 37.02s · first token 27.99s · 40.5 tok/s
 * 缺哪一项就省哪一项；取样中时数量和耗时跟着走。
 */
export function statsLine(sample, { now = Date.now() } = {}) {
  if (!sample) return "";
  const zh = getLang() === "zh";
  const status = sampleStatus(sample);
  const live = isLiveStatus(status);
  const parts = [];
  const count = typeof sample.count === "number" ? sample.count : numbersOf(sample).length;
  if (Number.isFinite(count) && (count > 0 || !live)) parts.push(zh ? `${count} 个数字` : `${count} numbers`);
  let elapsed = typeof sample.elapsedMs === "number" ? sample.elapsedMs : null;
  if (live) {
    const started = toMs(sample.startedAt);
    if (started !== null) elapsed = Math.max(0, now - started);
  }
  if (elapsed !== null) parts.push(zh ? `耗时 ${(elapsed / 1000).toFixed(2)}s` : `${(elapsed / 1000).toFixed(2)}s`);
  if (typeof sample.ttftMs === "number") parts.push(zh ? `首字 ${(sample.ttftMs / 1000).toFixed(2)}s` : `first token ${(sample.ttftMs / 1000).toFixed(2)}s`);
  if (typeof sample.tps === "number" && Number.isFinite(sample.tps)) parts.push(`${sample.tpsEstimated ? "≈" : ""}${sample.tps.toFixed(1)} tok/s`);
  return parts.join(" · ");
}

export const apiLabel = (api) => ({ auto: t("api.auto"), chat_completions: "Chat Completions", responses: "Responses", messages: "Messages", gemini: "Gemini" }[api] || api || "—");
export const apiShort = (api) => ({ auto: t("api.auto"), chat_completions: "Chat", responses: "Responses", messages: "Messages", gemini: "Gemini" }[api] || api || "—");
export function protocolIssueOf(item) {
  if (item?.protocolIssue) return item.protocolIssue;
  const legacy = /^provider .+ has no (messages|responses|chat_completions|gemini) endpoint$/i.exec(item?.error || "");
  return legacy ? { stage: "configuration", api: legacy[1].toLowerCase() } : null;
}
export const clientLabel = (client) => ({ standard: t("client.standard"), "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", match: t("client.match") }[client] || client || "—");

// 提示词语言的名字一律用界面语言说：中文界面是“英文”，英文界面是 “English”。
// bootstrap 的 langs 带着 { zh, en } 两个名字就用它，否则用自己的文案表。
export function langName(code) {
  if (code === "random") return t("lang.random");
  const found = (state.langs || []).find((item) => item && item.code === code);
  const name = found?.name?.[getLang()];
  if (typeof name === "string" && name && name !== code) return name;
  return hasKey(`lang.${code}`) ? t(`lang.${code}`) : t("lang.other");
}

// 通配只认 *，整串匹配（和服务端 presets.mjs 的 globMatch 一致）。
export function globMatch(pattern, value) {
  const text = String(pattern ?? "");
  if (!text.includes("*")) return text === String(value ?? "");
  const source = text.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`).test(String(value ?? ""));
}

export function overridesFor(overrides, providerId, model) {
  return (overrides || []).filter((rule) => rule && rule.providerId === providerId && (!rule.model || globMatch(rule.model, model)));
}

/** 一次检测用的是哪把密钥：名字 · 尾号（名字从当前的供应商列表里找，找不到就只有尾号）。没有则返回空串。 */
export function runKeyLabel(run) {
  const hint = run?.target?.keyHint;
  if (!hint) return "";
  const provider = state.providers.find((item) => item.id === run.target.providerId);
  const key = (provider?.keys || []).find((item) => item.id === run.target.keyId);
  if (String(run.target.keyId || "").startsWith("acct:")) return String(hint);
  return key?.name ? `${key.name} · ${hint}` : String(hint);
}

/* ── 路由组 ── */
export const groupById = (id) => (state.groups || []).find((group) => group.id === id) || null;
// 路由方式的名字；不认识的原样显示。
export const routingLabel = (routing) => (!routing ? "" : hasKey(`routing.${routing}`) ? t(`routing.${routing}`) : String(routing));
// 成员能不能测：供应商在列表里（没在 magpie 里停用）、模型也认得。
export const memberUsable = (member) => Boolean(member) && member.known !== false && !member.providerOff;
export const memberWhyNot = (member) => t(member?.providerOff ? "group.skip.provider-off" : member?.providerName ? "group.skip.no-model" : "group.skip.provider-unknown");

/* ── 对供应商的旧引用（定时 / 覆盖规则 / 记录筛选里存下来的 id） ── */
export const hiddenProvider = (id) => (state.hiddenProviders || []).find((item) => item.id === id) || null;
// 设置里「magpie 中停用的供应商」选了置灰：这些供应商照样列出，但只能看、不能测。
export const grayOffProviders = () => (state.settings?.offProviders === "gray" ? state.hiddenProviders || [] : []);
/** 引用的状态：'ok' 在列表里；'hidden' 在 magpie 里停用了（知道名字）；'gone' 哪儿都找不到。 */
export function providerRef(id) {
  const provider = state.providers.find((item) => item.id === id);
  if (provider) return { status: "ok", name: provider.name || id };
  const hidden = hiddenProvider(id);
  if (hidden) return { status: "hidden", name: hidden.name || id };
  return { status: "gone", name: String(id || "") };
}
/** 一行文字版：“<名字>（已在 magpie 中停用）”。 */
export function providerRefText(id) {
  const ref = providerRef(id);
  return ref.status === "ok" ? ref.name : `${ref.name}（${t(ref.status === "hidden" ? "provider.hidden" : "provider.gone")}）`;
}
export const skipReason = (reason) => (hasKey(`group.skip.${reason}`) ? t(`group.skip.${reason}`) : String(reason || ""));
/** 成员的一行名字：供应商名 · 模型 · 密钥尾号（没指定密钥写“自动”）。 */
export function memberLabel(member, { model = true } = {}) {
  if (!member) return "";
  const parts = [member.providerName || member.providerId || "?"];
  if (model) parts.push(member.model);
  parts.push(member.keyHint || t("group.keyAuto"));
  return parts.join(" · ");
}
export const groupLabel = (group) => [group.name || group.id, routingLabel(group.routing), t("group.membersN", { n: (group.members || []).length })].filter(Boolean).join(" · ");
export const enabledMembers = (group) => (group?.members || []).filter((member) => memberUsable(member) && !member.off);

export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// 推理强度存统一的五档值，默认 medium；提示词语言不由界面决定（永远随机），所以这里没有 lang。
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// 引擎没给 efforts 时各内置客户端的叫法（和 lib/engine/clients.mjs 一致）。
const BUILTIN_EFFORTS = {
  standard: [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Xhigh"], ["max", "Max"]],
  "claude-code": [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra"], ["max", "Max"]],
  codex: [["low", "Light"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra High"], ["max", "Max"]],
  antigravity: [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra High"]],
};
const capital = (value) => value.charAt(0).toUpperCase() + value.slice(1);
const MATCH_BY_API = { messages: "claude-code", responses: "codex", chat_completions: "standard", gemini: "antigravity" };

/**
 * 某个客户端（和协议）下可选的推理强度：[{ value, label }]，label 是该客户端界面上的叫法，首字母大写。
 * match 按协议换成对应的客户端（协议为自动时按标准）；Gemini 协议没有 max。
 */
// Gemini 4 Carbon 只有 Low / Medium / High（和 lib/runs.mjs 的 CARBON 一致）。
export const CARBON = /gemini[-_ ]?4(?:\.\d+)?[-_ ]carbon/i;
export const allCarbon = (models) => Array.isArray(models) && models.length > 0 && models.every((model) => CARBON.test(String(model || "")));

export function effortOptions(client, api, models) {
  const id = client === "match" ? (MATCH_BY_API[api] || "standard") : client || "standard";
  const profile = (state.clients || []).find((item) => item?.id === id);
  let list = Array.isArray(profile?.efforts) && profile.efforts.length
    ? profile.efforts.filter((item) => EFFORTS.includes(item?.value)).map((item) => ({ value: item.value, label: String(item.label || capital(item.value)) }))
    : (BUILTIN_EFFORTS[id] || BUILTIN_EFFORTS.standard).map(([value, label]) => ({ value, label }));
  if (api === "gemini") list = list.filter((item) => item.value !== "max");
  // 目标全是 Gemini 4 Carbon 时只给 Low / Medium / High。
  if (allCarbon(models)) list = list.filter((item) => ["low", "medium", "high"].includes(item.value));
  return list.length ? list : BUILTIN_EFFORTS.standard.map(([value, label]) => ({ value, label }));
}
export const effortLabel = (config) => effortOptions(config.client, config.api).find((item) => item.value === config.effort)?.label || config.effort;
export const DEFAULT_CONFIG = {
  api: "auto", client: "standard", clientMode: "lite", effort: "medium", serviceTier: "default",
  stream: true, parallel: true, lenient: true, autoVerify: true, rounds: 1, timeoutSec: 120,
};

/** 界面里用的配置：补默认值，去掉 lang，effort 不在五档里（含空串）一律按 medium。 */
export function normalizeConfig(config) {
  const out = { ...DEFAULT_CONFIG, ...clone(config || {}) };
  delete out.lang;
  if (!EFFORTS.includes(out.effort)) out.effort = "medium";
  return out;
}

// caps：实测用的摘要，没有流式 / 并行 / 宽松 / 轮数（实测配置里没有这几项）。
export function configSummary(config, { caps = false } = {}) {
  const c = normalizeConfig(config);
  const parts = [apiShort(c.api), clientLabel(c.client) + (c.client === "standard" ? "" : ` ${c.clientMode}`)];
  if (!caps) {
    parts.push(c.stream ? t("cfg.sum.stream") : t("cfg.sum.nostream"));
    parts.push(c.parallel ? t("cfg.sum.parallel") : t("cfg.sum.serial"));
    parts.push(c.lenient ? t("cfg.sum.lenient") : t("cfg.sum.strict"));
    parts.push(t("cfg.sum.rounds", { n: c.rounds }));
  }
  parts.push(`effort ${effortLabel(c)}`);
  if (c.serviceTier && c.serviceTier !== "default") parts.push(c.serviceTier);
  return parts.join(" · ");
}
