// 通知：一批检测（一次定时任务 / 一次手动检测 / 一次体检）全部结束后，按设置发到各个渠道。
// 设置存在 state.notify（不含密钥）；渠道的密钥（Webhook 地址里的 key、加签密钥、Bot Token……）存在 secrets.json 的 __notify 下，
// 读给界面时只说“已保存”，不回传原文。
// 渠道：桌面（系统通知）、浏览器、通用 Webhook、QQ 机器人、企业微信、钉钉、飞书、Telegram。

import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

// 不引用 store / providers（store 要引用这里），错误只要带上 status，server 就按它回 HTTP 状态。
const fail = (status, message) => Object.assign(new Error(message), { status });
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${randomBytes(5).toString("hex")}`;
const SECRETS_KEY = "__notify";
export const EVENTS = ["result", "abnormal", "recovered", "failed", "gone"];
export const SOURCES = ["schedule", "manual", "checkup", "caps"];

// 每种渠道的字段：secret = 存进 secrets.json、界面只显示“已保存”；required = 保存时必须有。
export const CHANNEL_TYPES = {
  desktop: { fields: {} },
  browser: { fields: {} },
  webhook: {
    fields: {
      url: { secret: true, required: true, url: true },
      method: { values: ["POST", "PUT"], default: "POST" },
      headers: { secret: true },
      template: {},
    },
  },
  qq: {
    fields: {
      mode: { values: ["onebot", "official"], default: "onebot" },
      target: { values: ["private", "group"], default: "private" },
      targetId: { required: true },
      baseUrl: { url: true }, // OneBot：NapCat / LLOneBot 等的 HTTP 地址
      accessToken: { secret: true }, // OneBot 的 access_token（可空）
      appId: {}, // 官方机器人
      appSecret: { secret: true },
      sandbox: { bool: true },
    },
  },
  wecom: { fields: { url: { secret: true, required: true, url: true } } },
  dingtalk: { fields: { url: { secret: true, required: true, url: true }, secret: { secret: true } } },
  feishu: { fields: { url: { secret: true, required: true, url: true }, secret: { secret: true } } },
  telegram: {
    fields: {
      botToken: { secret: true, required: true },
      chatId: { required: true },
      apiBase: { url: true }, // 可选：自建的 Bot API 反代
    },
  },
};

const DEFAULT_EVENTS = { result: false, abnormal: true, recovered: false, failed: false, gone: false };

export const DEFAULT_NOTIFY = Object.freeze({
  enabled: false,
  sources: { schedule: true, manual: false, checkup: false, caps: false },
  dedupeHours: 6,
  lang: "zh",
  channels: [],
});

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const str = (value, max = 2000) => (typeof value === "string" ? value.trim().slice(0, max) : "");

function cleanEvents(input) {
  const out = { ...DEFAULT_EVENTS };
  if (isObject(input)) for (const name of EVENTS) if (typeof input[name] === "boolean") out[name] = input[name];
  return out;
}

// 渠道的非密钥字段。
function cleanConfig(type, input) {
  const spec = CHANNEL_TYPES[type];
  const out = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    if (field.secret) continue;
    const value = input?.[name];
    if (field.bool) out[name] = value === true;
    else if (field.values) out[name] = field.values.includes(value) ? value : field.default;
    else out[name] = str(value, name === "template" ? 8000 : 500);
  }
  return out;
}

// state.json 里读到的 notify：补齐、丢掉不认识的。
export function repairNotify(raw) {
  const input = isObject(raw) ? raw : {};
  const sources = { ...DEFAULT_NOTIFY.sources };
  if (isObject(input.sources)) for (const name of SOURCES) if (typeof input.sources[name] === "boolean") sources[name] = input.sources[name];
  const hours = Number(input.dedupeHours);
  return {
    enabled: input.enabled === true,
    sources,
    dedupeHours: Number.isFinite(hours) && hours >= 0 && hours <= 168 ? hours : DEFAULT_NOTIFY.dedupeHours,
    lang: input.lang === "en" ? "en" : "zh",
    channels: (Array.isArray(input.channels) ? input.channels : [])
      .filter((channel) => isObject(channel) && CHANNEL_TYPES[channel.type] && typeof channel.id === "string" && channel.id)
      .map((channel) => ({
        id: channel.id,
        type: channel.type,
        name: str(channel.name, 60),
        enabled: channel.enabled !== false,
        events: cleanEvents(channel.events),
        config: cleanConfig(channel.type, channel.config),
        ...(Number.isFinite(channel.lastOkAt) ? { lastOkAt: channel.lastOkAt } : {}),
        ...(isObject(channel.lastError) && typeof channel.lastError.message === "string" ? { lastError: { at: Number(channel.lastError.at) || 0, message: channel.lastError.message.slice(0, 300) } } : {}),
      })),
  };
}

const readNotifySecrets = (store) => {
  const all = store.readSecrets();
  return isObject(all[SECRETS_KEY]) ? all[SECRETS_KEY] : {};
};

// 给界面看的：密钥字段换成 saved: { 字段: true }。
export function publicNotify(store) {
  const notify = store.state.notify;
  const secrets = readNotifySecrets(store);
  return {
    ...notify,
    channels: notify.channels.map((channel) => ({
      ...channel,
      saved: Object.fromEntries(Object.keys(secrets[channel.id] || {}).filter((name) => secrets[channel.id][name]).map((name) => [name, true])),
    })),
  };
}

// 界面提交的整份设置。密钥字段：非空字符串 = 新值；null = 清掉；不给或空 = 保持原样。
export function saveNotify(store, body) {
  if (!isObject(body)) throw fail(400, "a JSON object is required");
  const before = store.state.notify;
  if (body.channels !== undefined && !Array.isArray(body.channels)) throw fail(400, "channels must be an array");
  // 新渠道没有 id 时补一个；最近一次发送的结果沿用服务端记的。
  const given = Array.isArray(body.channels) ? body.channels.map((item) => {
    if (!isObject(item)) return item;
    const id = typeof item.id === "string" && item.id ? item.id : newChannelId();
    const old = before.channels.find((channel) => channel.id === id);
    return { ...item, id, lastOkAt: old?.lastOkAt, lastError: old?.lastError };
  }) : null;
  const next = repairNotify({ ...before, ...body, channels: given || before.channels });
  if (next.channels.length > 30) throw fail(400, "too many channels");
  const oldSecrets = readNotifySecrets(store);
  const secrets = {};
  for (const channel of next.channels) {
    // 新建的渠道没有 id 时补一个（repair 丢掉了没 id 的，这里先补上再修）。
    const raw = given?.find((item) => item?.id === channel.id) || null;
    const spec = CHANNEL_TYPES[channel.type];
    const kept = { ...(oldSecrets[channel.id] || {}) };
    for (const [name, field] of Object.entries(spec.fields)) {
      if (!field.secret || !raw?.config) continue;
      const value = raw.config[name];
      if (value === null) delete kept[name];
      else if (typeof value === "string" && value.trim()) kept[name] = value.trim().slice(0, name === "headers" ? 4000 : 2000);
    }
    for (const name of Object.keys(kept)) if (!spec.fields[name]?.secret) delete kept[name];
    // 必填字段和地址格式。
    for (const [name, field] of Object.entries(spec.fields)) {
      const value = field.secret ? kept[name] : channel.config[name];
      if (field.required && !value && channel.enabled) throw fail(400, `${channel.name || channel.type}: ${name} is required`);
      if (field.url && value && !/^https?:\/\/\S+$/i.test(value)) throw fail(400, `${channel.name || channel.type}: ${name} must be an http(s) address`);
    }
    if (channel.type === "qq" && channel.enabled) {
      if (channel.config.mode === "onebot" && !channel.config.baseUrl) throw fail(400, `${channel.name || "QQ"}: baseUrl is required`);
      if (channel.config.mode === "official" && (!channel.config.appId || !kept.appSecret)) throw fail(400, `${channel.name || "QQ"}: appId and appSecret are required`);
    }
    if (channel.type === "webhook" && channel.config.template) {
      try {
        JSON.parse(fillTemplate(channel.config.template, sampleMessage(next.lang)));
      } catch {
        throw fail(400, `${channel.name || "Webhook"}: the template is not valid JSON once filled in`);
      }
    }
    if (Object.keys(kept).length) secrets[channel.id] = kept;
  }
  const all = store.readSecrets();
  if (Object.keys(secrets).length) all[SECRETS_KEY] = secrets;
  else delete all[SECRETS_KEY];
  store.writeSecrets(all);
  store.state.notify = next;
  store.save();
  return publicNotify(store);
}

export const newChannelId = () => newId("nch");

/* ───────── 消息内容 ───────── */

const WORDS = {
  zh: {
    brand: "【指纹检测】", manual: "手动检测", checkup: "体检", models: (n) => `${n} 个模型`,
    match: "一致", doubt: "存疑", mismatch: "不符", undecided: "无法判定", gone: "疑似下线", recovered: "恢复一致",
    abnormal: (n) => `${n} 个异常`, doubtN: (n) => `${n} 个存疑`, undecidedN: (n) => `${n} 个无法判定`, goneN: (n) => `${n} 个疑似下线`, allMatch: "全部一致", done: "检测完成",
    top: (name, pct) => `最像 ${name}，匹配度 ${pct}`, pct: (pct) => `匹配度 ${pct}`, sep: "，", colon: "：", more: (n) => `…还有 ${n} 个`,
    test: "测试通知", testName: "每日巡检",
    firstOf: (name, n) => (n > 1 ? `${name} 等 ${n} 个` : name),
  },
  en: {
    brand: "[Fingerprint Lab] ", manual: "Manual detection", checkup: "Checkup", models: (n) => `${n} model${n === 1 ? "" : "s"}`,
    match: "Match", doubt: "Doubtful", mismatch: "Mismatch", undecided: "Undecided", gone: "Possibly delisted", recovered: "Back to match",
    abnormal: (n) => `${n} abnormal`, doubtN: (n) => `${n} doubtful`, undecidedN: (n) => `${n} undecided`, goneN: (n) => `${n} possibly delisted`, allMatch: "all match", done: "finished",
    top: (name, pct) => `closest to ${name}, ${pct} match`, pct: (pct) => `${pct} match`, sep: ", ", colon: ": ", more: (n) => `…and ${n} more`,
    test: "Test notification", testName: "Daily patrol",
    firstOf: (name, n) => (n > 1 ? `${name} +${n - 1} more` : name),
  },
};

const KIND_OF = { match: "match", weak: "doubt", family: "doubt", mismatch: "mismatch", unlisted: "undecided", failed: "undecided" };
const kindOf = (run) => (run.verdict?.cause === "model-gone" ? "gone" : KIND_OF[run.verdict?.verdict] || "undecided");
const pad = (n) => String(n).padStart(2, "0");
export const fmtStamp = (at) => {
  const d = new Date(at);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtPct = (p) => (typeof p === "number" && Number.isFinite(p) ? `${Math.round(p * 100)}%` : "—");

// 一批检测 → 消息。items: [{ kind, label, top, probability, error, recovered }]
export function composeMessage({ name, at, items, lang = "zh" }) {
  const w = WORDS[lang] || WORDS.zh;
  const counts = { models: items.length, match: 0, doubt: 0, mismatch: 0, undecided: 0, gone: 0 };
  for (const item of items) counts[item.kind] += 1;
  // 标题里的“N 个异常”数的是不符；没有不符、只有存疑时说“N 个存疑”。
  const abnormal = counts.doubt + counts.mismatch;
  const status = counts.mismatch ? w.abnormal(counts.mismatch) : counts.doubt ? w.doubtN(counts.doubt) : counts.undecided ? w.undecidedN(counts.undecided) : counts.gone ? w.goneN(counts.gone) : counts.match ? w.allMatch : w.done;
  const title = `${w.brand}${name}${w.colon}${status}`;
  const head = `${fmtStamp(at)} · ${w.models(counts.models)}`;
  const tally = [`${w.match} ${counts.match}`, `${w.doubt} ${counts.doubt}`, `${w.mismatch} ${counts.mismatch}`, `${w.undecided} ${counts.undecided}`]
    .concat(counts.gone ? [`${w.gone} ${counts.gone}`] : []).join(" · ");
  const line = (item) => {
    if (item.kind === "mismatch") return [`· ${item.label}`, `  ${w.top(item.top || "—", fmtPct(item.probability))}`];
    if (item.kind === "doubt" || item.recovered) return [`· ${item.label}${w.sep}${w.pct(fmtPct(item.probability))}`];
    if (item.kind === "undecided" && item.error) return [`· ${item.label}${w.colon}${String(item.error).replace(/\s+/g, " ").slice(0, 80)}`];
    return [`· ${item.label}`];
  };
  const sections = [
    ["mismatch", w.mismatch, items.filter((item) => item.kind === "mismatch")],
    ["doubt", w.doubt, items.filter((item) => item.kind === "doubt")],
    ["undecided", w.undecided, items.filter((item) => item.kind === "undecided")],
    ["gone", w.gone, items.filter((item) => item.kind === "gone")],
    ["recovered", w.recovered, items.filter((item) => item.recovered)],
  ].filter(([, , list]) => list.length).map(([kind, label, list]) => ({ kind, label, names: list.map((item) => item.label), lines: list.flatMap(line) }));
  const text = [title, head, tally, ...sectionLines(sections, (label) => label)].join("\n");
  return { title, head, tally, sections, counts, status, abnormal, lang, words: w, text };
}

// 各段之间不空行，只在汇总和第一段之间空一行。
function sectionLines(sections, heading, mapLine = (line) => line) {
  return sections.flatMap((section, index) => [...(index ? [] : [""]), heading(section.label, section.kind), ...section.lines.map(mapLine)]);
}

// 一批能力实测 → 消息（结构同 composeMessage，各渠道照常排版）。runs: 完整的实测记录。
const CAP_WORDS = {
  zh: { caps: "能力实测", failN: (n) => `${n} 项未通过`, pass: "通过", warn: "有疑点", fail: "未通过", error: "没测成",
    tests: { tool: "工具调用", stream: "流式质量", vision: "图片理解", maxout: "最大输出", qa: "问答", draw: "绘图", context: "上下文容量", needle: "大海捞针" } },
  en: { caps: "Capability tests", failN: (n) => `${n} failed`, pass: "Passed", warn: "Suspicious", fail: "Failed", error: "Error",
    tests: { tool: "Tool calling", stream: "Streaming", vision: "Image input", maxout: "Max output", qa: "Questions", draw: "Drawing", context: "Context capacity", needle: "Needle in a haystack" } },
};
export function composeCapsMessage({ name, at, runs, lang = "zh" }) {
  const w = WORDS[lang] || WORDS.zh;
  const c = CAP_WORDS[lang] || CAP_WORDS.zh;
  const counts = { pass: 0, warn: 0, fail: 0, error: 0 };
  const bad = { fail: [], warn: [] };
  for (const run of runs) {
    const label = `${run.target.providerName} / ${run.target.model}${run.target.keyHint ? `（${run.target.keyHint}）` : ""}`;
    for (const test of run.tests) {
      const status = test.status === "manual" ? "pass" : test.status;
      if (status in counts) counts[status] += 1;
      if (status === "fail" || status === "warn") bad[status].push(`· ${label}${w.colon}${c.tests[test.id] || test.id}`);
    }
  }
  const status = counts.fail ? c.failN(counts.fail) : counts.warn ? `${counts.warn} ${c.warn}` : w.done;
  const title = `${w.brand}${name}${w.colon}${status}`;
  const head = `${fmtStamp(at)} · ${w.models(runs.length)}`;
  const tally = [`${c.pass} ${counts.pass}`, `${c.warn} ${counts.warn}`, `${c.fail} ${counts.fail}`, `${c.error} ${counts.error}`].join(" · ");
  const sections = [["mismatch", c.fail, bad.fail], ["doubt", c.warn, bad.warn]]
    .filter(([, , lines]) => lines.length).map(([kind, label, lines]) => ({ kind, label, names: lines.map((line) => line.slice(2)), lines }));
  const text = [title, head, tally, ...sectionLines(sections, (label) => label)].join("\n");
  return { title, head, tally, sections, counts, status, abnormal: counts.fail, lang, words: w, text };
}

// 自动禁用：停用 / 恢复了一个渠道 → 消息（结构同 composeMessage）。
const OFF_WORDS = {
  zh: { name: "自动禁用", off: "已停用渠道", on: "已恢复渠道", conf: (p) => `置信度 ${p}`, top: (name) => `实测最接近 ${name}`, until: (at) => `最晚 ${at} 自动启用`,
    reason: { recovered: "复测恢复", manual: "手动启用" } },
  en: { name: "Auto-disable", off: "Channel disabled", on: "Channel restored", conf: (p) => `confidence ${p}`, top: (name) => `closest to ${name}`, until: (at) => `back on by ${at} at the latest`,
    reason: { recovered: "re-check passed", manual: "turned on by hand" } },
};
export function composeAutoOffMessage({ kind, label, confidence = null, top = "", until = 0, reason = "", at, lang = "zh" }) {
  const w = WORDS[lang] || WORDS.zh;
  const o = OFF_WORDS[lang] || OFF_WORDS.zh;
  const status = kind === "off" ? o.off : o.on;
  const title = `${w.brand}${o.name}${w.colon}${status}`;
  const head = fmtStamp(at);
  const parts = [o.conf(fmtPct(confidence))];
  if (kind === "off" && top) parts.push(o.top(top));
  if (kind === "off" && until) parts.push(o.until(fmtStamp(until)));
  if (kind === "on" && o.reason[reason]) parts.push(o.reason[reason]);
  const tally = parts.join(" · ");
  const sections = [{ kind: kind === "off" ? "mismatch" : "recovered", label: status, names: [label], lines: [`· ${label}`] }];
  const counts = { models: 1, match: kind === "on" ? 1 : 0, doubt: 0, mismatch: kind === "off" ? 1 : 0, undecided: 0, gone: 0 };
  const text = [title, head, tally, ...sectionLines(sections, (heading) => heading)].join("\n");
  return { title, head, tally, sections, counts, status, abnormal: kind === "off" ? 1 : 0, lang, words: w, text };
}

// 测试通知用的示例数据（就是设置里给的模板那一份）。
export function sampleMessage(lang = "zh", at = Date.now()) {
  const w = WORDS[lang] || WORDS.zh;
  const items = [
    { kind: "mismatch", label: "星河中转 / claude-opus-5.5（sk-…4d5e）", top: "claude-sonnet-5", probability: 0.77 },
    { kind: "mismatch", label: "云雀 API / gemini-4-neon", top: "gemini-3.8-flash", probability: 0.83 },
    { kind: "doubt", label: "OpenRouter / gemini-4-neon", probability: 0.29 },
    ...Array.from({ length: 9 }, () => ({ kind: "match", label: "", probability: 0.9 })),
  ];
  const message = composeMessage({ name: w.test, at, items, lang });
  return { ...message, test: true };
}

// 各渠道的排版。
const LIMIT = { wecom: 3800, dingtalk: 18000, feishu: 18000, telegram: 3900, qq: 1800, desktop: 240 };
function clip(lines, limit, w) {
  const out = [];
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += Buffer.byteLength(lines[i]) + 1;
    if (size > limit) {
      out.push(w.more(lines.slice(i).filter((line) => line.startsWith("· ") || line.startsWith("- ")).length || lines.length - i));
      break;
    }
    out.push(lines[i]);
  }
  return out;
}
const escapeHtml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function render(message, type) {
  const w = message.words;
  const body = [message.head, message.tally, ...sectionLines(message.sections, (label) => label)];
  switch (type) {
    case "desktop": {
      // 桌面通知（Windows Toast 只有标题 + 两行）：标题、汇总一行、最要紧的一段一行（「不符：A 等 2 个」）。
      // 测试通知走的也是这里，所以测试看到的样子就是实际收到的样子。
      const top = message.sections[0];
      const line2 = top ? `${top.label}${w.colon}${w.firstOf(top.names[0] || "", top.names.length)}` : "";
      return { title: message.title, line1: message.tally, line2, body: [message.tally, line2].filter(Boolean).join("\n").slice(0, LIMIT.desktop) };
    }
    case "wecom": {
      const color = { mismatch: "warning", doubt: "warning", undecided: "comment", gone: "comment", recovered: "info" };
      const lines = [message.head, message.tally, ...sectionLines(message.sections, (label, kind) => `<font color="${color[kind]}">**${label}**</font>`)];
      return { markdown: [`**${message.title}**`, ...clip(lines, LIMIT.wecom, w)].join("\n") };
    }
    case "dingtalk": {
      const lines = [message.head, message.tally, ...sectionLines(message.sections, (label) => `**${label}**`)];
      return { title: message.title, markdown: [`**${message.title}**`, ...clip(lines, LIMIT.dingtalk, w)].map((line) => line.replace(/^ {2}/, "　　")).join("  \n") };
    }
    case "feishu": {
      const lines = [message.head, message.tally, ...sectionLines(message.sections, (label) => `**${label}**`)];
      return { title: message.title, markdown: clip(lines, LIMIT.feishu, w).join("\n"), color: message.abnormal ? "red" : message.counts.undecided || message.counts.gone ? "orange" : "green" };
    }
    case "telegram": {
      const lines = [escapeHtml(message.head), escapeHtml(message.tally), ...sectionLines(message.sections, (label) => `<b>${escapeHtml(label)}</b>`, escapeHtml)];
      return { html: [`<b>${escapeHtml(message.title)}</b>`, ...clip(lines, LIMIT.telegram, w)].join("\n") };
    }
    case "qq":
      return { text: [message.title, ...clip(body, LIMIT.qq, w)].join("\n") };
    default:
      return { text: message.text };
  }
}

// 通用 Webhook：默认发这份 JSON；自定模板里可以用 {{title}} {{text}} {{markdown}}（按 JSON 字符串转义）和 {{payload}}（整份 JSON）。
export function payloadOf(message) {
  return {
    event: message.test ? "fplab.test" : "fplab.batch",
    title: message.title,
    text: message.text,
    source: message.source || null,
    name: message.name || null,
    at: new Date(message.at || Date.now()).toISOString(),
    counts: message.counts,
    triggers: message.triggers || [],
    items: (message.items || []).map((item) => ({
      kind: item.kind, recovered: Boolean(item.recovered), provider: item.provider || null, model: item.model || null, key: item.key || null,
      group: item.group || null, top: item.top || null, probability: item.probability ?? null, error: item.error || null, runId: item.runId || null,
    })),
  };
}
const jsonInner = (text) => JSON.stringify(String(text)).slice(1, -1);
export function fillTemplate(template, message) {
  const markdown = render(message, "dingtalk").markdown;
  return template
    .replace(/\{\{\s*payload\s*\}\}/g, () => JSON.stringify(payloadOf(message)))
    .replace(/\{\{\s*title\s*\}\}/g, () => jsonInner(message.title))
    .replace(/\{\{\s*text\s*\}\}/g, () => jsonInner(message.text))
    .replace(/\{\{\s*markdown\s*\}\}/g, () => jsonInner(markdown));
}

/* ───────── 发送 ───────── */

const TIMEOUT_MS = 15000;

function parseHeaders(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (/^[A-Za-z0-9-]+$/.test(name)) out[name] = value;
  }
  return out;
}

async function postJson(fetchImpl, url, body, { method = "POST", headers = {}, check } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" ? "timed out" : `request failed: ${error?.cause?.code || error?.message || error}`);
  }
  const raw = await response.text().catch(() => "");
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    // 不是 JSON 的回复。
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}${raw ? `: ${raw.slice(0, 200)}` : ""}`);
  const problem = check?.(data);
  if (problem) throw new Error(problem);
  return data;
}

