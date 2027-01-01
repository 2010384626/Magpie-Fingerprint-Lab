// 供应商：从 magpie 的配置同步、手动供应商的增改，以及“发请求时到哪里、用哪把密钥”。
// 约定：密钥明文只在 resolveTarget() 的返回值里出现，绝不进 state.json、响应、事件、日志。
// magpie 来源的供应商不复制密钥：每次发请求现读 <configDir>/providers.json。

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APIS } from "./presets.mjs";
import { newId } from "./store.mjs";

export const DEFAULT_GATEWAY = "127.0.0.1:3425";
export const GROUP_PREFIX = "group/";
// auto 时的先后：Messages → Responses → Chat → Gemini。
export const API_ORDER = ["messages", "responses", "chat_completions", "gemini"];

const MAGPIE_FIELDS = { chat: "chat_completions", responses: "responses", anthropic: "messages", gemini: "gemini" };
const NATIVE = { "/v1/chat/completions": "chat_completions", "/v1/responses": "responses", "/v1/messages": "messages" };
const SUFFIX = { chat_completions: "/chat/completions", responses: "/responses", messages: "/messages" };
const SENSITIVE_HEADER = /auth|key|token|secret|cookie|credential|passw|session/i;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => new HttpError(status, message);

// 'sk-…a1b2'：前 3 后 4；不足 12 个字符的只露最后 2 个。
export function maskKey(key) {
  const text = String(key ?? "");
  if (!text) return "";
  if (text.length < 12) return `…${text.slice(-2)}`;
  return `${text.slice(0, 3)}…${text.slice(-4)}`;
}

// 密钥的稳定编号：值的 SHA-256 前 10 位。重新同步后编号不变，也不用存密钥。
export function keyId(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

const isHttpUrl = (value) => {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : []);

// gateway.json 的 addr → 'host:port'。监听在通配地址时改用回环。
export function gatewayAddr(configDir) {
  const raw = readJson(join(configDir, "gateway.json"), null);
  let addr = typeof raw?.addr === "string" ? raw.addr.trim() : "";
  addr = addr.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!/^[A-Za-z0-9.\-[\]:]+:\d{1,5}$/.test(addr)) return DEFAULT_GATEWAY;
  return addr.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
}
export const gatewayBase = (configDir) => `http://${gatewayAddr(configDir)}/v1`;

function readMagpie(configDir) {
  const file = readJson(join(configDir, "providers.json"), null);
  const providers = Array.isArray(file?.providers) ? file.providers.filter((p) => p && typeof p.id === "string" && p.id) : [];
  const plugin = readJson(join(configDir, "plugin-providers.json"), null);
  return {
    providers,
    order: strings(file?.order),
    deleted: new Set(strings(file?.deleted)),
    plugins: Array.isArray(plugin) ? plugin.filter((p) => p && typeof p.id === "string" && p.id) : [],
    groups: Array.isArray(file?.groups) ? file.groups.filter((g) => g && typeof g === "object" && typeof g.id === "string" && g.id) : [],
  };
}

// 一个 magpie 供应商的全部密钥（含明文，只在本模块内用）：顶层 key，然后 keys[]。
// magpie 的 accountConcurrency：{ <密钥编号>: n }，n 是这把密钥同时在途的请求上限，0 = 不限（magpie provider account-concurrency）。
function magpieKeys(raw) {
  const out = [];
  const seen = new Set();
  const caps = raw.accountConcurrency && typeof raw.accountConcurrency === "object" && !Array.isArray(raw.accountConcurrency) ? raw.accountConcurrency : {};
  const add = (name, key, off) => {
    if (typeof key !== "string" || !key) return;
    const id = keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    const cap = Number(caps[id]);
    out.push({ id, name, key, off: Boolean(off), ...(Number.isInteger(cap) && cap > 0 ? { concurrency: cap } : {}) });
  };
  add(typeof raw.keyName === "string" && raw.keyName ? raw.keyName : "默认", raw.key, false);
  (Array.isArray(raw.keys) ? raw.keys : []).forEach((item, index) => {
    if (item && typeof item === "object") add(typeof item.name === "string" && item.name ? item.name : `密钥 ${index + 1}`, item.key, item.off);
  });
  return out;
}

const publicKeys = (keys) => keys.map(({ id, name, key, off, concurrency }) => ({ id, name, hint: maskKey(key), off, ...(concurrency ? { concurrency } : {}) }));

// 请求头里可能夹着凭据（自定义鉴权头）：这类值只给界面看掩码。
export function maskHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string" || !name) continue;
    out[name] = SENSITIVE_HEADER.test(name) ? maskKey(value) : value;
  }
  return out;
}

// Magpie 与 Anthropic SDK 对 anthropic 字段统一按根前缀追加 /v1/messages，
// 而 lmfpd-sdk 仅在路径为空时补 /v1，带前缀路径（如 /anthropic）会漏掉 /v1。
function normalizeMagpieEndpoint(rawUrl, api) {
  const trimmed = rawUrl.trim();
  if (api !== "messages") return trimmed;
  const url = new URL(trimmed);
  const path = url.pathname.replace(/\/+$/, "");
  if (path && !/\/messages$/i.test(path) && !/\/v\d+$/i.test(path)) {
    url.pathname = `${path}/v1`;
    return url.toString().replace(/\/+$/, "");
  }
  return trimmed;
}

