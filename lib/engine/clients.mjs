// 客户端预设：让取样请求带上某个编程客户端的请求特征（标准 API / Claude Code / Codex / Antigravity）。
// 预设是纯数据（ClientProfile），可以在设置里编辑、从 magpie 的 client-shapes.json 同步，不用改代码。
//
// 内置值参照以下客户端版本实际发出的请求整理：
//   claude-code：claude 2.1.325 的 `claude -p`（sdk-cli 入口，API key 鉴权）
//   codex      ：codex-cli 0.116.0-cometix 的 `codex exec`（自定义 provider，bearer 鉴权）
//   antigravity：agy 1.5.21 的 API key 模式（modelProvider: gemini + GEMINI_API_KEY，走公开的 Gemini API；
//                用 Google 账号登录时走 Cloud Code 的 v1internal 封装，不在预设范围内）
// 真实请求里的工具定义、长系统提示词、环境消息没有复刻：太大，而且检测要求提示词是唯一的用户消息。
// 会改变取样行为的字段（thinking、max_tokens、maxOutputTokens、text.verbosity、reasoning）也不放进预设，仍由检测配置决定。
// agy 把用户消息包在 <USER_REQUEST> 里：这会改动提示词原文（参考库是按原文建的），所以也不复刻。
//
// efforts：这个客户端里推理强度的叫法，按顺序列出可选档位。value 是检测配置里存的统一值
// （low / medium / high / xhigh / max），label 是该客户端界面上的叫法（首字母大写）。没有 efforts 的预设按标准五档。

import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const APIS = ["messages", "responses", "chat_completions", "gemini"];
// 鉴权和内容协商由 SDK 的 buildRequest 决定，预设既不能覆盖也不能删除。
const PROTECTED_HEADERS = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key", "content-type", "accept", "content-length", "host"]);
// 这些头的值是逗号分隔的列表：SDK 可能已经放了一项（如 fast-mode 的 beta），直接覆盖会丢掉它，所以取并集。
const LIST_HEADERS = new Set(["anthropic-beta", "openai-beta"]);
// 同步请求头时不该抄进预设的：连接层的头，以及每次请求都变的值。
const SYNC_SKIP_HEADERS = new Set(["connection", "accept-encoding", "transfer-encoding", "keep-alive", "x-stainless-retry-count"]);
const MATCH_BY_API = { messages: "claude-code", responses: "codex", chat_completions: "standard", gemini: "antigravity" };

const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
// 真实请求里 metadata.user_id 是一段 JSON 字符串：device_id 为 64 位十六进制，account_uuid 在 API key 鉴权下为空。
const CLAUDE_CODE_USER_ID = '{"device_id":"{{device}}","account_uuid":"","session_id":"{{session}}"}';
const CODEX_IDENTITY = "You are Codex, a coding agent based on GPT-5.";
// agy 系统提示词的开头一段（完整的约 1.55 万字符，后面是工具和工作区说明）。
const ANTIGRAVITY_IDENTITY =
  "<identity>\nYou are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.\n</identity>";
// agy 用 Go 版 google-genai SDK 发请求，User-Agent 和 X-Goog-Api-Client 是同一个值。
const ANTIGRAVITY_SDK_AGENT =
  "google-genai-sdk/1.79.1 gl-go/go1.28-20261102-RC01 cl/1012564305 +298f53e483 X:fieldtrack,boringcrypto,nogolistexportnewformat";

const level = (value, label) => ({ value, label });
export const STANDARD_EFFORTS = [level("low", "Low"), level("medium", "Medium"), level("high", "High"), level("xhigh", "Xhigh"), level("max", "Max")];