// 钉钉加签：timestamp + "\n" + secret 做 HmacSHA256（密钥 = secret），Base64 后 URL 编码。
export function dingtalkUrl(url, secret, at = Date.now()) {
  if (!secret) return url;
  const sign = createHmac("sha256", secret).update(`${at}\n${secret}`).digest("base64");
  return `${url}${url.includes("?") ? "&" : "?"}timestamp=${at}&sign=${encodeURIComponent(sign)}`;
}
// 飞书签名校验：timestamp（秒）+ "\n" + secret 作为 HmacSHA256 的密钥，对空串签名，Base64。
export function feishuSign(secret, seconds) {
  return createHmac("sha256", `${seconds}\n${secret}`).update("").digest("base64");
}

function runCommand(command, args, env) {
  return new Promise((resolveRun, reject) => {
    let child;
    try {
      child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 10000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(error.code === "ENOENT" ? `${command} was not found on this computer` : error.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else reject(new Error(`${command} exited with ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}`));
    });
  });
}

// 通知来源显示为插件自己（Magpie-Fingerprint-Lab），而不是 PowerShell：
// 在 HKCU 下登记一个 AppUserModelID（名字 + 图标，不需要管理员权限），再用这个 ID 发 Toast。
export const APP_NAME = "Magpie-Fingerprint-Lab";
export const WINDOWS_APP_ID = "Magpie.FingerprintLab";
export const ICON_PNG = fileURLToPath(new URL("../page/icon.png", import.meta.url));
const WINDOWS_TOAST = [
  "$id = $env:FPLAB_APPID",
  "$k = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $id",
  "if (-not (Test-Path $k)) { New-Item -Path $k -Force > $null }",
  "Set-ItemProperty -Path $k -Name DisplayName -Value $env:FPLAB_APPNAME",
  "if ($env:FPLAB_ICON -and (Test-Path $env:FPLAB_ICON)) { Set-ItemProperty -Path $k -Name IconUri -Value $env:FPLAB_ICON }",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText04)",
  "$t = $x.GetElementsByTagName('text')",
  "$t.Item(0).AppendChild($x.CreateTextNode($env:FPLAB_TITLE)) > $null",
  "$t.Item(1).AppendChild($x.CreateTextNode($env:FPLAB_LINE1)) > $null",
  "$t.Item(2).AppendChild($x.CreateTextNode($env:FPLAB_LINE2)) > $null",
  "$n = [Windows.UI.Notifications.ToastNotification]::new($x)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show($n)",
].join("; ");

