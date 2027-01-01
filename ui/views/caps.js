// 实测：模型“满不满血”。三个标签：运行（选目标和测试项、看结果、最近记录）、画廊（绘图结果对比）、题库（提示词和问答题）。
import { add, h, icon, mount as fill } from "../dom.js";
import { t, presetName, hasKey } from "../i18n.js";
import { api } from "../api.js";
import { restored, snapshotModel, snapshotTargets, trackModel } from "../recovery.js";
import { state, on, providerById, presetById } from "../store.js";
import { relTime, fmtFull, fmtTime, fmtDuration, apiLabel, apiShort, clientLabel } from "../format.js";
import { button, combobox, select, field, tabs, toast, dialog, confirmDialog, empty, errorState, skeleton, statusBadge, keyControl } from "../components/ui.js";
import { sortable } from "../components/sortlist.js";
import { dateRange, rangeBounds, rangeIsAll } from "../components/daterange.js";
import { targetPanel, configPanel, initTargetDraft, targetsBody, targetsReady, configBody } from "../components/targets.js";

const TESTS = ["tool", "stream", "vision", "maxout", "qa", "draw", "context", "needle"];
const COST = { tool: "low", stream: "low", vision: "low", maxout: "mid", qa: "mid", draw: "mid", context: "high", needle: "high" };
const MAX_TOKENS = [4096, 8192, 16384, 32768, 65536, 128000];
const CONTEXT_LIMITS = [65536, 131072, 262144, 524288, 1048576];
const CONTEXT_BUDGETS = [1000000, 2000000, 5000000, 10000000];
const NEEDLE_LENGTHS = [32768, 65536, 131072, 262144, 524288, 1000000]; // 1M 取 100 万，免得刚好卡在 1M 窗口的边上
const NEEDLE_MIN_K = 1, NEEDLE_MAX_K = 2048; // 自定义长度（K tokens）的范围
const MATCHES = ["number", "exact", "contains", "regex", "manual"];

// 跨次进入保留的草稿和数据。
const draft = {
  inited: false,
  // 目标和配置：targets / presetId / config / folded（由 components/targets.js 初始化，和检测页的互不影响）
  tests: new Set(["tool", "stream", "vision", "qa"]),
  options: { maxTokens: 8192, contextLimit: 262144, contextBudget: 2000000, needleLength: 32768, questions: ["candy"], prompts: ["pelican"] },
  tab: "run",
  selected: null, // 正在看的实测 id
  batch: [], // 最近一次“开始实测”建的那几条
  records: { range: { kind: "all" }, providerId: "", model: "", groupId: "", origin: "", test: "", result: "", open: null }, // 记录页的筛选和正在看的那条
  gallery: { range: { kind: "all" }, providerId: "", model: "", groupId: "", origin: "", promptId: "" }, // 画廊的筛选
};
const data = { loaded: false, loading: null, runs: [], bank: { prompts: [], questions: [] }, full: new Map() };