const BUILTIN = [
  {
    id: "standard",
    name: "标准 API / Standard API",
    builtin: true,
    applies: APIS,
    headers: {},
    removeHeaders: [],
    query: {},
    body: { lite: {}, full: {} },
    efforts: STANDARD_EFFORTS,
    note: "不做任何改动，按上游 SDK 的标准请求发送。",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    builtin: true,
    applies: ["messages"],
    headers: {
      "User-Agent": "claude-cli/2.1.325 (external, cli)",
      "X-Claude-Code-Session-Id": "{{session}}",
      "X-Stainless-Arch": "x64",
      "X-Stainless-Lang": "js",
      "X-Stainless-OS": "Windows",
      "X-Stainless-Package-Version": "0.128.0",
      "X-Stainless-Retry-Count": "0",
      "X-Stainless-Runtime": "node",
      "X-Stainless-Runtime-Version": "v26.12.1",
      "X-Stainless-Timeout": "900",
      "anthropic-beta":
        "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
    removeHeaders: [],
    query: { beta: "true" },
    body: {
      lite: {
        system: { $prepend: [{ type: "text", text: CLAUDE_CODE_IDENTITY }] },
        metadata: { user_id: CLAUDE_CODE_USER_ID },
      },
      full: {
        system: {
          $prepend: [
            { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.325.f16; cc_entrypoint=cli;" },
            { type: "text", text: CLAUDE_CODE_IDENTITY, cache_control: { type: "ephemeral" } },
          ],
        },
        metadata: { user_id: CLAUDE_CODE_USER_ID },
      },
    },
    // Claude Code 的 /effort 里第四档叫 Extra，发出去是 xhigh。
    efforts: [level("low", "Low"), level("medium", "Medium"), level("high", "High"), level("xhigh", "Extra"), level("max", "Max")],
    note: "",
  },
  {
    id: "codex",
    name: "Codex",
    builtin: true,
    applies: ["responses"],
    headers: {
      "x-codex-turn-metadata": '{"turn_id":"{{uuid}}","sandbox":"none"}',
      "x-client-request-id": "{{session}}",
      // codex 0.174 起发的是 session-id / thread-id（连字符）。只认官方客户端的中转会查 session-id，
      // 旧写法 session_id 会被当成非官方客户端，返回 403 "only allows Codex official clients"。
      "session-id": "{{session}}",
      "thread-id": "{{session}}",
      "user-agent": "Codex Desktop/0.169.0-alpha.11.1 (Windows 10.0.26220; x86_64) unknown (Codex Desktop; 26.1111.21308)",
      originator: "Codex Desktop",
      "x-codex-beta-features": "remote_compaction_v2",
    },
    removeHeaders: [],
    query: {},
    body: {
      lite: { instructions: CODEX_IDENTITY, store: false },
      full: {
        instructions: CODEX_IDENTITY,
        store: false,
        include: ["reasoning.encrypted_content"],
        prompt_cache_key: "{{session}}",
      },
    },
    // Codex 的第一档叫 Light，第四档叫 Extra High。
    efforts: [level("low", "Light"), level("medium", "Medium"), level("high", "High"), level("xhigh", "Extra High"), level("max", "Max")],
    note: "",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    builtin: true,
    applies: ["gemini"],
    headers: {
      "User-Agent": ANTIGRAVITY_SDK_AGENT,
      "X-Goog-Api-Client": ANTIGRAVITY_SDK_AGENT,
    },
    removeHeaders: [],
    query: {},
    body: {
      lite: {
        systemInstruction: { role: "user", parts: { $prepend: [{ text: ANTIGRAVITY_IDENTITY }] } },
      },
      full: {
        systemInstruction: { role: "user", parts: { $prepend: [{ text: ANTIGRAVITY_IDENTITY }] } },
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
    },
    // agy 的 /effort：没有 max；第四档叫 Extra High，发出去是 XHIGH。哪些模型支持哪几档由上游决定。
    efforts: [level("low", "Low"), level("medium", "Medium"), level("high", "High"), level("xhigh", "Extra High")],
    note: "",
  },
];

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const hex64 = () => randomBytes(32).toString("hex");
// device_id 在真实客户端里是每台机器固定的；这里每个进程固定一个，调用方也可以传 deviceId 持久化。
const processDeviceId = hex64();

/** 内置预设的全新副本（调用方可以随意修改）。 */
export function defaultClients() {
  return clone(BUILTIN);
}

/** 预设的推理强度档位；预设没写（或写坏了）时按标准五档。 */
export function clientEfforts(profile) {
  const list = Array.isArray(profile?.efforts) ? profile.efforts : [];
  const valid = list.filter((item) => item && STANDARD_EFFORTS.some((std) => std.value === item.value));
  if (!valid.length) return clone(STANDARD_EFFORTS);
  return valid.map((item) => ({ value: item.value, label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : STANDARD_EFFORTS.find((std) => std.value === item.value).label }));
}

/**
 * 按检测配置里的 client 选出预设。'match'：Messages → Claude Code，Responses → Codex，Gemini → Antigravity，Chat → 标准。
 * 找不到时退回同 id 的内置预设，再不行退回标准预设。
 */
export function resolveClient(clientSetting, api, clients) {
  const list = Array.isArray(clients) && clients.length ? clients : BUILTIN;
  const id = clientSetting === "match" ? (MATCH_BY_API[api] ?? "standard") : clientSetting || "standard";
  const found = list.find((item) => item?.id === id) ?? BUILTIN.find((item) => item.id === id) ?? BUILTIN[0];
  return clone(found);
}

function fillString(value, context) {
  return value.replace(/\{\{(session|uuid|hex64|device)\}\}/g, (_, token) => {
    if (token === "session") return context.sessionId;
    if (token === "device") return context.deviceId;
    return token === "uuid" ? randomUUID() : hex64();
  });
}

function fill(value, context) {
  if (typeof value === "string") return fillString(value, context);
  if (Array.isArray(value)) return value.map((item) => fill(item, context));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, context)]));
  return value;
}