export async function desktopNotify({ title, body, line1, line2 }, { platform = process.platform, run = runCommand } = {}) {
  if (platform === "darwin") {
    // macOS 的 osascript 通知只能挂在「脚本编辑器」名下（没有自己的 .app 就改不了），用标题前缀标明来源。
    return run("osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)", "-e", "end run", APP_NAME, body, title]);
  }
  if (platform === "win32") {
    return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST], {
      FPLAB_TITLE: title, FPLAB_LINE1: line1 ?? String(body || "").split("\n")[0] ?? "", FPLAB_LINE2: line2 ?? String(body || "").split("\n").slice(1).join(" "), FPLAB_APPID: WINDOWS_APP_ID, FPLAB_APPNAME: APP_NAME, FPLAB_ICON: ICON_PNG,
    });
  }
  return run("notify-send", [`--app-name=${APP_NAME}`, `--icon=${ICON_PNG}`, title, body]);
}

export function createSender({ fetchImpl = (...args) => fetch(...args), emit = () => {}, hasListeners = () => true, platform = process.platform, run, now = Date.now } = {}) {
  const qqTokens = new Map(); // appId → { token, expiresAt }

  async function qqOfficialToken(appId, appSecret) {
    const cached = qqTokens.get(appId);
    if (cached && cached.expiresAt > now() + 60000) return cached.token;
    const data = await postJson(fetchImpl, "https://bots.qq.com/app/getAppAccessToken", { appId, clientSecret: appSecret }, {
      check: (body) => (body?.access_token ? "" : `QQ token: ${body?.message || body?.msg || JSON.stringify(body)?.slice(0, 200)}`),
    });
    const token = String(data.access_token);
    qqTokens.set(appId, { token, expiresAt: now() + (Number(data.expires_in) || 7200) * 1000 });
    return token;
  }

  // channel：{ type, config }；secret：该渠道的密钥字段。
  return async function send(channel, secret, message) {
    const config = channel.config || {};
    switch (channel.type) {
      case "desktop":
        return desktopNotify(render(message, "desktop"), { platform, ...(run ? { run } : {}) });
      case "browser": {
        if (!hasListeners()) throw new Error("no page is open");
        const view = render(message, "desktop");
        emit("popup", { title: view.title, body: view.body, href: message.href || "#/board", test: Boolean(message.test) });
        return undefined;
      }
      case "webhook": {
        const body = config.template ? fillTemplate(config.template, message) : JSON.stringify(payloadOf(message));
        return postJson(fetchImpl, secret.url, body, { method: config.method || "POST", headers: parseHeaders(secret.headers) });
      }
      case "wecom":
        return postJson(fetchImpl, secret.url, { msgtype: "markdown", markdown: { content: render(message, "wecom").markdown } }, {
          check: (data) => (data && data.errcode ? `errcode ${data.errcode}: ${data.errmsg || ""}` : ""),
        });
      case "dingtalk": {
        const view = render(message, "dingtalk");
        return postJson(fetchImpl, dingtalkUrl(secret.url, secret.secret, now()), { msgtype: "markdown", markdown: { title: view.title, text: view.markdown } }, {
          check: (data) => (data && data.errcode ? `errcode ${data.errcode}: ${data.errmsg || ""}` : ""),
        });
      }
      case "feishu": {
        const view = render(message, "feishu");
        const seconds = Math.floor(now() / 1000);
        const card = {
          config: { wide_screen_mode: true },
          header: { template: view.color, title: { tag: "plain_text", content: view.title } },
          elements: [{ tag: "markdown", content: view.markdown }],
        };
        return postJson(fetchImpl, secret.url, { ...(secret.secret ? { timestamp: String(seconds), sign: feishuSign(secret.secret, seconds) } : {}), msg_type: "interactive", card }, {
          check: (data) => (data && (data.code || data.StatusCode) ? `code ${data.code ?? data.StatusCode}: ${data.msg || data.StatusMessage || ""}` : ""),
        });
      }
      case "telegram": {
        const base = (config.apiBase || "https://api.telegram.org").replace(/\/+$/, "");
        return postJson(fetchImpl, `${base}/bot${secret.botToken}/sendMessage`, { chat_id: config.chatId, text: render(message, "telegram").html, parse_mode: "HTML", disable_web_page_preview: true }, {
          check: (data) => (data && data.ok === false ? `${data.error_code || ""} ${data.description || ""}`.trim() : ""),
        });
      }
      case "qq": {
        const text = render(message, "qq").text;
        if (config.mode === "official") {
          const token = await qqOfficialToken(config.appId, secret.appSecret);
          const host = config.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
          const path = config.target === "group" ? `/v2/groups/${encodeURIComponent(config.targetId)}/messages` : `/v2/users/${encodeURIComponent(config.targetId)}/messages`;
          return postJson(fetchImpl, `${host}${path}`, { content: text, msg_type: 0 }, {
            headers: { authorization: `QQBot ${token}` },
            check: (data) => (data && data.code && !data.id ? `code ${data.code}: ${data.message || ""}` : ""),
          });
        }
        const base = String(config.baseUrl || "").replace(/\/+$/, "");
        const isGroup = config.target === "group";
        const id = /^\d+$/.test(config.targetId) ? Number(config.targetId) : config.targetId;
        return postJson(fetchImpl, `${base}/${isGroup ? "send_group_msg" : "send_private_msg"}`, { [isGroup ? "group_id" : "user_id"]: id, message: text }, {
          headers: secret.accessToken ? { authorization: `Bearer ${secret.accessToken}` } : {},
          check: (data) => (data && (data.status === "failed" || (typeof data.retcode === "number" && data.retcode !== 0)) ? `retcode ${data.retcode}: ${data.message || data.wording || data.msg || ""}` : ""),
        });
      }
      default:
        throw new Error(`unknown channel type ${channel.type}`);
    }
  };
}