// 内置题目 / 提示词的名字跟着界面语言。
export const bankName = (item) => (item?.builtin && hasKey(`caps.builtin.${item.id}`) ? t(`caps.builtin.${item.id}`) : item?.name || item?.title || "");
const nameOf = (id, fallback) => (hasKey(`caps.builtin.${id}`) ? t(`caps.builtin.${id}`) : fallback);
const ktok = (n) => (n >= 1000000 && n % 1000000 === 0 ? `${n / 1000000}M` : n >= 1048576 && n % 1048576 === 0 ? `${n / 1048576}M` : n >= 1000 ? `${Math.round(n / 1024)}K` : String(n));
const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString() : "—");
const ms = (n) => (typeof n === "number" ? (n >= 10000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`) : "—");
const artUrl = (artId) => new URL(`art/${artId}.html`, document.baseURI).href;
const isLive = (status) => status === "queued" || status === "running";
const STATUS_TONE = { pass: "done", warn: "short", fail: "error", error: "error", manual: "capped", running: "running", queued: "queued", skipped: "stopped", stopped: "stopped", interrupted: "interrupted", done: "done", failed: "error" };
const badge = (status) => statusBadge(STATUS_TONE[status] || "stopped", t(`caps.status.${status}`));
const dots = (run) => h("div", { class: "cap-dots" }, run.tests.map((test) => h("span", { class: "cap-dot", dataset: { s: STATUS_TONE[test.status] || "stopped" }, title: `${t(`caps.test.${test.id}`)}：${t(`caps.status.${test.status}`)}` })));
// 一条实测的总体结果：进行中 / 没跑完 / 有未通过 / 有疑点 / 全部通过。
function overallOf(run) {
  if (isLive(run.status)) return run.status;
  if (run.status !== "done") return run.status;
  const list = run.tests.map((test) => test.status);
  if (list.some((s) => s === "fail" || s === "error")) return "fail";
  if (list.some((s) => s === "warn" || s === "manual")) return "warn";
  return "pass";
}

async function load(force = false) {
  if (data.loaded && !force) return;
  if (!data.loading) {
    data.loading = api.caps().then((reply) => {
      data.runs = reply?.runs || [];
      data.bank = reply?.bank || { prompts: [], questions: [] };
      data.loaded = true;
    }).finally(() => {
      data.loading = null;
    });
  }
  await data.loading;
}

async function fullRun(id, force = false) {
  if (!force && data.full.has(id)) return data.full.get(id);
  const run = await api.capRun(id);
  data.full.set(id, run);
  return run;
}

export function snapshot() {
  if (!draft.inited) return restored.caps;
  const { tab, tests, options, records, gallery } = draft;
  return { ...snapshotTargets(draft), tab, tests, options,
    records: snapshotModel(records), gallery: snapshotModel(gallery) };
}

function initDraft() {
  if (draft.inited) return;
  draft.inited = true;
  initTargetDraft(draft);
  Object.assign(draft, restored.caps);
}

/* ───────── 结果卡片 ───────── */
// 一组数值：按个数定列数，免得最后一行留出空格子。
function facts(...cells) {
  const list = cells.flat().filter(Boolean);
  const n = list.length;
  // 一行排开（最多 6 格）；窄屏时样式里再折行。
  const cols = n <= 6 ? n : Math.ceil(n / 2);
  return h("div", { class: "facts cap-facts", style: { "--cols": String(Math.max(1, cols)) } }, list);
}
const fact = (label, value, cls = "") => h("div", { class: "fact" }, h("span", { class: "label", text: label }), h("b", { class: cls, text: value }));
const yes = (value) => (value === null || value === undefined ? t("caps.na") : value ? t("caps.yes") : t("caps.no"));
const noteLine = (text, kind = "warn") => h("p", { class: `note ${kind === "warn" ? "warn" : kind === "ok" ? "note-ok" : ""}` }, kind === "warn" ? icon("warn", 14) : null, h("span", { text }));
const errorLine = (text) => h("div", { class: "scard-err", text });

/* 画作窗口：页面按固定的“桌面宽度”排版，再整体缩放到格子里，不出现滚动条。
   服务端给画作页注入了一小段脚本，排版完把内容实际的宽高 postMessage 回来，这里按它定比例。
   mode：tile 固定 4:3 格子、等比放进去；natural 按画作原始比例；big 弹窗里放到最大、仍按原始比例。 */
const ART_W = 1200;
const artFrames = new Set();
let artListening = false;
function listenArt() {
  if (artListening) return;
  artListening = true;
  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.fplArt !== 1) return;
    for (const st of [...artFrames]) {
      if (!st.iframe.isConnected) {
        st.ro?.disconnect();
        artFrames.delete(st);
        continue;
      }
      if (st.iframe.contentWindow !== event.source) continue;
      const w = Math.max(320, Math.min(4000, Number(msg.w) || ART_W));
      const hgt = Math.max(120, Math.min(ART_W * 3, Number(msg.h) || st.h));
      // 内容高度跟视口有关（100vh 之类）时会来回变：最多调整几次就定下来。
      if ((Math.abs(hgt - st.h) > 4 || Math.abs(w - st.w) > 4) && st.tries < 4) {
        st.tries += 1;
        st.w = w;
        st.h = hgt;
        st.iframe.style.width = `${w}px`;
        st.iframe.style.height = `${hgt}px`;
      }
      st.ready = true;
      st.layout();
    }
  });
}

function frame(artId, title, mode = "tile") {
  listenArt();
  const st = { w: ART_W, h: Math.round(ART_W * 0.75), tries: 0, ready: false };
  const iframe = h("iframe", { class: "cap-art-frame", src: artUrl(artId), title, sandbox: "allow-scripts", loading: mode === "tile" ? "lazy" : "eager", referrerpolicy: "no-referrer",
    style: { width: `${st.w}px`, height: `${st.h}px` } });
  const box = h("div", { class: `cap-art cap-art-${mode}` }, iframe);
  st.iframe = iframe;
  st.layout = () => {
    let bw = mode === "tile" ? box.clientWidth : (box.parentElement?.clientWidth || box.clientWidth);
    if (!bw) return;
    let s;
    let bh;
    if (mode === "tile") {
      bh = box.clientHeight;
      s = Math.min(bw / st.w, bh / st.h);
    } else {
      const cap = mode === "big" ? Math.min(window.innerHeight * 0.78, 1200) : Math.min(window.innerHeight * 0.7, 900);
      s = Math.min(bw / st.w, cap / st.h);
      bh = Math.round(st.h * s);
      box.style.height = `${bh}px`;
      // 被高度卡住时，窗口跟着收窄到画的宽度，两边不留白条。
      const narrow = st.w * s < bw - 1;
      box.style.width = narrow ? `${Math.round(st.w * s)}px` : "";
      if (narrow) bw = Math.round(st.w * s);
    }
    const x = Math.max(0, (bw - st.w * s) / 2);
    const y = Math.max(0, (bh - st.h * s) / 2);
    iframe.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    box.classList.toggle("ready", st.ready);
  };
  if (typeof ResizeObserver === "function") {
    st.ro = new ResizeObserver(() => st.layout());
    st.ro.observe(box);
  }
  artFrames.add(st);
  requestAnimationFrame(() => st.layout());
  // 万一画作页里的脚本没回话（报错、被打断），也别一直空着。
  setTimeout(() => {
    if (st.ready) return;
    st.ready = true;
    st.layout();
  }, 3000);
  return box;
}

function openArt(raw, run) {
  const item = { ...raw, name: nameOf(raw.promptId, raw.name) };
  dialog({
    title: `${item.name} · ${run.target.providerName} / ${run.target.model}`, cls: "wide art",
    body: h("div", { class: "stack gap-8" }, frame(item.artId, item.name, "big"),
      item.file ? h("p", { class: "note mono", text: t("caps.draw.saved", { file: item.file }) }) : null),
  });
}

const RENDER = {
  tool(result) {
    const c = result.checks || {};
    return [
      facts( fact(t("caps.tool.called"), yes(c.called)), fact(t("caps.tool.args"), yes(c.argsOk)),
        fact(t("caps.tool.roundtrip"), yes(c.roundtrip)), fact(t("caps.tool.parallel"), yes(c.parallel))),
      result.note === "fake-call" ? noteLine(t("caps.tool.fake")) : null,
      result.note === "no-call" ? noteLine(t("caps.tool.noCall")) : null,
      result.args ? h("div", { class: "stack gap-2" }, h("span", { class: "label", text: t("caps.tool.argsLabel") }), h("code", { class: "cap-code", text: result.args })) : null,
      result.expectTemp && !c.roundtrip ? noteLine(t("caps.tool.lost", { temp: result.expectTemp })) : null,
      result.answer ? h("div", { class: "stack gap-2" }, h("span", { class: "label", text: t("caps.answer") }), h("p", { class: "cap-text", text: result.answer })) : null,
      result.roundtripError ? errorLine(result.roundtripError) : null,
    ];
  },
  stream(result) {
    const m = result.metrics || {};
    const flags = result.flags || [];
    return [
      facts( fact(t("caps.stream.ttft"), ms(m.ttftMs), "mono"), fact(t("caps.stream.tps"), m.tps ? `${m.tps} tok/s` : "—", "mono"),
        fact(t("caps.stream.output"), num(m.outputTokens), "mono"), fact(t("caps.stream.total"), ms(m.totalMs), "mono"),
        fact(t("caps.stream.events"), num(m.events), "mono"), fact(t("caps.stream.finish"), m.finish || "—", "mono")),
      ...flags.map((flag) => noteLine(t(`caps.stream.flag.${flag}`))),
    ];
  },
  vision(result) {
    return [
      facts( fact(t("caps.vision.expected"), result.expected || "—", "mono"), fact(t("caps.vision.answer"), result.answer || "—", "mono")),
      result.note === "image-rejected" ? noteLine(t("caps.vision.rejected")) : null,
    ];
  },
  maxout(result) {
    const flags = result.flags || [];
    return [
      facts( fact(t("caps.maxout.requested"), num(result.requested), "mono"),
        fact(t("caps.maxout.output"), `${num(result.outputTokens)}${result.estimated ? ` (${t("caps.estimated")})` : ""}`, "mono"),
        fact(t("caps.maxout.finish"), result.finish || "—", "mono"), fact(t("caps.maxout.last"), result.target ? `${num(result.lastNumber)} / ${num(result.target)}` : num(result.lastNumber), "mono")),
      flags.includes("capped") ? noteLine(t("caps.maxout.capped", { n: num(result.outputTokens) })) : null,
      flags.includes("early-stop") ? noteLine(t("caps.maxout.early"), "") : null,
      result.note === "rejected" ? noteLine(t("caps.maxout.rejected")) : null,
    ];
  },
  qa(result) {
    return [h("div", { class: "stack gap-8" }, (result.items || []).map((item) => {
      const tone = { correct: "pass", wrong: "fail", manual: "manual", error: "error" }[item.outcome] || "error";
      const reply = h("p", { class: "cap-text cap-reply", text: item.reply || "", hidden: true });
      const toggleBtn = item.reply ? button(t("caps.qa.reply"), { sm: true, variant: "ghost", onClick: () => {
        reply.hidden = !reply.hidden;
      } }) : null;
      return h("div", { class: "cap-qa" },
        h("div", { class: "row gap-8" }, h("b", { class: "grow ellipsis", text: nameOf(item.id, item.title) }), badge(tone), toggleBtn),
        facts( fact(t("caps.qa.expected"), item.expected || "—", "mono"), fact(t("caps.answer"), item.answer || "—", "mono")),
        item.error ? errorLine(item.error) : null, reply);
    }))];
  },
  draw(result, run) {
    return [h("div", { class: "cap-gallery cap-draws" }, (result.items || []).map((raw) => ({ ...raw, name: nameOf(raw.promptId, raw.name) })).map((item) => (item.artId
      ? h("button", { type: "button", class: "cap-tile", title: t("caps.draw.open"), onclick: () => openArt(item, run) },
        frame(item.artId, item.name, "natural"), h("span", { class: "cap-tile-cap" }, h("b", { text: item.name }), h("span", { class: "mono faint", text: `${item.kind?.toUpperCase() || ""} · ${ms(item.ms)}` })))
      : h("div", { class: "cap-tile empty-tile" }, h("b", { text: item.name }), item.artDeleted ? h("span", { class: "muted small", text: t("caps.draw.deleted") }) : errorLine(item.error || "")))))];
  },
  context(result) {
    const best = result.maxAccepted;
    return [
      facts(
        fact(t("caps.context.accepted"), best ? `${num(best.reported ?? best.tokens)}${best.reported ? "" : ` (${t("caps.estimated")})`}` : "—", "mono"),
        fact(t("caps.context.rejected"), result.firstRejected ? `≈ ${num(result.firstRejected.tokens)}` : t("caps.context.none"), "mono"),
        fact(t("caps.context.limit"), ktok(result.limit || 0), "mono"),
        fact(t("caps.context.used"), num(result.used), "mono")),
      result.outcome === "test-limit" ? noteLine(t("caps.context.testLimit"), "") : null,
      result.outcome === "budget" ? noteLine(t("caps.context.budget"), "") : null,
      result.outcome === "inconclusive" ? noteLine(t("caps.context.inconclusive")) : null,
      result.truncated ? noteLine(t("caps.context.truncated", { sent: num(result.truncated.sent), got: num(result.truncated.reported) })) : null,
      result.firstRejected?.error ? h("p", { class: "note mono", text: result.firstRejected.error }) : null,
    ];
  },
  needle(result) {
    return [
      facts( (result.items || []).map((item) => fact(t("caps.needle.depth", { n: item.depth }), t(`caps.needle.${item.outcome}`), item.outcome === "hit" ? "" : "mono"))),
      h("p", { class: "note", text: t("caps.needle.about", { n: ktok(result.length || 0) }) }),
      ...(result.items || []).filter((item) => item.error).slice(0, 1).map((item) => errorLine(item.error)),
    ];
  },
};

function testCard(test, run) {
  const result = test.result || {};
  const body = isLive(test.status) || test.status === "skipped" || test.status === "stopped"
    ? [h("p", { class: "note", text: t(`caps.state.${test.status}`) })]
    : [...(RENDER[test.id]?.(result, run) || []), result.error ? errorLine(result.error) : null];
  return h("section", { class: "scard", "aria-label": t(`caps.test.${test.id}`), dataset: test.status === "warn" ? { warn: "", test: test.id } : { test: test.id } },
    h("div", { class: "scard-head" }, h("h3", { class: "grow", text: t(`caps.test.${test.id}`) }), badge(test.status)),
    h("div", { class: "scard-sec" }, body));
}

// 一条实测的完整结果（运行页下面和记录页的详情共用）。
function runResult(run, title = t("caps.result")) {
  const meta = [
    `${run.target.providerName} / ${run.target.model}`,
    run.target.keyHint || null,
    apiLabel(run.api),
    run.client && run.client !== "standard" ? run.client : null,
    run.presetName ? presetName(run.presetName) : null,
    fmtFull(run.createdAt),
  ].filter(Boolean).join(" · ");
  return h("div", { class: "stack gap-12" },
    h("div", { class: "row gap-8 wrap" }, h("h2", { class: "sub-title grow", text: title }), badge(run.status), h("span", { class: "small muted mono", text: meta })),
    run.error ? errorLine(run.error) : null,
    (run.notes || []).map((text) => noteLine(text, "")),
    // 先一行总览（每项的结论，点一下跳到那一项），下面每项一张通栏卡片。
    run.tests.length > 1 ? h("div", { class: "cap-overview" }, run.tests.map((test) => {
      const cell = h("button", { type: "button", class: "cap-ov", dataset: { s: STATUS_TONE[test.status] || "stopped" } },
        h("span", { class: "cap-ov-name", text: t(`caps.test.${test.id}`) }), badge(test.status));
      cell.addEventListener("click", () => cell.closest(".stack")?.querySelector(`[data-test="${test.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
      return cell;
    })) : null,
    h("div", { class: "cap-cards" }, run.tests.map((test) => testCard(test, run))));
}

