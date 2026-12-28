// 设置：供应商 / 预设与覆盖 / 客户端 / 参考库 / 外观。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { state, on, emit, providerById, upsert } from "../store.js";
import { saveSettings, applyItem, removeItem, setList, checkBank, reloadBootstrap, applyProviders } from "../actions.js";
import { mountBankField } from "../bankfield.js";
import { relTime, fmtTime, fmtFull, channelName, configSummary, apiLabel, clone, effortOptions, normalizeConfig, langName, clientLabel, providerRef, providerRefText } from "../format.js";
import {
  button, select, segmented, toggle, tabs, toast, dialog, confirmDialog, field, empty, passwordInput, kvEditor, menuButton, goneTag,
} from "../components/ui.js";
import { configForm } from "../components/config.js";
import { notifyTab } from "./notify.js";
import { autoOffTab } from "./autooff.js";

// 顺序：常用、要先配的在前（供应商 → 预设与覆盖 → 客户端 → 通知 → 自动禁用），系统级的放后（运行与存储），参考库自动维护、侧栏已有入口，放最后。
const TABS = ["providers", "presets", "clients", "notify", "autooff", "runtime", "bank"];
// 客户端卡片哪些是展开的：页面开着的时候记在内存里，默认全部收起。
const openClients = new Set();
const APIS = ["chat_completions", "responses", "messages", "gemini"];

const validUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

/* ───────── 供应商 ───────── */
function openProviderEditor(existing) {
  const endpoints = { ...(existing?.endpoints || {}) };
  const name = h("input", { class: "input", type: "text", value: existing?.name || "", maxLength: 60, placeholder: t("prov.name.placeholder") });
  const urlInputs = Object.fromEntries(APIS.map((apiName) => [apiName, h("input", {
    class: "input mono", type: "url", value: endpoints[apiName] || "", spellcheck: false, autocomplete: "off",
    placeholder: apiName === "messages" ? "https://api.example.com/v1/messages" : apiName === "responses" ? "https://api.example.com/v1/responses" : apiName === "gemini" ? "https://api.example.com/v1beta" : "https://api.example.com/v1/chat/completions",
  })]));
  const defaultApi = select({ value: existing?.defaultApi || "chat_completions", options: APIS.map((a) => ({ value: a, label: apiLabel(a) })) });

  // 已有密钥只显示名字和尾号；新密钥用密码框输入。
  const kept = (existing?.keys || []).map((key) => ({ ...key }));
  const keptRows = h("div", { class: "stack" });
  const paintKept = () => fill(keptRows, kept.map((key, index) => h("div", { class: "row" },
    h("span", { class: "grow ellipsis", text: key.name || t("detect.keyUnnamed") }), h("span", { class: "mono small muted", text: key.hint || "…" }),
    button("", { icon: "x", sm: true, variant: "ghost", title: t("prov.key.remove"), onClick: () => {
      kept.splice(index, 1);
      paintKept();
    } }))));
  const newRows = h("div", { class: "stack" });
  const addKeyRow = () => {
    const keyName = h("input", { class: "input input-sm", type: "text", placeholder: t("prov.key.name"), "aria-label": t("prov.key.name"), maxLength: 40 });
    const secret = passwordInput({ placeholder: "sk-…", aria: t("prov.key.value") });
    const row = h("div", { class: "kvrow" }, keyName, secret, button("", { icon: "x", sm: true, variant: "ghost", title: t("common.remove"), onClick: () => row.remove() }));
    add(newRows, row);
    return keyName;
  };
  if (!existing) addKeyRow();

  const models = h("textarea", { class: "textarea mono", rows: 5, spellcheck: false, placeholder: "gpt-6-astra\nclaude-opus-5.5", value: (existing?.models || []).map((m) => m.id).join("\n") });
  const headers = kvEditor(existing?.headers || {});
  const errorEl = h("div", { class: "field-error", role: "alert", hidden: true });

  const save = async () => {
    const body = { name: name.value.trim(), endpoints: {}, defaultApi: defaultApi.value, headers: headers.get() };
    for (const apiName of APIS) {
      const value = urlInputs[apiName].value.trim();
      urlInputs[apiName].removeAttribute("aria-invalid");
      if (!value) continue;
      if (!validUrl(value)) {
        urlInputs[apiName].setAttribute("aria-invalid", "true");
        urlInputs[apiName].focus();
        errorEl.textContent = t("prov.err.url");
        errorEl.hidden = false;
        return;
      }
      body.endpoints[apiName] = value;
    }
    if (!body.name) {
      name.setAttribute("aria-invalid", "true");
      name.focus();
      errorEl.textContent = t("prov.err.name");
      errorEl.hidden = false;
      return;
    }
    if (!Object.keys(body.endpoints).length) {
      urlInputs.chat_completions.focus();
      errorEl.textContent = t("prov.err.endpoint");
      errorEl.hidden = false;
      return;
    }
    if (!body.endpoints[body.defaultApi]) body.defaultApi = Object.keys(body.endpoints)[0];
    const fresh = [...newRows.children].map((row) => {
      const [keyName, secret] = row.querySelectorAll("input");
      return { name: keyName.value.trim() || t("prov.key.defaultName"), key: secret.value.trim() };
    }).filter((key) => key.key);
    body.keys = existing ? [...kept.map((key) => ({ id: key.id, name: key.name })), ...fresh] : fresh;
    body.models = [...new Set(models.value.split(/[\n,]/).map((line) => line.trim()).filter(Boolean))];
    const saved = existing ? await api.updateProvider(existing.id, body) : await api.createProvider(body);
    const provider = saved?.provider || saved;
    if (provider?.id) {
      upsert(state.providers, provider);
      emit("providers");
    } else await reloadBootstrap();
    toast(t("common.saved"), "ok");
    dlg.close();
  };

  const dlg = dialog({
    title: existing ? t("prov.edit") : t("prov.add"), cls: "wide",
    body: [
      h("div", { class: "form-grid" },
        field(t("prov.name"), name),
        field(t("prov.defaultApi"), defaultApi, t("prov.defaultApi.hint")),
        field("Chat Completions URL", urlInputs.chat_completions, "", { full: true }),
        field("Responses URL", urlInputs.responses, "", { full: true }),
        field("Messages URL", urlInputs.messages, "", { full: true }),
        field("Gemini API URL", urlInputs.gemini, t("prov.endpoint.hint"), { full: true })),
      h("div", { class: "field" }, h("span", { class: "field-label", text: t("prov.keys") }), keptRows, newRows,
        h("div", {}, button(t("prov.key.add"), { icon: "plus", sm: true, variant: "ghost", onClick: () => addKeyRow().focus() })),
        h("div", { class: "field-hint", text: t("prov.keys.hint") })),
      field(t("prov.models"), models, t("prov.models.hint")),
      h("div", { class: "field" }, h("span", { class: "field-label", text: t("prov.headers") }), headers),
      errorEl,
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: save })],
  });
  paintKept();
  name.focus();
}

