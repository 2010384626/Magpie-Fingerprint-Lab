// 检测配置表单：检测页和预设编辑共用。value 是完整的 Preset.config。
// 提示词语言不在这里：提示词永远随机语言，界面不发送 lang。
import { h } from "../dom.js";
import { t } from "../i18n.js";
import { state } from "../store.js";
import { DEFAULT_CONFIG, effortOptions, normalizeConfig, CARBON, allCarbon } from "../format.js";
import { segmented, toggle, field } from "./ui.js";

// models：可选，返回当前要检测的模型 id 列表（检测页用），用来收窄推理强度的档位。
// caps：实测页用，去掉检测轮数和四个开关（流式、并行、宽松、自动验证），这几项只对指纹检测有意义。
export function configForm({ value, onChange, models, caps = false }) {
  const modelList = () => (typeof models === "function" ? models() : []) || [];
  let config = normalizeConfig(value);
  const change = (patch) => {
    config = { ...config, ...patch };
    // 换了客户端或协议后，当前档位不在新列表里（如 Antigravity 没有 max）就回到 medium。
    if (!effortOptions(config.client, config.api).some((item) => item.value === config.effort)) config.effort = "medium";
    paint();
    onChange?.(config);
  };

  const api = segmented({
    value: config.api, onChange: (v) => change({ api: v }),
    options: [
      { value: "auto", label: t("api.auto") },
      { value: "chat_completions", label: "Chat Completions" },
      { value: "responses", label: "Responses" },
      { value: "messages", label: "Messages" },
      { value: "gemini", label: "Gemini" },
    ],
  });
  const apiField = field(t("cfg.api"), api, "");

  const builtinClients = ["standard", "claude-code", "codex", "antigravity"];
  const extraClients = (state.clients || []).filter((client) => !builtinClients.includes(client.id));
  const client = segmented({
    value: config.client, onChange: (v) => change({ client: v }),
    options: [
      { value: "standard", label: t("client.standard") },
      { value: "claude-code", label: "Claude Code" },
      { value: "codex", label: "Codex" },
      { value: "antigravity", label: "Antigravity" },
      ...extraClients.map((item) => ({ value: item.id, label: item.name || item.id })),
      { value: "match", label: t("client.match") },
    ],
  });
  const mode = segmented({
    value: config.clientMode, onChange: (v) => change({ clientMode: v }), label: t("cfg.clientMode"),
    options: [{ value: "lite", label: "lite", title: t("cfg.clientMode.lite") }, { value: "full", label: "full", title: t("cfg.clientMode.full") }],
  });
  const clientField = field(t("cfg.client"), h("div", { class: "row wrap" }, client, mode), t("cfg.client.note"));
  // field() 把 aria-labelledby 挂在了外层 div 上，分段控件自己也要有名字。
  client.setAttribute("aria-label", t("cfg.client"));

  // 推理强度：档位和叫法跟着客户端走（Claude Code 的 Extra、Codex 的 Light / Extra High），默认 medium。
  const effortSlot = h("div", {});
  let effort = null;
  let effortKey = "";
  const paintEffort = () => {
    const list = modelList();
    const options = effortOptions(config.client, config.api, list);
    // 有 Gemini 4 Carbon 又选了它没有的档位：提示会按 High 发送。
    const capped = ["xhigh", "max"].includes(config.effort) && list.some((model) => CARBON.test(String(model || "")));
    effortField?.setHint(capped ? t(allCarbon(list) ? "cfg.effort.carbonAll" : "cfg.effort.carbonSome") : t("cfg.effort.hint"));
    const key = options.map((item) => `${item.value}:${item.label}`).join("|");
    if (key !== effortKey) {
      effortKey = key;
      effort = segmented({ value: config.effort, onChange: (v) => change({ effort: v }), options });
      effort.setAttribute("aria-label", t("cfg.effort"));
      effortSlot.replaceChildren(effort);
    }
    // 全是 Carbon 时档位里没有 xhigh / max，界面上点亮实际发送的 High（配置本身不改）。
    effort.set(capped && allCarbon(list) ? "high" : config.effort);
  };
  var effortField = field(t("cfg.effort"), effortSlot, t("cfg.effort.hint"));

  const tier = segmented({
    value: config.serviceTier, onChange: (v) => change({ serviceTier: v }),
    options: [{ value: "flex", label: "Flex" }, { value: "default", label: t("cfg.tier.default") }, { value: "fast", label: "Fast" }, { value: "ultrafast", label: "Ultrafast" }],
  });
  const tierField = field(t("cfg.tier"), tier, "");

  const rounds = segmented({
    value: config.rounds, onChange: (v) => change({ rounds: v }),
    options: [1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) })),
  });
  const roundsField = field(t("cfg.rounds"), rounds, "");

  const timeout = h("input", { class: "input input-num mono", type: "number", min: 5, max: 3600, step: 5, value: String(config.timeoutSec ?? 120) });
  timeout.addEventListener("change", () => {
    const seconds = Math.round(Number(timeout.value));
    if (Number.isFinite(seconds) && seconds >= 5 && seconds <= 3600) change({ timeoutSec: seconds });
    else timeout.value = String(config.timeoutSec);
  });
  const timeoutField = field(t("cfg.timeout"), timeout, t(caps ? "cfg.timeout.hint.caps" : "cfg.timeout.hint"));

  const stream = toggle({ label: t("cfg.stream"), hint: t("cfg.stream.hint"), checked: config.stream, onChange: (v) => change({ stream: v }) });
  const parallel = toggle({ label: t("cfg.parallel"), hint: t("cfg.parallel.hint"), checked: config.parallel, onChange: (v) => change({ parallel: v }) });
  const lenient = toggle({ label: t("cfg.lenient"), hint: t("cfg.lenient.hint"), checked: config.lenient, onChange: (v) => change({ lenient: v }) });
  const autoVerify = toggle({ label: t("cfg.autoVerify"), hint: t("cfg.autoVerify.hint"), checked: config.autoVerify, onChange: (v) => change({ autoVerify: v }) });

  function paint() {
    api.set(config.api);
    client.set(config.client);
    mode.set(config.clientMode);
    mode.hidden = config.client === "standard";
    paintEffort();
    tier.set(config.serviceTier);
    rounds.set(config.rounds);
    if (document.activeElement !== timeout) timeout.value = String(config.timeoutSec ?? DEFAULT_CONFIG.timeoutSec);
    stream.set(config.stream);
    parallel.set(config.parallel);
    lenient.set(config.lenient);
    autoVerify.set(config.autoVerify);
    apiField.setHint(t(`cfg.api.hint.${config.api}`));
    tierField.setHint(config.serviceTier === "default" ? t("cfg.tier.hint.default") : t("cfg.tier.hint.set", { v: config.serviceTier }));
    roundsField.setHint(t("cfg.rounds.hint", { n: config.rounds * 3 }));
  }

  const el = h("div", { class: "stack gap-16" },
    // 两栏：左 = 接口协议 / 客户端方式 / 推理强度；右 = 服务等级 / 检测轮数 / 超时。窄了就按这个顺序叠成一栏。
    h("div", { class: "cfg-cols" },
      h("div", { class: "cfg-col" }, apiField, clientField, effortField),
      h("div", { class: "cfg-col" }, tierField, caps ? null : roundsField, timeoutField)),
    caps ? null : h("hr", { class: "divider" }),
    caps ? null : h("div", { class: "cfg-toggles four" }, stream, parallel, lenient, autoVerify));

  el.set = (next) => {
    config = normalizeConfig(next);
    paint();
  };
  el.get = () => ({ ...config });
  // 检测目标变了（模型换了）时重画推理强度。
  el.refresh = () => paintEffort();
  paint();
  return el;
}