/* ───────── 通知器 ───────── */

// 一批检测里的一条 → 消息里的一项。
function itemOf(run, rows, lang) {
  const kind = kindOf(run);
  const target = run.target || {};
  const group = run.group?.name ? `${run.group.name} · ` : "";
  const key = target.keyHint ? `（${target.keyHint}）` : "";
  const label = `${group}${target.providerName || target.providerId || "?"} / ${target.model || "?"}${lang === "en" ? key.replace("（", " (").replace("）", ")") : key}`;
  // 恢复：同一个目标（同一把密钥、同一个分组成员）的上一条已完成的记录是异常，这次一致。
  let recovered = false;
  if (kind === "match") {
    const previous = rows
      .filter((row) => row.id !== run.id && row.status === "done" && row.providerId === target.providerId && row.model === target.model
        && (row.keyId || null) === (target.keyId || null) && (row.memberRef || null) === (run.group?.ref || null) && row.createdAt < run.createdAt)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    recovered = Boolean(previous && ["weak", "family", "mismatch"].includes(previous.verdict));
  }
  return {
    kind, label, recovered, runId: run.id,
    provider: target.providerName || target.providerId || null, model: target.model || null, key: target.keyHint || null, group: run.group?.name || null,
    top: run.verdict?.top?.display_name || run.verdict?.top?.model || run.analysis?.prediction_name || null,
    probability: run.verdict?.probability ?? run.analysis?.probability ?? null,
    error: kind === "undecided" ? run.error || run.verdict?.reason || null : null,
  };
}