function providersTab(root) {
  const list = h("div", {});
  const orderLine = h("div", {});
  const live = h("div", { class: "sr", role: "status", "aria-live": "polite" });
  const auto = toggle({ label: t("prov.autoSync"), hint: t("prov.autoSync.hint"), checked: state.settings.autoSyncProviders, onChange: (v) => saveSettings({ autoSyncProviders: v }).catch((e) => toast(String(e.message || e), "error")) });
  const gateway = h("span", { class: "small muted" });
  add(root,
    h("div", { class: "toolbar" },
      button(t("prov.syncNow"), { icon: "refresh", onClick: async () => {
        const result = await api.syncProviders();
        if (!applyProviders(result)) emit("providers");
        toast(t("detect.synced", { a: result?.added ?? 0, u: result?.updated ?? 0, r: result?.removed ?? 0 }), "ok");
      } }),
      button(t("prov.add"), { icon: "plus", onClick: () => openProviderEditor(null) }),
      h("span", { class: "grow" }), gateway),
    auto, orderLine, list, live);

  // ── 排序 ──
  // 列表永远按 state.providers 的顺序画（服务端排好的）。这里只负责把“想要的顺序”提交上去。
  const canOrder = () => state.providerOrder !== undefined;
  let drag = null; // 正在拖的那一行
  let pending = false; // 拖动中途来了 providers 事件：松手后再重画
  let token = 0;
  let stable = null; // 最近一次服务端确认过的状态，提交失败时退回去
  let chain = Promise.resolve();

  function commit(order, announce) {
    const mine = ++token;
    if (!stable) stable = { providers: state.providers, order: state.providerOrder };
    if (order) {
      const byId = new Map(state.providers.map((provider) => [provider.id, provider]));
      state.providers = order.map((id) => byId.get(id)).filter(Boolean);
    }
    state.providerOrder = order;
    emit("providers");
    if (announce) live.textContent = announce;
    chain = chain.then(async () => {
      if (mine !== token) return; // 后面又排了一次：这一份不用发了
      try {
        const result = await api.setProviderOrder(order);
        if (mine !== token) return;
        stable = null;
        if (!applyProviders(result)) emit("providers");
      } catch (error) {
        if (mine !== token) return;
        state.providers = stable.providers;
        state.providerOrder = error?.status === 404 ? undefined : stable.order;
        stable = null;
        emit("providers");
        toast(error?.status === 404 ? t("prov.order.unsupported") : `${t("prov.order.failed")}：${error?.message || error}`, "error");
      }
    });
    return chain;
  }

  function move(id, to) {
    const ids = state.providers.map((provider) => provider.id);
    const from = ids.indexOf(id);
    const target = Math.max(0, Math.min(ids.length - 1, to));
    if (from < 0 || from === target) return;
    ids.splice(target, 0, ids.splice(from, 1)[0]);
    commit(ids, t("prov.order.moved", { n: target + 1 }));
  }

  // 指针拖动：手柄按下后整行跟着指针上下走，1px 的线标出落点；松手提交，Esc 取消。
  function place() {
    const d = drag;
    if (!d) return;
    const rect = d.listEl.getBoundingClientRect();
    const last = d.rows.length - 1;
    const min = -d.tops[d.index];
    const max = d.tops[last] + d.heights[last] - (d.tops[d.index] + d.heights[d.index]);
    const offset = Math.max(min, Math.min(max, d.clientY - rect.top - d.grab - d.tops[d.index]));
    d.row.style.transform = `translateY(${offset}px)`;
    // 往上拖看这一行的上沿、往下拖看下沿有没有越过别的行的中线（位移被夹在列表内，用中心比会够不到首尾）。
    const top = d.tops[d.index] + offset;
    const bottom = top + d.heights[d.index];
    let target = d.index;
    for (let i = 0; i < d.rows.length; i++) {
      if (i === d.index) continue;
      const mid = d.tops[i] + d.heights[i] / 2;
      if (i < d.index && top < mid) target = Math.min(target, i);
      if (i > d.index && bottom > mid) target = Math.max(target, i);
    }
    d.target = target;
    d.marker.hidden = target === d.index;
    if (target !== d.index) d.marker.style.top = `${(target < d.index ? d.tops[target] : d.tops[target] + d.heights[target]) - 0.5}px`;
  }

  function tick() {
    const d = drag;
    if (!d) return;
    // 指针靠近滚动区上下边缘时自动滚。
    if (d.scroller) {
      const box = d.scroller.getBoundingClientRect();
      const edge = 56;
      const before = d.scroller.scrollTop;
      if (d.clientY < box.top + edge) d.scroller.scrollTop -= Math.ceil((box.top + edge - d.clientY) / 5);
      else if (d.clientY > box.bottom - edge) d.scroller.scrollTop += Math.ceil((d.clientY - (box.bottom - edge)) / 5);
      if (d.scroller.scrollTop !== before) place();
    }
    d.raf = requestAnimationFrame(tick);
  }

  function endDrag(apply) {
    const d = drag;
    if (!d) return;
    drag = null;
    cancelAnimationFrame(d.raf);
    document.removeEventListener("keydown", d.onKey, true);
    d.row.classList.remove("dragging");
    d.row.style.transform = "";
    d.marker.remove();
    try {
      d.handle.releasePointerCapture(d.pointerId);
    } catch {
      // 已经释放了。
    }
    const moved = apply && d.target !== d.index;
    if (moved) {
      // 按按下时看到的那份顺序算落点；拖动中途列表变了（来了 providers 事件）就对一下：没了的去掉，新来的接在后面。
      const order = [...d.ids];
      order.splice(d.target, 0, order.splice(d.index, 1)[0]);
      const have = new Set(state.providers.map((provider) => provider.id));
      const final = order.filter((id) => have.has(id));
      for (const provider of state.providers) if (!final.includes(provider.id)) final.push(provider.id);
      commit(final, t("prov.order.moved", { n: final.indexOf(d.id) + 1 }));
    }
    else if (pending) render();
    else if (!apply) live.textContent = t("prov.order.cancelled");
    pending = false;
  }

  function startDrag(event, row, handle, id) {
    if (drag || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    const listEl = row.parentElement;
    const rows = [...listEl.children].filter((el) => el.classList.contains("list-row"));
    const index = rows.indexOf(row);
    const tops = rows.map((el) => el.offsetTop);
    const marker = h("div", { class: "drop-line", hidden: true });
    listEl.append(marker);
    const onKey = (keyEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      endDrag(false);
    };
    drag = { id, row, handle, index, target: index, rows, tops, ids: rows.map((el) => el.dataset.id), heights: rows.map((el) => el.offsetHeight), marker, listEl,
      grab: event.clientY - listEl.getBoundingClientRect().top - tops[index], clientY: event.clientY,
      scroller: listEl.closest(".view"), pointerId: event.pointerId, onKey, raf: 0 };
    row.classList.add("dragging");
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // 捕获不了也能拖，只是指针移出手柄后要靠冒泡。
    }
    document.addEventListener("keydown", onKey, true);
    handle.focus();
    drag.raf = requestAnimationFrame(tick);
  }

  function handleFor(provider, row, index, count) {
    const handle = h("button", { type: "button", class: "btn btn-ghost btn-icon btn-sm drag-handle", dataset: { role: "handle" },
      title: t("prov.order.handle.tip"), "aria-label": t("prov.order.handle", { name: provider.name || provider.id, n: index + 1, total: count }) }, icon("grip", 14));
    handle.addEventListener("pointerdown", (event) => startDrag(event, row, handle, provider.id));
    handle.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.clientY = event.clientY;
      place();
    });
    handle.addEventListener("pointerup", (event) => {
      if (drag && event.pointerId === drag.pointerId) endDrag(true);
    });
    handle.addEventListener("pointercancel", () => endDrag(false));
    handle.addEventListener("keydown", (event) => {
      if (drag) return;
      const at = state.providers.findIndex((item) => item.id === provider.id);
      const to = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1 : event.key === "Home" ? 0 : event.key === "End" ? state.providers.length - 1 : null;
      if (to === null) return;
      event.preventDefault();
      move(provider.id, to);
    });
    return handle;
  }

  function paintOrderLine() {
    if (!canOrder()) {
      fill(orderLine, null);
      return;
    }
    const custom = Array.isArray(state.providerOrder);
    fill(orderLine, h("div", { class: "order-line" },
      h("div", { class: "row wrap" },
        h("span", { class: "muted", text: t("prov.order.label") }),
        h("b", { text: t(custom ? "prov.order.custom" : "prov.order.follow") }),
        custom ? button(t("prov.order.restore"), { sm: true, variant: "ghost", icon: "refresh", onClick: async () => {
          await commit(null, t("prov.order.following"));
        } }) : null),
      h("p", { class: "note", text: t("prov.order.hint") })));
  }

  const render = () => {
    if (drag) {
      pending = true;
      return;
    }
    gateway.textContent = state.magpie?.gateway ? t(state.magpie.reachable ? "prov.gateway.ok" : "prov.gateway.down", { addr: state.magpie.gateway }) : "";
    paintOrderLine();
    if (!state.providers.length) {
      fill(list, empty(t("prov.empty"), button(t("prov.add"), { icon: "plus", onClick: () => openProviderEditor(null) })));
      return;
    }
    // 重画前记下焦点在哪一行的哪个控件上（用方向键连续移动时焦点不能丢）。
    const focused = document.activeElement;
    const focusRow = focused && list.contains(focused) ? focused.closest(".list-row")?.dataset.id : null;
    const focusRole = focusRow ? focused.dataset.role : null;
    const sortable = canOrder();
    const count = state.providers.length;
    fill(list, h("div", { class: `list${sortable ? " sortable" : ""}` }, state.providers.map((provider, index) => {
      const manual = provider.source === "manual";
      const row = h("div", { class: "list-row", style: "align-items:flex-start", dataset: { id: provider.id } });
      const menu = sortable ? menuButton({
        title: t("prov.order.menu", { name: provider.name || provider.id }),
        items: () => [
          { label: t("prov.order.up"), icon: "up", disabled: index === 0, onSelect: () => move(provider.id, index - 1) },
          { label: t("prov.order.down"), icon: "down", disabled: index === count - 1, onSelect: () => move(provider.id, index + 1) },
          "sep",
          { label: t("prov.order.top"), disabled: index === 0, onSelect: () => move(provider.id, 0) },
          { label: t("prov.order.bottom"), disabled: index === count - 1, onSelect: () => move(provider.id, count - 1) },
        ],
      }) : null;
      if (menu) menu.dataset.role = "menu";
      add(row,
        sortable ? handleFor(provider, row, index, count) : null,
        h("div", { class: "main" },
          h("b", {}, h("span", { text: provider.name || provider.id }),
            h("span", { class: `chip ${manual ? "accent" : ""}`, text: manual ? t("prov.source.manual") : "magpie" }),
            h("span", { class: "chip", text: t(provider.kind === "gateway" ? "kind.gateway" : "kind.key") }),
            provider.off && manual ? h("span", { class: "chip off", text: t("common.off") }) : null),
          // 只留一行：N 个模型 · K 把密钥（网关：无需密钥）· 同步时间（手动添加的写“手动添加”）。接口地址只在编辑对话框里看。
          h("span", { text: [
            t("prov.modelsN", { n: provider.models?.length || 0 }),
            provider.kind === "gateway" ? ((provider.keys || []).length ? t("prov.acctsN", { n: provider.keys.length }) : t("prov.noKeyNeeded")) : t("prov.keysN", { n: (provider.keys || []).length }),
            manual ? t("prov.manualAdded") : provider.syncedAt ? t("prov.syncedAt", { when: relTime(provider.syncedAt) }) : "",
          ].filter(Boolean).join(" · ") })),
        h("div", { class: "acts" },
          button(t("prov.pullModels"), { sm: true, variant: "ghost", icon: "download", onClick: async () => {
            const result = await api.pullModels(provider.id);
            const models = result?.models || [];
            const next = providerById(provider.id);
            if (next && models.length) {
              next.models = models.map((m) => (typeof m === "string" ? { id: m, apis: [], efforts: [], tiers: [] } : m));
              emit("providers");
            }
            toast(t("prov.pulled", { n: models.length }), models.length ? "ok" : "info");
          } }),
          manual ? button("", { sm: true, variant: "ghost", icon: "edit", title: t("common.edit"), onClick: () => openProviderEditor(provider) }) : null,
          manual ? button("", { sm: true, variant: "ghost", icon: "trash", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("prov.delete.title"), message: t("prov.delete.message", { name: provider.name }), confirm: t("common.delete"), danger: true });
            if (!ok) return;
            await api.deleteProvider(provider.id);
            removeItem("providers", provider.id);
          } }) : null,
          menu));
      return row;
    })));
    if (focusRow && focusRole) {
      const again = [...list.querySelectorAll(".list-row")].find((el) => el.dataset.id === focusRow)?.querySelector(`[data-role="${focusRole}"]`);
      again?.focus();
    }
  };
  render();
  return [on("providers", render), () => endDrag(false)];
}

