// 跨视图的动作：主题 / 语言解析与保存、设置保存、参考库检查、各类列表的回填。
import { api, listOf } from "./api.js";
import { state, emit, local, upsert } from "./store.js";
import { setLang, t } from "./i18n.js";
import { refreshLineFields } from "./linefield.js";

const prefersDark = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

export async function requestPrompts(shown, index = null) {
  const count = index === null ? 3 : 1;
  const others = shown.filter((item, slot) => item && slot !== index);
  // 换一组：三条语种互不相同（服务端默认如此）。只换一条：换成和这一条当前不同的语种（可以和另外两条重复），并避开它们的目标数量。
  const current = index === null ? null : shown[index]?.lang;
  const data = await api.challenges(index === null ? { count } : {
    count, excludeCounts: others.map((item) => item.expected_count), ...(current ? { excludeLangs: [current] } : {}),
  });
  if (data?.challenges?.length !== count || !data.challenges.every((item) => item?.prompt)) throw new Error(t("detect.challengeFailed"));
  return data.challenges;
}

// 用户明确选了浅色 / 深色就用它；“跟随系统”看 prefers-color-scheme（系统一变界面跟着变）。
// 只有拿不到 matchMedia 时才退回 URL 的 ?theme= 参数。
export function resolveTheme() {
  const saved = state.settings.theme;
  if (saved === "light" || saved === "dark") return saved;
  if (prefersDark) return prefersDark.matches ? "dark" : "light";
  if (state.params.theme === "light" || state.params.theme === "dark") return state.params.theme;
  return "light";
}

export function applyTheme() {
  const theme = resolveTheme();
  const root = document.documentElement;
  if (root.dataset.theme === theme) return theme;
  root.classList.add("theme-switching");
  root.dataset.theme = theme;
  // 画布的墨色是从 CSS 变量读的：换主题后要重读。
  requestAnimationFrame(() => {
    refreshLineFields();
    requestAnimationFrame(() => root.classList.remove("theme-switching"));
  });
  emit("theme", theme);
  return theme;
}

prefersDark?.addEventListener?.("change", () => applyTheme());

export function resolveLang() {
  const saved = state.settings.lang;
  if (saved === "zh" || saved === "en") return saved;
  if (state.params.lang === "zh" || state.params.lang === "en") return state.params.lang;
  return "zh";
}

export function applyLang() {
  const lang = resolveLang();
  setLang(lang);
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  return lang;
}

export async function saveSettings(patch) {
  Object.assign(state.settings, patch);
  if ("theme" in patch) {
    local.set("theme", patch.theme);
    applyTheme();
  }
  if ("lang" in patch) local.set("lang", patch.lang);
  emit("settings", patch);
  const saved = await api.patchSettings(patch);
  const settings = saved?.settings || saved;
  if (settings && typeof settings === "object" && "theme" in settings) {
    state.settings = { ...state.settings, ...settings };
    emit("settings", patch);
  }
  return state.settings;
}

export function setBank(value) {
  const bank = value?.bank && typeof value.bank === "object" ? value.bank : value;
  if (value?.sdk?.current) state.sdk = { ...(state.sdk || {}), current: value.sdk.current };
  if (!bank || typeof bank !== "object") return;
  state.bank = { ...(state.bank || {}), ...bank };
  emit("bank", state.bank);
}

/** 检查参考库（顺带检查 SDK）。返回 { changed, sdk } 供调用方提示。 */
export async function checkBank(force = true) {
  state.bankBusy = true;
  emit("bankBusy", true);
  try {
    const result = await api.updateBank(force);
    state.bankChanged = Boolean(result?.changed);
    if (result?.bank) setBank(result);
    return result || {};
  } finally {
    state.bankBusy = false;
    emit("bankBusy", false);
  }
}

const orderOf = (data, fallback) => (Array.isArray(data.providerOrder) ? data.providerOrder : data.providerOrder === null ? null : fallback);

/** 供应商列表类的响应 / 事件：{ providers, providerOrder?, magpie? }。列表是服务端排好序的，原样收下。 */
export function applyProviders(data) {
  if (!data || typeof data !== "object") return false;
  if (data.magpie) state.magpie = data.magpie;
  if ("providerOrder" in data) state.providerOrder = orderOf(data, state.providerOrder);
  if (Array.isArray(data.groups)) state.groups = data.groups;
  if (Array.isArray(data.hiddenProviders)) state.hiddenProviders = data.hiddenProviders;
  return setList("providers", data);
}

export function setList(name, data) {
  const list = listOf(data, name);
  if (!list) return false;
  state[name] = list;
  emit(name);
  return true;
}

// 增删改的响应可能是单个对象、也可能是整个列表：两种都接住。
export function applyItem(name, data, singular) {
  if (setList(name, data)) return;
  const item = (singular && data?.[singular]) || data;
  if (item && typeof item === "object" && item.id) {
    upsert(state[name], item);
    emit(name);
  }
}

export function removeItem(name, id) {
  state[name] = state[name].filter((item) => item.id !== id);
  emit(name);
}

export async function reloadBootstrap() {
  const data = await api.bootstrap();
  applyBootstrap(data);
  return data;
}

export function applyBootstrap(data) {
  if (!data) return;
  state.version = data.version || state.version;
  if (data.settings) state.settings = { ...state.settings, ...data.settings };
  for (const name of ["providers", "presets", "overrides", "schedules", "clients", "langs"]) {
    if (Array.isArray(data[name])) state[name] = data[name];
  }
  // 没有 providerOrder 字段 = 旧版服务，不支持自定义顺序（界面上不出排序控件）。
  state.providerOrder = "providerOrder" in data ? orderOf(data, undefined) : undefined;
  state.groups = Array.isArray(data.groups) ? data.groups : [];
  state.hiddenProviders = Array.isArray(data.hiddenProviders) ? data.hiddenProviders : [];
  if (data.bank) state.bank = data.bank;
  if (data.magpie) state.magpie = data.magpie;
  if (data.notify) state.notify = data.notify;
  if (data.autoOff) state.autoOff = data.autoOff;
  if (data.sdk) state.sdk = data.sdk;
  state.standalone = Boolean(data.standalone);
  state.exportDefaultDir = typeof data.exportDefaultDir === "string" ? data.exportDefaultDir : "";
  // 引擎没载入时服务照常起来，但 sdk.current 为空、参考库带着错误原因。
  state.engineError = data.sdk && data.sdk.current === null ? String(data.bank?.error || "the detection engine is unavailable") : "";
  for (const run of data.activeRuns || []) if (run?.id) state.runs.set(run.id, run);
  state.ready = true;
  for (const name of ["providers", "presets", "overrides", "schedules", "clients", "bank", "notify", "autoOff"]) emit(name);
}
