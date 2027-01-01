// “检测目标”和“检测配置”两块面板：实测页用，面板与检测页一致（供应商 / 路由组、多个目标、预设、另存、收起）；
// 配置里不出现检测轮数和流式 / 并行 / 宽松 / 自动验证（只对指纹检测有意义）。
// 状态放在调用方给的 draft 里：{ targets, presetId, config, folded }，切走再回来不丢；和检测页的草稿互不影响。
import { h, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { trackModel } from "../recovery.js";
import { state, emit, providerById, presetById, upsert } from "../store.js";
import { DEFAULT_CONFIG, normalizeConfig, configSummary, relTime, overridesFor, groupById, groupLabel, memberUsable, memberWhyNot, grayOffProviders } from "../format.js";
import { button, combobox, select, segmented, field, toast, promptDialog, empty, keyControl, KEY_EACH } from "./ui.js";
import { configForm } from "./config.js";
import { applyProviders } from "../actions.js";

const findProvider = (id) => state.providers.find((p) => p.id === id || (id && p.magpieId === id)) || null;
export const isGroupTarget = (target) => target?.kind === "group";

export function defaultTarget(providerId, model) {
  const provider = findProvider(providerId) || state.providers.find((p) => !p.off) || state.providers[0] || null;
  return { providerId: provider?.id || "", keyId: "", model: model ?? provider?.models?.[0]?.id ?? "" };
}

export function defaultGroupTarget(groupId, onlyRef) {
  const group = groupById(groupId) || state.groups.find((item) => !item.off) || state.groups[0] || null;
  const refs = (group?.members || []).filter((member) => memberUsable(member) && (onlyRef ? member.ref === onlyRef : !member.off)).map((member) => member.ref);
  return { kind: "group", groupId: group?.id || "", refs };
}

export function initTargetDraft(draft) {
  if (draft.targetsInited) return;
  draft.targetsInited = true;
  const preset = presetById(state.settings.defaultPresetId) || state.presets[0] || null;
  draft.presetId = preset?.id || "";
  draft.config = normalizeConfig(preset?.config);
  draft.targets = [defaultTarget(state.params.provider)];
  draft.folded = false;
}

// 发给服务端的目标列表（路由组带勾选的成员；“每个账号各测一次”展开成每个账号一个目标）。
export function targetsBody(draft) {
  const out = [];
  for (const target of draft.targets) {
    if (isGroupTarget(target)) {
      if (!target.groupId || !target.refs.length) continue;
      const includeOff = (groupById(target.groupId)?.members || []).some((member) => member.off && target.refs.includes(member.ref));
      out.push({ groupId: target.groupId, members: [...target.refs], ...(includeOff ? { includeOff: true } : {}) });
    } else if (target.providerId && target.model) {
      if (target.keyId === KEY_EACH) {
        for (const key of (providerById(target.providerId)?.keys || []).filter((item) => item.account)) out.push({ providerId: target.providerId, model: target.model, keyId: key.id });
      } else out.push({ providerId: target.providerId, model: target.model.trim(), ...(target.keyId ? { keyId: target.keyId } : {}) });
    }
  }
  return out;
}

export const targetsReady = (draft) => draft.targets.length > 0
  && draft.targets.every((target) => (isGroupTarget(target) ? target.groupId && target.refs.length > 0 : target.providerId && target.model?.trim()));

const diff = (config, base) => {
  const out = {};
  for (const key of Object.keys(config)) if (config[key] !== base[key]) out[key] = config[key];
  return out;
};

// 和检测页一样：有预设时只发相对预设改过的字段（让覆盖规则照常生效），没有预设时发完整配置。
export function configBody(draft) {
  const preset = presetById(draft.presetId);
  if (!preset) return { config: { ...draft.config } };
  return { presetId: preset.id, config: diff(draft.config, { ...DEFAULT_CONFIG, effort: "", ...preset.config }) };
}

/* ── 检测目标 ── */
export function targetPanel(draft, { onChange = () => {} } = {}) {
  const rows = h("div", { class: "stack" });
  const note = h("div", {});
  const syncInfo = h("span", { class: "small faint" });
  const syncBtn = button(t("detect.sync"), { icon: "refresh", sm: true, onClick: async () => {
    const result = await api.syncProviders();
    if (!applyProviders(result)) emit("providers");
    toast(t("detect.synced", { a: result?.added ?? 0, u: result?.updated ?? 0, r: result?.removed ?? 0 }), "ok");
  } });
  const addBtn = button(t("detect.addTarget"), { icon: "plus", sm: true, variant: "ghost", onClick: () => {
    const last = draft.targets[draft.targets.length - 1];
    draft.targets.push(defaultTarget(last?.providerId));
    render();
  } });
  const el = h("section", { class: "panel", "aria-label": t("detect.target") },
    h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("detect.target") }), h("span", { class: "grow" }), syncInfo, syncBtn),
    h("div", { class: "panel-body" }, rows, h("div", { class: "row wrap" }, addBtn), note));

  function render() {
    const stamps = state.providers.map((p) => p.syncedAt).filter(Boolean);
    syncInfo.textContent = stamps.length ? t("detect.lastSync", { when: relTime(Math.max(...stamps.map(Number).filter(Number.isFinite), 0) || stamps[0]) }) : "";
    if (!state.providers.length && !state.groups.length) {
      fill(rows, empty(t("detect.noProviders"), h("div", { class: "row" },
        h("a", { class: "btn", href: "#/settings/providers" }, h("span", { text: t("detect.addProvider") })))));
      addBtn.hidden = true;
      note.replaceChildren();
      onChange();
      return;
    }
    addBtn.hidden = false;
    draft.targets = draft.targets.map((target) => {
      if (isGroupTarget(target)) {
        const group = groupById(target.groupId);
        if (!group) return state.groups.length ? defaultGroupTarget() : defaultTarget();
        const usable = new Set(group.members.filter(memberUsable).map((member) => member.ref));
        target.refs = target.refs.filter((ref) => usable.has(ref));
        return target;
      }
      return providerById(target.providerId) ? target : state.providers.length ? defaultTarget() : defaultGroupTarget();
    });
    fill(rows, draft.targets.map((target, index) => block(target, index)));
    const hits = draft.targets.reduce((n, target) => n + (isGroupTarget(target) ? 0 : overridesFor(state.overrides, target.providerId, target.model).length), 0);
    fill(note, hits ? h("p", { class: "note" }, t("detect.overrideNote", { n: hits }), " ", h("a", { href: "#/settings/presets", text: t("detect.overrideLink") })) : null);
    onChange();
  }

  function block(target, index) {
    const group = isGroupTarget(target);
    const typeField = state.groups.length && state.providers.length ? field(t("detect.targetType"), segmented({
      value: group ? "group" : "provider",
      options: [{ value: "provider", label: t("detect.provider") }, { value: "group", label: t("group.term") }],
      onChange: (value) => {
        draft.targets[index] = value === "group" ? defaultGroupTarget() : defaultTarget();
        render();
      },
    })) : null;
    typeField?.classList.add("type");
    const removeBtn = draft.targets.length > 1
      ? button("", { icon: "x", sm: true, variant: "ghost", title: t("detect.removeTarget"), onClick: () => {
        draft.targets.splice(index, 1);
        render();
      } })
      : null;
    return group ? groupBlock(target, index, typeField, removeBtn) : providerBlock(target, typeField, removeBtn);
  }

  function providerBlock(target, typeField, removeBtn) {
    const provider = providerById(target.providerId);
    const gateway = provider?.kind === "gateway";
    const keyBox = keyControl({ provider, value: target.keyId, each: true, onChange: (id) => {
      target.keyId = id;
      onChange();
    } });
    const providerBox = combobox({
      value: target.providerId, placeholder: t("detect.pickProvider"), emptyText: t("detect.noMatch"),
      options: () => [...state.providers.map((p) => ({
        value: p.id, label: p.name || p.id, sub: t("detect.modelCount", { n: p.models?.length || 0 }),
        chips: [{ text: t(p.kind === "gateway" ? "kind.gateway" : "kind.key"), cls: p.kind === "gateway" ? "" : "accent" }, p.off && p.source === "manual" ? { text: t("common.off"), cls: "off" } : null].filter(Boolean),
      })), ...grayOffProviders().map((p) => ({
        value: p.id, label: p.name || p.id, sub: t("detect.modelCount", { n: p.models?.length || 0 }), disabled: true,
        chips: [{ text: t("provider.hidden"), cls: "off" }],
      }))],
      onChange: (id) => {
        const next = providerById(id);
        target.providerId = id;
        target.keyId = "";
        target.model = next?.models?.[0]?.id || "";
        render();
      },
    });
    const modelBox = combobox({
      value: target.model, free: true, mono: true, placeholder: t("detect.pickModel"), emptyText: t("detect.noModels"),
      options: () => (providerById(target.providerId)?.models || []).map((m) => ({ value: m.id, label: m.id, sub: m.name && m.name !== m.id ? m.name : "" })),
      onChange: (id) => {
        target.model = id;
        render();
      },
    });
    trackModel(target, modelBox);
    const modelField = field(t("detect.model"), modelBox, gateway ? t("detect.gatewayHint") : "");
    modelField.classList.add("wide");
    return h("div", { class: "target" }, h("div", { class: "target-row" },
      typeField, field(t("detect.provider"), providerBox), keyBox.el ? field(t(gateway ? "detect.account" : "detect.key"), keyBox.el) : null, modelField, removeBtn));
  }

  function groupBlock(target, index, typeField, removeBtn) {
    const group = groupById(target.groupId);
    const picker = select({
      aria: t("group.pick"), value: target.groupId,
      options: state.groups.map((item) => ({ value: item.id, label: item.off ? `${groupLabel(item)}（${t("group.off")}）` : groupLabel(item) })),
      onChange: (id) => {
        draft.targets[index] = defaultGroupTarget(id);
        render();
      },
    });
    const pickerField = field(t("group.term"), picker);
    pickerField.classList.add("wide");
    const members = h("div", { class: "member-list", role: "group", "aria-label": t("group.members") }, (group?.members || []).map((member) => {
      const usable = memberUsable(member);
      const box = h("input", { type: "checkbox", class: "check", checked: usable && target.refs.includes(member.ref), disabled: !usable });
      box.addEventListener("change", () => {
        target.refs = box.checked ? [...new Set([...target.refs, member.ref])] : target.refs.filter((ref) => ref !== member.ref);
        onChange();
      });
      return h("label", { class: `member-row${member.off ? " off" : ""}${usable ? "" : " disabled"}` }, box,
        h("span", { class: "name ellipsis", text: member.providerName || member.providerId || "?" }),
        h("span", { class: "mono ellipsis grow", text: member.model }),
        h("span", { class: "mono faint nowrap", text: member.keyHint || t("group.keyAuto") }),
        member.off ? h("span", { class: "chip off", text: t("group.memberOff") }) : null,
        usable ? null : h("span", { class: "chip off", text: memberWhyNot(member) }));
    }));
    return h("div", { class: "target" },
      h("div", { class: "target-row" }, typeField, pickerField, removeBtn),
      h("div", { class: "target-extra" }, members, h("p", { class: "note", text: t("group.explain") })));
  }

  // 目标里的模型 id（路由组取勾选成员的模型），给推理强度收窄档位用。
  const models = () => draft.targets.flatMap((target) => {
    if (!isGroupTarget(target)) return target.model ? [target.model] : [];
    return (groupById(target.groupId)?.members || []).filter((member) => target.refs.includes(member.ref)).map((member) => member.model).filter(Boolean);
  });

  render();
  return { el, render, models };
}