/* ───────── 预设与覆盖 ───────── */
function openPresetEditor(existing, seed) {
  let config = normalizeConfig(existing?.config || seed?.config);
  const name = h("input", { class: "input", type: "text", value: (existing ? presetName(existing.name) : seed?.name) || "", maxLength: 60, placeholder: t("preset.name.placeholder") });
  const form = configForm({ value: config, onChange: (next) => {
    config = next;
  } });
  const dlg = dialog({
    title: existing ? t("preset.edit") : t("preset.create"), cls: "wide",
    body: [field(t("preset.name"), name), form],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: async () => {
      const value = name.value.trim();
      if (!value) {
        name.setAttribute("aria-invalid", "true");
        name.focus();
        return;
      }
      const keep = existing && value === presetName(existing.name) ? existing.name : value;
      const saved = existing ? await api.updatePreset(existing.id, { name: keep, config }) : await api.createPreset({ name: value, config });
      applyItem("presets", saved, "preset");
      toast(t("preset.saved"), "ok");
      dlg.close();
    } })],
  });
  name.focus();
}

const PATCH_FIELDS = [
  ["api", () => [["auto", t("api.auto")], ["chat_completions", "Chat Completions"], ["responses", "Responses"], ["messages", "Messages"], ["gemini", "Gemini"]]],
  ["client", () => [["standard", t("client.standard")], ["claude-code", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["match", t("client.match")]]],
  ["clientMode", () => [["lite", "lite"], ["full", "full"]]],
  ["serviceTier", () => [["default", t("cfg.tier.default")], ["flex", "Flex"], ["fast", "Fast"], ["ultrafast", "Ultrafast"]]],
  ["rounds", () => [1, 2, 3, 4, 5].map((n) => [n, String(n)])],
  ["effort", () => effortOptions("standard").map((item) => [item.value, item.label])],
  ["stream", () => [[true, t("common.on")], [false, t("common.offState")]]],
  ["parallel", () => [[true, t("common.on")], [false, t("common.offState")]]],
  ["lenient", () => [[true, t("common.on")], [false, t("common.offState")]]],
  ["autoVerify", () => [[true, t("common.on")], [false, t("common.offState")]]],
];
const PATCH_LABEL = { api: "cfg.api", client: "cfg.client", clientMode: "cfg.clientMode", serviceTier: "cfg.tier", rounds: "cfg.rounds", lang: "cfg.lang",
  stream: "cfg.stream", parallel: "cfg.parallel", lenient: "cfg.lenient", autoVerify: "cfg.autoVerify", effort: "cfg.effort", timeoutSec: "cfg.timeout", langs: "override.langs" };

function patchSummary(patch) {
  const parts = [];
  for (const [key, value] of Object.entries(patch || {})) {
    const label = t(PATCH_LABEL[key] || key);
    let shown = value;
    if (typeof value === "boolean") shown = value ? t("common.on") : t("common.offState");
    else if (key === "api") shown = apiLabel(value);
    else if (key === "client") shown = clientLabel(value);
    else if (key === "lang") shown = langName(value);
    else if (key === "langs") shown = (Array.isArray(value) ? value : []).map(langName).join(" / ");
    else if (key === "effort" && value === "") shown = t("override.effort.empty");
    parts.push(`${label} = ${shown}`);
  }
  return parts.length ? parts.join(" · ") : t("override.noPatch");
}

function openOverrideEditor(existing) {
  const draft = existing ? clone(existing) : { providerId: state.providers[0]?.id || "", model: "", patch: {}, note: "" };
  // 规则指向的供应商可能已经不在列表里：保留它这一项，别在打开编辑时悄悄换成别家。
  const provider = select({ value: draft.providerId, options: [
    ...state.providers.map((p) => ({ value: p.id, label: p.name })),
    ...(draft.providerId && !providerById(draft.providerId) ? [{ value: draft.providerId, label: providerRefText(draft.providerId) }] : []),
  ] });
  let scope = draft.model ? "model" : "all";
  const glob = h("input", { class: "input mono", type: "text", value: draft.model || "", placeholder: "gpt-5*", spellcheck: false, autocomplete: "off", "aria-label": t("override.glob") });
  const globWrap = h("div", { hidden: scope !== "model" }, glob, h("div", { class: "field-hint", text: t("override.glob.hint") }));
  const scopeSeg = segmented({ value: scope, label: t("override.scope"), options: [{ value: "all", label: t("override.scope.all") }, { value: "model", label: t("override.scope.model") }], onChange: (v) => {
    scope = v;
    globWrap.hidden = v !== "model";
    if (v === "model") glob.focus();
  } });

  const controls = {};
  const fields = {};
  for (const [key, options] of PATCH_FIELDS) {
    const current = key in (draft.patch || {}) ? String(draft.patch[key]) : "";
    controls[key] = select({ value: current, options: [{ value: "", label: t("override.keep") }, ...options().map(([value, label]) => ({ value: String(value), label }))] });
    fields[key] = field(t(PATCH_LABEL[key]), controls[key]);
  }
  const timeout = h("input", { class: "input mono", type: "number", min: 5, max: 3600, value: draft.patch?.timeoutSec ?? "", placeholder: t("override.keep") });
  // 和检测配置同一个排法：左 = 接口协议 / 客户端方式（含模拟程度）/ 推理强度；右 = 服务等级 / 检测轮数 / 超时；开关在下面。
  const grid = h("div", { class: "stack gap-16" },
    h("div", { class: "cfg-cols" },
      h("div", { class: "cfg-col" }, fields.api, fields.client, fields.clientMode, fields.effort),
      h("div", { class: "cfg-col" }, fields.serviceTier, fields.rounds, field(t("cfg.timeout"), timeout))),
    h("div", { class: "form-grid" }, fields.stream, fields.parallel, fields.lenient, fields.autoVerify));
  // 提示词语种：勾哪些就只用哪些语种的提示词检测；一个都不勾 = 不覆盖（五种随机）。
  const langCodes = (state.langs.length ? state.langs.map((item) => item.code) : ["zh", "en", "ja", "ko", "fr"]);
  const pickedLangs = new Set(Array.isArray(draft.patch?.langs) ? draft.patch.langs : []);
  const langHint = h("div", { class: "field-hint" });
  const paintLangHint = () => {
    langHint.textContent = !pickedLangs.size ? t("override.langs.hint") : t(pickedLangs.size < 3 ? "override.langs.few" : "override.langs.picked", { n: pickedLangs.size });
  };
  const langBoxes = h("div", { class: "row wrap gap-12", role: "group", "aria-label": t("override.langs") }, langCodes.map((code) => {
    const box = h("input", { type: "checkbox", class: "check", checked: pickedLangs.has(code) });
    box.addEventListener("change", () => {
      if (box.checked) pickedLangs.add(code);
      else pickedLangs.delete(code);
      paintLangHint();
    });
    return h("label", { class: "row gap-4 nowrap" }, box, h("span", { text: langName(code) }));
  }));
  paintLangHint();
  const langField = field(t("override.langs"), h("div", { class: "stack gap-4" }, langBoxes, langHint));
  const note = h("input", { class: "input", type: "text", value: draft.note || "", maxLength: 120, placeholder: t("override.note.placeholder") });

  const dlg = dialog({
    title: existing ? t("override.edit") : t("override.add"), cls: "wide",
    body: [
      h("div", { class: "form-grid" }, field(t("col.provider"), provider), field(t("override.scope"), h("div", { class: "stack" }, scopeSeg, globWrap))),
      h("hr", { class: "divider" }),
      h("p", { class: "note", text: t("override.patch.hint") }),
      grid,
      langField,
      field(t("override.note"), note),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: async () => {
      const patch = {};
      for (const [key] of PATCH_FIELDS) {
        const raw = controls[key].value;
        if (raw === "") continue;
        patch[key] = raw === "true" ? true : raw === "false" ? false : key === "rounds" ? Number(raw) : raw;
      }
      const seconds = Math.round(Number(timeout.value));
      if (timeout.value !== "" && Number.isFinite(seconds) && seconds >= 5) patch.timeoutSec = seconds;
      if (pickedLangs.size) patch.langs = langCodes.filter((code) => pickedLangs.has(code));
      if (scope === "model" && !glob.value.trim()) {
        glob.setAttribute("aria-invalid", "true");
        glob.focus();
        return;
      }
      if (!Object.keys(patch).length) {
        toast(t("override.needPatch"), "error");
        return;
      }
      const body = { providerId: provider.value, model: scope === "model" ? glob.value.trim() : "", patch, note: note.value.trim() };
      const saved = existing ? await api.updateOverride(existing.id, body) : await api.createOverride(body);
      applyItem("overrides", saved, "override");
      // 新规则由服务端决定插在哪（供应商级接在供应商级后面）：重新取一次列表，顺序以服务端为准。
      if (!existing) setList("overrides", await api.listOverrides().catch(() => null));
      toast(t("common.saved"), "ok");
      dlg.close();
    } })],
  });
}