/* ───────── 运行 ───────── */
function runTab(root, offs) {
  const testsBox = h("div", { class: "check-list cap-tests" });
  const optionsBox = h("div", { class: "form-grid" });
  const resultBox = h("div", { class: "stack gap-12" });
  const recentBox = h("div", {});

  // 检测目标、检测配置：和检测页同样的两块面板。
  let config = null;
  let ready = false; // 面板第一次画的时候按钮还没建好
  const targets = targetPanel(draft, { onChange: () => {
    if (!ready) return;
    config?.refresh();
    paintActions();
  } });
  config = configPanel(draft, { models: targets.models });

  function paintTests() {
    fill(testsBox, TESTS.map((id) => {
      const box = h("input", { type: "checkbox", class: "check", checked: draft.tests.has(id) });
      box.addEventListener("change", () => {
        if (box.checked) draft.tests.add(id);
        else draft.tests.delete(id);
        paintOptions();
        paintActions();
      });
      return h("label", { class: "check-row" }, box,
        h("span", { class: "stack gap-2 grow" }, h("b", { text: t(`caps.test.${id}`) }), h("span", { class: "small muted", text: t(`caps.test.${id}.hint`) })));
    }));
  }

  // current() 每次都读最新的勾选：以前这里闭包住了画面那一刻的数组，勾几次之后实际勾选和画面会对不上
  // （画面全没勾，实际还留着某个提示词，结果照样去画了）。
  function multiCheck(list, current, label, onChange) {
    return h("div", { class: "check-list inline", role: "group", "aria-label": label }, list.map((item) => {
      const box = h("input", { type: "checkbox", class: "check", checked: current().includes(item.id) });
      box.addEventListener("change", () => {
        const now = current();
        const next = box.checked ? [...new Set([...now, item.id])] : now.filter((id) => id !== item.id);
        onChange(next);
      });
      return h("label", { class: "check-row" }, box, h("span", { text: bankName(item) }), item.builtin ? h("span", { class: "chip", text: t("caps.builtin") }) : null);
    }));
  }

  function paintOptions() {
    const o = draft.options;
    const pickNumber = (key, values, format) => select({ value: String(o[key]), options: values.map((value) => ({ value: String(value), label: format(value) })),
      onChange: (value) => {
        o[key] = Number(value);
      } });
    const parts = [];
    if (draft.tests.has("maxout")) parts.push(field(t("caps.opt.maxTokens"), pickNumber("maxTokens", MAX_TOKENS, (n) => num(n)), t("caps.opt.maxTokens.hint")));
    if (draft.tests.has("context")) {
      parts.push(field(t("caps.opt.contextLimit"), pickNumber("contextLimit", CONTEXT_LIMITS, ktok), t("caps.opt.contextLimit.hint")));
      parts.push(field(t("caps.opt.contextBudget"), pickNumber("contextBudget", CONTEXT_BUDGETS, (n) => `${n / 1000000}M tokens`), t("caps.opt.contextBudget.hint")));
    }
    if (draft.tests.has("needle")) {
      // 预设长度 + 自定义（以 K tokens 填）。
      const custom = !NEEDLE_LENGTHS.includes(o.needleLength);
      const kInput = h("input", { class: "input input-num mono", type: "number", min: NEEDLE_MIN_K, max: NEEDLE_MAX_K, step: 1,
        value: String(Math.round(o.needleLength / 1024)), "aria-label": t("caps.opt.needleCustom") });
      kInput.addEventListener("change", () => {
        const k = Math.min(NEEDLE_MAX_K, Math.max(NEEDLE_MIN_K, Math.round(Number(kInput.value) || 32)));
        kInput.value = String(k);
        o.needleLength = k * 1024;
      });
      const kBox = h("div", { class: "row gap-8", hidden: !custom }, kInput, h("span", { class: "muted small", text: "K tokens" }));
      const pick = select({ value: custom ? "custom" : String(o.needleLength),
        options: [...NEEDLE_LENGTHS.map((value) => ({ value: String(value), label: ktok(value) })), { value: "custom", label: t("caps.opt.needleCustom") }],
        onChange: (value) => {
          if (value === "custom") {
            kBox.hidden = false;
            kInput.focus();
            return;
          }
          kBox.hidden = true;
          o.needleLength = Number(value);
          kInput.value = String(Math.round(o.needleLength / 1024));
        } });
      parts.push(field(t("caps.opt.needleLength"), h("div", { class: "row gap-8 wrap" }, pick, kBox), t("caps.opt.needleLength.hint")));
    }
    if (draft.tests.has("qa")) {
      const valid = data.bank.questions.map((q) => q.id);
      o.questions = o.questions.filter((id) => valid.includes(id));
      if (!o.questions.length && valid.length) o.questions = [valid[0]];
      const el = field(t("caps.opt.questions"), multiCheck(data.bank.questions, () => o.questions, t("caps.opt.questions"), (next) => {
        o.questions = next;
        paintActions();
      }), t("caps.opt.questions.hint"));
      el.classList.add("full");
      parts.push(el);
    }
    if (draft.tests.has("draw")) {
      const valid = data.bank.prompts.map((p) => p.id);
      o.prompts = o.prompts.filter((id) => valid.includes(id));
      if (!o.prompts.length && valid.length) o.prompts = [valid[0]];
      const el = field(t("caps.opt.prompts"), multiCheck(data.bank.prompts, () => o.prompts, t("caps.opt.prompts"), (next) => {
        o.prompts = next;
        paintActions();
      }), t("caps.opt.prompts.hint"));
      el.classList.add("full");
      parts.push(el);
    }
    fill(optionsBox, parts);
    optionsPanel.hidden = !parts.length;
  }

  const startBtn = button(t("caps.start"), { variant: "primary", icon: "play", onClick: async () => {
    const list = targetsBody(draft);
    if (!list.length) {
      toast(t("caps.needTarget"), "error");
      return;
    }
    const heavy = [...draft.tests].filter((id) => COST[id] === "high");
    if (heavy.length && !(await confirmDialog({ title: t("caps.heavy.title"), message: t("caps.heavy.body"), confirm: t("caps.start") }))) return;
    const reply = await api.startCaps({ targets: list, ...configBody(draft), tests: [...draft.tests], options: draft.options });
    const runs = reply?.runs || [];
    for (const run of [...runs].reverse()) upsertRun(run);
    if (reply?.skipped?.length) toast(t("caps.skipped", { n: reply.skipped.length }), "error");
    if (!runs.length) return;
    draft.selected = runs[0].id;
    draft.batch = runs.map((run) => run.id);
    config.fold(true);
    await showSelected(true);
    paintRecent();
  } });
  const stopBtn = button(t("caps.stop"), { icon: "stop", onClick: async () => {
    if (draft.selected) upsertRun(await api.cancelCaps(draft.selected));
  } });
  const progress = h("span", { class: "progress" });
  function paintActions() {
    const qaEmpty = draft.tests.has("qa") && !draft.options.questions.length;
    const drawEmpty = draft.tests.has("draw") && !draft.options.prompts.length;
    startBtn.disabled = !draft.tests.size || qaEmpty || drawEmpty || !targetsReady(draft);
    const run = data.runs.find((item) => item.id === draft.selected);
    stopBtn.hidden = !run || !isLive(run.status);
    progress.textContent = run && isLive(run.status)
      ? t("caps.progress", { done: run.tests.filter((test) => !isLive(test.status)).length, n: run.tests.length, current: run.current ? t(`caps.test.${run.current}`) : "…" })
      : "";
  }

  async function showSelected(force = false) {
    const summary = data.runs.find((item) => item.id === draft.selected);
    if (!summary) {
      fill(resultBox);
      return;
    }
    let run;
    try {
      run = await fullRun(summary.id, force || isLive(summary.status));
    } catch (error) {
      fill(resultBox, errorState(t("err.view"), error, () => showSelected(true)));
      return;
    }
    fill(resultBox, runResult(run));
  }

  // 这一批（这次点“开始实测”出的那几个）：在这里切换着看结果；更早的在“记录 → 实测记录”里。
  function paintRecent() {
    const batch = draft.batch.map((id) => data.runs.find((run) => run.id === id)).filter(Boolean);
    const allLink = button(t("caps.records.all"), { sm: true, variant: "ghost", onClick: () => switchTab("records") });
    if (batch.length < 2) {
      fill(recentBox, data.runs.length ? h("div", { class: "row" }, h("span", { class: "grow" }), allLink) : null);
      return;
    }
    fill(recentBox, h("div", { class: "stack gap-8" },
      h("div", { class: "row" }, h("h2", { class: "sub-title grow", text: t("caps.batch", { n: batch.length }) }), allLink),
      h("div", { class: "list" }, batch.map((run) => {
        const row = h("div", { class: `list-row clickable${run.id === draft.selected ? " selected" : ""}`, tabIndex: 0, role: "button" },
          h("div", { class: "main" },
            h("b", {}, `${run.target.providerName} / ${run.target.model}`, run.group ? h("span", { class: "chip", text: run.group.name || run.group.id }) : null),
            h("span", { class: "mono", text: apiLabel(run.api) })),
          dots(run),
          badge(run.status));
        const open = () => {
          draft.selected = run.id;
          paintRecent();
          showSelected();
          paintActions();
        };
        row.addEventListener("click", open);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          }
        });
        return row;
      }))));
  }

  const optionsPanel = h("section", { class: "panel", "aria-label": t("caps.options") },
    h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("caps.options") })), h("div", { class: "panel-body" }, optionsBox));
  add(root,
    targets.el,
    config.el,
    h("section", { class: "panel", "aria-label": t("caps.tests") },
      h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("caps.tests") })),
      h("div", { class: "panel-body" }, testsBox)),
    optionsPanel,
    h("div", { class: "actionbar" }, startBtn, stopBtn, progress),
    resultBox,
    recentBox);

  ready = true;
  paintTests();
  paintOptions();
  paintActions();
  paintRecent();
  showSelected();

  // 实时进度：服务端推 caps 事件（节流过的摘要）；看的那条有变化就重新取完整结果。
  let refetch = 0;
  offs.push(on("caps", (event) => {
    if (event?.deleted) return;
    const run = event?.run;
    if (!run?.id) return;
    upsertRun(run);
    paintRecent();
    paintActions();
    if (run.id === draft.selected) {
      clearTimeout(refetch);
      refetch = setTimeout(() => showSelected(true), event.done ? 0 : 400);
    }
  }));
  offs.push(on("providers", () => targets.render()));
  offs.push(on("presets", () => config.presets()));
  offs.push(on("overrides", () => targets.render()));
  offs.push(() => clearTimeout(refetch));
}