function magpieEndpoints(raw) {
  const endpoints = {};
  for (const [field, api] of Object.entries(MAGPIE_FIELDS)) {
    if (isHttpUrl(raw[field])) endpoints[api] = normalizeMagpieEndpoint(raw[field], api);
  }
  return endpoints;
}

const endpointApis = (provider) => APIS.filter((api) => provider.endpoints?.[api]);

function missingProtocol(provider, api) {
  return Object.assign(fail(400, `provider ${provider.name || provider.id} has no ${api} endpoint`), {
    protocolIssue: { stage: "configuration", api, available: endpointApis(provider) },
  });
}

// 网关的 /v1/models → { models: Map<供应商 id, 模型[]>, groupIds: Set<路由分组 id> }；连不上返回 null。
// id 以 group/ 开头的是路由分组，不是哪个供应商的模型：它的 owned_by 只是分组里第一个成员的供应商。
// 这类条目不进任何供应商的模型表，也不会凭空造出或排出一个供应商，只记下“网关里有这个分组”。
// 订阅供应商的各个账号（magpie 的 /v1/magpie/quotas）：供应商 id → [{ user, plan }]。拿不到就返回 null。
export const ACCOUNT_PREFIX = "acct:";
export const ACCOUNT_HEADER = "X-Magpie-Account";
export async function fetchGatewayAccounts(addr, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`http://${addr}/v1/magpie/quotas`, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body?.data)) return null;
    const out = new Map();
    for (const item of body.data) {
      if (!item || item.kind !== "subscription" || typeof item.provider !== "string" || typeof item.user !== "string" || !item.user) continue;
      if (!out.has(item.provider)) out.set(item.provider, []);
      const list = out.get(item.provider);
      if (!list.some((entry) => entry.user === item.user)) list.push({ user: item.user, plan: typeof item.plan === "string" ? item.plan : "" });
    }
    // 停用中的账号（比如被自动禁用的）可能不在额度列表里：从 /v1/magpie/accounts 补回来，标上 off，
    // 这样仍能指定它检测（magpie 允许把请求指定给停用的账号），恢复检测才有得测。旧版 magpie 没有这个接口时照旧。
    try {
      const listed = await fetchImpl(`http://${addr}/v1/magpie/accounts`, { signal: AbortSignal.timeout(6000), redirect: "error" });
      const data = listed.ok ? (await listed.json())?.data : null;
      for (const item of Array.isArray(data) ? data : []) {
        if (!item || item.kind !== "account" || typeof item.provider !== "string" || typeof item.user !== "string" || !item.user) continue;
        if (!out.has(item.provider)) out.set(item.provider, []);
        const list = out.get(item.provider);
        const found = list.find((entry) => entry.user === item.user);
        if (found) {
          if (item.on === false) found.off = true;
        } else if (item.on === false) {
          list.push({ user: item.user, plan: typeof item.plan === "string" ? item.plan : "", off: true });
        }
      }
    } catch {
      // 只是补充信息。
    }
    return out;
  } catch {
    return null;
  }
}

// 订阅账号当作网关供应商的“密钥”列出来：id 是 acct:<邮箱>，检测时用 X-Magpie-Account 头指定账号。
const accountKeys = (accounts) => (accounts || []).map(({ user, plan, off }) => ({ id: `${ACCOUNT_PREFIX}${user}`, name: user, hint: user, account: true, off: Boolean(off), ...(plan ? { plan } : {}) }));

export async function fetchGatewayModels(addr, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`http://${addr}/v1/models`, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body?.data)) return null;
    const groups = new Map();
    const groupIds = new Set();
    for (const item of body.data) {
      if (!item || typeof item.id !== "string") continue;
      if (item.id.startsWith(GROUP_PREFIX)) {
        if (item.id.length > GROUP_PREFIX.length) groupIds.add(item.id.slice(GROUP_PREFIX.length));
        continue;
      }
      // 路由分组模型 / auto 模型不是某个供应商自己的模型：它们的 owned_by 只是分组里第一个成员。
      // 当前 magpie 的 /v1/models 里它们是「裸组名 / auto/<id>」，不再带 group/ 前缀；
      // 只有带 native_endpoints 的条目才是供应商自己的原生模型。
      if (!strings(item.native_endpoints).length) continue;
      const slash = item.id.indexOf("/");
      const owner = typeof item.owned_by === "string" && item.owned_by ? item.owned_by : slash > 0 ? item.id.slice(0, slash) : "";
      if (!owner) continue;
      const id = item.id.startsWith(`${owner}/`) ? item.id.slice(owner.length + 1) : item.id;
      if (!id) continue;
      const model = {
        id,
        apis: [...new Set(strings(item.native_endpoints).map((path) => NATIVE[path]).filter(Boolean))],
        efforts: strings(item.reasoning_levels),
        tiers: strings(item.service_tiers),
      };
      if (typeof item.display_name === "string" && item.display_name) model.name = item.display_name;
      if (!groups.has(owner)) groups.set(owner, []);
      groups.get(owner).push(model);
    }
    return { models: groups, groupIds };
  } catch {
    return null;
  }
}