/**
 * 请求体补丁 = JSON Merge Patch（RFC 7386：对象递归合并，null 删除键，其余整体替换），
 * 外加两个数组操作符：{ $prepend: [...] } / { $append: [...] }。
 * 被操作的原值是字符串时先包成 [{type:'text', text}]（Anthropic 的 system 既可以是字符串也可以是块数组）。
 */
export function mergeBodyPatch(base, patch) {
  if (!isPlain(patch)) return clone(patch);
  if (Array.isArray(patch.$prepend) || Array.isArray(patch.$append)) {
    const current =
      base === undefined || base === null ? [] : Array.isArray(base) ? clone(base) : typeof base === "string" ? [{ type: "text", text: base }] : [clone(base)];
    return [...clone(patch.$prepend ?? []), ...current, ...clone(patch.$append ?? [])];
  }
  const output = isPlain(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete output[key];
    else output[key] = mergeBodyPatch(output[key], value);
  }
  return output;
}

const findHeader = (headers, name) => Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());

/** 大小写不敏感地合并请求头，返回新对象。skipProtected：不碰鉴权 / Content-Type / Accept。 */
export function mergeHeaders(base, extra, { skipProtected = false } = {}) {
  const output = { ...(base ?? {}) };
  for (const [name, raw] of Object.entries(extra ?? {})) {
    if (raw === undefined || raw === null) continue;
    const lower = name.toLowerCase();
    if (skipProtected && PROTECTED_HEADERS.has(lower)) continue;
    const existing = findHeader(output, name);
    let value = String(raw);
    if (existing !== undefined && LIST_HEADERS.has(lower)) {
      const items = value.split(",").map((item) => item.trim()).filter(Boolean);
      for (const item of String(output[existing]).split(",").map((part) => part.trim())) {
        if (item && !items.includes(item)) items.push(item);
      }
      value = items.join(",");
    }
    if (existing !== undefined) delete output[existing];
    output[name] = value;
  }
  return output;
}

/**
 * applyClient(request, profile, { api, mode: 'lite'|'full', sessionId, deviceId? }) -> request
 * request = { url, headers, body }（来自 sdk.buildRequest）；返回新对象，不改入参。
 * 预设不适用于该协议时原样返回，并在 clientNote 里说明。
 * 预设里的字符串可以带占位符：{{session}}（本次检测的会话 id）、{{uuid}}（每处新生成）、
 * {{hex64}}（每处新生成的 64 位十六进制）、{{device}}（稳定的 64 位十六进制设备 id）。
 */
