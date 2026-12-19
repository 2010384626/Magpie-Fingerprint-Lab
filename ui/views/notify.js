// 设置 → 通知：总开关（默认关）、通知哪些检测、去重时间、渠道列表（添加 / 编辑 / 测试 / 启停 / 删除）。
// 渠道的密钥字段服务端不回传，只给 saved: { 字段: true }；编辑时留空 = 不修改。
import { add, h, icon, mount as fill } from "../dom.js";
import { t } from "../i18n.js";
import { api } from "../api.js";
import { state, on, emit } from "../store.js";
import { relTime, fmtFull } from "../format.js";
import { button, segmented, toggle, toast, dialog, confirmDialog, field, empty, passwordInput, menuButton, select, toastError } from "../components/ui.js";
import { getLang } from "../i18n.js";

export const CHANNEL_TYPES = ["desktop", "browser", "webhook", "qq", "wecom", "dingtalk", "feishu", "telegram"];
const EVENTS = ["result", "abnormal", "failed", "gone", "recovered"];
const SOURCES = ["schedule", "manual", "checkup", "caps"];
// 每种渠道的密钥字段（服务端存进 secrets.json）。
const SECRET_FIELDS = { webhook: ["url", "headers"], qq: ["accessToken", "appSecret"], wecom: ["url"], dingtalk: ["url", "secret"], feishu: ["url", "secret"], telegram: ["botToken"] };

// 浏览器通知只在直接打开插件页面（http://127.0.0.1:3497 这类本机地址）时弹出；嵌在 magpie 里的不弹。
export function browserNotifyAvailable() {
  let topLevel = false;
  try {
    topLevel = window.top === window.self;
  } catch {
    topLevel = false;
  }
  return topLevel && typeof Notification !== "undefined" && ["127.0.0.1", "localhost"].includes(location.hostname);
}

// 服务端推来的浏览器通知。
export function showPopup(data) {
  if (!browserNotifyAvailable() || Notification.permission !== "granted" || !data?.title) return;
  try {
    const note = new Notification(data.title, { body: data.body || "", tag: data.test ? "fplab-test" : undefined });
    note.onclick = () => {
      window.focus();
      if (data.href) location.hash = data.href;
      note.close();
    };
  } catch {
    // 有的浏览器只允许在 Service Worker 里弹：不弹就算了。
  }
}

const notifyState = () => state.notify || { enabled: false, sources: { schedule: true, manual: false, checkup: false }, dedupeHours: 6, channels: [] };
const typeLabel = (type) => t(`notify.type.${type}`);
const channelTitle = (channel) => channel.name || typeLabel(channel.type);

// 整份设置写回服务端（渠道只带非密钥字段；密钥字段只在 patchSecrets 里给出的那个渠道带上）。
async function persist(next, patchSecrets) {
  const body = {
    enabled: next.enabled,
    sources: next.sources,
    dedupeHours: next.dedupeHours,
    lang: getLang(),
    channels: next.channels.map((channel) => ({
      id: channel.id, type: channel.type, name: channel.name, enabled: channel.enabled, events: channel.events,
      config: { ...channel.config, ...(patchSecrets && patchSecrets.id === channel.id ? patchSecrets.values : {}) },
    })),
  };
  const saved = await api.saveNotify(body);
  state.notify = saved;
  emit("notify");
  return saved;
}

function eventsSummary(channel) {
  const on = EVENTS.filter((name) => channel.events?.[name]);
  return on.length ? on.map((name) => t(`notify.event.${name}.short`)).join(" · ") : t("notify.events.none");
}