const stripKey = (ref) => {
  const hash = ref.lastIndexOf("#");
  return hash > 0 ? ref.slice(0, hash) : ref;
};

// providers.json 的 groups → 路由分组（只有数据，不含任何密钥）。
// 成员写法：<供应商 id>/<模型>，后面可以跟 #<密钥编号>；密钥编号就是密钥值 SHA-256 的前 10 位，和 provider.keys[].id 是同一套。
// 分组的 off 是布尔值时表示整个分组停用；是数组时列的是分组内被停用的成员（带不带 #密钥编号 都算匹配）。
// 只收没有隐藏、且成员非空的分组（magpie 自动生成的 auto-… 分组是隐藏的、没有成员），顺序同文件。
// hiddenProviders：在 magpie 里停用、因而不列出的供应商 [{ id, name }]。分组照样列出，成员标上 providerOff，界面好解释。
export function buildGroups(rawGroups, providers, gatewayGroupIds, hiddenProviders = []) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const stoppedById = new Map((hiddenProviders || []).map((entry) => [entry.id, entry]));
  const out = [];
  for (const raw of Array.isArray(rawGroups) ? rawGroups : []) {
    if (!raw || typeof raw.id !== "string" || !raw.id || raw.hidden === true) continue;
    const refs = strings(raw.members);
    if (!refs.length) continue;
    const offList = Array.isArray(raw.off) ? strings(raw.off) : [];
    const offExact = new Set(offList);
    const offBare = new Set(offList.map(stripKey));
    const members = refs.map((ref) => {
      const bare = stripKey(ref);
      const keyRef = bare.length < ref.length ? ref.slice(bare.length + 1) : "";
      const slash = bare.indexOf("/");
      const providerId = slash > 0 ? bare.slice(0, slash) : "";
      const model = slash > 0 ? bare.slice(slash + 1) : bare;
      const provider = byId.get(providerId) || null;
      const stopped = provider ? null : stoppedById.get(providerId) || null;
      // 订阅供应商的成员写的是账号（邮箱）：对上已登录的账号就换成它的 acct: 编号，检测时能固定到这个账号。
      const key = keyRef && provider ? provider.keys?.find((item) => item.id === keyRef || (item.account && item.name === keyRef)) : null;
      return {
        ref,
        providerId,
        providerName: provider ? provider.name : stopped ? stopped.name : null,
        model,
        keyId: key ? key.id : keyRef || null,
        keyHint: key?.hint ?? null,
        off: offExact.has(ref) || offBare.has(bare),
        known: Boolean(provider) && (!provider.models?.length || provider.models.some((item) => item.id === model)),
        providerOff: Boolean(stopped),
      };
    });
    out.push({
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      model: `${GROUP_PREFIX}${raw.id}`,
      routing: typeof raw.routing === "string" && raw.routing ? raw.routing : null,
      off: raw.off === true,
      inGateway: Boolean(gatewayGroupIds?.has(raw.id)),
      members,
    });
  }
  return out;
}