function upsertRun(run) {
  const index = data.runs.findIndex((item) => item.id === run.id);
  if (index >= 0) data.runs[index] = { ...data.runs[index], ...run };
  else data.runs.unshift(run);
  data.full.delete(run.id);
}

/* ───────── 记录 ───────── */
// 所有实测：和检测记录一样能按时间、供应商、模型、路由组、结果、测试项、来源筛，勾选后删除；点一条看完整结果。
const RESULTS = ["pass", "warn", "fail", "running", "stopped"];
function recordsTab(root, offs) {
  const r = draft.records;
  const rangeSlot = h("div", { class: "range-row" });
  const filters = h("div", { class: "filters" });
  const tableSlot = h("div", {});
  const pager = h("div", { class: "pager" });
  const selected = new Set();

  const deleteBtn = button(t("common.delete"), { sm: true, icon: "trash", variant: "danger", onClick: async () => {
    const ids = [...selected].filter((id) => !isLive(data.runs.find((run) => run.id === id)?.status));
    if (!ids.length) {
      toast(t("caps.cantDeleteLive"), "error");
      return;
    }
    const ok = await confirmDialog({ title: t("history.delete.title"), message: t("caps.records.delete", { n: ids.length }), confirm: t("common.delete"), danger: true });
    if (!ok) return;
    await api.deleteCaps(ids);
    const gone = new Set(ids);
    data.runs = data.runs.filter((run) => !gone.has(run.id));
    for (const id of ids) data.full.delete(id);
    draft.batch = draft.batch.filter((id) => !gone.has(id));
    if (gone.has(draft.selected)) draft.selected = null;
    selected.clear();
    toast(t("history.deleted", { n: ids.length }), "ok");
    paintTable();
  } });

  const matches = (run) => {
    const { from, to } = rangeBounds(r.range);
    if (from && run.createdAt < from) return false;
    if (to && run.createdAt >= to) return false;
    if (r.providerId && run.target.providerId !== r.providerId) return false;
    if (r.model && run.target.model !== r.model) return false;
    if (r.groupId && run.group?.id !== r.groupId) return false;
    if (r.origin && run.origin !== r.origin) return false;
    if (r.test && !run.tests.some((test) => test.id === r.test)) return false;
    if (r.result) {
      const overall = overallOf(run);
      const bucket = isLive(overall) ? "running" : ["stopped", "interrupted", "failed"].includes(overall) ? "stopped" : overall;
      if (bucket !== r.result) return false;
    }
    return true;
  };
  const filtered = () => r.providerId || r.model || r.groupId || r.origin || r.test || r.result || !rangeIsAll(r.range);

  function paintFilters() {
    fill(rangeSlot, dateRange({ value: r.range, onChange: (next) => {
      r.range = next;
      changed();
    } }));
    const modelBox = combobox({
      value: r.model, free: true, placeholder: t("filter.model"), aria: t("filter.model"),
      options: () => [{ value: "", label: t("filter.allModels") }, ...(providerById(r.providerId)?.models || []).map((m) => ({ value: m.id, label: m.id }))],
      onChange: (v) => {
        r.model = v;
        changed();
      },
    });
    trackModel(r, modelBox);
    const pick = (key, aria, all, options) => select({ aria, value: r[key], options: [{ value: "", label: all }, ...options], onChange: (v) => {
      r[key] = v;
      changed();
    } });
    fill(filters,
      pick("providerId", t("col.provider"), t("filter.allProviders"), state.providers.map((p) => ({ value: p.id, label: p.name }))),
      modelBox,
      state.groups.length ? pick("groupId", t("group.term"), t("group.all"), state.groups.map((group) => ({ value: group.id, label: group.name || group.id }))) : null,
      pick("result", t("caps.records.result"), t("caps.records.allResults"), RESULTS.map((v) => ({ value: v, label: t(`caps.records.r.${v}`) }))),
      pick("test", t("caps.tests"), t("caps.records.allTests"), TESTS.map((id) => ({ value: id, label: t(`caps.test.${id}`) }))),
      pick("origin", t("col.origin"), t("filter.allOrigins"), ["manual", "schedule"].map((v) => ({ value: v, label: t(`origin.${v}`) }))),
      h("span", { class: "grow" }), h("span", { class: "toolbar-actions" }, deleteBtn));
  }

  function changed() {
    selected.clear();
    paintTable();
  }

  function paintSelection() {
    const n = selected.size;
    deleteBtn.disabled = n === 0;
    deleteBtn.querySelector("span").textContent = n ? `${t("common.delete")} (${n})` : t("common.delete");
  }

  function paintTable() {
    if (r.open) return paintDetail();
    rangeSlot.hidden = filters.hidden = false;
    const rows = data.runs.filter(matches);
    for (const id of [...selected]) if (!rows.some((run) => run.id === id)) selected.delete(id);
    paintSelection();
    fill(pager, rows.length ? h("span", { class: "mono", text: t("history.count", { n: rows.length, total: data.runs.length }) }) : null);
    if (!rows.length) {
      fill(tableSlot, empty(filtered() ? t("history.noMatch") : t("caps.records.empty"),
        filtered() ? button(t("filter.clear"), { onClick: () => {
          Object.assign(r, { range: { kind: "all" }, providerId: "", model: "", groupId: "", origin: "", test: "", result: "" });
          paintFilters();
          changed();
        } }) : null));
      return;
    }
    const allBox = h("input", { type: "checkbox", class: "check", "aria-label": t("history.selectAll") });
    allBox.checked = rows.every((run) => selected.has(run.id));
    allBox.indeterminate = !allBox.checked && rows.some((run) => selected.has(run.id));
    allBox.addEventListener("change", () => {
      if (allBox.checked) for (const run of rows) selected.add(run.id);
      else selected.clear();
      paintTable();
    });
    fill(tableSlot, h("div", { class: "table-wrap" }, h("table", { class: "tbl tbl-runs" },
      h("thead", {}, h("tr", {},
        h("th", { class: "tight" }, h("span", { class: "check-hit" }, allBox)),
        h("th", { text: t("col.time") }), h("th", { text: t("col.provider") }), h("th", { text: t("col.model") }),
        h("th", { text: t("col.apiClient") }), h("th", { text: t("caps.tests") }), h("th", { text: t("caps.records.result") }),
        h("th", { class: "num", text: t("col.duration") }), h("th", { text: t("col.origin") }))),
      h("tbody", {}, rows.map((run) => rowEl(run, allBox, rows))))));
  }

  function rowEl(run, allBox, rows) {
    const box = h("input", { type: "checkbox", class: "check", checked: selected.has(run.id), "aria-label": t("history.selectRow", { model: run.target.model }) });
    box.addEventListener("change", () => {
      if (box.checked) selected.add(run.id);
      else selected.delete(run.id);
      allBox.checked = rows.every((item) => selected.has(item.id));
      allBox.indeterminate = !allBox.checked && rows.some((item) => selected.has(item.id));
      tr.setAttribute("aria-selected", box.checked ? "true" : "false");
      paintSelection();
    });
    const tr = h("tr", { class: "clickable", "aria-selected": selected.has(run.id) ? "true" : "false" },
      h("td", { class: "tight" }, h("label", { class: "check-hit" }, box)),
      h("td", { class: "mono", text: fmtTime(run.createdAt), title: fmtTime(run.createdAt, { seconds: true }) }),
      h("td", {}, run.group ? [h("span", { class: "chip", text: run.group.name || run.group.id }), " "] : null, run.target.providerName || run.target.providerId || "—",
        run.target.keyHint ? h("div", { class: "small faint mono ellipsis", style: "max-width:300px", text: run.target.keyHint }) : null),
      h("td", { class: "mono", text: run.target.model, title: run.target.model }),
      h("td", { class: "muted", text: `${apiShort(run.api)} · ${clientLabel(run.client)}` }),
      h("td", {}, dots(run)),
      h("td", {}, badge(overallOf(run))),
      h("td", { class: "num", text: run.finishedAt ? fmtDuration(run.finishedAt - run.createdAt) : "—" }),
      h("td", { class: "muted", text: t(`origin.${run.origin || "manual"}`) }));
    tr.addEventListener("click", (event) => {
      if (event.target.closest("input,label,a,button")) return;
      r.open = run.id;
      paintTable();
    });
    return tr;
  }

  async function paintDetail() {
    rangeSlot.hidden = filters.hidden = true;
    fill(pager);
    const back = button(t("caps.records.back"), { sm: true, variant: "ghost", icon: "left", onClick: () => {
      r.open = null;
      paintTable();
    } });
    fill(tableSlot, h("div", { class: "stack gap-12" }, h("div", {}, back), skeleton?.(3) || null));
    let run;
    try {
      run = await fullRun(r.open, isLive(data.runs.find((item) => item.id === r.open)?.status));
    } catch (error) {
      fill(tableSlot, h("div", { class: "stack gap-12" }, h("div", {}, back), errorState(t("err.view"), error, () => paintDetail())));
      return;
    }
    if (!r.open || r.open !== run.id) return;
    fill(tableSlot, h("div", { class: "stack gap-12" }, h("div", {}, back), runResult(run, `${run.target.providerName} / ${run.target.model}`)));
  }

  add(root, rangeSlot, filters, tableSlot, pager);
  paintFilters();
  paintTable();

  let timer = 0;
  offs.push(on("caps", (event) => {
    const run = event?.run;
    if (!run?.id || event?.deleted) return;
    upsertRun(run);
    clearTimeout(timer);
    timer = setTimeout(() => (r.open ? (r.open === run.id ? paintDetail() : null) : paintTable()), r.open ? 400 : 300);
  }));
  offs.push(on("providers", paintFilters));
  offs.push(() => clearTimeout(timer));
}

