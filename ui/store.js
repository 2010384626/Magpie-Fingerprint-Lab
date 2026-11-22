// 全局状态 + 极简事件总线。视图订阅自己关心的主题，离开时退订。

export const state = {
  ready: false,
  version: "",
  settings: { theme: "auto", lang: "auto", autoSyncProviders: true, bankAutoUpdate: true, sdkAutoUpdate: true,
    bankCheckHours: 6, keepRuns: 2000, defaultPresetId: "", concurrency: 2 },
  providers: [], // 服务端已经排好序：界面任何地方都按这个顺序画，不再自己排
  providerOrder: undefined, // undefined = 服务不支持自定义顺序；null = 跟随 magpie；数组 = 自定义顺序
  hiddenProviders: [], // 在 magpie 里停用、已经不再列出的供应商：[{ id, name }]，只用来给旧引用配个名字
  groups: [], // magpie 的路由组（成员 = 供应商/模型#密钥）；空 = 不出任何路由组界面
  presets: [],
  overrides: [],
  schedules: [],
  clients: [],
  bank: null,
  langs: [],
  magpie: { gateway: "", reachable: false },
  sdk: { current: "", source: null },
  standalone: false,
  exportDefaultDir: "", // 服务端给的默认导出目录（电脑的“下载”文件夹）
  engineError: "",
  bankBusy: false, // 正在检查 / 更新参考库（流动小条换成扫光）
  runs: new Map(), // id → Run（进行中的、和这次会话里打开过的）
  conn: "connecting", // connecting | open | retry
  params: { theme: "", lang: "", embedded: false, provider: "" },
};

const listeners = new Map();

export function on(topic, fn) {
  let set = listeners.get(topic);
  if (!set) listeners.set(topic, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

export function emit(topic, payload) {
  const set = listeners.get(topic);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn(payload);
    } catch (error) {
      console.error(`[fplab] listener ${topic}`, error);
    }
  }
}

// 每条检测最近一次收到更新的时刻：用来发现“还显示进行中、其实早没动静了”的记录。
export const runSeenAt = new Map();

export function setRun(run) {
  if (!run || !run.id) return;
  state.runs.set(run.id, run);
  runSeenAt.set(run.id, Date.now());
  // 只留最近的一批，免得长时间开着越积越多。
  if (state.runs.size > 120) {
    for (const [id, item] of state.runs) {
      if (state.runs.size <= 80) break;
      if (item.status !== "running" && item.status !== "queued") {
        state.runs.delete(id);
        runSeenAt.delete(id);
      }
    }
  }
  emit("run", run);
}

export const isActive = (run) => Boolean(run && (run.status === "running" || run.status === "queued"));

export function upsert(list, item) {
  const at = list.findIndex((entry) => entry.id === item.id);
  if (at >= 0) list[at] = item;
  else list.push(item);
  return list;
}

export const providerById = (id) => state.providers.find((provider) => provider.id === id) || null;
export const presetById = (id) => state.presets.find((preset) => preset.id === id) || null;

// 沙盒框架里 localStorage 可能直接抛错：只当作尽力而为的缓存。
const memory = new Map();
export const local = {
  get(key) {
    try {
      const value = window.localStorage.getItem(`fplab:${key}`);
      if (value !== null) return value;
    } catch {
      // 用内存兜底。
    }
    return memory.has(key) ? memory.get(key) : null;
  },
  set(key, value) {
    memory.set(key, String(value));
    try {
      window.localStorage.setItem(`fplab:${key}`, String(value));
    } catch {
      // 用内存兜底。
    }
  },
};