function buildMagpieProviders({ files, gateway, accounts, addr, now }) {
  const base = `http://${addr}/v1`;
  const gatewayEndpoints = { chat_completions: base, responses: base, messages: base };
  const out = [];
  const seen = new Set();

  const majorityApi = (models) => {
    const count = {};
    for (const model of models) for (const api of model.apis) count[api] = (count[api] || 0) + 1;
    return API_ORDER.slice().sort((a, b) => (count[b] || 0) - (count[a] || 0))[0];
  };

  // plugin-providers.json 里的显示名和模型表（订阅 / 插件供应商在 providers.json 里往往只有一个没名字的占位条目）。
  const plugins = new Map();
  for (const raw of files.plugins) {
    if (plugins.has(raw.id)) continue;
    plugins.set(raw.id, {
      name: typeof raw.name === "string" && raw.name ? raw.name : "",
      models: (Array.isArray(raw.models) ? raw.models : [])
        .filter((model) => model && typeof model.id === "string" && model.id)
        .map((model) => ({ id: model.id, ...(typeof model.name === "string" && model.name ? { name: model.name } : {}), apis: [], efforts: [], tiers: [] })),
    });
  }
  // 在 magpie 里停用的供应商（providers.json 的 off，或 plugin-providers.json 里标了 off / disabled）一律不列出来，
  // 不管它有没有密钥和模型；重新启用后下一次同步就回来。这里记下 id 和名字：定时任务、分组成员引用到它时好说明原因。
  const hidden = new Map();
  const pluginOff = new Set(files.plugins.filter((raw) => raw.off === true || raw.disabled === true).map((raw) => raw.id));

  for (const raw of files.providers) {
    if (seen.has(raw.id) || files.deleted.has(raw.id)) continue;
    seen.add(raw.id);
    const keys = magpieKeys(raw);
    const endpoints = magpieEndpoints(raw);
    const delisted = new Set(strings(raw.delisted));
    const listed = gateway?.get(raw.id)?.filter((model) => !delisted.has(model.id));
    const direct = keys.length > 0 && Object.keys(endpoints).length > 0;
    const provider = {
      id: raw.id,
      name: (typeof raw.name === "string" && raw.name) || plugins.get(raw.id)?.name || raw.id,
      source: "magpie",
      magpieId: raw.id,
      kind: direct ? "key" : "gateway",
      endpoints: direct ? endpoints : { ...gatewayEndpoints },
      defaultApi: "",
      keys: direct ? publicKeys(keys) : accountKeys(accounts?.get(raw.id)),
      models: [],
      off: Boolean(raw.off),
      syncedAt: now,
    };
    const mine = endpointApis(provider);
    // providers.json 的 models 才是这个供应商当前配置的模型表；/v1/models 只用来补 apis/efforts/tiers 等元数据。
    // （/v1/models 里还会混着路由组/auto 模型，不能整体覆盖这里的模型表。）
    const rawModels = strings(raw.models).filter((id) => !delisted.has(id));
    const listedById = new Map((listed || []).map((model) => [model.id, model]));
    if (rawModels.length || listed?.length) {
      const ids = [...rawModels];
      for (const id of listedById.keys()) if (!ids.includes(id)) ids.push(id);
      provider.models = ids.map((id) => {
        const hit = listedById.get(id);
        if (!hit) return { id, apis: direct ? mine : [], efforts: [], tiers: [] };
        const apis = hit.apis.filter((api) => mine.includes(api));
        return { ...hit, apis: direct ? (apis.length ? apis : mine) : hit.apis };
      });
    } else if (!direct) {
      provider.models = (plugins.get(raw.id)?.models ?? []).filter((model) => !delisted.has(model.id));
    }
    if (provider.off || pluginOff.has(provider.id)) hidden.set(provider.id, { name: provider.name, kind: provider.kind, models: provider.models.map((model) => model.id) });
    const wanted = MAGPIE_FIELDS[raw.baseAPI];
    provider.defaultApi = wanted && mine.includes(wanted) ? wanted : direct ? (mine.length === 1 ? mine[0] : mine.includes("chat_completions") ? "chat_completions" : mine[0]) : majorityApi(provider.models);
    const headers = maskHeaders(raw.headers);
    if (Object.keys(headers).length) provider.headers = headers;
    if (typeof raw.icon === "string" && raw.icon && raw.icon.length <= 20000) provider.icon = raw.icon;
    out.push(provider);
  }

  // 订阅 / 插件供应商：没有可直连的密钥，只能走网关。
  const viaGateway = (id, name, fallbackModels) => {
    if (seen.has(id)) return;
    seen.add(id);
    const listed = gateway?.get(id);
    const models = listed?.length ? listed : fallbackModels;
    out.push({
      id,
      name,
      source: "magpie",
      magpieId: id,
      kind: "gateway",
      endpoints: { ...gatewayEndpoints },
      defaultApi: majorityApi(models),
      keys: accountKeys(accounts?.get(id)),
      models,
      off: false,
      syncedAt: now,
    });
  };
  // 显示名用 plugin-providers.json 的 name（如 Devin）；没有名字才退回 id。
  for (const [id, plugin] of plugins) {
    if (pluginOff.has(id) && !seen.has(id)) {
      seen.add(id);
      hidden.set(id, { name: plugin.name || id, kind: "gateway", models: plugin.models.map((model) => model.id) });
      continue;
    }
    viaGateway(id, plugin.name || id, plugin.models);
  }
  // 网关里有、两个文件里都没有的供应商也能测，照样列出来。
  if (gateway) {
    for (const [owner] of gateway) if (!files.deleted.has(owner)) viaGateway(owner, owner, []);
  }

  // order 里列出的排前面，其余保持原来的先后。
  const rank = new Map(files.order.map((id, index) => [id, index]));
  const providers = out
    .filter((provider) => !hidden.has(provider.id))
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(a.provider.id) ?? 1e9) - (rank.get(b.provider.id) ?? 1e9) || a.index - b.index)
    .map((entry) => entry.provider);
  // hidden 带上模型表：设置里选了「置灰」时，看板照样把这些供应商列出来（只能看，不能测）。
  return { providers, hidden: [...hidden].map(([id, info]) => ({ id, name: info.name, kind: info.kind, models: [...new Set(info.models)] })) };
}

const comparable = (provider) => JSON.stringify({ ...provider, syncedAt: undefined });

// 同步：重建全部 magpie 来源的供应商，手动的原样保留。
export async function syncProviders({ configDir, state, fetch: fetchImpl = fetch, now = Date.now() }) {
  const addr = gatewayAddr(configDir);
  const files = readMagpie(configDir);
  const listing = await fetchGatewayModels(addr, fetchImpl);
  const gateway = listing ? listing.models : null;
  const accounts = listing ? await fetchGatewayAccounts(addr, fetchImpl) : null;
  const manual = state.providers.filter((provider) => provider.source === "manual");
  const manualIds = new Set(manual.map((provider) => provider.id));
  const built = buildMagpieProviders({ files, gateway, accounts, addr, now });
  const fresh = built.providers.filter((provider) => !manualIds.has(provider.id));

  const before = new Map(state.providers.filter((provider) => provider.source !== "manual").map((provider) => [provider.id, provider]));
  let added = 0;
  let updated = 0;
  for (const provider of fresh) {
    const old = before.get(provider.id);
    if (!old) added++;
    else if (comparable(old) !== comparable(provider)) updated++;
    before.delete(provider.id);
  }
  const removed = before.size;
  state.providers = [...fresh, ...manual];
  state.hiddenProviders = built.hidden.filter((entry) => !manualIds.has(entry.id));
  state.groups = buildGroups(files.groups, state.providers, listing?.groupIds, state.hiddenProviders);
  return { providers: state.providers, groups: state.groups, hiddenProviders: state.hiddenProviders, added, updated, removed, changed: added + updated + removed > 0, gateway: addr, reachable: gateway !== null };
}

