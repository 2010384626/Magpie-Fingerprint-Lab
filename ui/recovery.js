// 页面服务只给导航请求签发口令。借当前历史条目跨一次 reload 传递界面选项，
// 不改地址，不依赖沙盒中可能禁用的 sessionStorage，不保存口令或密钥表单。
import { DEFAULT_CONFIG } from "./format.js";

const RECOVERY_WINDOW = 60000;

function takeRecovery() {
  try {
    const { fplabRecovery, ...rest } = window.history.state || {};
    if (fplabRecovery) window.history.replaceState(rest, "");
    const age = Date.now() - fplabRecovery?.at;
    if (age >= 0 && age < RECOVERY_WINDOW && Number.isInteger(fplabRecovery.count)) return fplabRecovery;
  } catch {
    // 不支持 history.state 时保留手动恢复入口。
  }
}

const previous = takeRecovery();
export const restored = previous?.views || {};
export const interrupted = previous?.interrupted === true;
export let reloading = false;

// 自由输入的模型名在回车或失焦前尚未写回草稿。只读取已绑定的模型框，
// 不枚举表单，也不因重启触发 change 或提交。
const modelBoxes = new WeakMap();
export function trackModel(target, box) {
  modelBoxes.set(target, box);
}

export function snapshotModel(target) {
  const box = modelBoxes.get(target);
  const pending = box?.isConnected ? box.pendingValue() : undefined;
  return pending === undefined ? target : { ...target, model: pending };
}

// 仅保留供应商/密钥的标识、模型、路由选择和已知配置项，不拷贝整个草稿。
export function snapshotTargets({ targets, presetId, config, folded }) {
  const selected = targets.map((target) => {
    if (target.kind === "group") return { kind: "group", groupId: target.groupId, refs: target.refs };
    const { providerId, keyId, model } = snapshotModel(target);
    return { providerId, keyId, model };
  });
  const settings = {};
  for (const key of [...Object.keys(DEFAULT_CONFIG), "langs"]) {
    if (key in config) settings[key] = config[key];
  }
  return { targets: selected, presetId, config: settings, folded };
}

// 控件通过 .value 初始化，不能用 defaultValue 判断是否编辑过。只记录节点，不缓存输入内容。
const pendingEdits = new WeakSet();
export function trackEdits(root) {
  root.addEventListener("input", ({ target }) => {
    if (target.matches("textarea, input[autocomplete=off]:not([role=combobox]), input[type=number]")) pendingEdits.add(target);
  });
  root.addEventListener("change", ({ target }) => pendingEdits.delete(target));
}

// 不强制关闭编辑器。等对话框自行关闭后再取快照，避免把表单写入历史条目。
export function recoverSession(notice, snapshot, manual) {
  const dialog = document.querySelector("dialog[open]");
  if (dialog) {
    dialog.addEventListener("close", () => recoverSession(notice, snapshot, manual), { once: true });
    return;
  }
  // 切到明文显示的密码框仍在 .input-wrap 内。
  const secrets = [...document.querySelectorAll(".input-wrap input, input[type=password]")];
  const active = document.activeElement;
  const unsaved = secrets.some((el) => el.value) || (pendingEdits.has(active) && !secrets.includes(active));
  if (unsaved || !reloadForRestart(notice, snapshot)) manual({ unsaved });
}

export function reloadForRestart({ instance, interrupted }, snapshot) {
  // 同一实例仍拒绝新页面（如代理丢了请求头）时不能循环刷新。
  const now = Date.now();
  const recent = previous && now - previous.at < RECOVERY_WINDOW;
  if (recent && (!instance || instance === previous.instance || previous.count >= 3)) return false;
  try {
    const fplabRecovery = { at: now, instance, interrupted, views: snapshot(), count: recent ? previous.count + 1 : 1 };
    const state = window.history.state;
    window.history.replaceState({ ...state, fplabRecovery }, "");
    try {
      window.location.reload();
      reloading = true;
      return true;
    } catch {
      window.history.replaceState(state, "");
    }
  } catch {
    // 快照、克隆或历史记录不可用时，保留原页面供用户手动恢复。
  }
  return false;
}