/* ───────── 画廊 ───────── */
// 和记录页一样的筛选（时间、供应商、模型、路由组、来源，外加提示词）；勾选后可以删除。
function galleryTab(root) {
  const g = draft.gallery;
  const rangeSlot = h("div", { class: "range-row" });
  const filters = h("div", { class: "filters" });
  const grid = h("div", {});
  const selected = new Set();
  let items = [];
  let token = 0;

  const deleteBtn = button(t("common.delete"), { sm: true, icon: "trash", variant: "danger", onClick: async () => {
    const ids = [...selected];
    const ok = await confirmDialog({ title: t("caps.gallery.delete.title"), message: t("caps.gallery.delete.message", { n: ids.length }), confirm: t("common.delete"), danger: true });
    if (!ok) return;
    const reply = await api.deleteCapsArt(ids);
    for (const id of reply?.runIds || []) data.full.delete(id);
    selected.clear();
    toast(t("caps.gallery.deleted", { n: reply?.deleted?.length ?? ids.length }), "ok");
    paint();
  } });
  const allBtn = button(t("caps.gallery.selectAll"), { sm: true, variant: "ghost", onClick: () => {
    const every = items.length > 0 && items.every((item) => selected.has(item.artId));
    if (every) selected.clear();
    else for (const item of items) selected.add(item.artId);
    // 只改勾选状态，不重画格子（重画会把每张画重新加载一遍）。
    for (const tile of grid.querySelectorAll(".cap-tile[data-art]")) {
      const on = selected.has(tile.dataset.art);
      tile.classList.toggle("selected", on);
      tile.querySelector(".cap-pick")?.setAttribute("aria-pressed", String(on));
    }
    paintSelection();
  } });
  function paintSelection() {
    const n = selected.size;
    grid.querySelector(".cap-gallery")?.classList.toggle("selecting", n > 0);
    deleteBtn.disabled = n === 0;
    deleteBtn.querySelector("span").textContent = n ? `${t("common.delete")} (${n})` : t("common.delete");
    allBtn.hidden = !items.length;
    allBtn.querySelector("span").textContent = items.length && items.every((item) => selected.has(item.artId)) ? t("caps.gallery.selectNone") : t("caps.gallery.selectAll");
  }

  function paintFilters() {
    fill(rangeSlot, dateRange({ value: g.range, onChange: (next) => {
      g.range = next;
      changed();
    } }));
    const modelBox = combobox({
      value: g.model, free: true, placeholder: t("filter.model"), aria: t("filter.model"),
      options: () => [{ value: "", label: t("filter.allModels") }, ...(providerById(g.providerId)?.models || []).map((m) => ({ value: m.id, label: m.id }))],
      onChange: (v) => {
        g.model = v;
        changed();
      },
    });
    trackModel(g, modelBox);
    fill(filters,
      select({ aria: t("col.provider"), value: g.providerId, options: [{ value: "", label: t("filter.allProviders") }, ...state.providers.map((p) => ({ value: p.id, label: p.name }))], onChange: (v) => {
        g.providerId = v;
        changed();
      } }),
      modelBox,
      state.groups.length ? select({ aria: t("group.term"), value: g.groupId, options: [{ value: "", label: t("group.all") }, ...state.groups.map((group) => ({ value: group.id, label: group.name || group.id }))], onChange: (v) => {
        g.groupId = v;
        changed();
      } }) : null,
      select({ aria: t("col.origin"), value: g.origin, options: [{ value: "", label: t("filter.allOrigins") }, ...["manual", "schedule"].map((v) => ({ value: v, label: t(`origin.${v}`) }))], onChange: (v) => {
        g.origin = v;
        changed();
      } }),
      select({ aria: t("caps.gallery.filter"), value: g.promptId, options: [{ value: "", label: t("caps.gallery.all") }, ...data.bank.prompts.map((p) => ({ value: p.id, label: bankName(p) }))], onChange: (v) => {
        g.promptId = v;
        changed();
      } }),
      h("span", { class: "grow" }), h("span", { class: "toolbar-actions" }, allBtn, deleteBtn));
  }

  function changed() {
    selected.clear();
    paint();
  }

  function paintTiles() {
    paintSelection();
    if (!items.length) {
      const filtered = g.providerId || g.model || g.groupId || g.origin || g.promptId || !rangeIsAll(g.range);
      fill(grid, empty(t(filtered ? "caps.gallery.noMatch" : "caps.gallery.empty")));
      return;
    }
    fill(grid, h("div", { class: `cap-gallery wide${selected.size ? " selecting" : ""}` }, items.map((item) => {
      const name = nameOf(item.promptId, item.name);
      // 右上角的圆形勾：平时悬停才出现；选中后填满强调色，整张卡片描边。已经选了几张时，点卡片就是勾选/取消。
      const toggle = () => {
        const on = !selected.has(item.artId);
        if (on) selected.add(item.artId);
        else selected.delete(item.artId);
        tile.classList.toggle("selected", on);
        pick.setAttribute("aria-pressed", String(on));
        paintSelection();
      };
      const pick = h("button", { type: "button", class: "cap-pick", "aria-label": t("caps.gallery.select"), "aria-pressed": String(selected.has(item.artId)), title: t("caps.gallery.select") }, icon("check", 14));
      pick.addEventListener("click", (event) => {
        event.stopPropagation();
        toggle();
      });
      const tile = h("div", { class: `cap-tile${selected.has(item.artId) ? " selected" : ""}`, "data-art": item.artId, role: "button", tabIndex: 0, title: t("caps.draw.open") },
        pick,
        item.missing ? h("div", { class: "cap-art cap-art-missing" }, h("span", { text: t("caps.gallery.missing") })) : frame(item.artId, name),
        h("span", { class: "cap-tile-cap" }, h("b", { class: "ellipsis", text: `${item.target.providerName} / ${item.target.model}` }),
          h("span", { class: "mono faint", text: `${name} · ${relTime(item.createdAt)}` })));
      const open = () => (selected.size ? toggle() : openArt(item, item));
      tile.addEventListener("click", open);
      tile.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
      return tile;
    })));
  }

  async function paint() {
    const mine = ++token;
    fill(grid, skeleton?.(3) || null);
    const { from, to } = rangeBounds(g.range);
    let reply;
    try {
      reply = await api.capsGallery({ providerId: g.providerId, model: g.model, groupId: g.groupId, origin: g.origin, promptId: g.promptId, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    } catch (error) {
      if (mine === token) fill(grid, errorState(t("err.view"), error, () => paint()));
      return;
    }
    if (mine !== token) return;
    items = reply?.items || [];
    for (const id of [...selected]) if (!items.some((item) => item.artId === id)) selected.delete(id);
    paintTiles();
  }

  add(root, h("p", { class: "note", text: t("caps.gallery.intro") }), rangeSlot, filters, grid);
  paintFilters();
  paint();
}

/* ───────── 题库 ───────── */
// 内置条目和自己加的一样：可改、可删、可拖动排序（不显示序号）。改过的内置条目不再标“内置”。
function bankTab(root, rerender) {
  const strip = (item) => {
    const { builtin, ...rest } = item;
    return builtin ? { ...rest, builtin: true } : rest;
  };
  const current = () => ({ prompts: data.bank.prompts.map(strip), questions: data.bank.questions.map(strip) });
  let chain = Promise.resolve();
  const save = (next, quiet = false) => {
    data.bank = { prompts: next.prompts, questions: next.questions };
    rerender();
    chain = chain.then(async () => {
      try {
        data.bank = await api.saveCapsBank(next);
        if (!quiet) toast(t("common.saved"), "ok");
      } catch (error) {
        toast(String(error?.message || error), "error");
        await load(true).catch(() => {});
      }
      rerender();
    });
    return chain;
  };
  const live = h("div", { class: "sr", role: "status", "aria-live": "polite" });

  function editPrompt(existing) {
    const shownName = existing ? bankName(existing) : "";
    const name = h("input", { class: "input", type: "text", maxLength: 80, value: shownName, placeholder: t("caps.bank.promptName.placeholder") });
    const text = h("textarea", { class: "textarea mono", rows: 6, spellcheck: false, value: existing?.text || "", placeholder: t("caps.bank.promptText.placeholder") });
    const dlg = dialog({
      title: t(existing ? "caps.bank.editPrompt" : "caps.bank.addPrompt"),
      body: h("div", { class: "stack gap-12" }, field(t("caps.bank.promptName"), name), field(t("caps.bank.promptText"), text, t("caps.bank.promptText.hint"))),
      footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: async () => {
        if (!name.value.trim() || !text.value.trim()) {
          toast(t("caps.bank.required"), "error");
          return;
        }
        const next = current();
        const untouched = existing?.builtin && name.value.trim() === shownName && text.value === existing.text;
        const item = untouched ? strip(existing) : { id: existing?.id || `cp_${Date.now().toString(36)}`, name: name.value.trim(), text: text.value };
        next.prompts = existing ? next.prompts.map((p) => (p.id === existing.id ? item : p)) : [...next.prompts, item];
        dlg.close();
        await save(next);
      } })],
    });
    name.focus();
  }

  function editQuestion(existing) {
    const shownTitle = existing ? bankName(existing) : "";
    const title = h("input", { class: "input", type: "text", maxLength: 80, value: shownTitle, placeholder: t("caps.bank.qTitle.placeholder") });
    const prompt = h("textarea", { class: "textarea", rows: 8, value: existing?.prompt || "", placeholder: t("caps.bank.qPrompt.placeholder") });
    const answer = h("input", { class: "input mono", type: "text", maxLength: 2000, value: existing?.answer || "" });
    const match = select({ aria: t("caps.bank.qMatch"), value: existing?.match || "contains", options: MATCHES.map((m) => ({ value: m, label: t(`caps.match.${m}`) })) });
    const dlg = dialog({
      title: t(existing ? "caps.bank.editQuestion" : "caps.bank.addQuestion"), cls: "wide",
      body: h("div", { class: "stack gap-12" }, field(t("caps.bank.qTitle"), title), field(t("caps.bank.qPrompt"), prompt, t("caps.bank.qPrompt.hint")),
        h("div", { class: "form-grid" }, field(t("caps.bank.qAnswer"), answer), field(t("caps.bank.qMatch"), match, t("caps.bank.qMatch.hint")))),
      footer: [button(t("common.cancel"), { onClick: () => dlg.close() }), button(t("common.save"), { variant: "primary", onClick: async () => {
        if (!title.value.trim() || !prompt.value.trim() || (match.value !== "manual" && !answer.value.trim())) {
          toast(t("caps.bank.required"), "error");
          return;
        }
        const next = current();
        const untouched = existing?.builtin && title.value.trim() === shownTitle && prompt.value === existing.prompt
          && answer.value.trim() === existing.answer && match.value === existing.match;
        const item = untouched ? strip(existing)
          : { id: existing?.id || `cq_${Date.now().toString(36)}`, title: title.value.trim(), prompt: prompt.value, answer: answer.value.trim(), match: match.value };
        next.questions = existing ? next.questions.map((q) => (q.id === existing.id ? item : q)) : [...next.questions, item];
        dlg.close();
        await save(next);
      } })],
    });
    title.focus();
  }

  // key: prompts | questions
  function section(key, label, addLabel, onAdd, subOf, onEdit) {
    const items = data.bank[key];
    const sorter = sortable({
      ids: () => data.bank[key].map((item) => item.id),
      live,
      move: (order, announce) => {
        const next = current();
        const byId = new Map(next[key].map((item) => [item.id, item]));
        next[key] = order.map((id) => byId.get(id)).filter(Boolean);
        live.textContent = announce;
        save(next, true);
      },
    });
    const many = items.length > 1;
    const rows = items.map((item) => {
      const name = bankName(item);
      const row = h("div", { class: "list-row", dataset: { id: item.id } });
      add(row,
        many ? sorter.handle(item.id, row, name) : null,
        h("div", { class: "main" }, h("b", {}, name, item.builtin ? h("span", { class: "chip", text: t("caps.builtin") }) : null),
          h("span", { class: "cap-clamp", text: subOf(item) })),
        h("div", { class: "acts" },
          button("", { sm: true, variant: "ghost", icon: "edit", title: t("common.edit"), onClick: () => onEdit(item) }),
          button("", { sm: true, variant: "ghost", icon: "trash", title: t("common.delete"), onClick: async () => {
            const ok = await confirmDialog({ title: t("caps.bank.delete.title"), message: t(item.builtin ? "caps.bank.delete.builtin" : "caps.bank.delete.message", { name }),
              confirm: t("common.delete"), danger: true });
            if (!ok) return;
            const next = current();
            next[key] = next[key].filter((other) => other.id !== item.id);
            await save(next);
          } }),
          many ? sorter.menu(item.id, name) : null));
      return row;
    });
    return h("section", { class: "stack gap-8", "aria-label": label },
      h("div", { class: "row" }, h("h2", { class: "sub-title grow", text: label }), button(addLabel, { sm: true, icon: "plus", onClick: onAdd })),
      items.length ? h("div", { class: `list${many ? " sortable" : ""}` }, rows) : empty(t("caps.bank.empty")),
      many ? h("p", { class: "note", text: t("caps.bank.orderHint") }) : null);
  }

  add(root,
    section("prompts", t("caps.bank.prompts"), t("caps.bank.addPrompt"), () => editPrompt(null), (item) => item.text, editPrompt),
    h("hr", { class: "divider" }),
    section("questions", t("caps.bank.questions"), t("caps.bank.addQuestion"), () => editQuestion(null),
      (item) => `${t("caps.bank.answerIs", { answer: item.answer || "—", match: t(`caps.match.${item.match}`) })} · ${item.prompt.replace(/\s+/g, " ").slice(0, 120)}`, editQuestion),
    live);
}