// ---- 显示顺序 ----
// state.providers 始终按“跟随 magpie”的顺序存放：providers.json 的 order 里点名的在前（按 order），
// 然后是 providers.json 里没点名的（文件顺序）、插件 / 订阅供应商（plugin-providers.json 的顺序）、只在网关里出现的
// （/v1/models 里首次出现的顺序），最后是手动添加的（按添加先后）。
// 发给界面的列表再按 providerOrder 排一遍：点名的在前，没点名的（后来新增的）跟在后面、保持上面的相对顺序；
// providerOrder 里已经不存在的 id 排序时直接忽略。
export function orderProviders(providers, providerOrder) {
  if (!Array.isArray(providerOrder)) return providers;
  const rank = new Map(providerOrder.map((id, index) => [id, index]));
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(a.provider.id) ?? Infinity) - (rank.get(b.provider.id) ?? Infinity) || a.index - b.index)
    .map((entry) => entry.provider);
}

// PUT /api/providers/order 的请求体 → 要存的值。null = 跟随 magpie；数组里不认识的 id 丢掉（顺带清掉已经不存在的）。
// 在 magpie 里停用（因而没列出）的供应商的 id 也留着：它重新启用时还在原来的位置。
export function cleanProviderOrder(body, providers, hiddenProviders = []) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("order" in body)) throw fail(400, "order is required: an array of provider ids, or null to follow magpie");
  const { order } = body;
  if (order === null) return null;
  if (!Array.isArray(order)) throw fail(400, "order must be an array of provider ids, or null");
  if (order.length > 1000) throw fail(400, "order has too many entries (max 1000)");
  const seen = new Set();
  for (const id of order) {
    if (typeof id !== "string" || !id) throw fail(400, "order must contain only non-empty strings");
    if (id.length > 200) throw fail(400, "an id in order is too long (max 200 characters)");
    if (seen.has(id)) throw fail(400, `order names ${id.slice(0, 60)} more than once`);
    seen.add(id);
  }
  const known = new Set([...providers, ...(hiddenProviders || [])].map((provider) => provider.id));
  return order.filter((id) => known.has(id));
}

// ---- 路由分组的检测：逐个成员 ----
// 检测一个分组 = 直接检测它的每个成员，一个成员一次检测，用成员指定的那把密钥。跑不了的成员不算错误，记下原因跳过。
export const PROVIDER_OFF_NOTE = "供应商已在 magpie 中停用";
export const SKIP_TEXT = {
  "off-in-group": "分组内已停用",
  "provider-off": PROVIDER_OFF_NOTE,
  "provider-unknown": "供应商不存在",
  "key-unknown": "指定的密钥已不存在",
  "no-model": "供应商没有这个模型",
  "model-delisted": "模型已下线（不在供应商的模型表里）",
  "group-unknown": "分组不存在",
};
export const describeSkipped = (skipped) => skipped
  .map((item) => `${item.ref ?? (item.providerId ? `${item.providerId}/${item.model ?? "*"}` : `group/${item.groupId}`)}（${SKIP_TEXT[item.reason] || item.reason}）`)
  .join("；");

export const isHiddenProvider = (state, id) => (state.hiddenProviders || []).some((entry) => entry.id === id);

// members：只测这些成员（按 ref）；不给 = 全部。分组内停用的成员默认跳过，includeOff 时照测。
// → { targets: [{ providerId, model, keyId?, group: { id, name, ref } }], skipped: [{ groupId, ref, reason }] }，顺序同分组里的成员。
export function expandGroup(state, group, { members, includeOff = false } = {}) {
  const wanted = Array.isArray(members) ? new Set(members) : null;
  const targets = [];
  const skipped = [];
  for (const member of group.members || []) {
    if (wanted && !wanted.has(member.ref)) continue;
    const skip = (reason) => skipped.push({ groupId: group.id, ref: member.ref, reason });
    if (member.off && !includeOff) {
      skip("off-in-group");
      continue;
    }
    const provider = state.providers.find((item) => item.id === member.providerId);
    if (!provider) {
      skip(isHiddenProvider(state, member.providerId) ? "provider-off" : "provider-unknown");
      continue;
    }
    if (!member.model || (provider.models?.length && !provider.models.some((item) => item.id === member.model))) {
      skip("no-model");
      continue;
    }
    // 直连的供应商：成员点名的密钥必须还在。经网关的供应商没法指定密钥（由网关挑），照测。
    let keyId;
    if (member.keyId && provider.kind === "key") {
      if (!provider.keys?.some((key) => key.id === member.keyId)) {
        skip("key-unknown");
        continue;
      }
      keyId = member.keyId;
    } else if (member.keyId && provider.kind === "gateway" && provider.keys?.some((key) => key.id === member.keyId && key.account)) {
      keyId = member.keyId;
    }
    targets.push({ providerId: provider.id, model: member.model, ...(keyId ? { keyId } : {}), group: { id: group.id, name: group.name, ref: member.ref } });
  }
  return { targets, skipped };
}

