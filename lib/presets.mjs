// 检测预设：默认配置、内置的三个预设，以及配置 / 覆盖补丁的校验。
// 这里全是纯函数，存储和服务都从这里取“一份合法的配置长什么样”。

export const APIS = ["chat_completions", "responses", "messages", "gemini"];
export const SERVICE_TIERS = ["default", "flex", "fast", "ultrafast"];
// 推理强度存统一的五档值；各客户端界面上的叫法（extra、extra high）见 engine/clients.mjs。空值或别的值一律按 medium。
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const DEFAULT_EFFORT = "medium";

export const DEFAULT_CONFIG = Object.freeze({
  api: "auto",
  client: "standard",
  clientMode: "lite",
  effort: DEFAULT_EFFORT,
  serviceTier: "default",
  stream: true,
  parallel: true,
  lenient: true,
  autoVerify: true,
  rounds: 1,
  lang: "random",
  timeoutSec: 120,
});

export const MAX_ROUNDS = 10;

// 提示词语种（和 engine/challenges.mjs 的 LANGS 同序）。覆盖规则里的 langs = 只用这些语种的提示词检测。
export const PROMPT_LANGS = ["zh", "en", "ja", "ko", "fr"];

const BUILTIN = [
  {
    id: "builtin-quick",
    name: "标准快测",
    builtin: true,
    config: { ...DEFAULT_CONFIG },
  },
  {
    id: "builtin-strict",
    name: "严格复核",
    builtin: true,
    config: { ...DEFAULT_CONFIG, parallel: false, lenient: false, rounds: 3 },
  },
  {
    id: "builtin-coding",
    name: "编程客户端",
    builtin: true,
    config: { ...DEFAULT_CONFIG, client: "match", clientMode: "lite" },
  },
];

export const BUILTIN_PRESET_IDS = BUILTIN.map((preset) => preset.id);

export function builtinPresets() {
  return BUILTIN.map((preset) => ({ ...preset, config: { ...preset.config } }));
}

const isBool = (value) => typeof value === "boolean";

// 只留下认识的字段和合法的值；不合法的值直接丢掉，不报错。
// 覆盖规则的 patch、请求里的 config、预设的 config 都过这一道。
export function sanitizePatch(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  if (input.api === "auto" || APIS.includes(input.api)) out.api = input.api;
  if (typeof input.client === "string" && input.client.trim() && input.client.length <= 64) out.client = input.client.trim();
  if (input.clientMode === "lite" || input.clientMode === "full") out.clientMode = input.clientMode;
  // 给了 effort 就归一化（不认识的值、空串 → medium），不拒绝。
  if (input.effort !== undefined) out.effort = EFFORTS.includes(input.effort) ? input.effort : DEFAULT_EFFORT;
  if (SERVICE_TIERS.includes(input.serviceTier)) out.serviceTier = input.serviceTier;
  for (const name of ["stream", "parallel", "lenient", "autoVerify"]) {
    if (isBool(input[name])) out[name] = input[name];
  }
  if (input.rounds !== undefined) {
    const rounds = Number(input.rounds);
    if (Number.isInteger(rounds) && rounds >= 1 && rounds <= MAX_ROUNDS) out.rounds = rounds;
  }
  // langs：限定提示词语种（覆盖规则用）。去重、按固定顺序排；一个都不认识就不设。
  if (Array.isArray(input.langs)) {
    const langs = PROMPT_LANGS.filter((code) => input.langs.includes(code));
    if (langs.length) out.langs = langs;
  }
  // lang 不再是可选项：提示词语言永远随机。字段留在配置里只为兼容，值恒为 'random'（见 normalizeConfig）。
  if (input.timeoutSec !== undefined) {
    const seconds = Number(input.timeoutSec);
    if (Number.isFinite(seconds) && seconds >= 5 && seconds <= 3600) out.timeoutSec = Math.round(seconds);
  }
  return out;
}

export function normalizeConfig(input, base = DEFAULT_CONFIG) {
  return { ...DEFAULT_CONFIG, ...sanitizePatch(base), ...sanitizePatch(input), lang: "random" };
}

// 通配：只认 *，整串匹配，区分大小写。
export function globMatch(pattern, value) {
  const text = String(pattern ?? "");
  if (!text.includes("*")) return text === String(value ?? "");
  const source = text.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`).test(String(value ?? ""));
}

// 命中的覆盖规则，按生效顺序：就是列表里的先后（用户可以拖动排序），后面的盖过前面的同名设置。
export function matchingOverrides(overrides, providerId, model) {
  const list = Array.isArray(overrides) ? overrides : [];
  return list.filter((rule) => rule && globMatch(rule.providerId || "*", providerId) && (!rule.model || globMatch(rule.model, model)));
}

// 新规则放哪：供应商级的接在最后一条供应商级规则后面（不会盖过已有的模型级规则），模型级的放到最后。
export function insertOverride(list, rule) {
  if (rule.model) return [...list, rule];
  let at = 0;
  list.forEach((item, index) => {
    if (!item.model) at = index + 1;
  });
  return [...list.slice(0, at), rule, ...list.slice(at)];
}

// 最终配置 = 预设 ← 供应商级覆盖 ← 模型级覆盖 ← 请求里显式给的 config。
export function resolveConfig({ preset, overrides, providerId, model, config }) {
  let out = normalizeConfig(preset?.config);
  for (const rule of matchingOverrides(overrides, providerId, model)) out = { ...out, ...sanitizePatch(rule.patch) };
  return { ...out, ...sanitizePatch(config), lang: "random" };
}
