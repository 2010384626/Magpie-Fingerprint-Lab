// 看板：供应商 × 模型。每格一张线场小块（最近 12 次判定，线宽 = 严重程度，墨色 = 最新判定）。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { restored } from "../recovery.js";
import { state, on, isActive, providerById, presetById, local } from "../store.js";
import { lineField } from "../linefield.js";
import { SEVERITY, ABNORMAL, isAbnormal, relTime, fmtPct, fmtTime, DEFAULT_CONFIG, routingLabel, memberLabel, memberUsable, memberWhyNot, grayOffProviders, hiddenProvider } from "../format.js";
import { button, select, toast, dialog, field, skeleton, empty, errorState, verdictBadge, statusBadge } from "../components/ui.js";
import { adoptBatch } from "./detect.js";

// 收起的分组存到浏览器本地，刷新后保持：路由组的键是 group:<id>，供应商的键是供应商 id。
function loadCollapsed() {
  try {
    const list = JSON.parse(local.get("board.collapsed") || "[]");
    return new Set(Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

const ui = { abnormal: false, providerId: "", q: "", stat: "", ...restored.board, collapsed: loadCollapsed() };
export function snapshot() {
  const { abnormal, providerId, q, stat } = ui;
  return { abnormal, providerId, q, stat };
}
// 顶部汇总的方块也是筛选：点一下只看这一类，再点一下取消。和顶部汇总的口径一致（已下线的不算）。
const STAT_OF = { match: "match", weak: "doubt", family: "doubt", mismatch: "mismatch", unlisted: "other", failed: "other" };
const statOf = (item) => (item?.last?.verdict ? STAT_OF[item.last.verdict] || "other" : "never");
function statOk(item) {
  if (!ui.stat) return true;
  if (item.delisted) return false;
  const kind = statOf(item);
  return ui.stat === "checked" ? kind !== "never" : kind === ui.stat;
}
const saveCollapsed = () => local.set("board.collapsed", JSON.stringify([...ui.collapsed]));
// 每栏标题右侧的“全部收起 / 全部展开”：{ btn, keys }，单个分组开合后跟着刷新文字。
let heads = [];
function paintHead(head) {
  const anyOpen = head.keys.some((key) => !ui.collapsed.has(key));
  head.btn.replaceChildren(icon(anyOpen ? "up" : "down", 14), h("span", { text: t(anyOpen ? "board.collapseAll" : "board.expandAll") }));
  head.btn.setAttribute("aria-label", `${head.label} · ${t(anyOpen ? "board.collapseAll" : "board.expandAll")}`);
  head.btn.dataset.open = anyOpen ? "1" : "0";
}
const syncHeads = () => heads.forEach(paintHead);

function stripColumns(cell) {
  let recent = Array.isArray(cell.recent) ? cell.recent.filter(Boolean) : [];
  // 约定没写顺序：若第一项等于最新判定而最后一项不等，说明是新的在前，翻过来。
  const last = cell.last?.verdict;
  if (recent.length > 1 && last && recent[0] === last && recent[recent.length - 1] !== last) recent = [...recent].reverse();
  return recent.slice(-12).map((verdict) => ({
    level: SEVERITY[verdict] || 1,
    tall: verdict === "unlisted" || verdict === "failed" ? 0.5 : 1,
  }));
}

function openCheckup(provider) {
  const models = provider.models || [];
  const chosen = new Set(models.map((m) => m.id));
  let presetId = presetById(state.settings.defaultPresetId)?.id || state.presets[0]?.id || "";
  const estimate = h("p", { class: "note mono" });
  const paint = () => {
    const rounds = presetById(presetId)?.config?.rounds || DEFAULT_CONFIG.rounds;
    const times = accounts && pickedKeys.size > 1 ? pickedKeys.size : 1;
    const n = chosen.size * times * rounds;
    estimate.textContent = times > 1 ? t("checkup.estimateAccts", { n, models: chosen.size, accts: times, rounds, total: n * 3 }) : t("checkup.estimate", { n, models: chosen.size, rounds, total: n * 3 });
    startBtn.disabled = chosen.size === 0;
  };
  const list = h("div", { class: "model-list", style: "max-height:240px" }, models.map((model) => {
    const box = h("input", { type: "checkbox", class: "check", checked: true });
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(model.id);
      else chosen.delete(model.id);
      paint();
    });
    return h("label", { class: "list-row", style: "cursor:pointer" }, box, h("span", { class: "mono small ellipsis", text: model.id }));
  }));
  const setAll = (value) => {
    for (const box of list.querySelectorAll("input")) box.checked = value;
    chosen.clear();
    if (value) for (const model of models) chosen.add(model.id);
    paint();
  };
  // 密钥：多把时列出来让用户勾选。一把不勾 = 自动（第一把可用的）；勾一把 = 只用它；勾多把 = 模型按顺序轮流分给勾选的密钥。
  // 订阅供应商（网关）：列的是 magpie 里登录的各个账号；勾了几个，每个账号都把所选模型测一遍（方便对比哪个账号有问题）。
  const accounts = provider.kind === "gateway";
  const allKeys = accounts ? (provider.keys || []).filter((key) => key.account) : provider.keys || [];
  const pickedKeys = new Set();
  const keyHint = h("p", { class: "note" });
  const paintKeys = () => {
    keyHint.textContent = accounts
      ? (pickedKeys.size === 0 ? t("checkup.accts.auto") : pickedKeys.size === 1 ? t("checkup.accts.one") : t("checkup.accts.each", { n: pickedKeys.size }))
      : pickedKeys.size === 0 ? t("checkup.keys.auto") : pickedKeys.size === 1 ? t("checkup.keys.one") : t("checkup.keys.spread", { n: pickedKeys.size });
    if (ready) paint();
  };
  let ready = false;
  const keyList = allKeys.length >= 2 ? h("div", { class: "member-list", role: "group", "aria-label": t("detect.key") }, allKeys.map((key) => {
    const box = h("input", { type: "checkbox", class: "check", disabled: Boolean(key.off) });
    box.addEventListener("change", () => {
      if (box.checked) pickedKeys.add(key.id);
      else pickedKeys.delete(key.id);
      paintKeys();
    });
    return h("label", { class: `member-row${key.off ? " disabled off" : ""}` }, box,
      h("span", { class: `name ellipsis${accounts ? " mono grow" : ""}`, text: key.name || t("detect.keyUnnamed"), title: accounts ? key.name : undefined }),
      h("span", { class: `mono faint ellipsis${accounts ? "" : " grow"}`, text: accounts ? key.plan || "" : key.hint || "…" }),
      key.off ? h("span", { class: "chip off", text: t("checkup.keys.off") }) : key.concurrency ? h("span", { class: "small faint", text: t("detect.keyCap", { n: key.concurrency }) }) : null);
  })) : null;
  paintKeys();
  const startBtn = button(t("checkup.start"), { variant: "primary", icon: "play", onClick: async () => {
    const body = { providerId: provider.id };
    if (presetId) body.presetId = presetId;
    if (chosen.size !== models.length) body.models = [...chosen];
    const keyIds = allKeys.filter((key) => pickedKeys.has(key.id) && !key.off).map((key) => key.id);
    if (keyIds.length === 1) body.keyId = keyIds[0];
    else if (keyIds.length > 1) body.keyIds = keyIds;
    if (accounts && keyIds.length > 1) body.eachKey = true;
    const result = await api.checkup(body);
    adoptBatch(result?.runs || [], result?.batchId, { openDetect: dlg.el.open });
    toast(t("checkup.started", { n: result?.runs?.length ?? chosen.size }), "ok");
    dlg.close();
  } });
  const dlg = dialog({
    title: t("checkup.title", { name: provider.name }),
    body: [
      field(t("detect.preset"), select({
        value: presetId, options: state.presets.length ? state.presets.map((p) => ({ value: p.id, label: presetName(p.name) })) : [{ value: "", label: t("checkup.defaultPreset") }],
        onChange: (id) => {
          presetId = id;
          paint();
        },
      })),
      keyList ? h("div", { class: "stack gap-6" }, h("span", { class: "field-label", text: t(accounts ? "checkup.accts" : "checkup.keys") }), keyList, keyHint) : null,
      h("div", { class: "stack" },
        h("div", { class: "row" }, h("span", { class: "field-label grow", text: t("checkup.models", { n: models.length }) }),
          button(t("common.all"), { sm: true, variant: "ghost", onClick: () => setAll(true) }),
          button(t("common.none"), { sm: true, variant: "ghost", onClick: () => setAll(false) })),
        models.length ? list : h("p", { class: "note", text: t("detect.noModels") })),
      estimate,
      h("p", { class: "note", text: t("checkup.note") }),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), startBtn],
  });
  ready = true;
  paint();
}