function presetsTab(root) {
  const presetList = h("div", {});
  const overrideList = h("div", {});
  const overrideLive = h("div", { class: "sr", role: "status", "aria-live": "polite" });
  add(root, 
    h("div", { class: "toolbar" }, h("h2", { class: "sub-title grow", text: t("preset.title") }),
      button(t("preset.restore"), { sm: true, variant: "ghost", icon: "refresh", onClick: async () => {
        const saved = await api.restorePresets();
        if (!setList("presets", saved)) await reloadBootstrap();
        toast(t("preset.restored"), "ok");
      } }),
      button(t("preset.create"), { sm: true, icon: "plus", onClick: () => openPresetEditor(null) })),
    presetList,
    h("div", { class: "toolbar", style: "margin-top:8px" }, h("div", { class: "stack gap-4 grow" }, h("h2", { class: "sub-title", text: t("override.title") }), h("p", { class: "note", text: t("override.intro") }), h("p", { class: "note", text: t("override.order.hint") })),
      button(t("override.add"), { sm: true, icon: "plus", disabled: !state.providers.length, onClick: () => openOverrideEditor(null) })),
    overrideList);

  const renderPresets = () => {
    if (!state.presets.length) {
      fill(presetList, empty(t("preset.empty"), button(t("preset.restore"), { icon: "refresh", onClick: async () => {
        const saved = await api.restorePresets();
        if (!setList("presets", saved)) await reloadBootstrap();
      } })));
      return;
    }
    fill(presetList, h("div", { class: "list" }, state.presets.map((preset) => {
      const isDefault = state.settings.defaultPresetId === preset.id;
      return h("div", { class: "list-row" },
        h("div", { class: "main" },
          h("b", {}, h("span", { text: presetName(preset.name) }), preset.builtin ? h("span", { class: "chip", text: t("preset.builtin") }) : null, isDefault ? h("span", { class: "chip accent", text: t("preset.default") }) : null),
          h("span", { text: configSummary(preset.config) })),
        h("div", { class: "acts" },
          isDefault ? null : button(t("preset.setDefault"), { sm: true, variant: "ghost", onClick: async () => {
            await saveSettings({ defaultPresetId: preset.id });
            renderPresets();
          } }),
          button("", { sm: true, variant: "ghost", icon: "edit", title: t("common.edit"), onClick: () => openPresetEditor(preset) }),
          button("", { sm: true, variant: "ghost", icon: "copy", title: t("preset.duplicate"), onClick: () => openPresetEditor(null, { name: t("preset.copyOf", { name: presetName(preset.name) }), config: preset.config }) }),
          button("", { sm: true, variant: "ghost", icon: "trash", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("preset.delete.title"), message: t(preset.builtin ? "preset.delete.builtin" : "preset.delete.message", { name: presetName(preset.name) }), confirm: t("common.delete"), danger: true });
            if (!ok) return;
            const result = await api.deletePreset(preset.id);
            // 删掉的若是默认预设，服务端会换一个默认。
            if (result?.settings) Object.assign(state.settings, result.settings);
            removeItem("presets", preset.id);
          } })));
    })));
  };
  // ── 覆盖规则排序 ──
  // 规则从上到下依次叠加，下面的盖过上面的同名字段。拖手柄调整，也可以用 ↑ ↓ Home End。
  let ruleDrag = null;
  let ruleChain = Promise.resolve();
  function commitRules(order, announce) {
    const before = state.overrides;
    const byId = new Map(before.map((rule) => [rule.id, rule]));
    state.overrides = order.map((id) => byId.get(id)).filter(Boolean);
    emit("overrides");
    if (announce) overrideLive.textContent = announce;
    ruleChain = ruleChain.then(async () => {
      try {
        const result = await api.setOverrideOrder(order);
        if (Array.isArray(result?.overrides)) setList("overrides", result);
      } catch (error) {
        state.overrides = before;
        emit("overrides");
        toast(`${t("prov.order.failed")}：${error?.message || error}`, "error");
      }
    });
  }
  function moveRule(id, to) {
    const ids = state.overrides.map((rule) => rule.id);
    const from = ids.indexOf(id);
    const target = Math.max(0, Math.min(ids.length - 1, to));
    if (from < 0 || from === target) return;
    ids.splice(target, 0, ids.splice(from, 1)[0]);
    commitRules(ids, t("prov.order.moved", { n: target + 1 }));
  }
  function placeRule() {
    const d = ruleDrag;
    if (!d) return;
    const last = d.rows.length - 1;
    const min = -d.tops[d.index];
    const max = d.tops[last] + d.heights[last] - (d.tops[d.index] + d.heights[d.index]);
    const offset = Math.max(min, Math.min(max, d.clientY - d.startY));
    d.row.style.transform = `translateY(${offset}px)`;
    const top = d.tops[d.index] + offset;
    const bottom = top + d.heights[d.index];
    let target = d.index;
    for (let i = 0; i < d.rows.length; i++) {
      if (i === d.index) continue;
      const mid = d.tops[i] + d.heights[i] / 2;
      if (i < d.index && top < mid) target = Math.min(target, i);
      if (i > d.index && bottom > mid) target = Math.max(target, i);
    }
    d.target = target;
    d.marker.hidden = target === d.index;
    if (target !== d.index) d.marker.style.top = `${(target < d.index ? d.tops[target] : d.tops[target] + d.heights[target]) - 0.5}px`;
  }
  function endRuleDrag(apply) {
    const d = ruleDrag;
    if (!d) return;
    ruleDrag = null;
    document.removeEventListener("keydown", d.onKey, true);
    d.row.classList.remove("dragging");
    d.row.style.transform = "";
    d.marker.remove();
    try {
      d.handle.releasePointerCapture(d.pointerId);
    } catch {
      // 已经释放了。
    }
    if (apply && d.target !== d.index) {
      const order = [...d.ids];
      order.splice(d.target, 0, order.splice(d.index, 1)[0]);
      commitRules(order, t("prov.order.moved", { n: d.target + 1 }));
    } else if (!apply) overrideLive.textContent = t("prov.order.cancelled");
  }
  function ruleHandle(rule, row, index, count) {
    const handle = h("button", { type: "button", class: "btn btn-ghost btn-icon btn-sm drag-handle",
      title: t("prov.order.handle.tip"), "aria-label": t("override.order.handle", { n: index + 1, total: count }) }, icon("grip", 14));
    handle.addEventListener("pointerdown", (event) => {
      if (ruleDrag || (event.pointerType === "mouse" && event.button !== 0)) return;
      event.preventDefault();
      const body = row.parentElement;
      const wrapEl = body.closest(".table-wrap");
      const rows = [...body.children];
      const base = wrapEl.getBoundingClientRect().top - wrapEl.scrollTop;
      const tops = rows.map((el) => el.getBoundingClientRect().top - base);
      const marker = h("div", { class: "drop-line", hidden: true });
      wrapEl.append(marker);
      const onKey = (keyEvent) => {
        if (keyEvent.key !== "Escape") return;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        endRuleDrag(false);
      };
      ruleDrag = { row, handle, index: rows.indexOf(row), target: rows.indexOf(row), rows, tops, heights: rows.map((el) => el.getBoundingClientRect().height),
        ids: rows.map((el) => el.dataset.id), marker, startY: event.clientY, clientY: event.clientY, pointerId: event.pointerId, onKey };
      row.classList.add("dragging");
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // 捕获不了也能拖。
      }
      document.addEventListener("keydown", onKey, true);
      handle.focus();
    });
    handle.addEventListener("pointermove", (event) => {
      if (!ruleDrag || event.pointerId !== ruleDrag.pointerId) return;
      ruleDrag.clientY = event.clientY;
      placeRule();
    });
    handle.addEventListener("pointerup", (event) => {
      if (ruleDrag && event.pointerId === ruleDrag.pointerId) endRuleDrag(true);
    });
    handle.addEventListener("pointercancel", () => endRuleDrag(false));
    handle.addEventListener("keydown", (event) => {
      if (ruleDrag) return;
      const at = state.overrides.findIndex((item) => item.id === rule.id);
      const to = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1 : event.key === "Home" ? 0 : event.key === "End" ? state.overrides.length - 1 : null;
      if (to === null) return;
      event.preventDefault();
      moveRule(rule.id, to);
      requestAnimationFrame(() => overrideList.querySelector(`tr[data-id="${CSS.escape(rule.id)}"] .drag-handle`)?.focus());
    });
    return handle;
  }

  const renderOverrides = () => {
    if (ruleDrag) return;
    if (!state.overrides.length) {
      fill(overrideList, empty(t("override.empty"), state.providers.length ? button(t("override.add"), { icon: "plus", onClick: () => openOverrideEditor(null) }) : null, "overrides"));
      return;
    }
    const count = state.overrides.length;
    fill(overrideList, h("div", { class: "table-wrap", style: "position:relative" }, h("table", { class: "tbl" },
      h("thead", {}, h("tr", {}, h("th", { class: "tight" }, h("span", { class: "sr", text: t("override.order") })), h("th", { text: t("col.provider") }), h("th", { text: t("override.scope") }), h("th", { text: t("override.patch") }), h("th", { text: t("override.note") }), h("th", { class: "tight" }, h("span", { class: "sr", text: t("common.actions") })))),
      h("tbody", {}, state.overrides.map((rule, index) => {
        const row = h("tr", { dataset: { id: rule.id } });
        add(row,
        h("td", { class: "tight" }, ruleHandle(rule, row, index, count)),
        h("td", {}, h("span", { text: providerRef(rule.providerId).name }), providerRef(rule.providerId).status === "ok" ? null : [" ", goneTag(providerRef(rule.providerId).status)]),
        h("td", { class: rule.model ? "mono" : "", text: rule.model || t("override.scope.all") }),
        h("td", { class: "wrap", text: patchSummary(rule.patch) }),
        h("td", { class: "muted wrap", text: rule.note || "" }),
        h("td", { class: "tight" }, h("div", { class: "row gap-4", style: "padding-right:6px" },
          button("", { sm: true, variant: "ghost", icon: "edit", title: t("common.edit"), onClick: () => openOverrideEditor(rule) }),
          button("", { sm: true, variant: "ghost", icon: "trash", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("override.delete.title"), message: t("override.delete.message"), confirm: t("common.delete"), danger: true });
            if (!ok) return;
            await api.deleteOverride(rule.id);
            removeItem("overrides", rule.id);
          } }))));
        return row;
      })))), overrideLive);
  };
  renderPresets();
  renderOverrides();
  return [on("presets", renderPresets), on("settings", renderPresets), on("overrides", renderOverrides), on("providers", renderOverrides)];
}

