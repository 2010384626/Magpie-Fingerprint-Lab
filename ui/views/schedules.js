// 定时检测：列表 + 新建 / 编辑对话框。
import { add, h, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { state, on, providerById, presetById } from "../store.js";
import { applyItem, removeItem, setList } from "../actions.js";
import { relTime, fmtTime, fmtInterval, VERDICTS, DEFAULT_CONFIG, clone, groupById, enabledMembers, providerRef, providerRefText, memberLabel, skipReason } from "../format.js";
import { button, select, segmented, toggle, toast, dialog, confirmDialog, field, empty, errorState, skeleton, verdictBadge, statusBadge, keyControl, goneTag } from "../components/ui.js";
import { adoptBatch } from "./detect.js";
import { bankName } from "./caps.js";

// 能力实测里可以定时跑的项（上下文容量和大海捞针太耗 token，只能手动）。
const CAP_TESTS = ["tool", "stream", "vision", "maxout", "qa", "draw"];
const CAP_MAX_TOKENS = [4096, 8192, 16384, 32768, 65536, 128000];
let capsBank = null;
const loadCapsBank = () => (capsBank ? Promise.resolve(capsBank) : api.caps().then((reply) => (capsBank = reply?.bank || { prompts: [], questions: [] })));

const INTERVALS = [30, 60, 180, 360, 720, 1440];
const pad = (n) => String(n).padStart(2, "0");

// 一次运行大约测多少个目标：“全部模型”按当前模型数算，路由组按当前启用的成员数算。
function targetCount(targets) {
  return (targets || []).reduce((n, target) => {
    if (target.groupId) return n + enabledMembers(groupById(target.groupId)).length;
    return n + (target.model === "*" ? Math.max(1, providerById(target.providerId)?.models?.length || 0) : 1);
  }, 0);
}

// 目标摘要。存下来的供应商 / 路由组已经不在列表里时，照样显示它的 id，旁边打一个灰标签，不让整行坏掉。
// 点名的模型已不在供应商的模型表里（模型表为空的供应商判断不了，不算）。
function isDelisted(target) {
  if (!target || target.groupId || target.model === "*") return false;
  const models = providerById(target.providerId)?.models || [];
  return models.length > 0 && !models.some((model) => model.id === target.model);
}

function targetsSummary(targets) {
  const list = targets || [];
  if (!list.length) return [t("sched.noTargets")];
  const out = [];
  list.slice(0, 3).forEach((target, index) => {
    if (index) out.push("，");
    if (target.groupId) {
      const group = groupById(target.groupId);
      out.push(group ? t("group.sched.summary", { name: group.name || group.id, n: enabledMembers(group).length }) : t("group.heading", { name: target.groupId }));
      if (!group) out.push(" ", goneTag());
      return;
    }
    const ref = providerRef(target.providerId);
    out.push(`${ref.name} · ${target.model === "*" ? t("sched.allModels") : target.model}`);
    if (ref.status !== "ok") out.push(" ", goneTag(ref.status));
    else if (isDelisted(target)) out.push(" ", h("span", { class: "chip off", title: t("sched.delistedHint"), text: t("board.delisted") }));
  });
  if (list.length > 3) out.push("，", t("sched.moreTargets", { n: list.length - 3 }));
  return out;
}

function openEditor(existing) {
  const draft = existing ? clone(existing) : {
    name: "", enabled: true, targets: [], presetId: presetById(state.settings.defaultPresetId)?.id || state.presets[0]?.id || "",
    everyMinutes: 360, jitterPct: 10, dailyMax: 8,
  };
  draft.kind = draft.kind === "caps" ? "caps" : "detect";
  draft.capTests = Array.isArray(draft.capTests) && draft.capTests.length ? [...draft.capTests] : ["tool", "stream", "vision", "qa"];
  draft.capOptions = { maxTokens: 8192, questions: [], prompts: [], ...(draft.capOptions || {}) };
  if (!draft.targets.length) {
    const first = state.providers.find((p) => !p.off) || state.providers[0];
    if (first) draft.targets.push({ providerId: first.id, model: "*" });
    else if (state.groups[0]) draft.targets.push({ groupId: state.groups[0].id });
  }
  let custom = !INTERVALS.includes(draft.everyMinutes);
  let limitHours = Array.isArray(draft.activeHours) && draft.activeHours.length === 2;
  let hours = limitHours ? [...draft.activeHours] : [9, 18];

  const name = h("input", { class: "input", type: "text", value: draft.name || "", maxLength: 60, placeholder: t("sched.name.placeholder") });
  const targetRows = h("div", { class: "stack" });
  const cost = h("p", { class: "note mono" });

  const paintCost = () => {
    if (draft.kind === "caps") {
      const n = targetCount(draft.targets);
      const perDay = Math.floor(1440 / Math.max(1, draft.everyMinutes));
      const runsPerDay = Math.max(1, draft.dailyMax > 0 ? Math.min(perDay, draft.dailyMax) : perDay);
      cost.textContent = t("sched.caps.cost", { targets: n, tests: draft.capTests.length, perDay: runsPerDay * n });
      return;
    }
    const rounds = presetById(draft.presetId)?.config?.rounds || DEFAULT_CONFIG.rounds;
    const n = targetCount(draft.targets);
    const perDay = Math.floor(1440 / Math.max(1, draft.everyMinutes));
    const runsPerDay = draft.dailyMax > 0 ? Math.min(perDay, draft.dailyMax) : perDay;
    cost.textContent = t("sched.cost", { targets: n, rounds, total: n * rounds * 3, perDay: Math.max(1, runsPerDay) * n * rounds * 3 })
      + (draft.targets.some((target) => target.groupId) ? ` ${t("group.sched.note")}` : "");
  };

  // 目标行：有路由组时最前面多一个“供应商 / 路由组”的选择。
  const paintTargets = () => {
    const typed = state.groups.length > 0 && draft.kind !== "caps";
    fill(targetRows, draft.targets.map((target, index) => {
      const isGroup = Boolean(target.groupId);
      const typeSelect = typed ? select({
        aria: t("sched.targetType"), value: isGroup ? "group" : "provider", cls: "input-sm",
        options: [{ value: "provider", label: t("col.provider"), disabled: !state.providers.length }, { value: "group", label: t("group.term") }],
        onChange: (value) => {
          const first = state.providers.find((p) => !p.off) || state.providers[0];
          draft.targets[index] = value === "group" ? { groupId: state.groups[0].id } : { providerId: first?.id || "", model: "*" };
          paintTargets();
        },
      }) : null;
      const removeBtn = button("", { icon: "x", sm: true, variant: "ghost", title: t("common.remove"), disabled: draft.targets.length < 2, onClick: () => {
        draft.targets.splice(index, 1);
        paintTargets();
      } });
      if (isGroup) {
        const known = groupById(target.groupId);
        const groupSelect = select({
          aria: t("group.term"), value: target.groupId, cls: "input-sm",
          options: [
            ...state.groups.map((group) => ({ value: group.id, label: t("group.sched.target", { name: group.name || group.id }) })),
            ...(known ? [] : [{ value: target.groupId, label: `${target.groupId}（${t("provider.gone")}）` }]),
          ],
          onChange: (id) => {
            draft.targets[index] = { groupId: id };
            paintTargets();
          },
        });
        return h("div", { class: "kvrow", style: `grid-template-columns:${typed ? "auto " : ""}minmax(0,1fr) 28px` }, typeSelect, groupSelect, removeBtn);
      }
      const provider = providerById(target.providerId);
      // 直连供应商有两把以上密钥时，多出一栏选密钥（不选 = 自动）。
      const keyBox = keyControl({ provider, value: target.keyId, cls: "input-sm", onChange: (id) => {
        if (id) target.keyId = id;
        else delete target.keyId;
      } });
      const withKey = keyBox.mode === "select";
      return h("div", { class: "kvrow", style: `grid-template-columns:${typed ? "auto " : ""}minmax(0,1fr) minmax(0,1.2fr)${withKey ? " minmax(0,1fr)" : ""} 28px` },
        typeSelect,
        select({
          aria: t("col.provider"), value: target.providerId, cls: "input-sm",
          // 存下来的供应商已经不在列表里：保留它这一项，别在打开编辑时悄悄换成别家。
          options: [...state.providers.map((p) => ({ value: p.id, label: p.name })),
            ...(target.providerId && !provider ? [{ value: target.providerId, label: providerRefText(target.providerId) }] : [])],
          onChange: (id) => {
            target.providerId = id;
            target.model = "*";
            delete target.keyId;
            paintTargets();
          },
        }),
        select({
          aria: t("col.model"), value: target.model, cls: "input-sm",
          options: [{ value: "*", label: t("sched.allModelsN", { n: provider?.models?.length || 0 }) },
            ...(provider?.models || []).map((m) => ({ value: m.id, label: m.id })),
            ...(target.model !== "*" && !(provider?.models || []).some((m) => m.id === target.model) ? [{ value: target.model, label: isDelisted(target) ? `${target.model}（${t("board.delisted")}）` : target.model }] : [])],
          onChange: (id) => {
            target.model = id;
            paintCost();
          },
        }),
        withKey ? keyBox.el : null,
        removeBtn);
    }));
    // 点名的模型已下线：下拉框太窄放不下标注，在目标下面单独提示一行。
    const delisted = draft.targets.filter(isDelisted);
    if (delisted.length) add(targetRows, h("p", { class: "note", style: "color:var(--verdict-weak)", text: t("sched.delistedNote", { list: delisted.map((target) => `${providerById(target.providerId)?.name || target.providerId} · ${target.model}`).join("，") }) }));
    paintCost();
  };

  const customInput = h("input", { class: "input input-num mono", type: "number", min: 5, max: 10080, step: 5, value: String(draft.everyMinutes), "aria-label": t("sched.customMinutes") });
  customInput.addEventListener("change", () => {
    const n = Math.round(Number(customInput.value));
    if (Number.isFinite(n) && n >= 5) draft.everyMinutes = n;
    else customInput.value = String(draft.everyMinutes);
    paintCost();
  });
  const customWrap = h("span", { class: "row gap-4", hidden: !custom }, customInput, h("span", { class: "small muted", text: t("unit.minute") }));
  const interval = segmented({
    value: custom ? "custom" : draft.everyMinutes,
    options: [...INTERVALS.map((n) => ({ value: n, label: fmtInterval(n) })), { value: "custom", label: t("sched.custom") }],
    onChange: (v) => {
      custom = v === "custom";
      customWrap.hidden = !custom;
      if (!custom) draft.everyMinutes = v;
      else customInput.focus();
      paintCost();
    },
  });

  const jitterOut = h("span", { class: "mono small", text: `${draft.jitterPct ?? 0}%` });
  const jitter = h("input", { type: "range", min: 0, max: 50, step: 5, value: String(draft.jitterPct ?? 0), style: "flex:1;accent-color:var(--accent);min-height:28px" });
  jitter.addEventListener("input", () => {
    draft.jitterPct = Number(jitter.value);
    jitterOut.textContent = `${draft.jitterPct}%`;
  });

  const hourSelect = (at) => select({
    aria: t(at === 0 ? "sched.hours.from" : "sched.hours.to"), value: hours[at], cls: "input-sm",
    options: Array.from({ length: at === 0 ? 24 : 25 }, (_, i) => ({ value: i, label: `${pad(i)}:00` })).slice(at === 0 ? 0 : 1),
    onChange: (v) => {
      hours[at] = Number(v);
    },
  });
  const hoursWrap = h("div", { class: "row", hidden: !limitHours }, hourSelect(0), h("span", { class: "muted", text: "–" }), hourSelect(1));
  for (const el of hoursWrap.querySelectorAll("select")) el.style.width = "96px";
  const hoursToggle = toggle({ label: t("sched.limitHours"), hint: t("sched.limitHours.hint"), checked: limitHours, onChange: (v) => {
    limitHours = v;
    hoursWrap.hidden = !v;
  } });

  const daily = h("input", { class: "input input-num mono", type: "number", min: 0, max: 500, step: 1, value: String(draft.dailyMax ?? 0) });
  daily.addEventListener("change", () => {
    const n = Math.round(Number(daily.value));
    draft.dailyMax = Number.isFinite(n) && n >= 0 ? n : 0;
    daily.value = String(draft.dailyMax);
    paintCost();
  });

  // 种类：指纹检测 / 能力实测。实测只接受供应商 + 模型，切过去时把路由组目标换掉。
  const capsBox = h("div", { class: "stack gap-12", hidden: draft.kind !== "caps" });
  const presetField = h("div", {});
  const paintCaps = () => {
    const testBoxes = h("div", { class: "check-list cap-tests" }, CAP_TESTS.map((id) => {
      const box = h("input", { type: "checkbox", class: "check", checked: draft.capTests.includes(id) });
      box.addEventListener("change", () => {
        draft.capTests = box.checked ? [...new Set([...draft.capTests, id])] : draft.capTests.filter((item) => item !== id);
        paintCaps();
        paintCost();
      });
      return h("label", { class: "check-row" }, box, h("span", { class: "stack gap-2" }, h("b", { text: t(`caps.test.${id}`) })));
    }));
    const extra = [];
    if (draft.capTests.includes("maxout")) {
      extra.push(field(t("caps.opt.maxTokens"), select({ value: String(draft.capOptions.maxTokens || 8192), options: CAP_MAX_TOKENS.map((n) => ({ value: String(n), label: n.toLocaleString() })),
        onChange: (value) => {
          draft.capOptions.maxTokens = Number(value);
        } })));
    }
    const picks = (key, list, label) => {
      const chosen = draft.capOptions[key].length ? draft.capOptions[key] : [list[0]?.id].filter(Boolean);
      draft.capOptions[key] = chosen;
      return field(label, h("div", { class: "check-list inline" }, list.map((item) => {
        const box = h("input", { type: "checkbox", class: "check", checked: chosen.includes(item.id) });
        box.addEventListener("change", () => {
          const next = box.checked ? [...new Set([...draft.capOptions[key], item.id])] : draft.capOptions[key].filter((id) => id !== item.id);
          draft.capOptions[key] = next.length ? next : draft.capOptions[key];
          if (!next.length) box.checked = true;
        });
        return h("label", { class: "check-row" }, box, h("span", { text: bankName(item) }));
      })));
    };
    if (capsBank && draft.capTests.includes("qa") && capsBank.questions.length) extra.push(picks("questions", capsBank.questions, t("caps.opt.questions")));
    if (capsBank && draft.capTests.includes("draw") && capsBank.prompts.length) extra.push(picks("prompts", capsBank.prompts, t("caps.opt.prompts")));
    fill(capsBox, field(t("caps.tests"), testBoxes, t("sched.caps.hint")), extra);
  };
  const kindSeg = segmented({
    value: draft.kind,
    options: [{ value: "detect", label: t("sched.kind.detect") }, { value: "caps", label: t("sched.kind.caps") }],
    onChange: (value) => {
      draft.kind = value;
      if (value === "caps") {
        const first = state.providers.find((p) => !p.off) || state.providers[0];
        draft.targets = draft.targets.filter((target) => !target.groupId);
        if (!draft.targets.length && first) draft.targets.push({ providerId: first.id, model: first.models?.[0]?.id || "*" });
      }
      capsBox.hidden = value !== "caps";
      paintTargets();
      paintCaps();
    },
  });
  kindSeg.setAttribute("aria-label", t("sched.kind"));
  loadCapsBank().then(() => paintCaps()).catch(() => {});

  const save = async () => {
    draft.name = name.value.trim();
    if (!draft.name) {
      name.setAttribute("aria-invalid", "true");
      name.focus();
      return;
    }
    if (!draft.targets.length) {
      toast(t("sched.needTarget"), "error");
      return;
    }
    if (draft.kind === "caps" && !draft.capTests.length) {
      toast(t("caps.needTest"), "error");
      return;
    }
    const body = {
      name: draft.name, enabled: draft.enabled !== false, targets: draft.targets.map((target) => (target.groupId
        ? { groupId: target.groupId, ...(target.includeOff ? { includeOff: true } : {}) }
        : { providerId: target.providerId, model: target.model, ...(target.keyId ? { keyId: target.keyId } : {}) })),
      presetId: draft.presetId, everyMinutes: draft.everyMinutes, jitterPct: draft.jitterPct ?? 0, dailyMax: draft.dailyMax ?? 0,
      activeHours: limitHours ? [hours[0], hours[1]] : null,
      kind: draft.kind,
      ...(draft.kind === "caps" ? { capTests: draft.capTests, capOptions: draft.capOptions } : {}),
    };
    const saved = existing ? await api.updateSchedule(existing.id, body) : await api.createSchedule(body);
    applyItem("schedules", saved, "schedule");
    toast(t("common.saved"), "ok");
    dlg.close();
  };

  const dlg = dialog({
    title: existing ? t("sched.edit") : t("sched.create"),
    body: [
      field(t("sched.name"), name),
      field(t("sched.kind"), kindSeg),
      h("div", { class: "field" }, h("span", { class: "field-label", text: t("sched.targets") }), targetRows,
        h("div", {}, button(t("detect.addTarget"), { icon: "plus", sm: true, variant: "ghost", disabled: !state.providers.length && !state.groups.length, onClick: () => {
          const first = state.providers.find((p) => !p.off) || state.providers[0];
          draft.targets.push(first ? { providerId: first.id, model: "*" } : { groupId: state.groups[0].id });
          paintTargets();
        } }))),
      capsBox,
      field(t("detect.preset"), select({
        value: draft.presetId, options: state.presets.map((p) => ({ value: p.id, label: presetName(p.name) })),
        onChange: (id) => {
          draft.presetId = id;
          paintCost();
        },
      })),
      field(t("sched.interval"), h("div", { class: "row wrap" }, interval, customWrap)),
      field(t("sched.jitter"), h("div", { class: "row" }, jitter, jitterOut), t("sched.jitter.hint")),
      hoursToggle, hoursWrap,
      field(t("sched.dailyMax"), daily, t("sched.dailyMax.hint")),
      h("hr", { class: "divider" }),
      cost,
      h("p", { class: "note", text: t("sched.onlyWhileOpen") }),
    ],
    footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: save })],
  });
  interval.setAttribute("aria-label", t("sched.interval"));
  paintTargets();
  name.focus();
}