/* ───────── 页面 ───────── */
let switchTab = () => {};
export function mount(root) {
  initDraft();
  const offs = [];
  const tabBar = tabs({
    label: t("nav.caps"), value: draft.tab,
    items: ["run", "records", "gallery", "bank"].map((id) => ({ id, label: t(`caps.tab.${id}`) })),
    onChange: (id) => {
      draft.tab = id;
      render();
    },
  });
  const body = h("div", { class: "stack gap-12 cap-page" });
  add(root, h("div", { class: "stack gap-16" }, tabBar, body));
  let inner = [];
  function render() {
    for (const off of inner) off?.();
    inner = [];
    fill(body);
    if (!data.loaded) {
      fill(body, skeleton?.(4) || null);
      load().then(render).catch((error) => fill(body, errorState(t("err.view"), error, () => load(true).then(render))));
      return;
    }
    if (draft.tab === "gallery") galleryTab(body);
    else if (draft.tab === "records") recordsTab(body, inner);
    else if (draft.tab === "bank") bankTab(body, render);
    else runTab(body, inner);
  }
  switchTab = (id) => {
    draft.tab = id;
    tabBar.set?.(id);
    render();
  };
  render();
  offs.push(on("capsBank", (event) => {
    if (event?.bank) data.bank = event.bank;
  }));
  return () => {
    for (const off of [...inner, ...offs]) off?.();
  };
}