/* ───────── 客户端 ───────── */
function clientsTab(root) {
  const list = h("div", { class: "stack gap-12" });
  const apply = async (data) => {
    if (!setList("clients", data)) {
      if (data && data.id) applyItem("clients", data);
      else await reloadBootstrap();
    }
  };
  add(root, 
    h("div", { class: "toolbar" },
      button(t("clients.sync"), { icon: "refresh", onClick: async () => {
        await apply(await api.syncClients());
        toast(t("clients.synced"), "ok");
      } }),
      button(t("clients.reset"), { variant: "ghost", onClick: async () => {
        const ok = await confirmDialog({ title: t("clients.reset.title"), message: t("clients.reset.message"), confirm: t("clients.reset"), danger: true });
        if (!ok) return;
        await apply(await api.resetClients());
        toast(t("clients.resetDone"), "ok");
      } })),
    h("p", { class: "note", text: t("clients.note") }),
    list);

  const editHeaders = (client) => {
    const editor = kvEditor(client.headers || {});
    const dlg = dialog({
      title: t("clients.editTitle", { name: client.name || client.id }), cls: "wide",
      body: [h("p", { class: "note", text: t("clients.edit.hint") }), editor],
      footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: async () => {
        await apply(await api.updateClient(client.id, { headers: editor.get() }));
        toast(t("common.saved"), "ok");
        dlg.close();
      } })],
    });
  };

  const render = () => {
    if (!state.clients.length) {
      fill(list, empty(t("clients.empty"), null));
      return;
    }
    // 和看板的供应商分组同一套折叠：同样的箭头、同样的整行按钮、aria-expanded。默认收起。
    fill(list, state.clients.map((client) => {
      const headers = Object.entries(client.headers || {});
      const bodyKeys = (mode) => Object.keys(client.body?.[mode] || {});
      const name = client.name || client.id;
      const open = openClients.has(client.id);
      const body = h("div", { class: "panel-body", hidden: !open },
        headers.length
          ? h("dl", { class: "headers-view" }, headers.flatMap(([key, value]) => [h("dt", { text: key }), h("dd", { text: String(value) })]))
          : h("p", { class: "note", text: t("clients.noHeaders") }),
        (client.removeHeaders || []).length ? h("p", { class: "note" }, t("clients.removes"), " ", h("span", { class: "mono", text: client.removeHeaders.join(", ") })) : null,
        Object.keys(client.query || {}).length ? h("p", { class: "note" }, t("clients.query"), " ", h("span", { class: "mono", text: Object.entries(client.query).map(([k, v]) => `${k}=${v}`).join("&") })) : null,
        bodyKeys("lite").length || bodyKeys("full").length ? h("p", { class: "note" }, t("clients.body"), " ",
          h("span", { class: "mono", text: `lite: ${bodyKeys("lite").join(", ") || "—"}  ·  full: ${bodyKeys("full").join(", ") || "—"}` })) : null);
      const toggleBtn = h("button", { type: "button", class: "group-toggle", "aria-expanded": open ? "true" : "false" },
        icon("right", 14), h("span", { class: "ellipsis", text: name }),
        client.builtin ? h("span", { class: "chip", text: t("preset.builtin") }) : null,
        (client.applies || []).map((a) => h("span", { class: "chip", text: apiLabel(a) })),
        h("span", { class: "small faint mono", text: t("clients.headersN", { n: headers.length }) }),
        client.syncedAt ? h("span", { class: "small faint", text: t("clients.syncedAt", { when: relTime(client.syncedAt) }) }) : null);
      toggleBtn.addEventListener("click", () => {
        const now = toggleBtn.getAttribute("aria-expanded") !== "true";
        toggleBtn.setAttribute("aria-expanded", now ? "true" : "false");
        if (now) openClients.add(client.id);
        else openClients.delete(client.id);
        body.hidden = !now;
      });
      return h("section", { class: "group", "aria-label": name },
        h("div", { class: "group-head" }, toggleBtn,
          button(t("clients.edit"), { sm: true, variant: "ghost", icon: "edit", onClick: () => editHeaders(client) })),
        body);
    }));
  };
  render();
  return [on("clients", render)];
}