const TRIGGER_OF = { mismatch: "abnormal", doubt: "abnormal", undecided: "failed", gone: "gone" };

// QQ 官方机器人：临时连上机器人的 WebSocket 网关，等第一条私聊 / 群里 @ 机器人的消息，读出 openid。
// openid 按机器人区分、开放平台查不到，只能这样从消息事件里拿。WebSocket 需要 Node 22+。
export async function qqWaitOpenid({ appId, appSecret, sandbox = false, timeoutMs = 180000, signal, fetchImpl = (...args) => fetch(...args), WebSocketImpl = globalThis.WebSocket } = {}) {
  if (!appId || !appSecret) throw new Error("appId and appSecret are required");
  if (typeof WebSocketImpl !== "function") throw new Error("WebSocket is not available (Node 22+ is required)");
  const tokenData = await postJson(fetchImpl, "https://bots.qq.com/app/getAppAccessToken", { appId, clientSecret: appSecret }, {
    check: (body) => (body?.access_token ? "" : `QQ token: ${body?.message || body?.msg || JSON.stringify(body)?.slice(0, 200)}`),
  });
  const token = String(tokenData.access_token);
  const host = sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
  const gatewayRes = await fetchImpl(`${host}/gateway`, { headers: { authorization: `QQBot ${token}` }, signal });
  const gateway = await gatewayRes.json().catch(() => ({}));
  if (!gateway?.url) throw new Error(`QQ gateway: ${gateway?.message || gatewayRes.status}`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(gateway.url);
    let seq = null;
    let beat = null;
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearInterval(beat);
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      try {
        ws.close();
      } catch {
        // 已关
      }
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(new Error("cancelled"));
    const timer = setTimeout(() => finish(new Error("timeout: no message received")), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort);
    ws.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (payload.s) seq = payload.s;
      if (payload.op === 10) {
        beat = setInterval(() => {
          try {
            ws.send(JSON.stringify({ op: 1, d: seq }));
          } catch {
            // 连接已断
          }
        }, payload.d?.heartbeat_interval || 40000);
        // 1<<25：单聊与群 @ 消息
        ws.send(JSON.stringify({ op: 2, d: { token: `QQBot ${token}`, intents: 1 << 25, shard: [0, 1], properties: {} } }));
      } else if (payload.op === 9) {
        finish(new Error("QQ gateway rejected the session (is this bot allowed to receive group / C2C events?)"));
      } else if (payload.op === 0) {
        const d = payload.d || {};
        if (payload.t === "C2C_MESSAGE_CREATE" && (d.author?.user_openid || d.author?.id)) {
          finish(null, { target: "private", openid: d.author.user_openid || d.author.id, content: String(d.content || "").trim().slice(0, 80) });
        } else if (payload.t === "GROUP_AT_MESSAGE_CREATE" && d.group_openid) {
          finish(null, { target: "group", openid: d.group_openid, content: String(d.content || "").trim().slice(0, 80) });
        }
      }
    };
    ws.onerror = () => finish(new Error("QQ gateway connection failed"));
    ws.onclose = (event) => finish(new Error(`QQ gateway closed (${event?.code || "?"}${event?.reason ? ` ${event.reason}` : ""})`));
  });
}