/* ── 检测配置 ── */
export function configPanel(draft, { models, onChange = () => {} } = {}) {
  const isDirty = () => {
    const preset = presetById(draft.presetId);
    return Boolean(preset) && Object.keys(diff(draft.config, normalizeConfig(preset.config))).length > 0;
  };
  const dirtyChip = h("span", { class: "chip", text: t("detect.modified"), hidden: true });
  const presetSlot = h("div", {});
  const form = configForm({
    value: draft.config,
    models,
    caps: true,
    onChange: (next) => {
      draft.config = next;
      dirtyChip.hidden = !isDirty();
      paintFold();
      onChange();
    },
  });
  function renderPresetPicker() {
    const options = state.presets.map((p) => ({ value: p.id, label: presetName(p.name) }));
    if (!presetById(draft.presetId)) options.unshift({ value: "", label: t("detect.customConfig") });
    fill(presetSlot, select({
      aria: t("detect.preset"), value: presetById(draft.presetId) ? draft.presetId : "", options,
      onChange: (id) => {
        const preset = presetById(id);
        if (!preset) return;
        draft.presetId = id;
        draft.config = normalizeConfig(preset.config);
        form.set(draft.config);
        dirtyChip.hidden = true;
        renderPresetPicker();
        paintFold();
        onChange();
      },
    }));
    dirtyChip.hidden = !isDirty();
  }
  const saveAsBtn = button(t("detect.saveAs"), { sm: true, variant: "ghost", onClick: async () => {
    const name = await promptDialog({ title: t("detect.saveAs"), label: t("preset.name"), placeholder: t("preset.name.placeholder") });
    if (!name) return;
    const created = await api.createPreset({ name, config: draft.config });
    const preset = created?.preset || created;
    if (preset?.id) {
      upsert(state.presets, preset);
      draft.presetId = preset.id;
      emit("presets");
      toast(t("preset.saved"), "ok");
    }
  } });
  const body = h("div", { class: "panel-body" }, form);
  const summary = h("div", { class: "cfg-summary" });
  const foldBtn = button(t("common.collapse"), { sm: true, variant: "ghost", icon: "down", cls: "fold", onClick: () => {
    draft.folded = !draft.folded;
    paintFold();
  } });
  function paintFold() {
    body.hidden = draft.folded;
    summary.hidden = !draft.folded;
    summary.textContent = configSummary(draft.config, { caps: true });
    foldBtn.setAttribute("aria-expanded", draft.folded ? "false" : "true");
    foldBtn.querySelector("span").textContent = draft.folded ? t("common.expand") : t("common.collapse");
  }
  const el = h("section", { class: "panel", "aria-label": t("detect.config") },
    h("div", { class: "panel-head wrap" }, h("h2", { class: "panel-title", text: t("detect.config") }),
      presetSlot, dirtyChip, h("span", { class: "grow" }), saveAsBtn,
      h("a", { class: "btn btn-ghost btn-sm", href: "#/settings/presets", text: t("detect.managePresets") }), foldBtn),
    summary, body);
  renderPresetPicker();
  paintFold();
  return {
    el,
    refresh: () => form.refresh(),
    // 预设列表变了（别处新建 / 删除）：选中的预设没了就显示“自定义”。
    presets: () => renderPresetPicker(),
    fold: (value) => {
      draft.folded = value;
      paintFold();
    },
  };
}