/* ───────── 参考库 ───────── */
function bankTab(root) {
  const info = h("div", {});
  const models = h("div", {});
  let q = "";
  const search = h("input", { class: "input search", type: "search", placeholder: t("bank.search"), "aria-label": t("bank.search"), style: "max-width:320px" });
  search.addEventListener("input", () => {
    q = search.value.trim().toLowerCase();
    renderModels();
  });
  const hoursInput = h("input", { class: "input input-num mono", type: "number", min: 1, max: 720, step: 1, value: String(state.settings.bankCheckHours ?? 6) });
  hoursInput.addEventListener("change", () => {
    const n = Number(hoursInput.value);
    if (Number.isFinite(n) && n >= 1 && n <= 720) saveSettings({ bankCheckHours: n }).catch((e) => toast(String(e.message || e), "error"));
    else hoursInput.value = String(state.settings.bankCheckHours);
  });
  const fail = (e) => toast(String(e.message || e), "error");
  async function runCheck() {
    const result = await checkBank(true);
    const bits = [result.changed ? t("bank.updated") : t("bank.upToDate")];
    if (result.sdk) bits.push(result.sdk.updated ? t("bank.sdkUpdated", { v: result.sdk.latest || result.sdk.current }) : t("bank.sdkCurrent", { v: result.sdk.current || "—" }));
    if (result.sdk?.restartNeeded) bits.push(t("bank.restart"));
    if (result.bank?.error || result.error) toast(String(result.bank?.error || result.error), "error");
    else toast(bits.join(" · "), "ok");
  }
  // 渠道出错：不把一长串地址倒出来。只说“连接失败”、试过哪些主机、（有的话）原因；全文放在 title 里。
  function channelError(item) {
    const full = String(item.error || "");
    let hosts;
    let reasons;
    if (Array.isArray(item.tried) && item.tried.length) {
      hosts = item.tried.map((entry) => entry?.host).filter(Boolean);
      reasons = item.tried.map((entry) => entry?.reason).filter(Boolean);
    } else {
      hosts = [...full.matchAll(/https?:\/\/([^/\s)（）,，;；]+)/g)].map((match) => match[1]);
      reasons = [...full.matchAll(/\(([^()]+)\)/g)].map((match) => match[1]);
    }
    hosts = [...new Set(hosts)];
    reasons = [...new Set(reasons.map((reason) => String(reason).trim()))].filter((reason) => reason && !/^fetch failed$/i.test(reason));
    const parts = [t("bank.ch.failed")];
    if (hosts.length) parts.push(hosts.join(t("list.sep")));
    if (reasons.length) parts.push(reasons.join("; "));
    else if (!hosts.length && full) parts.push(full.length > 90 ? `${full.slice(0, 88)}…` : full);
    return h("div", { class: "ch-error" },
      h("span", { class: "ch-error-text", title: full, text: parts.join(" · ") }),
      button(t("common.retry"), { sm: true, variant: "ghost", icon: "refresh", onClick: () => runCheck() }));
  }
  add(root,
    info,
    h("div", { class: "toolbar" }, button(t("bank.checkNow"), { icon: "refresh", variant: "primary", onClick: () => runCheck() })),
    h("div", { class: "cfg-toggles" },
      toggle({ label: t("bank.auto"), hint: t("bank.auto.hint"), checked: state.settings.bankAutoUpdate, onChange: (v) => saveSettings({ bankAutoUpdate: v }).catch(fail) }),
      toggle({ label: t("bank.sdkAuto"), hint: t("bank.sdkAuto.hint"), checked: state.settings.sdkAutoUpdate, onChange: (v) => saveSettings({ sdkAutoUpdate: v }).catch(fail) })),
    field(t("bank.interval"), h("div", { class: "row" }, hoursInput, h("span", { class: "small muted", text: t("unit.hour") }))),
    h("hr", { class: "divider" }),
    h("div", { class: "toolbar" }, h("h2", { class: "sub-title grow", text: t("bank.models") }), search),
    models);

  // 和左栏那块一样的亮度场，大一号；检查更新时同样叠扫描框。
  const flowCanvas = h("canvas", { class: "lf" });
  const flowBox = h("div", { class: "field-box bank-field large" }, flowCanvas);
  const flowNote = h("span", { class: "mono small muted", style: "min-height:18px;display:block" });
  const flow = mountBankField(flowCanvas, {
    getBank: () => state.bank,
    getTheme: () => document.documentElement.dataset.theme,
    getStyle: () => state.settings.bankField,
    onHover: (text) => { flowNote.textContent = text || ""; },
  });
  flow.setBusy(state.bankBusy);
  const stylePick = field(t("bank.style"), segmented({
    value: ["index", "moire", "fall"].includes(state.settings.bankField) ? state.settings.bankField : "index",
    options: [{ value: "index", label: t("bank.style.index") }, { value: "moire", label: t("bank.style.moire") }, { value: "fall", label: t("bank.style.fall") }],
    // 说明只讲当前选中的这一种，切换时跟着换。
    onChange: (v) => {
      stylePick.setHint(t(`bank.style.hint.${v}`));
      saveSettings({ bankField: v }).then(() => flow.refresh()).catch(fail);
    },
  }), t(`bank.style.hint.${["index", "moire", "fall"].includes(state.settings.bankField) ? state.settings.bankField : "index"}`));
  const renderInfo = () => {
    const bank = state.bank || {};
    const loaded = Boolean(bank.builtAt && (bank.loaded || bank.cached || bank.models?.length));
    const channels = Array.isArray(bank.channels) ? bank.channels : [];
    const current = channels.find((item) => item.id === bank.channel) || bank.channel || null;
    flow.setBank(state.bank);
    fill(info, h("section", { class: "panel" }, h("div", { class: "panel-body" },
      flowBox,
      flowNote,
      stylePick,
      bank.error ? h("div", { class: "banner-line error", role: "alert" }, icon("warn", 14), h("span", { text: String(bank.error) })) : null,
      h("p", { style: "font-weight:500", text: !loaded ? t("bank.notLoaded.long")
        : current ? t("bank.from", { name: channelName(current), date: fmtFull(bank.builtAt) }) : t("bank.fromUnknown", { date: fmtFull(bank.builtAt) }) }),
      // 更新渠道：旧引擎不带 channels，就不画这张表。
      channels.length ? h("div", { class: "stack" },
        h("span", { class: "label", text: t("bank.channels") }),
        h("div", { class: "table-wrap", style: "background:none" }, h("table", { class: "tbl" },
          h("thead", {}, h("tr", {}, h("th", { text: t("bank.ch.name") }), h("th", { text: t("bank.ch.built") }), h("th", { text: t("bank.ch.checked") }), h("th", { text: t("bank.ch.status") }))),
          h("tbody", {}, channels.map((item) => h("tr", {},
            h("td", {}, h("span", { text: channelName(item) }), item.id === bank.channel ? h("span", { class: "chip accent", style: "margin-left:8px", text: t("bank.ch.installed") }) : null,
              item.url ? h("div", { class: "mono small faint ellipsis", text: item.url, title: item.url }) : null),
            h("td", { class: "mono", text: item.builtAt ? fmtFull(item.builtAt) : "—" }),
            h("td", { text: item.checkedAt ? relTime(item.checkedAt) : t("bank.ch.never"), title: item.checkedAt ? fmtFull(item.checkedAt) : "" }),
            h("td", { class: "wrap" }, item.error ? channelError(item)
              : item.newest ? h("span", { class: "verdict", dataset: { v: "match" } }, icon("check", 14), h("span", { text: t("bank.ch.newest") }))
                : h("span", { class: "muted", text: item.builtAt ? t("bank.ch.older") : "—" })))))),
        ),
        h("p", { class: "note", text: t("bank.channels.note") })) : null,
      h("dl", { class: "kv" },
        h("dt", { text: t("bank.builtAt") }), h("dd", { class: "mono", text: loaded ? fmtFull(bank.builtAt) : t("bank.notLoaded") }),
        h("dt", { text: t("bank.modelCount") }), h("dd", { class: "mono", text: String(bank.models?.length ?? 0) }),
        h("dt", { text: t("bank.source") }), h("dd", { class: "mono", text: bank.source || "—" }),
        h("dt", { text: "SHA-256" }), h("dd", { class: "mono", text: bank.sha256 ? `${String(bank.sha256).slice(0, 16)}…` : "—", title: bank.sha256 || "" }),
        h("dt", { text: "SDK" }), h("dd", { class: "mono", text: `${state.sdk?.current || bank.sdkVersion || "—"}${["vendor", "downloaded"].includes(state.sdk?.source) ? ` (${t(`bank.sdkSource.${state.sdk.source}`)})` : ""}` }),
        h("dt", { text: t("bank.checkedAt") }), h("dd", { text: bank.checkedAt ? `${relTime(bank.checkedAt)} · ${fmtTime(bank.checkedAt)}` : "—" }),
        h("dt", { text: t("bank.updatedAt") }), h("dd", { text: bank.updatedAt ? `${relTime(bank.updatedAt)} · ${fmtTime(bank.updatedAt)}` : "—" })))));
  };
  const renderModels = () => {
    const all = state.bank?.models || [];
    const shown = all.filter((m) => !q || `${m.display_name} ${m.model} ${m.family_name} ${m.family}`.toLowerCase().includes(q));
    if (!all.length) {
      fill(models, empty(t("bank.empty"), null));
      return;
    }
    if (!shown.length) {
      fill(models, h("p", { class: "note", text: t("bank.noMatch") }));
      return;
    }
    fill(models, h("div", { class: "model-list" }, shown.map((m) => h("div", { class: "list-row" },
      h("span", { class: "grow ellipsis", text: m.display_name || m.model }),
      h("span", { class: "mono small muted ellipsis", style: "flex:0 1 240px", text: m.model }),
      h("span", { class: "small faint ellipsis", style: "flex:0 0 120px;text-align:right", text: m.family_name || m.family || "" })))),
      h("p", { class: "note mono", style: "margin-top:8px", text: t("bank.shown", { n: shown.length, total: all.length }) }));
  };
  renderInfo();
  renderModels();
  return [on("bank", () => {
    renderInfo();
    renderModels();
  }), on("bankBusy", () => flow.setBusy(state.bankBusy, { changed: state.bankChanged })), () => flow.destroy()];
}