// ---- 手动供应商 ----

function cleanEndpoints(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const api of APIS) {
    const value = input[api];
    if (value === undefined || value === null || value === "") continue;
    if (!isHttpUrl(value)) throw fail(400, `endpoints.${api} must be an http(s) URL`);
    out[api] = String(value).trim();
  }
  return out;
}

function cleanModels(input, apis, existing = []) {
  if (!Array.isArray(input)) throw fail(400, "models must be an array");
  const old = new Map(existing.map((model) => [model.id, model]));
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const id = typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const given = typeof item === "object" && item ? item : {};
    const before = old.get(id) || {};
    const pick = (name, fallback) => (Array.isArray(given[name]) ? strings(given[name]) : before[name] ?? fallback);
    const model = { id, apis: pick("apis", apis).filter((api) => APIS.includes(api)), efforts: pick("efforts", []), tiers: pick("tiers", []) };
    const name = typeof given.name === "string" && given.name ? given.name : before.name;
    if (name) model.name = name;
    out.push(model);
    if (out.length >= 2000) break;
  }
  return out;
}

function cleanHeaders(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw fail(400, "headers must be an object");
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw fail(400, `invalid header name: ${name.slice(0, 40)}`);
    if (typeof value !== "string" || /[\r\n]/.test(value) || value.length > 8000) throw fail(400, `invalid value for header ${name}`);
    out[name] = value;
  }
  return out;
}

const HEADER_SECRETS = "__headers";

// keys 数组就是新的完整列表：带 key 的是新增或替换（带 id 则保留该编号），只带 id 的沿用原密钥。
function applyKeys(input, existingSecret) {
  if (!Array.isArray(input)) throw fail(400, "keys must be an array");
  const old = new Map(existingSecret.map((entry) => [entry.id, entry]));
  const secret = [];
  const pub = [];
  const seen = new Set();
  input.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const hasKey = typeof item.key === "string" && item.key.trim();
    const before = typeof item.id === "string" ? old.get(item.id) : undefined;
    if (!hasKey && !before) return;
    const key = hasKey ? item.key.trim() : before.key;
    if (key.length > 4000) throw fail(400, "key is too long");
    const id = before ? before.id : keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 80) : before?.name || `密钥 ${index + 1}`;
    secret.push({ id, name, key });
    pub.push({ id, name, hint: maskKey(key), off: Boolean(item.off) });
  });
  return { secret, pub };
}

// 请求头：界面拿到的是掩码；它把掩码原样送回来时沿用原值。
function applyHeaders(input, existingSecret) {
  const clean = cleanHeaders(input);
  const secret = {};
  for (const [name, value] of Object.entries(clean)) {
    const before = existingSecret?.[name];
    secret[name] = before !== undefined && SENSITIVE_HEADER.test(name) && value === maskKey(before) ? before : value;
  }
  return { secret, pub: maskHeaders(secret) };
}

function pickDefaultApi(wanted, endpoints) {
  const have = APIS.filter((api) => endpoints[api]);
  if (have.includes(wanted)) return wanted;
  return API_ORDER.find((api) => have.includes(api)) || "";
}

function writeProviderSecrets(store, id, keys, headers) {
  const secrets = store.readSecrets();
  if (keys) secrets[id] = keys;
  if (headers) {
    const all = secrets[HEADER_SECRETS] && typeof secrets[HEADER_SECRETS] === "object" ? secrets[HEADER_SECRETS] : {};
    if (Object.keys(headers).length) all[id] = headers;
    else delete all[id];
    if (Object.keys(all).length) secrets[HEADER_SECRETS] = all;
    else delete secrets[HEADER_SECRETS];
  }
  store.writeSecrets(secrets);
}

export function createManualProvider(store, body) {
  if (!body || typeof body !== "object") throw fail(400, "a JSON object is required");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
  if (!name) throw fail(400, "name is required");
  const endpoints = cleanEndpoints(body.endpoints);
  const apis = APIS.filter((api) => endpoints[api]);
  if (!apis.length) throw fail(400, "at least one endpoint URL is required");
  const keys = applyKeys(body.keys ?? [], []);
  const headers = applyHeaders(body.headers, {});
  const provider = {
    id: newId("manual"),
    name,
    source: "manual",
    kind: "key",
    endpoints,
    defaultApi: pickDefaultApi(body.defaultApi, endpoints),
    keys: keys.pub,
    models: cleanModels(body.models ?? [], apis),
    off: Boolean(body.off),
  };
  if (Object.keys(headers.pub).length) provider.headers = headers.pub;
  writeProviderSecrets(store, provider.id, keys.secret, headers.secret);
  store.state.providers.push(provider);
  store.save();
  return provider;
}