// 路由组体检：选预设、勾成员（默认勾组内启用的），每个成员各测一次。
function openGroupCheckup(group) {
  const members = group.members || [];
  const chosen = new Set(members.filter((member) => memberUsable(member) && !member.off).map((member) => member.ref));
  let presetId = presetById(state.settings.defaultPresetId)?.id || state.presets[0]?.id || "";
  const estimate = h("p", { class: "note mono" });
  const paint = () => {
    const rounds = presetById(presetId)?.config?.rounds || DEFAULT_CONFIG.rounds;
    estimate.textContent = chosen.size ? t("group.estimate", { n: chosen.size, rounds, total: chosen.size * rounds * 3 }) : t("group.needMember");
    startBtn.disabled = chosen.size === 0;
  };
  const list = h("div", { class: "member-list", role: "group", "aria-label": t("group.members") }, members.map((member) => {
    const usable = memberUsable(member);
    const box = h("input", { type: "checkbox", class: "check", checked: chosen.has(member.ref), disabled: !usable });
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(member.ref);
      else chosen.delete(member.ref);
      paint();
    });
    return h("label", { class: `member-row${member.off ? " off" : ""}${usable ? "" : " disabled"}` }, box,
      h("span", { class: "name ellipsis", text: member.providerName || member.providerId || "?" }),
      h("span", { class: "mono ellipsis grow", text: member.model }),
      h("span", { class: "mono faint nowrap", text: member.keyHint || t("group.keyAuto") }),
      member.off ? h("span", { class: "chip off", text: t("group.memberOff") }) : null,
      usable ? null : h("span", { class: "chip off", text: memberWhyNot(member) }));
  }));
  const startBtn = button(t("checkup.start"), { variant: "primary", icon: "play", onClick: async () => {
    const result = await api.checkup({ groupId: group.id, ...(presetId ? { presetId } : {}), members: [...chosen] });
    adoptBatch(result?.runs || [], result?.batchId, { openDetect: dlg.el.open });
    const skipped = Array.isArray(result?.skipped) ? result.skipped.length : 0;
    toast(t("checkup.started", { n: result?.runs?.length ?? chosen.size }) + (skipped ? ` · ${t("group.skipped", { n: skipped }).replace(/[:：]$/, "")}` : ""), "ok");
    dlg.close();
  } });
  const dlg = dialog({
    title: t("group.checkup.title", { name: group.name || group.id }),
    body: [
      field(t("detect.preset"), select({
        value: presetId, options: state.presets.length ? state.presets.map((p) => ({ value: p.id, label: presetName(p.name) })) : [{ value: "", label: t("checkup.defaultPreset") }],
        onChange: (id) => {
          presetId = id;
          paint();
        },
      })),
      h("div", { class: "stack" }, h("span", { class: "field-label", text: t("group.membersN", { n: members.length }) }), list),
      estimate,
      h("p", { class: "note", text: t("group.explain") }),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), startBtn],
  });
  paint();
}