/* ───────── 运行与存储 ───────── */
// 检测代理：全局三选一（跟随环境 / 指定地址 / 不使用），再按供应商覆盖。只影响直连的供应商；
// 经 magpie 网关的请求是本机回环，走不走代理由 magpie 自己决定。
function proxySection(fail) {
  const saved = () => toast(t("common.saved"), "ok");
  const mode = state.settings.proxyMode || "env";
  const url = h("input", { class: "input mono", type: "text", spellcheck: false, autocomplete: "off",
    value: state.settings.proxyUrl || "", placeholder: "http://127.0.0.1:7890" });
  const urlField = field(t("runtime.proxy.url"), url, t("runtime.proxy.url.hint"));
  urlField.hidden = mode !== "custom";
  const modes = segmented({
    value: mode, label: t("runtime.proxy.mode"),
    options: ["env", "custom", "off"].map((value) => ({ value, label: t(`runtime.proxy.mode.${value}`) })),
    onChange: (value) => {
      urlField.hidden = value !== "custom";
      if (value === "custom" && !validUrl(url.value.trim())) {
        url.focus();
        return;
      }
      saveSettings(value === "custom" ? { proxyMode: value, proxyUrl: url.value.trim() } : { proxyMode: value }).then(saved).catch(fail);
    },
  });
  url.addEventListener("change", () => {
    const value = url.value.trim();
    if (!validUrl(value)) {
      toast(t("runtime.proxy.invalid"), "error");
      return;
    }
    saveSettings({ proxyMode: "custom", proxyUrl: value }).then(saved).catch(fail);
  });

  // 连通测试：用页面上当前的选择（含没保存的地址），请求一个公共地址。
  const result = h("p", { class: "note mono", role: "status" });
  const test = button(t("runtime.proxy.test"), { sm: true, icon: "link", onClick: async () => {
    result.className = "note mono";
    result.textContent = t("runtime.proxy.testing");
    const current = state.settings.proxyMode || "env";
    const reply = await api.testProxy({ proxyMode: current, proxyUrl: current === "custom" ? url.value.trim() : state.settings.proxyUrl || "" }).catch((e) => ({ ok: false, error: String(e.message || e) }));
    result.className = reply.ok ? "note mono note-ok" : "note mono warn";
    result.textContent = reply.ok
      ? t("runtime.proxy.ok", { status: reply.status, ms: reply.ms, via: t(`runtime.proxy.via.${reply.via}`), target: reply.target })
      : t("runtime.proxy.bad", { error: reply.error || "", via: reply.via ? t(`runtime.proxy.via.${reply.via}`) : "" });
  } });

  return h("section", { class: "stack gap-12", style: "max-width:640px", "aria-label": t("runtime.proxy") },
    h("h2", { class: "sub-title", text: t("runtime.proxy") }),
    field(t("runtime.proxy.mode"), modes, t("runtime.proxy.mode.hint")),
    urlField,
    h("div", { class: "row gap-8" }, test),
    result);
}