export function patchManualProvider(store, id, body) {
  const provider = store.state.providers.find((item) => item.id === id);
  if (!provider) throw fail(404, "provider not found");
  if (provider.source !== "manual") throw fail(400, "providers synced from magpie are read-only here; change them in magpie and sync");
  if (!body || typeof body !== "object") throw fail(400, "a JSON object is required");
  const secrets = store.readSecrets();
  let keys = null;
  let headers = null;
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    if (!name) throw fail(400, "name must not be empty");
    provider.name = name;
  }
  if (body.endpoints !== undefined) {
    const endpoints = cleanEndpoints(body.endpoints);
    if (!Object.keys(endpoints).length) throw fail(400, "at least one endpoint URL is required");
    provider.endpoints = endpoints;
  }
  const apis = endpointApis(provider);
  if (body.defaultApi !== undefined || body.endpoints !== undefined) {
    provider.defaultApi = pickDefaultApi(body.defaultApi ?? provider.defaultApi, provider.endpoints);
  }
  if (body.keys !== undefined) {
    keys = applyKeys(body.keys, Array.isArray(secrets[id]) ? secrets[id] : []);
    provider.keys = keys.pub;
  }
  if (body.models !== undefined) provider.models = cleanModels(body.models, apis, provider.models);
  else if (body.endpoints !== undefined) {
    provider.models = provider.models.map((model) => {
      const kept = model.apis.filter((api) => apis.includes(api));
      return { ...model, apis: kept.length ? kept : apis };
    });
  }
  if (body.headers !== undefined) {
    headers = applyHeaders(body.headers, secrets[HEADER_SECRETS]?.[id]);
    if (Object.keys(headers.pub).length) provider.headers = headers.pub;
    else delete provider.headers;
  }
  if (body.off !== undefined) provider.off = Boolean(body.off);
  if (keys || headers) writeProviderSecrets(store, id, keys?.secret, headers?.secret);
  store.save();
  return provider;
}

export function deleteManualProvider(store, id) {
  const provider = store.state.providers.find((item) => item.id === id);
  if (!provider) throw fail(404, "provider not found");
  if (provider.source !== "manual") throw fail(400, "only manually added providers can be deleted");
  store.state.providers = store.state.providers.filter((item) => item.id !== id);
  const secrets = store.readSecrets();
  delete secrets[id];
  if (secrets[HEADER_SECRETS]) {
    delete secrets[HEADER_SECRETS][id];
    if (!Object.keys(secrets[HEADER_SECRETS]).length) delete secrets[HEADER_SECRETS];
  }
  store.writeSecrets(secrets);
  store.save();
}

// ---- 发请求时的解析 ----

// api: 'auto' → 模型只支持一种就用它；否则客户端预设对应的协议（prefer，供应商和模型都支持的话）；
// 否则供应商的默认协议（模型支持的话）；否则 Messages → Responses → Chat → Gemini 里第一个可用的。
// avoid：自动回退时排除已被上游拒绝的协议。
export function resolveApi(provider, modelId, wanted = "auto", { prefer, avoid = [] } = {}) {
  const mine = endpointApis(provider);
  if (wanted && wanted !== "auto") {
    if (!APIS.includes(wanted)) throw fail(400, `unknown api: ${wanted}`);
    if (!mine.includes(wanted)) throw missingProtocol(provider, wanted);
    return wanted;
  }
  if (!mine.length) throw fail(400, `provider ${provider.name || provider.id} has no usable endpoint`);
  const model = provider.models?.find((item) => item.id === modelId);
  let supported = model?.apis?.length ? model.apis.filter((api) => mine.includes(api)) : mine;
  if (!supported.length) supported = mine;
  if (avoid.length) {
    supported = supported.filter((api) => !avoid.includes(api));
    if (!supported.length) return null;
  }
  if (supported.length === 1) return supported[0];
  if (prefer && supported.includes(prefer)) return prefer;
  if (provider.defaultApi && supported.includes(provider.defaultApi)) return provider.defaultApi;
  return API_ORDER.find((api) => supported.includes(api)) || supported[0];
}

function chooseKey(keys, wantedId, providerName) {
  if (wantedId) {
    const found = keys.find((key) => key.id === wantedId);
    if (!found) throw fail(400, `the selected key of ${providerName} no longer exists`);
    return found;
  }
  return keys.find((key) => !key.off) || null;
}

// 返回 { baseUrl, apiKey, model, extraHeaders?, route, keyId?, keyHint?, secrets }。
// secrets 是要从结果里抹掉的敏感串（密钥、敏感请求头的值）。只在发请求的那一刻调用。
export function resolveTarget({ provider, model, api, keyId: wantedKey, configDir, store }) {
  const name = provider.name || provider.id;
  if (provider.kind === "gateway") {
    const target = { baseUrl: gatewayBase(configDir), apiKey: "", model: `${provider.magpieId || provider.id}/${model}`, route: "gateway", secrets: [] };
    // 指定了订阅账号：带上 X-Magpie-Account，magpie 只用这个账号发。
    if (wantedKey) {
      const account = (provider.keys || []).find((key) => key.id === wantedKey && key.account);
      if (!account) throw fail(400, `the selected account of ${name} is no longer signed in to magpie; sync providers and try again`);
      target.extraHeaders = { [ACCOUNT_HEADER]: account.name };
      target.keyId = account.id;
      target.keyHint = account.name;
    }
    return target;
  }
  let keys;
  let headers;
  let baseUrl = provider.endpoints?.[api];
  if (provider.source === "magpie") {
    const raw = readMagpie(configDir).providers.find((item) => item.id === (provider.magpieId || provider.id));
    if (!raw) throw fail(400, `${name} is no longer in magpie's providers.json; sync providers and try again`);
    keys = magpieKeys(raw);
    headers = raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers) ? raw.headers : undefined;
    baseUrl = magpieEndpoints(raw)[api] || baseUrl;
    if (!keys.length) throw fail(400, `${name} has no API key in magpie any more; sync providers and try again`);
  } else {
    const secrets = store.readSecrets();
    keys = (Array.isArray(secrets[provider.id]) ? secrets[provider.id] : []).map((entry) => ({
      ...entry,
      off: Boolean(provider.keys?.find((key) => key.id === entry.id)?.off),
    }));
    headers = secrets[HEADER_SECRETS]?.[provider.id];
  }
  if (!baseUrl) throw missingProtocol(provider, api);
  const key = chooseKey(keys, wantedKey, name);
  const extraHeaders = {};
  const sensitive = [];
  for (const [headerName, value] of Object.entries(headers || {})) {
    if (typeof value !== "string") continue;
    extraHeaders[headerName] = value;
    if (SENSITIVE_HEADER.test(headerName) && value.length >= 6) sensitive.push(value);
  }
  const target = { baseUrl, apiKey: key?.key || "", model, route: "direct", secrets: sensitive };
  if (Object.keys(extraHeaders).length) target.extraHeaders = extraHeaders;
  if (key) {
    target.keyId = key.id;
    target.keyHint = maskKey(key.key);
    target.secrets.push(key.key);
  }
  return target;
}