export function mount(root) {
  let data = null;
  let error = null;
  let loading = true;
  let reloadTimer = 0;
  const offs = [];

  const summary = h("div", {});
  const toolbar = h("div", { class: "filters" });
  const body = h("div", { class: "stack gap-12" });
  add(root, summary, toolbar, body);

  const abnormalBtn = button(t("board.onlyAbnormal"), { sm: true, onClick: () => {
    ui.abnormal = !ui.abnormal;
    // “仅看异常”和汇总方块的筛选二选一。
    if (ui.abnormal) ui.stat = "";
    abnormalBtn.setAttribute("aria-pressed", ui.abnormal ? "true" : "false");
    abnormalBtn.classList.toggle("btn-primary", ui.abnormal);
    render();
  } });
  abnormalBtn.setAttribute("aria-pressed", ui.abnormal ? "true" : "false");
  abnormalBtn.classList.toggle("btn-primary", ui.abnormal);
  const search = h("input", { class: "input search", type: "search", placeholder: t("board.search"), "aria-label": t("board.search"), value: ui.q });
  search.addEventListener("input", () => {
    ui.q = search.value;
    render();
  });
  const providerSlot = h("span", {});
  const updated = h("span", { class: "small faint mono right" });
  const refreshBtn = button("", { icon: "refresh", sm: true, variant: "ghost", title: t("common.refresh"), onClick: () => load(false) });
  add(toolbar, abnormalBtn, providerSlot, search, updated, refreshBtn);

  function paintProviderFilter() {
    fill(providerSlot, select({
      aria: t("col.provider"), value: ui.providerId,
      options: [{ value: "", label: t("filter.allProviders") }, ...state.providers.map((p) => ({ value: p.id, label: presetName(p.name) })),
        ...grayOffProviders().map((p) => ({ value: p.id, label: `${presetName(p.name)}（${t("provider.hidden")}）` }))],
      onChange: (id) => {
        ui.providerId = id;
        render();
      },
    }));
  }

  async function load(quiet) {
    if (!quiet) {
      loading = !data;
      error = null;
      render();
    }
    try {
      data = await api.board();
      error = null;
    } catch (err) {
      if (!quiet || !data) error = err;
    }
    loading = false;
    render();
  }

  function allCells() {
    const cells = [...(data?.cells || [])];
    const seen = new Set(cells.map((cell) => `${cell.providerId}\u0000${cell.model}`));
    // 服务端没给出的模型也补一个“未检测”的空格，矩阵才完整。
    for (const provider of state.providers) {
      for (const model of provider.models || []) {
        const key = `${provider.id}\u0000${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cells.push({ providerId: provider.id, providerName: provider.name, model: model.id, last: null, counts: {}, recent: [] });
      }
    }
    return cells;
  }

  function render() {
    if (loading) {
      fill(summary, null);
      fill(body, skeleton(8, [22, 14, 30, 12]));
      return;
    }
    if (error && !data) {
      fill(summary, null);
      fill(body, errorState(t("board.loadFailed"), error, () => load(false)));
      return;
    }
    // 已下线的格子照常画出来，但不计入顶部汇总。
    const cells = allCells();
    // 置灰的停用供应商同样不计入汇总。
    const counted = cells.filter((cell) => !cell.delisted && !cell.offInMagpie);
    const checked = counted.filter((cell) => cell.last && cell.last.verdict);
    const count = (set) => checked.filter((cell) => set.includes(cell.last.verdict)).length;
    const other = count(["unlisted", "failed"]);
    fill(summary, h("div", { class: "summary", role: "group", "aria-label": t("board.statFilter") },
      stat(t("board.sum.checked"), checked.length, "", "checked"),
      stat(t("board.sum.match"), count(["match"]), "match", "match"),
      stat(t("board.sum.doubt"), count(["weak", "family"]), "weak", "doubt"),
      stat(t("board.sum.mismatch"), count(["mismatch"]), "mismatch", "mismatch"),
      other || ui.stat === "other" ? stat(t("board.sum.other"), other, "unlisted", "other") : null,
      stat(t("board.sum.never"), counted.length - checked.length, "none", "never")));
    updated.textContent = data?.updatedAt ? t("board.updatedAt", { when: fmtTime(data.updatedAt) }) : "";

    // 路由组：看板接口带了就用它的（含每个成员的最近结果）；还没带时用 bootstrap 里的成员表画“未检测”的空格。
    const groupList = Array.isArray(data?.groups) ? data.groups
      : state.groups.map((group) => ({ ...group, members: (group.members || []).map((member) => ({ ...member, last: null, counts: {}, recent: [] })) }));
    if (!cells.length && !groupList.length) {
      fill(body, empty(t("board.empty"), h("a", { class: "btn", href: "#/settings/providers", text: t("detect.addProvider") }), "board"));
      return;
    }
    const q = ui.q.trim().toLowerCase();
    const visible = cells.filter((cell) => {
      if (ui.providerId && cell.providerId !== ui.providerId) return false;
      if (cell.offInMagpie && (ui.abnormal || ui.stat)) return false;
      if (ui.abnormal && !(isAbnormal(cell))) return false;
      if (!statOk(cell)) return false;
      if (q && !`${cell.model} ${cell.providerName} ${cell.account || ""} ${cell.last?.topName || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
    // 同样的筛选（仅看异常 / 供应商 / 搜索）也作用在路由组的成员上。
    const memberOk = (group, member) => {
      if (ui.providerId && member.providerId !== ui.providerId) return false;
      if (ui.abnormal && !(isAbnormal(member))) return false;
      if (!statOk(member)) return false;
      if (q && !`${member.model} ${member.providerName || member.providerId} ${group.name} ${member.last?.topName || ""}`.toLowerCase().includes(q)) return false;
      return true;
    };
    const routeBlocks = groupList.map((group) => [group, (group.members || []).filter((member) => memberOk(group, member))]).filter(([, members]) => members.length);
    if (!visible.length && !routeBlocks.length) {
      fill(body, empty(ui.abnormal && !q && !ui.providerId ? t("board.noAbnormal") : t("board.noMatch"),
        button(t("filter.clear"), { onClick: () => {
          ui.abnormal = false;
          ui.stat = "";
          ui.q = "";
          ui.providerId = "";
          search.value = "";
          abnormalBtn.setAttribute("aria-pressed", "false");
          abnormalBtn.classList.remove("btn-primary");
          paintProviderFilter();
          render();
        } }), "board"));
      return;
    }
    // 分组顺序跟 state.providers 走（服务端排好的顺序）；列表里已经没有的供应商排在后面。
    const groups = new Map();
    for (const provider of state.providers) groups.set(provider.id, []);
    for (const cell of visible) {
      if (!groups.has(cell.providerId)) groups.set(cell.providerId, []);
      groups.get(cell.providerId).push(cell);
    }
    const providerBlocks = [...groups.entries()].filter(([, list]) => list.length).map(([providerId, list]) => groupEl(providerId, list));
    // 每栏一个标题行：标题 · 分组数，右侧一键收起 / 展开本栏当前显示的全部分组。
    heads = [];
    const heading = (label, keys) => {
      const btn = h("button", { type: "button", class: "btn btn-ghost btn-sm board-fold" });
      const head = { btn, keys, label };
      btn.addEventListener("click", () => {
        const collapse = head.keys.some((key) => !ui.collapsed.has(key));
        for (const key of head.keys) {
          if (collapse) ui.collapsed.add(key);
          else ui.collapsed.delete(key);
        }
        saveCollapsed();
        render();
      });
      heads.push(head);
      paintHead(head);
      return h("div", { class: "board-heading-row" },
        h("h2", { class: "board-heading" }, h("span", { text: label }), h("span", { class: "faint mono", text: ` · ${keys.length}` })),
        btn);
    };
    const providerKeys = [...groups.entries()].filter(([, list]) => list.length).map(([providerId]) => providerId);
    fill(body,
      routeBlocks.length ? heading(t("group.term"), routeBlocks.map(([group]) => `group:${group.id}`)) : null,
      routeBlocks.map(([group, members]) => routeGroupEl(group, members)),
      providerBlocks.length ? heading(t("board.providers"), providerKeys) : null,
      providerBlocks);
  }

  // 一个路由组：和供应商分组同一套折叠；里面每个成员一格。
  function memberCell(group, member) {
    const usable = memberUsable(member);
    const viaGateway = Boolean(member.keyId) && providerById(member.providerId)?.kind === "gateway" && !String(member.keyId).startsWith("acct:");
    const query = `group=${encodeURIComponent(group.id)}&member=${encodeURIComponent(member.ref)}`;
    return {
      ...member,
      providerName: member.providerName || member.providerId,
      groupId: group.id, memberRef: member.ref,
      title: memberLabel(member, { model: false }), sub: member.model,
      tag: member.off ? t("group.memberOff") : usable ? "" : memberWhyNot(member),
      note: viaGateway && !member.last ? t("group.gatewayKey") : "",
      dim: Boolean(member.off) || !usable,
      detectHref: usable ? `#/detect?${query}` : null,
      trendHref: `#/history?${query}&trend=1`,
    };
  }

  function routeGroupEl(group, members) {
    const key = `group:${group.id}`;
    const open = !ui.collapsed.has(key);
    const all = group.members || [];
    const checked = group.summary?.checked ?? all.filter((member) => member.last?.verdict).length;
    const bad = all.filter((member) => isAbnormal(member)).length;
    const cells = () => members.map((member) => cellEl(memberCell(group, member)));
    const grid = h("div", { class: "group-grid", hidden: !open }, open ? cells() : null);
    const toggleBtn = h("button", { type: "button", class: "group-toggle", "aria-expanded": open ? "true" : "false" },
      icon("right", 14), h("span", { class: "ellipsis", text: group.name || group.id }),
      group.routing ? h("span", { class: "chip", text: routingLabel(group.routing) }) : null,
      group.off ? h("span", { class: "chip off", text: t("common.off") }) : null,
      h("span", { class: "small faint mono", text: `${t("group.membersN", { n: group.summary?.members ?? all.length })} · ${t("group.summary", { checked, members: group.summary?.members ?? all.length })}` }),
      bad ? h("span", { class: "verdict", dataset: { v: "mismatch" } }, icon("warn", 12), h("span", { text: t("board.groupBad", { n: bad }) })) : null);
    toggleBtn.addEventListener("click", () => {
      const now = toggleBtn.getAttribute("aria-expanded") !== "true";
      toggleBtn.setAttribute("aria-expanded", now ? "true" : "false");
      if (now) {
        ui.collapsed.delete(key);
        if (!grid.childElementCount) fill(grid, cells());
      } else ui.collapsed.add(key);
      saveCollapsed();
      syncHeads();
      grid.hidden = !now;
    });
    return h("section", { class: "group", "aria-label": group.name || group.id },
      h("div", { class: "group-head" }, toggleBtn,
        button(t("board.checkup"), { sm: true, icon: "detect", disabled: !all.some(memberUsable), onClick: () => openGroupCheckup(group) })),
      grid);
  }

  function stat(label, n, v, key) {
    const on = ui.stat === key;
    const el = h("button", { type: "button", class: "cellx", dataset: v ? { v } : {}, "aria-pressed": on ? "true" : "false",
      title: t(on ? "board.statClear" : "board.statOnly", { what: label }) },
    h("span", { class: "n", text: String(n) }),
    h("span", { class: "label row gap-4" }, v && v !== "none" ? icon(`v-${v}`, 12) : null, h("span", { text: label })));
    el.addEventListener("click", () => {
      ui.stat = on ? "" : key;
      if (ui.stat && ui.abnormal) {
        ui.abnormal = false;
        abnormalBtn.setAttribute("aria-pressed", "false");
        abnormalBtn.classList.remove("btn-primary");
      }
      render();
    });
    return el;
  }

  // 有订阅账号格子时：写“N 个模型 · K 个账号”，模型数不把账号格子重复算进去。
  function groupCountText(cells) {
    const models = new Set(cells.map((cell) => cell.model)).size;
    const accts = new Set(cells.filter((cell) => cell.account).map((cell) => cell.account)).size;
    return accts ? t("board.groupCountAccts", { n: models, k: accts }) : t("board.groupCount", { n: cells.length });
  }

  function groupEl(providerId, cells) {
    const provider = providerById(providerId);
    // 在 magpie 里停用、设置为置灰显示的供应商：整组变灰，没有体检按钮，格子不能检测。
    const offMagpie = !provider && cells.some((cell) => cell.offInMagpie);
    const offInfo = offMagpie ? hiddenProvider(providerId) : null;
    const name = provider?.name || offInfo?.name || cells[0]?.providerName || providerId;
    const kind = provider?.kind || offInfo?.kind || "";
    const open = !ui.collapsed.has(providerId);
    const bad = offMagpie ? 0 : cells.filter((cell) => isAbnormal(cell)).length;
    const grid = h("div", { class: "group-grid", hidden: !open }, open ? cells.map(cellEl) : null);
    const toggleBtn = h("button", { type: "button", class: "group-toggle", "aria-expanded": open ? "true" : "false" },
      icon("right", 14), h("span", { class: "ellipsis", text: name }),
      kind ? h("span", { class: `chip ${kind === "gateway" ? "" : "accent"}`, text: t(kind === "gateway" ? "kind.gateway" : "kind.key") }) : null,
      provider?.off && provider.source === "manual" ? h("span", { class: "chip off", text: t("common.off") }) : null,
      offMagpie ? h("span", { class: "chip off", text: t("provider.hidden") }) : null,
      h("span", { class: "small faint mono", text: groupCountText(cells) }),
      bad ? h("span", { class: "verdict", dataset: { v: "mismatch" } }, icon("warn", 12), h("span", { text: t("board.groupBad", { n: bad }) })) : null);
    toggleBtn.addEventListener("click", () => {
      const now = toggleBtn.getAttribute("aria-expanded") !== "true";
      toggleBtn.setAttribute("aria-expanded", now ? "true" : "false");
      if (now) {
        ui.collapsed.delete(providerId);
        if (!grid.childElementCount) fill(grid, cells.map(cellEl));
      } else ui.collapsed.add(providerId);
      saveCollapsed();
      syncHeads();
      grid.hidden = !now;
    });
    return h("section", { class: `group${offMagpie ? " off-magpie" : ""}`, "aria-label": name, title: offMagpie ? t("board.offMagpieHint") : undefined },
      h("div", { class: "group-head" }, toggleBtn,
        provider ? button(t("board.checkup"), { sm: true, icon: "detect", disabled: !(provider.models || []).length, onClick: () => openCheckup(provider) }) : null),
      grid);
  }

  // 被自动禁用停用中的渠道：同一供应商、同一模型（格子分了密钥 / 账号时还要同一个）。
  function autoOffFor(cell) {
    const ref = (entry) => (entry.level === "account" ? `acct:${entry.ref}` : entry.ref);
    return (state.autoOff?.entries || []).find((entry) => entry.providerId === cell.providerId && entry.model === cell.model
      && (entry.level === "provider" || !cell.keyId || ref(entry) === cell.keyId));
  }

  function cellEl(cell) {
    const last = cell.last;
    const v = last?.verdict || "none";
    // 路由组成员的格子带 memberRef：标题是 供应商名 · 密钥尾号，模型放在第二行。
    const isMember = Boolean(cell.memberRef);
    const active = [...state.runs.values()].some((run) => isActive(run) && (isMember
      ? run.group?.id === cell.groupId && run.group?.ref === cell.memberRef
      : !run.group && run.target?.providerId === cell.providerId && run.target?.model === cell.model && (!cell.keyId || run.target?.keyId === cell.keyId)));
    // 订阅账号的格子：第二行写账号，检测 / 趋势都带上这个账号。
    const keyQuery = cell.keyId ? `&key=${encodeURIComponent(cell.keyId)}` : "";
    if (cell.account && !cell.sub) cell = { ...cell, sub: cell.account };
    const detectHref = cell.detectHref === undefined ? `#/detect?provider=${encodeURIComponent(cell.providerId)}&model=${encodeURIComponent(cell.model)}${keyQuery}` : cell.detectHref;
    const trendHref = cell.trendHref || `#/history?provider=${encodeURIComponent(cell.providerId)}&model=${encodeURIComponent(cell.model)}${keyQuery}&trend=1`;
    const title = cell.title || cell.model;
    // 已下线的模型不能再检测：按钮置灰点不动；趋势和上次记录照常可看。
    const detectAction = () => (cell.delisted || cell.offInMagpie
      ? h("button", { type: "button", class: "btn btn-ghost btn-sm", disabled: true, title: t(cell.offInMagpie ? "board.offMagpieHint" : "board.delistedNoDetect"), text: t("board.detect") })
      : detectHref ? h("a", { class: "btn btn-ghost btn-sm", href: detectHref, text: t("board.detect") }) : null);
    if (cell.offInMagpie) cell = { ...cell, dim: true };
    else if (cell.delisted) cell = { ...cell, dim: true, tag: t("board.delisted") };
    else if (last?.cause === "model-gone" && !cell.tag) cell = { ...cell, tag: t("board.modelGone") };
    else if (last?.cause === "route-mismatch" && !cell.tag) cell = { ...cell, tag: t("board.routeMismatch") };
    else if (!cell.tag && autoOffFor(cell)) cell = { ...cell, tag: t("board.autoOff") };
    const el = h("article", { class: `cell${cell.dim ? " dim" : ""}`, dataset: { v }, "aria-label": title, title: cell.delisted ? t("board.delistedHint") : last?.cause === "model-gone" ? t("board.modelGoneHint") : undefined });
    add(el, h("div", { class: "cell-top" }, h("span", { class: `${isMember ? "" : "cell-model "}ellipsis grow`, text: title, title }),
      active ? statusBadge("running", t("run.status.running")) : last ? verdictBadge(v, t(`verdict.${v}`)) : cell.note ? null : h("span", { class: "small faint", text: t("board.never") })));
    if (cell.note) add(el, h("p", { class: "small faint", text: cell.note }));
    if (cell.sub || cell.tag) {
      add(el, h("div", { class: "cell-meta faint" }, h("span", { class: "cell-model ellipsis grow", text: cell.sub || "", title: cell.sub || "" }),
        cell.tag ? h("span", { class: "chip off", text: cell.tag }) : null));
    }
    if (!last) {
      el.dataset.empty = "";
      add(el, lineField({ mode: "strip", slots: 12, columns: [] }),
        h("div", { class: "cell-actions" }, detectAction()));
      return el;
    }
    const total = Object.values(cell.counts || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const badCount = (cell.counts?.mismatch || 0) + (cell.counts?.family || 0);
    add(el, 
      lineField({ mode: "strip", slots: 12, columns: stripColumns(cell), ink: `--verdict-${v === "none" ? "unlisted" : v}` }),
      h("div", { class: "cell-meta" }, h("span", { class: "ellipsis grow", text: last.topName || last.top || t("result.noTop"), title: last.top || "" }),
        h("span", { class: "mono", text: last.probability === null || last.probability === undefined ? "—" : fmtPct(last.probability) })),
      h("div", { class: "cell-meta faint" }, h("span", { class: "grow ellipsis", text: relTime(last.createdAt), title: fmtTime(last.createdAt, { seconds: true }) }),
        total ? h("span", { class: "mono small", text: badCount ? t("board.cellCounts.bad", { n: total, k: badCount }) : t("board.cellCounts", { n: total }) }) : null),
      h("div", { class: "cell-actions" },
        detectAction(),
        h("a", { class: "btn btn-ghost btn-sm", href: trendHref, text: t("board.trend") }),
        h("a", { class: "btn btn-ghost btn-sm", href: `#/history/${encodeURIComponent(last.id)}`, text: t("board.lastRun") })));
    return el;
  }

  const queueReload = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => load(true), 1200);
  };
  offs.push(on("row", queueReload));
  offs.push(on("autoOff", () => render()));
  offs.push(on("providers", () => {
    paintProviderFilter();
    render();
  }));

  paintProviderFilter();
  render();
  load(false);

  return () => {
    clearTimeout(reloadTimer);
    for (const off of offs) off();
  };
}