function openChannelEditor(existing, type) {
  const kind = existing?.type || type;
  const config = { ...(existing?.config || {}) };
  const saved = existing?.saved || {};
  const events = { result: false, abnormal: true, failed: false, gone: false, recovered: false, ...(existing?.events || {}) };
  const errorEl = h("div", { class: "field-error", role: "alert", hidden: true });
  const name = h("input", { class: "input", type: "text", value: existing?.name || "", maxLength: 60, placeholder: typeLabel(kind) });

  // 普通文本框 / 密钥框（已保存的显示占位“已保存，留空不修改”）。
  const inputs = {};
  const text = (key, { placeholder = "", mono = true } = {}) => {
    const el = h("input", { class: `input${mono ? " mono" : ""}`, type: "text", value: config[key] || "", placeholder, spellcheck: false, autocomplete: "off" });
    inputs[key] = () => el.value.trim();
    return el;
  };
  const secret = (key, { placeholder = "" } = {}) => {
    const el = passwordInput({ placeholder: saved[key] ? t("notify.secret.saved") : placeholder });
    inputs[key] = () => el.input.value.trim();
    return el;
  };
  const area = (key, { secretField = false, placeholder = "", rows = 4 } = {}) => {
    const el = h("textarea", { class: "textarea mono", rows, spellcheck: false, placeholder: secretField && saved[key] ? t("notify.secret.savedArea") : placeholder, value: secretField ? "" : config[key] || "" });
    inputs[key] = () => el.value.trim();
    return el;
  };

  const parts = [];
  if (kind === "desktop") parts.push(h("p", { class: "note", text: t("notify.desktop.note") }));
  if (kind === "browser") {
    const status = h("span", { class: "small muted" });
    const allow = button(t("notify.browser.allow"), { sm: true, onClick: async () => {
      if (typeof Notification === "undefined") return;
      await Notification.requestPermission();
      paintStatus();
    } });
    const paintStatus = () => {
      const ok = browserNotifyAvailable();
      const perm = typeof Notification === "undefined" ? "unsupported" : Notification.permission;
      status.textContent = !ok ? t("notify.browser.embedded") : t(`notify.browser.perm.${perm}`);
      allow.hidden = !ok || perm !== "default";
    };
    paintStatus();
    parts.push(h("p", { class: "note", text: t("notify.browser.note") }), h("div", { class: "row gap-8" }, status, allow));
  }
  if (kind === "webhook") {
    const method = select({ value: config.method || "POST", options: [{ value: "POST", label: "POST" }, { value: "PUT", label: "PUT" }], aria: t("notify.f.method") });
    inputs.method = () => method.value;
    parts.push(
      h("div", { class: "row gap-8 align-end" }, h("div", { style: "flex:0 0 96px" }, field(t("notify.f.method"), method)),
        h("div", { class: "grow" }, field(t("notify.f.url"), secret("url", { placeholder: "https://example.com/hook" })))),
      field(t("notify.f.headers"), area("headers", { secretField: true, placeholder: "Authorization: Bearer …", rows: 2 }), t("notify.f.headers.hint")),
      field(t("notify.f.template"), area("template", { placeholder: '{\n  "title": "{{title}}",\n  "text": "{{text}}"\n}', rows: 6 }), t("notify.f.template.hint")));
  }
  if (kind === "qq") {
    const modeBox = h("div", { class: "stack gap-12" });
    let mode = config.mode || "onebot";
    let target = config.target || "private";
    const targetSeg = segmented({ value: target, onChange: (v) => {
      target = v;
      paintMode();
    }, options: [{ value: "private", label: t("notify.qq.private") }, { value: "group", label: t("notify.qq.group") }] });
    const modeSeg = segmented({ value: mode, onChange: (v) => {
      mode = v;
      paintMode();
    }, options: [{ value: "onebot", label: "OneBot v11" }, { value: "official", label: t("notify.qq.official") }] });
    inputs.mode = () => mode;
    inputs.target = () => target;
    const baseUrl = text("baseUrl", { placeholder: "http://127.0.0.1:3000" });
    const token = secret("accessToken", { placeholder: t("notify.optional") });
    const appId = text("appId", { placeholder: "102xxxxxx" });
    const appSecret = secret("appSecret");
    const sandbox = toggle({ label: t("notify.qq.sandbox"), checked: config.sandbox === true });
    inputs.sandbox = () => sandbox.input.checked;
    const targetId = text("targetId");
    // 官方机器人：「获取 openid」——临时连上机器人，等用户私聊 / 在群里 @ 它一句话。
    let waiting = null;
    const fetchStatus = h("p", { class: "note", hidden: true });
    const fetchBtn = button(t("notify.qq.fetch"), { sm: true, icon: "search" });
    const fetchLabel = (key) => {
      fetchBtn.querySelector("span").textContent = t(key);
    };
    // 不走 button 的 onClick（忙碌时会锁住按钮），等待中要能再点一下取消。
    fetchBtn.addEventListener("click", async () => {
      if (waiting) {
        waiting.abort();
        return;
      }
      const id = inputs.appId();
      const secretValue = inputs.appSecret();
      if (!id || (!secretValue && !saved.appSecret)) {
        fetchStatus.hidden = false;
        fetchStatus.className = "note field-error";
        fetchStatus.textContent = t("notify.qq.fetch.need");
        return;
      }
      waiting = new AbortController();
      fetchLabel("common.cancel");
      fetchStatus.hidden = false;
      fetchStatus.className = "note";
      fetchStatus.textContent = t("notify.qq.fetch.waiting");
      try {
        const result = await api.qqOpenid({ id: existing?.id, appId: id, appSecret: secretValue, sandbox: sandbox.input.checked }, waiting.signal);
        if (result?.ok) {
          target = result.target;
          targetSeg.set(target);
          targetId.value = result.openid;
          paintMode();
          fetchStatus.className = "note note-ok";
          fetchStatus.textContent = t(result.target === "group" ? "notify.qq.fetch.gotGroup" : "notify.qq.fetch.gotPrivate", { text: result.content || "…" });
        } else {
          fetchStatus.className = "note field-error";
          fetchStatus.textContent = t("notify.qq.fetch.failed", { reason: result?.error || "?" });
        }
      } catch (error) {
        if (error?.name === "AbortError") fetchStatus.hidden = true;
        else {
          fetchStatus.className = "note field-error";
          fetchStatus.textContent = t("notify.qq.fetch.failed", { reason: error?.message || "?" });
        }
      } finally {
        waiting = null;
        fetchLabel("notify.qq.fetch");
      }
    });
    const targetRow = h("div", { class: "row gap-8 align-end" }, h("div", { class: "grow" }, targetId), fetchBtn);
    const targetField = field(t("notify.qq.targetId.private"), targetRow);
    const targetWrap = h("div", { class: "stack gap-6" }, targetField, fetchStatus);
    const paintMode = () => {
      targetField.querySelector(".field-label").textContent = t(`notify.qq.targetId.${mode === "official" ? "o" : ""}${target}`);
      targetId.placeholder = mode === "official" ? "E3A1…" : target === "group" ? "123456789" : "10001";
      fetchBtn.hidden = mode !== "official";
      if (mode !== "official") {
        waiting?.abort();
        fetchStatus.hidden = true;
      }
      fill(modeBox, mode === "onebot"
        ? [field(t("notify.qq.baseUrl"), baseUrl, t("notify.qq.baseUrl.hint")), field(t("notify.qq.token"), token)]
        : [h("div", { class: "row gap-8" }, h("div", { class: "grow" }, field("AppID", appId)), h("div", { class: "grow" }, field("AppSecret", appSecret))),
          sandbox, h("p", { class: "note", text: t("notify.qq.official.note") })]);
    };
    paintMode();
    parts.push(field(t("notify.qq.mode"), modeSeg), modeBox, field(t("notify.qq.target"), targetSeg), targetWrap);
  }
  if (kind === "wecom") parts.push(field(t("notify.f.webhook"), secret("url", { placeholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…" })));
  if (kind === "dingtalk") {
    parts.push(field(t("notify.f.webhook"), secret("url", { placeholder: "https://oapi.dingtalk.com/robot/send?access_token=…" })),
      field(t("notify.dingtalk.secret"), secret("secret", { placeholder: "SEC…" }), t("notify.dingtalk.secret.hint")));
  }
  if (kind === "feishu") {
    parts.push(field(t("notify.f.webhook"), secret("url", { placeholder: "https://open.feishu.cn/open-apis/bot/v2/hook/…" })),
      field(t("notify.feishu.secret"), secret("secret", { placeholder: t("notify.optional") }), t("notify.feishu.secret.hint")));
  }
  if (kind === "telegram") {
    parts.push(field("Bot Token", secret("botToken", { placeholder: "123456:ABC…" })),
      field("Chat ID", text("chatId", { placeholder: "123456789 / -100…" }), t("notify.telegram.chat.hint")),
      field(t("notify.telegram.api"), text("apiBase", { placeholder: "https://api.telegram.org" }), t("notify.telegram.api.hint")));
  }

  const eventBoxes = EVENTS.map((name) => {
    const box = h("input", { type: "checkbox", class: "check", checked: Boolean(events[name]) });
    box.addEventListener("change", () => {
      events[name] = box.checked;
    });
    return h("label", { class: "check-row" }, box, h("span", { class: "stack gap-2" }, h("b", { text: t(`notify.event.${name}`) }), h("span", { class: "small muted", text: t(`notify.event.${name}.hint`) })));
  });

  // 表单 → 渠道草稿（密钥字段单独放，只在填了的时候带）。
  const collect = () => {
    const plain = {};
    const secrets = {};
    for (const [key, read] of Object.entries(inputs)) {
      const value = read();
      if ((SECRET_FIELDS[kind] || []).includes(key)) {
        if (value) secrets[key] = value;
      } else plain[key] = value;
    }
    return { id: existing?.id, type: kind, name: name.value.trim(), enabled: existing ? existing.enabled !== false : true, events: { ...events }, config: plain, secrets };
  };

  const testBtn = button(t("notify.test"), { icon: "play", onClick: async () => {
    const draft = collect();
    if (kind === "browser") {
      if (!browserNotifyAvailable()) return toast(t("notify.browser.embedded"), "error");
      if (Notification.permission !== "granted") await Notification.requestPermission();
      if (Notification.permission !== "granted") return toast(t("notify.browser.perm.denied"), "error");
    }
    const result = await api.testNotify({ ...draft, config: { ...draft.config, ...draft.secrets } });
    if (result?.ok) toast(t("notify.test.ok"), "ok");
    else toast(t("notify.test.failed", { reason: result?.error || "?" }), "error", { timeout: 8000 });
  } });
  const save = button(t("common.save"), { variant: "primary", onClick: async () => {
    errorEl.hidden = true;
    const draft = collect();
    const current = notifyState();
    const channels = existing
      ? current.channels.map((channel) => (channel.id === existing.id ? { ...channel, name: draft.name, events: draft.events, config: draft.config } : channel))
      : [...current.channels, { type: kind, name: draft.name, enabled: true, events: draft.events, config: { ...draft.config, ...draft.secrets } }];
    try {
      await persist({ ...current, channels }, existing ? { id: existing.id, values: draft.secrets } : null);
      dlg.close(true);
      toast(t("common.saved"), "ok");
    } catch (error) {
      errorEl.textContent = String(error?.message || error);
      errorEl.hidden = false;
    }
  } });
  const dlg = dialog({
    title: existing ? t("notify.edit", { name: channelTitle(existing) }) : t("notify.add.title", { type: typeLabel(kind) }),
    body: h("div", { class: "stack gap-12" },
      field(t("notify.f.name"), name),
      ...parts,
      h("div", { class: "stack gap-8" }, h("span", { class: "field-label", text: t("notify.events") }), h("div", { class: "check-list" }, eventBoxes)),
      errorEl),
    footer: [testBtn, h("span", { class: "grow" }), button(t("common.cancel"), { onClick: () => dlg.close(false) }), save],
  });
  return dlg.closed;
}

export function notifyTab(root) {
  // 分隔线和渠道列表铺满右侧；上面的设置项仍限宽，免得输入框拉得太长。
  const head = h("div", { class: "stack gap-12", style: "max-width:760px" });
  const list = h("div", { class: "stack gap-12" });
  add(root, h("div", { class: "stack gap-16" }, head, h("hr", { class: "divider" }), list));

  const update = async (patch) => {
    try {
      await persist({ ...notifyState(), ...patch });
    } catch (error) {
      toastError(error);
      paint();
    }
  };

  function paintHead() {
    const notify = notifyState();
    const master = toggle({ label: t("notify.enabled"), hint: t("notify.enabled.hint"), checked: notify.enabled, onChange: (v) => update({ enabled: v }) });
    const sources = h("div", { class: "check-list inline" }, SOURCES.map((name) => {
      const box = h("input", { type: "checkbox", class: "check", checked: Boolean(notify.sources?.[name]) });
      box.addEventListener("change", () => update({ sources: { ...notifyState().sources, [name]: box.checked } }));
      return h("label", { class: "check-row" }, box, h("span", { text: t(`notify.source.${name}`) }));
    }));
    const dedupe = h("input", { class: "input input-num mono", type: "number", min: 0, max: 168, step: 1, value: String(notify.dedupeHours ?? 6) });
    dedupe.addEventListener("change", () => {
      const n = Number(dedupe.value);
      if (Number.isFinite(n) && n >= 0 && n <= 168) update({ dedupeHours: n });
      else dedupe.value = String(notifyState().dedupeHours);
    });
    fill(head,
      h("h2", { class: "sub-title", text: t("notify.title") }),
      master,
      h("div", { class: "stack gap-12", style: notify.enabled ? "" : "opacity:.55" },
        field(t("notify.sources"), sources, t("notify.sources.hint")),
        field(t("notify.dedupe"), h("div", { class: "row gap-8" }, dedupe, h("span", { class: "small muted", text: t("notify.hours") })), t("notify.dedupe.hint"))));
  }

  function paintList() {
    const notify = notifyState();
    const addBtn = menuButton({
      label: t("notify.add"), icon: "plus", variant: "", sm: true, title: t("notify.add"),
      items: () => CHANNEL_TYPES.map((type) => ({ label: typeLabel(type), onSelect: () => openChannelEditor(null, type) })),
    });
    const header = h("div", { class: "row gap-8" }, h("h2", { class: "sub-title grow", text: t("notify.channels") }), addBtn);
    if (!notify.channels.length) {
      fill(list, header, empty(t("notify.empty"), null, "notify"));
      return;
    }
    fill(list, header, h("div", { class: "list" }, notify.channels.map((channel) => {
      const status = channel.lastError
        ? h("span", { class: "verdict", dataset: { v: "mismatch" }, title: `${fmtFull(channel.lastError.at)} · ${channel.lastError.message}` }, icon("warn", 12), h("span", { class: "ellipsis", text: t("notify.lastFail", { when: relTime(channel.lastError.at), reason: channel.lastError.message }) }))
        : channel.lastOkAt ? h("span", { class: "small faint", text: t("notify.lastOk", { when: relTime(channel.lastOkAt) }) }) : null;
      const sw = toggle({ label: "", checked: channel.enabled, onChange: (v) => update({ channels: notifyState().channels.map((item) => (item.id === channel.id ? { ...item, enabled: v } : item)) }) });
      sw.input.setAttribute("aria-label", t("notify.channelOn", { name: channelTitle(channel) }));
      return h("div", { class: `list-row${channel.enabled ? "" : " dim"}`, dataset: { id: channel.id } },
        h("div", { class: "main" },
          h("b", {}, h("span", { text: channelTitle(channel) }), channel.name ? h("span", { class: "chip", text: typeLabel(channel.type) }) : null),
          h("span", { text: eventsSummary(channel) }),
          status),
        h("div", { class: "acts" },
          button(t("notify.test"), { sm: true, variant: "ghost", icon: "play", onClick: async () => {
            if (channel.type === "browser") {
              if (!browserNotifyAvailable()) return toast(t("notify.browser.embedded"), "error");
              if (Notification.permission !== "granted") await Notification.requestPermission();
              if (Notification.permission !== "granted") return toast(t("notify.browser.perm.denied"), "error");
            }
            const result = await api.testNotify(channel);
            if (result?.ok) toast(t("notify.test.ok"), "ok");
            else toast(t("notify.test.failed", { reason: result?.error || "?" }), "error", { timeout: 8000 });
          } }),
          button("", { sm: true, variant: "ghost", icon: "edit", title: t("common.edit"), onClick: () => openChannelEditor(channel) }),
          button("", { sm: true, variant: "ghost", icon: "trash", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("notify.delete.title"), message: t("notify.delete.msg", { name: channelTitle(channel) }), confirm: t("common.delete"), danger: true });
            if (ok) update({ channels: notifyState().channels.filter((item) => item.id !== channel.id) });
          } }),
          sw));
    })));
  }

  const paint = () => {
    paintHead();
    paintList();
  };
  paint();
  // 进入页面时拉一次最新的（含各渠道上次发送的结果）。
  api.getNotify().then((data) => {
    state.notify = data;
    paint();
  }).catch(() => {});
  return [on("notify", paint)];
}