// 把对象里所有出现的敏感串换成掩码（上游的报错有时会把密钥原样回显）。
export function redactDeep(value, secrets) {
  const list = (secrets || []).filter((secret) => typeof secret === "string" && secret.length >= 4);
  if (!list.length) return value;
  const scrub = (text) => {
    let out = text;
    for (const secret of list) if (out.includes(secret)) out = out.split(secret).join(maskKey(secret));
    return out;
  };
  const walk = (item) => {
    if (typeof item === "string") return scrub(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      const out = {};
      for (const [name, inner] of Object.entries(item)) out[scrub(name)] = walk(inner);
      return out;
    }
    return item;
  };
  return walk(value);
}

// 端点地址 → 该协议的根（去掉协议后缀；没有路径时补 /v1），用来拼 /models。
// Gemini 的端点可以是 API 根（…/v1beta）、模型集合（…/v1beta/models）或完整的生成地址（…/models/x:streamGenerateContent），
// 都收成 API 根；没有路径时补 /v1beta。
function apiRoot(endpoint, api) {
  const url = new URL(endpoint);
  let path = url.pathname.replace(/\/+$/, "");
  if (api === "gemini") {
    path = path.replace(/\/models\/[^/]+:(?:stream)?generateContent$/i, "").replace(/\/models$/, "");
    if (!path) path = "/v1beta";
  } else if (path.endsWith(SUFFIX[api])) path = path.slice(0, -SUFFIX[api].length);
  if (!path) path = "/v1";
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

// 从上游 /models 拉模型列表（直连的供应商）。返回模型 id 数组。
// 首选端点返回 404/405 时（如仅 OpenAI 路径实现了 /models），自动回退尝试其余已配置端点。
export async function fetchUpstreamModels({ provider, configDir, store, fetch: fetchImpl = fetch }) {
  const apis = endpointApis(provider);
  if (!apis.length) throw fail(400, "the provider has no endpoint");
  const preferred = provider.defaultApi && apis.includes(provider.defaultApi) ? provider.defaultApi : null;
  const candidates = preferred ? [preferred, ...apis.filter((item) => item !== preferred)] : apis;

  let lastError;
  for (let index = 0; index < candidates.length; index += 1) {
    const api = candidates[index];
    const target = resolveTarget({ provider, model: "", api, configDir, store });
    const headers = { accept: "application/json", ...(target.extraHeaders || {}) };
    if (target.apiKey) {
      if (api === "messages") {
        headers["x-api-key"] = target.apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else if (api === "gemini") {
        headers["x-goog-api-key"] = target.apiKey;
      } else {
        headers.authorization = `Bearer ${target.apiKey}`;
      }
    }
    let response;
    try {
      response = await fetchImpl(`${apiRoot(target.baseUrl, api)}/models`, { headers, signal: AbortSignal.timeout(15000), redirect: "error" });
    } catch (error) {
      throw fail(502, redactDeep(`the model list request failed: ${error?.message || error}`, target.secrets));
    }
    if (!response.ok) {
      const error = fail(502, `the model list request returned HTTP ${response.status}`);
      if ((response.status === 404 || response.status === 405) && index < candidates.length - 1) {
        lastError = error;
        continue;
      }
      throw error;
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw fail(502, "the model list response is not JSON");
    }
    const items = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : null;
    if (!items) throw fail(502, "the model list response has no data array");
    const ids = [];
    for (const item of items) {
      let id = typeof item === "string" ? item : typeof item?.id === "string" ? item.id : typeof item?.name === "string" ? item.name : "";
      // Gemini 的模型列表是 { models: [{ name: "models/gemini-…" }] }。
      if (api === "gemini") id = id.replace(/^models\//, "");
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }
  throw lastError;
}

export function mergeModelIds(provider, ids) {
  const apis = endpointApis(provider);
  provider.models = cleanModels(ids, apis, provider.models);
  return provider.models;
}