function runtimeTab(root) {
  const fail = (e) => toast(String(e.message || e), "error");
  const number = (key, min, max, step) => {
    const input = h("input", { class: "input input-num mono", type: "number", min, max, step, value: String(state.settings[key] ?? "") });
    input.addEventListener("change", () => {
      const n = Math.round(Number(input.value));
      if (Number.isFinite(n) && n >= min && n <= max) saveSettings({ [key]: n }).then(() => toast(t("common.saved"), "ok")).catch(fail);
      else input.value = String(state.settings[key]);
    });
    return input;
  };
  // 导出目录：空 = 默认的“下载”文件夹（占位里显示它的实际路径）；服务端会建目录并检查能不能写。
  const exportDir = h("input", { class: "input mono", type: "text", spellcheck: false, autocomplete: "off",
    value: state.settings.exportDir || "", placeholder: state.exportDefaultDir || "" });
  exportDir.addEventListener("change", () => {
    const previous = state.settings.exportDir || "";
    saveSettings({ exportDir: exportDir.value.trim() }).then((settings) => {
      exportDir.value = settings.exportDir || "";
      toast(t("common.saved"), "ok");
    }).catch(() => {
      state.settings.exportDir = previous;
      exportDir.value = previous;
      toast(t("runtime.exportDir.invalid"), "error");
    });
  });
  // 绘图输出目录：实测里的画作另存到这里；空 = 只存在插件数据目录里。
  const artDir = h("input", { class: "input mono", type: "text", spellcheck: false, autocomplete: "off", value: state.settings.artDir || "", placeholder: state.exportDefaultDir || "" });
  artDir.addEventListener("change", () => {
    const previous = state.settings.artDir || "";
    saveSettings({ artDir: artDir.value.trim() }).then((settings) => {
      artDir.value = settings.artDir || "";
      toast(t("common.saved"), "ok");
    }).catch(() => {
      state.settings.artDir = previous;
      artDir.value = previous;
      toast(t("runtime.artDir.invalid"), "error");
    });
  });
  // 自动重试：上游临时出错时整条样本重新取，对所有检测（手动、体检、定时）生效。
  const retries = segmented({
    value: state.settings.retries ?? 0, label: t("runtime.retries"),
    options: [0, 1, 2, 3].map((n) => ({ value: n, label: n ? String(n) : t("runtime.retries.off") })),
    onChange: (v) => saveSettings({ retries: v }).then(() => toast(t("common.saved"), "ok")).catch(fail),
  });
  const offProviders = segmented({
    value: state.settings.offProviders === "gray" ? "gray" : "hide", label: t("runtime.offProviders"),
    options: ["hide", "gray"].map((v) => ({ value: v, label: t(`runtime.offProviders.${v}`) })),
    onChange: (v) => saveSettings({ offProviders: v }).then(() => {
      emit("providers");
      toast(t("common.saved"), "ok");
    }).catch(fail),
  });
  const proxy = proxySection(fail);
  // 现在存了多少条：列表接口顺带给的 total。
  const stored = h("p", { class: "note mono", role: "status" });
  let timer = 0;
  const count = () => api.listRuns({ limit: 1 }).then((data) => {
    stored.textContent = typeof data?.total === "number" ? t("runtime.stored", { n: data.total }) : "";
  }).catch(() => {
    stored.textContent = "";
  });
  // 和通知页一样：分隔线铺满右侧，各段内容限宽。
  add(root, h("div", { class: "stack gap-16" },
    h("section", { class: "stack gap-12", style: "max-width:640px", "aria-label": t("runtime.run") },
      h("h2", { class: "sub-title", text: t("runtime.run") }),
      field(t("runtime.concurrency"), number("concurrency", 1, 16, 1), t("runtime.concurrency.hint")),
      field(t("runtime.retries"), retries, t("runtime.retries.hint")),
      field(t("runtime.offProviders"), offProviders, t("runtime.offProviders.hint"))),
    h("hr", { class: "divider" }),
    proxy,
    h("hr", { class: "divider" }),
    h("section", { class: "stack gap-12", style: "max-width:560px", "aria-label": t("runtime.store") },
      h("h2", { class: "sub-title", text: t("runtime.store") }),
      field(t("runtime.keepRuns"), number("keepRuns", 10, 100000, 10), t("runtime.keepRuns.hint")),
      stored,
      field(t("runtime.exportDir"), exportDir, t("runtime.exportDir.hint")),
      field(t("runtime.artDir"), artDir, t("runtime.artDir.hint")))));
  count();
  return [on("row", () => {
    clearTimeout(timer);
    timer = setTimeout(count, 1200);
  }), () => clearTimeout(timer)];
}

export function mount(root, route, ctx) {
  // 外观页已经撤掉（主题和语言在顶栏）：旧地址转到“运行与存储”。
  if (route.path[1] === "appearance") history.replaceState(null, "", "#/settings/runtime");
  const tab = route.path[1] === "appearance" ? "runtime" : TABS.includes(route.path[1]) ? route.path[1] : "providers";
  const body = h("div", { class: "stack gap-16", role: "tabpanel" });
  add(root, tabs({
    label: t("nav.settings"), value: tab,
    items: TABS.map((id) => ({ id, label: t(`settings.tab.${id}`) })),
    onChange: (next) => {
      location.hash = `#/settings/${next}`;
    },
  }), body);
  const builders = { providers: providersTab, presets: presetsTab, clients: clientsTab, bank: bankTab, notify: notifyTab, autooff: autoOffTab, runtime: runtimeTab };
  const offs = builders[tab](body, ctx) || [];
  return () => {
    for (const off of offs) off();
  };
}
