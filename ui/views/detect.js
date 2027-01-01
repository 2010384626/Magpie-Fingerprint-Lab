// 检测：目标 + 配置 + 三张样本卡 + 结果。草稿状态留在模块里，切走再回来不丢。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName } from "../i18n.js";
import { api } from "../api.js";
import { restored, snapshotTargets, trackModel } from "../recovery.js";
import { state, on, emit, setRun, isActive, providerById, presetById, upsert } from "../store.js";
import { DEFAULT_CONFIG, normalizeConfig, configSummary, relTime, validSamples, overridesFor, fmtPct, sampleStatus, isLiveStatus, runKeyLabel,
  groupById, groupLabel, routingLabel, memberUsable, memberWhyNot, memberLabel, skipReason, protocolIssueOf, grayOffProviders } from "../format.js";
import { button, combobox, select, segmented, field, tabs, toggle, toast, toastError, promptDialog, empty, statusBadge, verdictBadge, keyControl, KEY_EACH } from "../components/ui.js";
import { configForm } from "../components/config.js";
import { applyProviders, requestPrompts } from "../actions.js";
import { sampleCard } from "../components/sample.js";
import { resultPanel, glideTo } from "../components/result.js";

const draft = {
  inited: false,
  targets: [],
  presetId: "",
  config: { ...DEFAULT_CONFIG },
  challenges: [],
  promptEdits: new Map(),
  loadingPrompts: false,
  dispatching: false,
  pendingSlots: new Set(),
  batch: null, // { batchId, runIds, revealSelected, revealed: Set<runId> 已经滚到过结果的检测 }
  // 从看板发起的体检：[{ batchId, name, n, runIds }]，按发起先后。体检还在跑时再发起一个，接在同一张目标表的后面；
  // 每个体检在目标表上方各有一条提示。此时“开始检测”重测这些体检目标，全部退出后才回到上面的检测目标。
  checkups: [],
  sharePrompts: true, // 多个目标时是否共用同一组提示词
  dismissed: new Set(), // 退出体检时丢下的批次：它们停下来之前还算“在跑”，不要再接回来
  scrollToActions: false, // 从看板 / 定时交过来时：进入检测页后滚到操作栏
  skipped: [], // 上一次开始时被跳过的路由组成员：[{ groupId, ref, reason }]
  selected: null,
  round: null, // null = 跟随最新一轮
  folded: false, // 配置面板是否收起
};

const findProvider = (id) => state.providers.find((p) => p.id === id || (id && p.magpieId === id)) || null;

function defaultTarget(providerId, model) {
  const provider = findProvider(providerId) || state.providers.find((p) => !p.off) || state.providers[0] || null;
  return { providerId: provider?.id || "", keyId: "", model: model ?? provider?.models?.[0]?.id ?? "" };
}

// 路由组目标：{ kind: "group", groupId, refs: [勾选的成员 ref] }。默认勾上能测、且组内没关的成员。
const isGroupTarget = (target) => target?.kind === "group";
function defaultGroupTarget(groupId, onlyRef) {
  const group = groupById(groupId) || state.groups.find((item) => !item.off) || state.groups[0] || null;
  const refs = (group?.members || []).filter((member) => memberUsable(member) && (onlyRef ? member.ref === onlyRef : !member.off)).map((member) => member.ref);
  return { kind: "group", groupId: group?.id || "", refs };
}

export function snapshot() {
  if (!draft.inited) return restored.detect;
  return { ...snapshotTargets(draft), sharePrompts: draft.sharePrompts };
}

function initDraft() {
  if (draft.inited) return;
  draft.inited = true;
  const preset = presetById(state.settings.defaultPresetId) || state.presets[0] || null;
  draft.presetId = preset?.id || "";
  draft.config = normalizeConfig(preset?.config);
  draft.targets = [defaultTarget(state.params.provider)];
  Object.assign(draft, restored.detect);
  adoptActive();
}

// 页面刷新或重连后，把还在跑的检测接回来。
function adoptActive() {
  if (draft.batch) return;
  const active = [...state.runs.values()].filter((run) => isActive(run) && !draft.dismissed.has(run.batchId || run.id));
  if (!active.length) return;
  const batchOf = (run) => run.batchId || run.id;
  const newest = active.reduce((a, b) => ((b.createdAt || 0) > (a.createdAt || 0) ? b : a));
  const members = (id) => active.filter((run) => batchOf(run) === id);
  const first = members(batchOf(newest));
  const checkup = checkupOf(first, batchOf(newest));
  if (!checkup) {
    draft.batch = { batchId: batchOf(newest), runIds: first.map((run) => run.id), revealed: new Set() };
    draft.checkups = [];
  } else {
    // 体检：把还在跑的各个体检都接回来，按发起先后排。
    const ids = [...new Set(active.map(batchOf))];
    const checkups = ids.map((id) => checkupOf(members(id), id)).filter(Boolean)
      .sort((a, b) => a.createdAt - b.createdAt);
    draft.checkups = checkups;
    draft.batch = { batchId: checkups[0].batchId, runIds: checkups.flatMap((item) => item.runIds), revealed: new Set() };
  }
  draft.selected = draft.batch.runIds[0];
  draft.round = null;
}

// 一批检测是不是体检：是的话记下名字、数量和这批的检测，给体检提示条用。
function checkupOf(runs, batchId) {
  if (!runs.length || !runs.every((run) => run.origin === "checkup")) return null;
  const first = runs[0];
  const name = first.group?.name || groupById(first.group?.id)?.name || first.target?.providerName || providerById(first.target?.providerId)?.name || "";
  return { batchId: batchId || first.batchId || first.id, name, n: runs.length, runIds: runs.map((run) => run.id),
    createdAt: Math.min(...runs.map((run) => Number(run.createdAt) || 0)) };
}