export function mount(root) {
  const offs = [];
  let loading = !state.ready;
  let error = null;
  const toolbar = h("div", { class: "toolbar" },
    h("p", { class: "note grow", text: t("sched.onlyWhileOpen") }),
    button(t("sched.create"), { variant: "primary", icon: "plus", onClick: () => {
      if (!state.providers.length && !state.groups.length) {
        toast(t("detect.noProviders"), "error");
        return;
      }
      openEditor(null);
    } }));
  const body = h("div", {});
  add(root, toolbar, body);

  // lastStatus = 状态词，后面可能跟着 “; 跳过 N 个：…”。只拿第一个分号前面那段当状态。
  function statusEl(schedule) {
    const s = schedule.lastStatus;
    if (!s) return null;
    const raw = typeof s === "object" ? s.verdict || s.status || "" : String(s);
    const value = raw.split(";")[0].trim();
    if (VERDICTS.includes(value)) return verdictBadge(value);
    if (value === "ok") return verdictBadge("match", t("sched.status.ok"));
    if (value === "bad") return verdictBadge("mismatch", t("sched.status.bad"));
    if (value === "failed") return verdictBadge("failed", t("sched.status.failed"));
    if (value === "gone") return verdictBadge("unlisted", t("sched.status.gone"));
    if (value === "running") return statusBadge("running", t("sched.status.running"));
    if (value === "cancelled") return h("span", { class: "small muted", text: t("sched.status.cancelled") });
    return h("span", { class: "small", style: "color:var(--danger)", text: value });
  }

  // 上次运行跳过了谁：优先用结构化的 lastSkipped，没有就把 lastStatus 分号后面那段原样放出来。
  function skippedEl(schedule) {
    const gone = Number(schedule.lastGone) > 0 && String(schedule.lastStatus || "").split(";")[0].trim() !== "gone"
      ? h("span", { class: "small muted", text: `· ${t("sched.gone", { n: schedule.lastGone })}` }) : null;
    return [skippedList(schedule), gone].filter(Boolean);
  }
  function skippedList(schedule) {
    const list = Array.isArray(schedule.lastSkipped) ? schedule.lastSkipped : [];
    if (list.length) {
      const names = list.map((item) => {
        let who;
        if (item.groupId) {
          const group = groupById(item.groupId);
          const member = item.ref ? group?.members.find((entry) => entry.ref === item.ref) : null;
          who = [t("group.heading", { name: group?.name || item.groupId }), member ? memberLabel(member) : item.ref || ""].filter(Boolean).join(" · ");
        } else {
          who = [providerRef(item.providerId).name, item.model && item.model !== "*" ? item.model : ""].filter(Boolean).join(" · ");
        }
        return `${who}（${skipReason(item.reason)}）`;
      });
      return h("span", { class: "small muted", title: names.join("\n"), text: `· ${t("sched.skipped", { n: list.length })}${names.slice(0, 3).join("，")}${names.length > 3 ? " …" : ""}` });
    }
    const raw = typeof schedule.lastStatus === "string" ? schedule.lastStatus : "";
    const rest = raw.includes(";") ? raw.slice(raw.indexOf(";") + 1).trim() : "";
    return rest ? h("span", { class: "small muted", text: `· ${rest}` }) : null;
  }

  function render() {
    if (loading) {
      fill(body, skeleton(4, [24, 40, 16]));
      return;
    }
    if (error) {
      fill(body, errorState(t("sched.loadFailed"), error, load));
      return;
    }
    if (!state.schedules.length) {
      fill(body, empty(t("sched.empty"), button(t("sched.create"), { icon: "plus", onClick: () => openEditor(null) }), "schedules"));
      return;
    }
    fill(body, h("div", { class: "list" }, state.schedules.map((schedule) => {
      const preset = presetById(schedule.presetId);
      const bits = [t("sched.every", { v: fmtInterval(schedule.everyMinutes) })];
      if (schedule.jitterPct) bits.push(t("sched.jitterN", { n: schedule.jitterPct }));
      if (Array.isArray(schedule.activeHours) && schedule.activeHours.length === 2) bits.push(`${pad(schedule.activeHours[0])}:00–${pad(schedule.activeHours[1])}:00`);
      bits.push(schedule.dailyMax > 0 ? t("sched.dailyN", { n: schedule.dailyMax }) : t("sched.dailyUnlimited"));
      const enable = toggle({ label: schedule.name || t("sched.unnamed"), checked: schedule.enabled, onChange: async (value) => {
        try {
          const saved = await api.updateSchedule(schedule.id, { enabled: value });
          applyItem("schedules", saved, "schedule");
        } catch (err) {
          enable.set(!value);
          toast(String(err.message || err), "error");
        }
      } });
      return h("div", { class: "list-row", style: "align-items:flex-start" },
        h("div", { class: "main" },
          enable,
          h("span", {}, targetsSummary(schedule.targets)),
          h("span", {}, schedule.kind === "caps" ? [h("span", { class: "chip accent", text: t("sched.kind.caps") }), " "] : null,
            h("span", { class: "chip", text: preset ? presetName(preset.name) : t("sched.presetGone") }), " ", h("span", { class: "mono", text: bits.join(" · ") })),
          schedule.kind === "caps" ? h("span", { text: (schedule.capTests || []).map((id) => t(`caps.test.${id}`)).join("、") }) : null,
          h("span", { class: "row wrap" },
            h("span", { text: `${t("sched.last")} ${schedule.lastRunAt ? relTime(schedule.lastRunAt) : t("sched.never")}`, title: schedule.lastRunAt ? fmtTime(schedule.lastRunAt, { seconds: true }) : "" }),
            statusEl(schedule), skippedEl(schedule),
            h("span", { text: `· ${t("sched.next")} ${schedule.enabled ? (schedule.nextRunAt ? relTime(schedule.nextRunAt) : "—") : t("sched.paused")}`, title: schedule.nextRunAt ? fmtTime(schedule.nextRunAt, { seconds: true }) : "" }))),
        h("div", { class: "acts" },
          button(t("sched.runNow"), { sm: true, icon: "play", onClick: async () => {
            const result = await api.runSchedule(schedule.id);
            if (schedule.kind === "caps") {
              toast(t("sched.caps.started", { n: result?.caps?.length || 0 }), "ok");
              return;
            }
            const runs = result?.runs || [];
            if (runs.length) adoptBatch(runs, result.batchId);
            toast(t("sched.started", { n: runs.length || targetCount(schedule.targets) }), "ok");
          } }),
          button("", { sm: true, icon: "edit", variant: "ghost", title: t("common.edit"), onClick: () => openEditor(schedule) }),
          button("", { sm: true, icon: "trash", variant: "ghost", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("sched.delete.title"), message: t("sched.delete.message", { name: schedule.name }), confirm: t("common.delete"), danger: true });
            if (!ok) return;
            await api.deleteSchedule(schedule.id);
            removeItem("schedules", schedule.id);
          } })));
    })));
  }

  async function load() {
    error = null;
    try {
      const data = await api.listSchedules();
      setList("schedules", data);
    } catch (err) {
      if (!state.schedules.length) error = err;
    }
    loading = false;
    render();
  }

  offs.push(on("schedules", render));
  offs.push(on("providers", render));
  offs.push(on("presets", render));
  render();
  load();
  return () => {
    for (const off of offs) off();
  };
}