export function applyClient(request, profile, { api, mode = "lite", sessionId, deviceId } = {}) {
  const base = { ...request, headers: { ...(request?.headers ?? {}) } };
  if (!profile || profile.id === "standard") return { ...base, client: "standard" };
  const applies = Array.isArray(profile.applies) ? profile.applies : APIS;
  if (!applies.includes(api)) {
    return {
      ...base,
      client: "standard",
      clientNote: `客户端预设「${profile.name ?? profile.id}」不适用于 ${api} 协议，已按标准请求发送。`,
    };
  }
  const context = { sessionId: sessionId || randomUUID(), deviceId: /^[0-9a-f]{64}$/.test(deviceId ?? "") ? deviceId : processDeviceId };

  let headers = mergeHeaders(base.headers, fill(profile.headers ?? {}, context), { skipProtected: true });
  for (const name of profile.removeHeaders ?? []) {
    if (PROTECTED_HEADERS.has(String(name).toLowerCase())) continue;
    const existing = findHeader(headers, String(name));
    if (existing !== undefined) delete headers[existing];
  }

  let url = base.url;
  const query = Object.entries(fill(profile.query ?? {}, context)).filter(([, value]) => value !== undefined && value !== null);
  if (query.length) {
    const parsed = new URL(url);
    for (const [key, value] of query) parsed.searchParams.set(key, String(value));
    url = parsed.href;
  }

  const patch = profile.body?.[mode === "full" ? "full" : "lite"];
  const body = isPlain(patch) ? mergeBodyPatch(clone(base.body) ?? {}, fill(patch, context)) : clone(base.body);
  return { ...base, url, headers, body, client: profile.id, clientMode: mode === "full" ? "full" : "lite" };
}

/**
 * 读 magpie 记录的真实客户端请求头：<configDir>/client-shapes.json，
 * 形如 { "claude-code": { "Header-Name": ["value"] }, "codex": {…} }；单元素数组展开为字符串。
 * 文件不存在或读不懂时返回 {}。
 */
export function readMagpieClientShapes(configDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(String(configDir), "client-shapes.json"), "utf8"));
  } catch {
    return {};
  }
  if (!isPlain(parsed)) return {};
  const output = {};
  for (const [client, shape] of Object.entries(parsed)) {
    if (!isPlain(shape)) continue;
    const headers = {};
    for (const [name, raw] of Object.entries(shape)) {
      const values = (Array.isArray(raw) ? raw : [raw]).filter((item) => typeof item === "string" || typeof item === "number");
      if (values.length) headers[name] = values.map(String).join(", ");
    }
    output[client] = headers;
  }
  return output;
}

/**
 * 把 readMagpieClientShapes 的结果并进预设列表（同步请求头），返回新列表和被更新的预设 id。
 * 鉴权 / 连接层的头不抄；预设里用占位符的头（如会话 id）保留占位符，不被某一次录到的固定值替换。
 */
export function mergeClientShapes(clients, shapes, now = Date.now()) {
  const updated = [];
  const next = (Array.isArray(clients) ? clients : []).map((profile) => {
    const shape = shapes?.[profile?.id];
    if (!isPlain(shape) || !Object.keys(shape).length) return profile;
    const incoming = {};
    for (const [name, value] of Object.entries(shape)) {
      const lower = name.toLowerCase();
      if (PROTECTED_HEADERS.has(lower) || SYNC_SKIP_HEADERS.has(lower)) continue;
      const existing = findHeader(profile.headers ?? {}, name);
      if (existing !== undefined && /\{\{\w+\}\}/.test(String(profile.headers[existing]))) continue;
      incoming[name] = value;
    }
    if (!Object.keys(incoming).length) return profile;
    updated.push(profile.id);
    // 这里是整值替换而不是并集：同步的意思就是以真实客户端最近一次的值为准。
    const headers = { ...(profile.headers ?? {}) };
    for (const [name, value] of Object.entries(incoming)) {
      const existing = findHeader(headers, name);
      if (existing !== undefined) delete headers[existing];
      headers[name] = String(value);
    }
    return { ...profile, headers, syncedAt: now };
  });
  return { clients: next, updated };
}