export function createNotifier({ store, runs, caps = null, emit = () => {}, hasListeners = () => true, log = () => {}, fetchImpl, now = Date.now, platform, run } = {}) {
  const startedAt = now();
  const send = createSender({ fetchImpl, emit, hasListeners, platform, run, now });
  const done = new Set(); // 已经通知过的批次
  const pending = new Set(); // 有检测结束、还在等同批其它检测的批次
  const lastSent = new Map(); // 去重：渠道|目标|类别 → 时间

  const secretsFor = (id) => readNotifySecrets(store)[id] || {};
  // 消息语言跟着界面：界面选定了中文 / 英文就用它；“自动”时用界面保存通知设置时报来的语言。
  const langNow = () => (["zh", "en"].includes(store.state.settings?.lang) ? store.state.settings.lang : store.state.notify.lang);

  function batchName(first) {
    const w = WORDS[langNow()] || WORDS.zh;
    if (first.origin === "schedule") return store.state.schedules.find((item) => item.id === first.scheduleId)?.name || w.testName;
    if (first.origin === "checkup") return `${w.checkup} · ${first.group?.name || first.target?.providerName || first.target?.providerId || ""}`;
    return w.manual;
  }

  async function deliver(batchId) {
    const notify = store.state.notify;
    if (!notify.enabled || !notify.channels.some((channel) => channel.enabled)) return;
    const rows = store.rows();
    const batchRows = rows.filter((row) => row.batchId === batchId);
    if (!batchRows.length) return;
    const origin = batchRows[0].origin;
    if (!notify.sources[origin]) return;
    const fullRuns = batchRows.map((row) => runs.getRun(row.id)).filter(Boolean).filter((item) => item.status === "done");
    if (!fullRuns.length) return; // 全部停止 / 中断：不发
    const lang = langNow();
    const items = fullRuns.map((item) => itemOf(item, rows, lang));
    const at = Math.min(...batchRows.map((row) => row.createdAt));
    const message = { ...composeMessage({ name: batchName(fullRuns[0]), at, items, lang }), items, at, source: origin, name: batchName(fullRuns[0]), href: "#/board" };
    message.triggers = [...new Set(items.flatMap((item) => [TRIGGER_OF[item.kind], item.recovered ? "recovered" : null]).filter(Boolean))];
    const windowMs = notify.dedupeHours * 3600000;
    for (const channel of notify.channels) {
      if (!channel.enabled) continue;
      // 这个渠道关心的、且不在去重窗口里的触发项。
      const fresh = items.filter((item) => {
        const trigger = item.recovered ? "recovered" : TRIGGER_OF[item.kind];
        if (!trigger || !channel.events[trigger]) return false;
        if (trigger === "recovered") return true;
        const key = `${channel.id}|${item.provider}|${item.model}|${item.key}|${item.group}|${item.kind}`;
        const last = lastSent.get(key);
        return !(windowMs && last && now() - last < windowMs);
      });
      if (!channel.events.result && !fresh.length) continue;
      try {
        await send(channel, secretsFor(channel.id), message);
        for (const item of fresh) lastSent.set(`${channel.id}|${item.provider}|${item.model}|${item.key}|${item.group}|${item.kind}`, now());
        channel.lastOkAt = now();
        delete channel.lastError;
      } catch (error) {
        channel.lastError = { at: now(), message: String(error?.message || error).slice(0, 300) };
        log("warn", `notify via ${channel.name || channel.type} failed: ${channel.lastError.message}`);
      }
    }
    store.save();
    emit("notifyStatus", { channels: store.state.notify.channels.map(({ id, lastOkAt, lastError }) => ({ id, lastOkAt, lastError })) });
  }

  // 能力实测：一批全部结束、且有未通过的项时，发给打开了“未通过 / 异常”或“每次结果”的渠道。
  async function deliverCaps(batch) {
    const notify = store.state.notify;
    if (!notify.enabled || !notify.sources.caps || !notify.channels.some((channel) => channel.enabled)) return;
    const list = (caps?.list() || []).filter((item) => (item.batchId || item.id) === batch && item.status === "done");
    if (!list.length) return;
    const lang = langNow();
    const first = list[list.length - 1];
    const c = CAP_WORDS[lang] || CAP_WORDS.zh;
    const name = first.origin === "schedule" ? store.state.schedules.find((item) => item.id === first.scheduleId)?.name || c.caps : c.caps;
    const at = Math.min(...list.map((item) => item.createdAt));
    const message = { ...composeCapsMessage({ name, at, runs: list, lang }), at, source: "caps", name, href: "#/caps" };
    if (!message.counts.fail) return;
    message.triggers = ["abnormal"];
    for (const channel of notify.channels) {
      if (!channel.enabled || !(channel.events.abnormal || channel.events.result)) continue;
      try {
        await send(channel, secretsFor(channel.id), message);
        channel.lastOkAt = now();
        delete channel.lastError;
      } catch (error) {
        channel.lastError = { at: now(), message: String(error?.message || error).slice(0, 300) };
        log("warn", `notify via ${channel.name || channel.type} failed: ${channel.lastError.message}`);
      }
    }
    store.save();
    emit("notifyStatus", { channels: store.state.notify.channels.map(({ id, lastOkAt, lastError }) => ({ id, lastOkAt, lastError })) });
  }
  const capsDone = new Set();
  const unsubscribeCaps = caps?.onSettled((item) => {
    const batch = item.batchId || item.id;
    if (capsDone.has(batch) || !(item.createdAt >= startedAt)) return;
    if ((caps.list() || []).some((other) => (other.batchId || other.id) === batch && (other.status === "queued" || other.status === "running"))) return;
    capsDone.add(batch);
    if (capsDone.size > 2000) capsDone.delete(capsDone.values().next().value);
    setTimeout(() => {
      deliverCaps(batch).catch((error) => log("error", `notify failed: ${error?.message || error}`));
    }, 50);
  }) || (() => {});

  const unsubscribe = runs.onSettled((item) => {
    const batchId = item.batchId;
    if (!batchId || done.has(batchId)) return;
    // 重启前建的批次（之后被“继续”跑完的）不发。
    if (!(item.createdAt >= startedAt)) return;
    pending.add(batchId);
    if (runs.batchBusy(batchId)) return;
    pending.delete(batchId);
    done.add(batchId);
    if (done.size > 2000) done.delete(done.values().next().value);
    // 让记录先落盘、行索引更新完。
    setTimeout(() => {
      deliver(batchId).catch((error) => log("error", `notify failed: ${error?.message || error}`));
    }, 50);
  });

  return {
    deliver,
    // 设置里的“发送测试”：用示例数据发到这个渠道。channel 可以是还没保存的草稿：密钥字段没填就用已保存的。
    async test(channel) {
      const saved = secretsFor(channel.id);
      const secret = { ...saved };
      for (const [name, field] of Object.entries(CHANNEL_TYPES[channel.type]?.fields || {})) {
        const value = channel.config?.[name];
        if (field.secret && typeof value === "string" && value.trim()) secret[name] = value.trim();
      }
      const config = cleanConfig(channel.type, channel.config);
      const message = sampleMessage(langNow(), now());
      message.items = [];
      await send({ type: channel.type, config }, secret, message);
    },
    // QQ 官方机器人的「获取 openid」：AppSecret 没填就用这个渠道已保存的。
    async qqOpenid(input, signal) {
      const saved = input?.id ? secretsFor(input.id) : {};
      const appSecret = (typeof input?.appSecret === "string" && input.appSecret.trim()) || saved.appSecret;
      return qqWaitOpenid({ appId: String(input?.appId || "").trim(), appSecret, sandbox: input?.sandbox === true, signal, fetchImpl });
    },
    // 自动禁用的通知：停用发给打开了“异常”的渠道，恢复发给打开了“恢复”的渠道。不受来源开关和去重影响。
    async custom(kind, detail) {
      const notify = store.state.notify;
      if (!notify.enabled || !notify.channels.some((channel) => channel.enabled)) return;
      const lang = langNow();
      const at = now();
      const label = lang === "en" ? String(detail.label || "").replace("（", " (").replace("）", ")") : detail.label;
      const message = { ...composeAutoOffMessage({ kind, ...detail, label, at, lang }), items: [], at, source: "autooff", name: (OFF_WORDS[lang] || OFF_WORDS.zh).name, href: "#/settings/autooff" };
      const trigger = kind === "off" ? "abnormal" : "recovered";
      message.triggers = [trigger];
      for (const channel of notify.channels) {
        if (!channel.enabled || !(channel.events[trigger] || channel.events.result)) continue;
        try {
          await send(channel, secretsFor(channel.id), message);
          channel.lastOkAt = now();
          delete channel.lastError;
        } catch (error) {
          channel.lastError = { at: now(), message: String(error?.message || error).slice(0, 300) };
          log("warn", `notify via ${channel.name || channel.type} failed: ${channel.lastError.message}`);
        }
      }
      store.save();
      emit("notifyStatus", { channels: store.state.notify.channels.map(({ id, lastOkAt, lastError }) => ({ id, lastOkAt, lastError })) });
    },
    close: () => {
      unsubscribe();
      unsubscribeCaps();
    },
  };
}