/** 其他视图（看板体检、定时“立即运行”）把一批检测交给检测页显示。 */
// append：接在当前体检后面（不填就看情况：新来的是体检、当前也在体检且还有没跑完的，就接上）。
export function adoptBatch(runs, batchId, { openDetect = false, append } = {}) {
  const list = (runs || []).filter((run) => run && run.id);
  if (!list.length) return;
  // POST 的响应是这条检测最早的快照。很快就结束的检测（比如上游直接回 429），
  // 事件流里的“已结束”可能比这个响应先到：已经有了就不要用旧快照盖回去。
  for (const run of list) if (!state.runs.has(run.id)) setRun(run);
  const id = batchId || list[0].batchId || list[0].id;
  const checkup = checkupOf(list, id);
  const stillRunning = () => draft.checkups.some((item) => item.runIds.some((runId) => isActive(state.runs.get(runId))));
  const join = Boolean(checkup) && Boolean(draft.batch) && draft.checkups.length > 0 && (append ?? stillRunning());
  if (join) {
    // 接在后面：老的在上、新的在下；正在看的那个目标不变。
    draft.checkups = [...draft.checkups.filter((item) => item.batchId !== id), checkup];
    draft.batch.runIds = [...draft.batch.runIds.filter((runId) => !checkup.runIds.includes(runId)), ...checkup.runIds];
  } else {
    draft.batch = { batchId: id, runIds: list.map((run) => run.id), revealSelected: true, revealed: new Set() };
    draft.checkups = checkup ? [checkup] : [];
    draft.promptEdits = new Map();
    draft.selected = list[0].id;
    draft.round = null;
  }
  if (openDetect) {
    // 不管检测配置收起还是展开，进来后都把“开始检测 / 换一组提示词 / 停止”这一栏滚到顶上，直接看到检测在进行。
    draft.scrollToActions = true;
    location.hash = "#/detect";
  }
}

/** 从看板 / 记录跳过来时预填目标。 */
export function prefillTarget(providerId, model, keyId) {
  initDraft();
  draft.targets = [defaultTarget(providerId, model || undefined)];
  if (keyId) draft.targets[0].keyId = keyId;
  draft.selected = null;
  draft.batch = null;
  draft.checkups = [];
}

/** 预填一个路由组（可只勾其中一个成员）。 */
export function prefillGroup(groupId, memberRef) {
  initDraft();
  if (!groupById(groupId)) return;
  draft.targets = [defaultGroupTarget(groupId, memberRef || undefined)];
  draft.selected = null;
  draft.batch = null;
  draft.checkups = [];
}

function diff(config, base) {
  const out = {};
  for (const key of Object.keys(config)) if (config[key] !== base[key]) out[key] = config[key];
  return out;
}

function configPatch() {
  // 只发相对预设改过的字段：显式 config 的优先级高于覆盖规则，全量发会让规则失效。
  // 和预设里存的原值比：旧预设的 effort 是空串或五档之外的值时，这里会带上 medium。
  const preset = presetById(draft.presetId);
  if (!preset) return { ...draft.config };
  return diff(draft.config, { ...DEFAULT_CONFIG, effort: "", ...preset.config });
}

// “已修改”看的是用户有没有动过：和归一化后的预设比。
const isDirty = () => {
  const preset = presetById(draft.presetId);
  return Boolean(preset) && Object.keys(diff(draft.config, normalizeConfig(preset.config))).length > 0;
};

function currentRound(run) {
  const rounds = run?.rounds || [];
  let at = 0;
  rounds.forEach((round, index) => {
    if ((round.samples || []).some(Boolean)) at = index;
  });
  return at;
}

export function mount(root, route) {
  initDraft();
  const wantProvider = route.query.get("provider");
  const wantGroup = route.query.get("group");
  if (wantGroup) {
    prefillGroup(wantGroup, route.query.get("member") || undefined);
    history.replaceState(null, "", "#/detect");
  } else if (wantProvider) {
    prefillTarget(wantProvider, route.query.get("model") || undefined, route.query.get("key") || undefined);
    history.replaceState(null, "", "#/detect");
  }
  adoptActive();

  const offs = [];
  const run = () => (draft.selected ? state.runs.get(draft.selected) || null : null);
  const batchRuns = () => (draft.batch ? draft.batch.runIds.map((id) => state.runs.get(id)).filter(Boolean) : []);
  const running = () => batchRuns().some(isActive);
  const roundOf = (current) => draft.round ?? currentRound(current);
  const promptKey = (current, round) => `${current.id}:${round}`;
  const slotKey = (current, round, index) => `${current?.id || "draft"}:${round}:${index}`;
  const processing = (current, round, index) => Boolean(isActive(current) && (!current.rounds?.[round]
    || isLiveStatus(sampleStatus(current.rounds[round].samples?.[index]))));
  const slots = [0, 1, 2];
  function canEdit(index = null, current = run(), round = roundOf(current)) {
    return !draft.dispatching && !draft.loadingPrompts && !state.engineError && (index === null ? slots : [index]).every((slot) =>
      !processing(current, round, slot) && !draft.pendingSlots.has(slotKey(current, round, slot)));
  }
  function shownPrompts(current, round) {
    const originals = current?.rounds?.[round]?.challenges || draft.challenges;
    const edits = current && draft.promptEdits.get(promptKey(current, round));
    return [0, 1, 2].map((index) => edits?.[index] ?? originals[index] ?? null);
  }

  /* ── 目标 ── */
  const targetRows = h("div", { class: "stack" });
  const targetNote = h("div", {});
  const syncInfo = h("span", { class: "small faint" });
  const syncBtn = button(t("detect.sync"), { icon: "refresh", sm: true, onClick: async () => {
    const result = await api.syncProviders();
    if (!applyProviders(result)) emit("providers");
    toast(t("detect.synced", { a: result?.added ?? 0, u: result?.updated ?? 0, r: result?.removed ?? 0 }), "ok");
  } });
  const addBtn = button(t("detect.addTarget"), { icon: "plus", sm: true, variant: "ghost", onClick: () => {
    const last = draft.targets[draft.targets.length - 1];
    draft.targets.push(defaultTarget(last?.providerId));
    renderTargets();
  } });
  // 多个目标时才出现：所有目标共用一组提示词（默认开）。
  const shareToggle = toggle({ label: t("detect.sharePrompts"), hint: t("detect.sharePrompts.hint"), checked: draft.sharePrompts, onChange: (value) => {
    draft.sharePrompts = value;
  } });
  shareToggle.classList.add("share-toggle");
  const targetCount = () => draft.targets.reduce((n, target) => n + (isGroupTarget(target) ? target.refs.length : target.keyId === KEY_EACH ? (providerById(target.providerId)?.keys || []).filter((key) => key.account).length : 1), 0);
  const paintShare = () => {
    shareToggle.hidden = targetCount() < 2;
  };
  const targetPanel = h("section", { class: "panel", "aria-label": t("detect.target") },
    h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("detect.target") }), h("span", { class: "grow" }), syncInfo, syncBtn),
    h("div", { class: "panel-body" }, targetRows, h("div", { class: "row wrap" }, addBtn), shareToggle, targetNote));

  let groupEstimates = []; // 各路由组目标的“请求数估算”重画函数
  // 检测目标里的模型 id（路由组取勾选成员的模型），给推理强度收窄档位用。
  const targetModels = () => draft.targets.flatMap((target) => {
    if (!isGroupTarget(target)) return target.model ? [target.model] : [];
    return (groupById(target.groupId)?.members || []).filter((member) => target.refs.includes(member.ref)).map((member) => member.model).filter(Boolean);
  });
  let formReady = false;
  const refreshEffort = () => {
    if (formReady) form.refresh();
  };

  function renderTargets() {
    const stamps = state.providers.map((p) => p.syncedAt).filter(Boolean);
    syncInfo.textContent = stamps.length ? t("detect.lastSync", { when: relTime(Math.max(...stamps.map(Number).filter(Number.isFinite), 0) || stamps[0]) }) : "";
    groupEstimates = [];
    if (!state.providers.length && !state.groups.length) {
      fill(targetRows, empty(t("detect.noProviders"), h("div", { class: "row" },
        h("a", { class: "btn", href: "#/settings/providers" }, h("span", { text: t("detect.addProvider") })))));
      addBtn.hidden = true;
      targetNote.replaceChildren();
      paintActions();
      return;
    }
    addBtn.hidden = false;
    // 供应商 / 路由组被删掉后，草稿里指向它的目标换成默认的；路由组里已经不存在的成员从勾选里去掉。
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
    fill(targetRows, draft.targets.map((target, index) => targetBlock(target, index)));
    refreshEffort();
    const hits = draft.targets.reduce((n, target) => n + (isGroupTarget(target) ? 0 : overridesFor(state.overrides, target.providerId, target.model).length), 0);
    fill(targetNote, hits ? h("p", { class: "note" }, t("detect.overrideNote", { n: hits }), " ", h("a", { href: "#/settings/presets", text: t("detect.overrideLink") })) : null);
    paintShare();
    paintActions();
  }

  // 每个目标一块：开头是 供应商 / 路由组 的小开关（有路由组时才出现）。
  function targetBlock(target, index) {
    const group = isGroupTarget(target);
    const typeField = state.groups.length && state.providers.length ? field(t("detect.targetType"), segmented({
      value: group ? "group" : "provider",
      options: [{ value: "provider", label: t("detect.provider") }, { value: "group", label: t("group.term") }],
      onChange: (value) => {
        draft.targets[index] = value === "group" ? defaultGroupTarget() : defaultTarget();
        renderTargets();
      },
    })) : null;
    typeField?.classList.add("type");
    const removeBtn = draft.targets.length > 1
      ? button("", { icon: "x", sm: true, variant: "ghost", title: t("detect.removeTarget"), onClick: () => {
        draft.targets.splice(index, 1);
        renderTargets();
      } })
      : null;
    return group ? groupBlock(target, index, typeField, removeBtn) : providerBlock(target, typeField, removeBtn);
  }

  function providerBlock(target, typeField, removeBtn) {
    const provider = providerById(target.providerId);
    const gateway = provider?.kind === "gateway";
    const keyBox = keyControl({ provider, value: target.keyId, each: true, onChange: (id) => {
      target.keyId = id;
      paintShare();
    } });
    const providerBox = combobox({
      value: target.providerId, placeholder: t("detect.pickProvider"), emptyText: t("detect.noMatch"),
      options: () => [...state.providers.map((p) => ({
        value: p.id, label: p.name || p.id, sub: t("detect.modelCount", { n: p.models?.length || 0 }),
        // “已停用”只可能是手动添加的供应商自己的开关：magpie 里停用的供应商服务端已经不列出来了。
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
        renderTargets();
      },
    });
    const modelBox = combobox({
      value: target.model, free: true, mono: true, placeholder: t("detect.pickModel"), emptyText: t("detect.noModels"),
      options: () => (providerById(target.providerId)?.models || []).map((m) => ({ value: m.id, label: m.id, sub: m.name && m.name !== m.id ? m.name : "" })),
      onChange: (id) => {
        target.model = id;
        renderTargets();
      },
    });
    trackModel(target, modelBox);
    // 供应商 · 密钥 · 模型。密钥一栏：多把可选、一把只读、网关没有这一栏。
    const modelField = field(t("detect.model"), modelBox, gateway ? t("detect.gatewayHint") : "");
    modelField.classList.add("wide");
    return h("div", { class: "target" }, h("div", { class: "target-row" },
      typeField, field(t("detect.provider"), providerBox), keyBox.el ? field(t(gateway ? "detect.account" : "detect.key"), keyBox.el) : null, modelField, removeBtn));
  }

  // 路由组：选组，然后是成员清单（勾哪些测哪些）。每个成员用它在组里指定的密钥直连，各出一个结论。
  function groupBlock(target, index, typeField, removeBtn) {
    const group = groupById(target.groupId);
    const picker = select({
      aria: t("group.pick"), value: target.groupId,
      options: state.groups.map((item) => ({ value: item.id, label: item.off ? `${groupLabel(item)}（${t("group.off")}）` : groupLabel(item) })),
      onChange: (id) => {
        draft.targets[index] = defaultGroupTarget(id);
        renderTargets();
      },
    });
    const pickerField = field(t("group.term"), picker);
    pickerField.classList.add("wide");
    const estimate = h("p", { class: "note mono" });
    const paintEstimate = () => {
      const rounds = draft.config.rounds || 1;
      estimate.textContent = target.refs.length ? t("group.estimate", { n: target.refs.length, rounds, total: target.refs.length * rounds * 3 }) : t("group.needMember");
    };
    groupEstimates.push(paintEstimate);
    const members = h("div", { class: "member-list", role: "group", "aria-label": t("group.members") }, (group?.members || []).map((member) => {
      const usable = memberUsable(member);
      const box = h("input", { type: "checkbox", class: "check", checked: usable && target.refs.includes(member.ref), disabled: !usable });
      box.addEventListener("change", () => {
        target.refs = box.checked ? [...new Set([...target.refs, member.ref])] : target.refs.filter((ref) => ref !== member.ref);
        paintEstimate();
        paintShare();
        paintActions();
        refreshEffort();
      });
      return h("label", { class: `member-row${member.off ? " off" : ""}${usable ? "" : " disabled"}` }, box,
        h("span", { class: "name ellipsis", text: member.providerName || member.providerId || "?" }),
        h("span", { class: "mono ellipsis grow", text: member.model }),
        h("span", { class: "mono faint nowrap", text: member.keyHint || t("group.keyAuto") }),
        member.off ? h("span", { class: "chip off", text: t("group.memberOff") }) : null,
        usable ? null : h("span", { class: "chip off", text: memberWhyNot(member) }));
    }));
    paintEstimate();
    return h("div", { class: "target" },
      h("div", { class: "target-row" }, typeField, pickerField, removeBtn),
      h("div", { class: "target-extra" }, members, h("p", { class: "note", text: t("group.explain") }), estimate));
  }

  /* ── 配置 ── */
  const dirtyChip = h("span", { class: "chip", text: t("detect.modified"), hidden: true });
  const presetSlot = h("div", { class: "grow" });
  const form = configForm({
    value: draft.config,
    models: targetModels,
    onChange: (next) => {
      draft.config = next;
      dirtyChip.hidden = !isDirty();
      paintFold();
      // 轮数变了，路由组的请求数估算跟着变。
      for (const repaint of groupEstimates) repaint();
    },
  });
  formReady = true;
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
  const configBody = h("div", { class: "panel-body" }, form);
  const configSummaryEl = h("div", { class: "cfg-summary" });
  const foldBtn = button(t("common.collapse"), { sm: true, variant: "ghost", icon: "down", cls: "fold", onClick: () => {
    draft.folded = !draft.folded;
    paintFold();
  } });
  function paintFold() {
    configBody.hidden = draft.folded;
    configSummaryEl.hidden = !draft.folded;
    configSummaryEl.textContent = configSummary(draft.config);
    foldBtn.setAttribute("aria-expanded", draft.folded ? "false" : "true");
    foldBtn.querySelector("span").textContent = draft.folded ? t("common.expand") : t("common.collapse");
  }
  presetSlot.className = "";
  const configPanel = h("section", { class: "panel", "aria-label": t("detect.config") },
    h("div", { class: "panel-head wrap" }, h("h2", { class: "panel-title", text: t("detect.config") }),
      presetSlot, dirtyChip, h("span", { class: "grow" }), saveAsBtn,
      h("a", { class: "btn btn-ghost btn-sm", href: "#/settings/presets", text: t("detect.managePresets") }), foldBtn),
    configSummaryEl, configBody);

  /* ── 操作栏 ── */
  const progress = h("span", { class: "progress", role: "status" });
  const startBtn = button(t("detect.start"), { variant: "primary", icon: "play", onClick: () => start() });
  const shuffleBtn = button(t("detect.shuffle"), { icon: "refresh", onClick: () => replacePrompts() });
  // 停止 / 继续是同一个按钮：有检测在跑时是“停止”；停下后变成“继续”，续用完整的样本，其余按原提示词重新请求。
  const stoppedRuns = () => (running() ? [] : batchRuns().filter((item) => item.status === "cancelled"));
  let stopMode = "";
  const stopBtn = button(t("detect.stop"), { icon: "stop", onClick: async () => {
    const resume = stopMode === "resume";
    const list = resume ? stoppedRuns() : batchRuns().filter(isActive);
    if (resume && draft.batch) draft.batch.revealSelected = !draft.batch.revealed?.has(draft.selected);
    const results = await Promise.allSettled(list.map((item) => (resume ? api.resumeRun(item.id) : api.cancelRun(item.id))));
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled" && result.value?.id && state.runs.get(result.value.id) === list[index]) setRun(result.value);
      else if (result.status === "rejected") toastError(result.reason);
    }
    paintActions();
  } });
  function paintStop() {
    const mode = !running() && stoppedRuns().length ? "resume" : "stop";
    stopBtn.disabled = mode === "stop" && !running();
    if (mode === stopMode) return;
    stopMode = mode;
    stopBtn.replaceChildren(icon(mode === "resume" ? "play" : "stop", 16), h("span", { text: t(mode === "resume" ? "detect.resume" : "detect.stop") }));
  }
  const actionbar = h("div", { class: "actionbar" }, startBtn, shuffleBtn, stopBtn, progress);

  /* ── 体检提示条 ── */
  // 每个体检一条，按发起先后从上往下排。
  // 退出体检：这个体检还在跑的先停掉（已完成的留在记录里），把它的目标从表里拿掉；全部退出后清掉目标表，再换一组新提示词。
  async function exitCheckup(batchId) {
    const checkup = draft.checkups.find((item) => item.batchId === batchId);
    if (!checkup) return;
    const active = checkup.runIds.map((id) => state.runs.get(id)).filter((item) => item && isActive(item));
    const results = await Promise.allSettled(active.map((item) => api.cancelRun(item.id)));
    for (const result of results) if (result.status === "rejected") toastError(result.reason);
    draft.dismissed.add(batchId);
    draft.checkups = draft.checkups.filter((item) => item.batchId !== batchId);
    if (draft.checkups.length && draft.batch) {
      draft.batch.runIds = draft.batch.runIds.filter((id) => !checkup.runIds.includes(id));
      if (!draft.batch.runIds.includes(draft.selected)) {
        draft.selected = draft.batch.runIds[0] || null;
        draft.round = null;
      }
      paintAll();
      return;
    }
    draft.batch = null;
    draft.selected = null;
    draft.round = null;
    draft.promptEdits = new Map();
    paintCheckup();
    paintAll();
    if (!state.engineError) replacePrompts();
  }
  const checkupStrips = h("div", { class: "checkup-strips", hidden: true });
  const stripEls = new Map(); // batchId → { el, text }
  function paintCheckup() {
    const list = draft.checkups;
    checkupStrips.hidden = !list.length;
    for (const id of [...stripEls.keys()]) if (!list.some((item) => item.batchId === id)) stripEls.delete(id);
    const els = list.map((item) => {
      let strip = stripEls.get(item.batchId);
      if (!strip) {
        const text = h("span", { class: "grow" });
        const el = h("div", { class: "banner-line checkup-strip", role: "status" }, icon("board", 14), text,
          button(t("checkup.exit"), { sm: true, variant: "ghost", cls: "text-btn", onClick: () => exitCheckup(item.batchId) }));
        strip = { el, text, key: "" };
        stripEls.set(item.batchId, strip);
      }
      const key = `${item.n}~${item.name}`;
      if (strip.key !== key) {
        strip.key = key;
        strip.text.replaceChildren(h("span", { text: t("checkup.active", { n: item.n }) }),
          item.name ? h("span", { class: "faint", text: ` · ${item.name}` }) : null);
      }
      return strip.el;
    });
    const current = [...checkupStrips.children];
    if (current.length !== els.length || current.some((el, index) => el !== els[index])) checkupStrips.replaceChildren(...els);
  }
  const engineBanner = state.engineError
    ? h("div", { class: "banner-line error", role: "alert" }, icon("warn", 14), h("span", { class: "grow" }, t("detect.engineDown"), " ", h("span", { class: "mono small", text: state.engineError })))
    : null;

  function paintActions() {
    const busy = running();
    const ready = draft.targets.length > 0 && draft.targets.every((target) => (isGroupTarget(target) ? target.groupId && target.refs.length > 0 : target.providerId && target.model));
    startBtn.disabled = !ready || !canEdit() || batchRuns().some((item) => isActive(item) && item.id !== draft.selected);
    shuffleBtn.disabled = !canEdit();
    paintStop();
    paintCheckup();
    for (const card of cards) card.refreshActions();
    const list = batchRuns();
    const current = run();
    if (!current) {
      progress.textContent = "";
    } else if (list.length > 1) {
      const done = list.filter((item) => !isActive(item) && item.status !== "cancelled").length;
      const text = t("detect.progress.batch", { done, n: list.length });
      progress.textContent = stoppedRuns().length ? `${t("run.status.cancelled")} · ${text}` : text;
    } else if (isActive(current)) {
      const { valid, total } = validSamples(current);
      const rounds = current.config?.rounds || current.rounds?.length || 1;
      progress.textContent = t("detect.progress.run", { r: currentRound(current) + 1, n: rounds, valid, total: Math.max(total, rounds * 3) });
    } else {
      progress.textContent = t(`run.status.${current.status}`);
    }
  }

  // 体检中（还没退出）点“开始检测”：对这些体检的目标各自从头重测，用各自的预设；仍按原来的先后排。
  async function restartCheckup() {
    const plans = draft.checkups.map((checkup) => {
      const list = checkup.runIds.map((id) => state.runs.get(id)).filter(Boolean);
      return {
        name: checkup.name,
        targets: list.map((item) => ({ providerId: item.target.providerId, model: item.target.model, ...(item.target.keyId ? { keyId: item.target.keyId } : {}) })),
        presetId: list.find((item) => item.presetId)?.presetId,
      };
    }).filter((plan) => plan.targets.length);
    draft.dispatching = true;
    paintActions();
    try {
      let started = 0;
      for (const plan of plans) {
        const result = await api.startRuns({ targets: plan.targets, origin: "checkup", ...(plan.presetId ? { presetId: plan.presetId } : {}) });
        const runs = result?.runs || [];
        if (!runs.length) continue;
        adoptBatch(runs, result.batchId, { append: started > 0 });
        const added = draft.checkups[draft.checkups.length - 1];
        if (added && plan.name) added.name = plan.name;
        started++;
      }
      if (!started) throw new Error(t("detect.startFailed"));
    } finally {
      draft.dispatching = false;
      emit("prompts");
    }
    paintAll();
  }

  async function start(sampleIndex = null) {
    if (!canEdit(sampleIndex)) return;
    if (draft.checkups.length && sampleIndex === null && batchRuns().length) return restartCheckup();
    const targets = [];
    for (const target of draft.targets) {
      if (isGroupTarget(target)) {
        if (!target.groupId || !target.refs.length) continue;
        // 路由组：把勾选的成员明说出来；勾了组内已关闭的成员就带上 includeOff。
        const includeOff = (groupById(target.groupId)?.members || []).some((member) => member.off && target.refs.includes(member.ref));
        targets.push({ groupId: target.groupId, members: [...target.refs], ...(includeOff ? { includeOff: true } : {}) });
      } else if (target.providerId && target.model) {
        // “每个账号各测一次”：展开成每个账号一个目标。
        if (target.keyId === KEY_EACH) {
          for (const key of (providerById(target.providerId)?.keys || []).filter((item) => item.account)) targets.push({ providerId: target.providerId, model: target.model, keyId: key.id });
        } else targets.push({ providerId: target.providerId, model: target.model, ...(target.keyId ? { keyId: target.keyId } : {}) });
      }
    }
    if (!targets.length) {
      toast(t("detect.needTarget"), "error");
      return;
    }
    const body = { targets, config: configPatch(), origin: "manual" };
    if (!draft.sharePrompts && targetCount() > 1) body.sharePrompts = false;
    if (sampleIndex !== null) body.sampleIndex = sampleIndex;
    if (presetById(draft.presetId)) body.presetId = draft.presetId;
    else body.config = { ...draft.config };
    const prompts = shownPrompts(run(), roundOf(run()));
    if (prompts.every(Boolean)) body.challenges = prompts;
    draft.dispatching = true;
    paintActions();
    try {
      const result = await api.startRuns(body);
      const runs = result?.runs || [];
      draft.skipped = Array.isArray(result?.skipped) ? result.skipped : [];
      paintSkipped();
      if (!runs.length) throw new Error(t("detect.startFailed"));
      draft.challenges = body.challenges || [];
      adoptBatch(runs, result.batchId);
    } finally {
      draft.dispatching = false;
      emit("prompts");
    }
    // 开始后收起配置，把样本卡让到眼前。
    draft.folded = true;
    paintFold();
    paintAll();
    if (isActive(run())) cardsEl.scrollIntoView({ block: "nearest", behavior: "auto" });
  }

  /* ── 批量进度 ── */
  const batchBody = h("tbody", {});
  const batchPanel = h("section", { class: "table-wrap batch", hidden: true, "aria-label": t("detect.batch") },
    h("table", { class: "tbl" },
      h("thead", {}, h("tr", {}, h("th", { text: t("col.target") }), h("th", { text: t("col.status") }), h("th", { class: "num", text: t("col.validSamples") }), h("th", { text: t("col.verdict") }), h("th", { text: t("col.top") }))),
      batchBody));

  // 被跳过的路由组成员：一条可以关掉的提示。
  const skipNotice = h("div", {});
  function paintSkipped() {
    if (!draft.skipped.length) {
      skipNotice.replaceChildren();
      return;
    }
    const lines = draft.skipped.map((item) => {
      const group = groupById(item.groupId);
      const member = group?.members.find((entry) => entry.ref === item.ref);
      return `${group?.name || item.groupId} · ${member ? memberLabel(member) : item.ref}（${skipReason(item.reason)}）`;
    });
    fill(skipNotice, h("div", { class: "banner-line", role: "status", style: "align-items:flex-start" }, icon("warn", 14),
      h("div", { class: "grow stack gap-4" }, h("span", { text: t("group.skipped", { n: draft.skipped.length }) }),
        lines.map((line) => h("span", { class: "mono small muted", text: line }))),
      button("", { icon: "x", sm: true, variant: "ghost", title: t("common.close"), onClick: () => {
        draft.skipped = [];
        paintSkipped();
      } })));
  }

  // 批量表按检测 id 复用行节点，只改有变化的单元格。流式输出时每秒会收到几十次更新，
  // 整表重建会把鼠标按下时的那一行换掉，点击丢失、焦点也跟着丢。
  const batchRows = new Map(); // run id → { el, update(item) }
  let batchLayout = "";
  function paintBatch() {
    // 供应商目标在前；路由组的成员按组排在一起，上面加一行组名。几个体检合在一张表里时，按体检的先后一段一段排。
    const arrange = (runs) => [...runs.filter((item) => !item.group?.id), ...runs.filter((item) => item.group?.id)];
    const all = batchRuns();
    const list = draft.checkups.length > 1
      ? draft.checkups.flatMap((checkup) => arrange(checkup.runIds.map((id) => state.runs.get(id)).filter(Boolean)))
      : arrange(all);
    batchPanel.hidden = list.length < 2;
    if (list.length < 2) {
      batchRows.clear();
      batchLayout = "";
      batchBody.replaceChildren();
      return;
    }
    const layout = list.map((item) => `${item.group?.id || ""}/${item.id}`).join("|");
    for (const item of list) {
      let row = batchRows.get(item.id);
      if (!row) batchRows.set(item.id, (row = batchRow(item.id)));
      row.update(item);
    }
    if (layout === batchLayout) return;
    batchLayout = layout;
    const keep = new Set(list.map((item) => item.id));
    for (const id of [...batchRows.keys()]) if (!keep.has(id)) batchRows.delete(id);
    let lastGroup = null;
    fill(batchBody, list.flatMap((item) => {
      const out = [];
      const groupId = item.group?.id || null;
      if (groupId && groupId !== lastGroup) {
        const group = groupById(groupId);
        out.push(h("tr", { class: "batch-group" }, h("td", { colSpan: 5, text: [t("group.heading", { name: item.group.name || group?.name || groupId }), routingLabel(group?.routing)].filter(Boolean).join(" · ") })));
      }
      lastGroup = groupId;
      out.push(batchRows.get(item.id).el);
      return out;
    }));
  }

  function batchRow(id) {
    const cells = [0, 1, 2, 3, 4].map((index) => h("td", index === 2 ? { class: "num" } : {}));
    const el = h("tr", { class: "clickable", tabIndex: 0, "aria-selected": "false" }, cells);
    const last = ["", "", "", "", ""];
    // 每格先算一个指纹，和上次一样就不碰 DOM。
    const set = (index, key, build) => {
      if (last[index] === key) return;
      last[index] = key;
      const next = build();
      if (typeof next === "string") cells[index].textContent = next;
      else cells[index].replaceChildren(next);
    };
    const update = (item) => {
      el.setAttribute("aria-selected", item.id === draft.selected ? "true" : "false");
      const { valid, total } = validSamples(item);
      const liveCount = (item.rounds || []).flatMap((r) => r.samples || []).filter((s) => s && isLiveStatus(sampleStatus(s))).reduce((n, s) => n + (s.count || 0), 0);
      const keyLabel = runKeyLabel(item) || (item.group ? t("group.keyAuto") : "");
      set(0, [item.target?.providerName, item.target?.model, keyLabel].join("~"), () => h("span", {},
        h("span", { text: item.target?.providerName || "" }), h("span", { class: "faint", text: " · " }), h("span", { class: "mono", text: item.target?.model || "" }),
        keyLabel ? h("span", { class: "mono small faint", text: `  ${keyLabel}` }) : null));
      set(1, item.status, () => statusBadge(item.status, t(`run.status.${item.status}`)));
      set(2, `${valid}/${total}${liveCount ? ` · ${liveCount}` : ""}`, () => `${valid}/${total}${liveCount ? ` · ${liveCount}` : ""}`);
      const issue = Boolean(protocolIssueOf(item));
      set(3, [item.verdict?.verdict, item.verdict?.label, issue].join("~"), () => (item.verdict?.verdict
        ? verdictBadge(item.verdict.verdict, issue ? t("result.protocolBadge") : item.verdict.label) : h("span", { class: "faint", text: "—" })));
      const top = item.verdict?.top;
      const pct = item.verdict?.probability !== null && item.verdict?.probability !== undefined ? `  ${fmtPct(item.verdict.probability)}` : "";
      set(4, top ? `${top.display_name || top.model}~${pct}` : "-", () => (top
        ? h("span", {}, top.display_name || top.model, h("span", { class: "mono faint", text: pct })) : h("span", { class: "faint", text: "—" })));
    };
    // 点已完成的目标：带动画滚到它的结果；点还没完成的：页面不动，等它完成时再滚过去。
    // 已经滚到过一次结果的目标，再切回来就停在原地，不再滚。
    const pick = () => {
      if (draft.selected === id) return;
      draft.selected = id;
      draft.batch.revealSelected = !draft.batch.revealed?.has(id);
      draft.round = null;
      paintAll();
    };
    el.addEventListener("click", pick);
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        pick();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        // 上下键在目标之间移动并直接切换。
        const rows = [...batchBody.querySelectorAll("tr.clickable")];
        const next = rows[rows.indexOf(el) + (event.key === "ArrowDown" ? 1 : -1)];
        if (!next) return;
        event.preventDefault();
        next.focus({ preventScroll: false });
        next.click();
      }
    });
    return { el, update };
  }

  /* ── 样本卡 ── */
  const roundSlot = h("div", {});
  let roundCount = 0;
  const actions = {
    canSwap: (index) => canEdit(index) && shownPrompts(run(), roundOf(run())).every(Boolean),
    canResample: (index) => canEdit(index) && (Boolean(run()?.rounds?.[roundOf(run())]) || (!startBtn.disabled && shownPrompts(run(), roundOf(run())).every(Boolean))),
    swapPrompt: (index) => replacePrompts(index),
    resample: async (index) => {
      const current = run();
      if (!actions.canResample(index)) return;
      const round = roundOf(current);
      if (!current?.rounds?.[round]) return start(index);
      const edits = draft.promptEdits.get(promptKey(current, round));
      const challenge = edits?.[index];
      const key = slotKey(current, round, index);
      draft.pendingSlots.add(key);
      paintActions();
      try {
        const updated = await api.resample(current.id, { round, index, ...(challenge ? { challenge } : {}) });
        if (updated?.id && state.runs.get(current.id) === current) setRun(updated);
      } finally {
        draft.pendingSlots.delete(key);
        emit("prompts");
      }
    },
  };
  const wrap = (fn) => (index) => fn(index).catch(toastError);
  actions.swapPrompt = wrap(actions.swapPrompt);
  actions.resample = wrap(actions.resample);
  const cards = [0, 1, 2].map((index) => sampleCard({ index, actions }));
  const cardsEl = h("div", { class: "cards" }, cards);
  const challengeError = h("div", {});

  const result = resultPanel({
    onReveal: (item) => draft.batch?.revealed?.add(item.id),
    onVerify: async (item) => {
      const updated = await api.verify(item.id);
      if (updated?.id) setRun(updated);
    },
  });

  function paintRun() {
    const current = run();
    const rounds = current?.rounds || [];
    const count = current ? Math.max(rounds.length, 1) : 0;
    const at = current ? Math.min(draft.round ?? currentRound(current), Math.max(0, rounds.length - 1)) : 0;
    if (count > 1) {
      if (count !== roundCount) {
        fill(roundSlot, tabs({
          label: t("result.rounds"), value: at,
          items: rounds.map((_, i) => ({ id: i, label: t("result.round.n", { n: i + 1 }) })),
          onChange: (next) => {
            draft.round = next;
            paintRun();
            paintActions();
          },
        }));
      } else roundSlot.firstChild?.set?.(at);
    } else roundSlot.replaceChildren();
    roundCount = count;
    const round = rounds[at];
    const shown = shownPrompts(current, at);
    const edits = current && draft.promptEdits.get(promptKey(current, at));
    const unsent = (index) => Boolean(edits?.[index]);
    cards.forEach((card, index) => {
      if (edits?.[index] && edits[index].id === round?.challenges?.[index]?.id) delete edits[index];
      card.update({ challenge: shown[index], sample: unsent(index) ? null : round?.samples?.[index] || null });
    });
    const visible = slots.some(unsent) ? null : current;
    result.update(visible, { revealNew: draft.batch?.revealSelected });
    if (visible && draft.batch) draft.batch.revealSelected = false;
  }

  async function replacePrompts(index = null, current = run()) {
    if (!canEdit(index, current) || (index !== null && !actions.canSwap(index))) return;
    const round = current ? roundOf(current) : 0;
    const edits = draft.promptEdits;
    const shown = shownPrompts(current, round);
    const key = slotKey(current, round, index);
    if (index === null) draft.loadingPrompts = true;
    else draft.pendingSlots.add(key);
    paintActions();
    try {
      const list = await requestPrompts(shown, index);
      const latest = current ? state.runs.get(current.id) : run();
      if ((index === null ? slots : [index]).some((slot) => processing(latest, round, slot))) return;
      if (current) {
        const key = promptKey(current, round);
        const changes = edits.get(key) || [];
        if (index !== null) changes[index] = list[0];
        edits.set(key, index === null ? list : changes);
      } else if (index === null) draft.challenges = list;
      else draft.challenges[index] = list[0];
      challengeError.replaceChildren();
    } catch (error) {
      fill(challengeError, h("div", { class: "banner-line error", role: "alert" }, icon("warn", 14),
        h("span", { class: "grow", text: `${t("detect.challengeFailed")}：${error.message || error}` }),
        button(t("common.retry"), { sm: true, onClick: () => replacePrompts(index) })));
    } finally {
      if (index === null) draft.loadingPrompts = false;
      else draft.pendingSlots.delete(key);
      emit("prompts");
    }
  }

  function paintAll() {
    paintBatch();
    paintRun();
    paintActions();
  }

  offs.push(on("run", (item) => {
    if (!draft.batch) {
      adoptActive();
      if (draft.batch) paintAll();
      return;
    }
    if (!draft.batch.runIds.includes(item.id)) {
      paintActions();
      return;
    }
    paintBatch();
    if (item.id === draft.selected) paintRun();
    paintActions();
  }));
  offs.push(on("providers", renderTargets));
  offs.push(on("prompts", paintAll));
  offs.push(on("presets", renderPresetPicker));
  offs.push(on("overrides", renderTargets));

  if (engineBanner) add(root, engineBanner);
  add(root, 
    h("div", { class: "detect-top" }, targetPanel, configPanel),
    actionbar, checkupStrips, challengeError, skipNotice, batchPanel, roundSlot, cardsEl, result);

  renderTargets();
  renderPresetPicker();
  paintFold();
  paintSkipped();
  paintAll();
  if (!state.engineError && !run() && !shownPrompts(null, 0).every(Boolean)) replacePrompts();
  if (draft.scrollToActions) {
    draft.scrollToActions = false;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (actionbar.isConnected) glideTo(actionbar);
    }));
  }

  return () => {
    for (const off of offs) off();
  };
}
