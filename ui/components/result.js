// 结果区：判定横幅、声称 vs 实测、候选排名（量化刻度置信度条）、多轮标签。
import { add, h, icon } from "../dom.js";
import { t, getLang } from "../i18n.js";
import { api } from "../api.js";
import { isActive } from "../store.js";
import { lineField, ticks } from "../linefield.js";
import { verdictReason, fmtPct, fmtDate, poolNumbers, validSamples, apiLabel, clientLabel, numbersOf, protocolIssueOf } from "../format.js";
import { button, tabs, textDialog, verdictBadge } from "./ui.js";

const TOP_N = 8;

// 带动画滚到结果区顶部。不用原生 smooth：WebKit 的一些版本和“减少动态效果”下它会直接跳过去。
let glide = 0;
function scrollParent(node) {
  for (let el = node.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return el;
  }
  return document.scrollingElement || document.documentElement;
}
export function glideTo(target, duration = 520) {
  const box = scrollParent(target);
  const root = box === document.scrollingElement || box === document.documentElement;
  const top = root ? 0 : box.getBoundingClientRect().top;
  const from = box.scrollTop;
  const max = box.scrollHeight - box.clientHeight;
  const to = Math.max(0, Math.min(max, from + target.getBoundingClientRect().top - top - 12));
  if (Math.abs(to - from) < 2) return;
  cancelAnimationFrame(glide);
  // 用户自己滚动、点按或按键时立即停下，不跟用户抢。
  const stop = () => {
    cancelAnimationFrame(glide);
    glide = 0;
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) box.removeEventListener(type, stop);
  };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) box.addEventListener(type, stop, { passive: true });
  const start = performance.now();
  const ease = (x) => 1 - Math.pow(1 - x, 3);
  const step = (now) => {
    const k = Math.min(1, (now - start) / duration);
    box.scrollTop = from + (to - from) * ease(k);
    if (k < 1) glide = requestAnimationFrame(step);
    else stop();
  };
  glide = requestAnimationFrame(step);
}

const asVerdict = (value) => (value && typeof value === "object" ? value : value ? { verdict: value } : null);

function resultStage(run) {
  if (!run || isActive(run)) return null;
  if (run.verdict || run.analysis || run.error || run.protocolIssue) return "result";
  return run.status === "done" ? "unverified" : null;
}

export function protocolNotice(run) {
  const issue = protocolIssueOf(run);
  if (!issue) return null;
  const provider = run.target?.providerName || run.target?.providerId || t("detect.provider");
  const preflight = issue.stage === "configuration";
  const alternatives = (issue.available || []).filter((api) => api !== issue.api).map(apiLabel);
  return h("div", { class: "protocol-notice", role: "alert" }, icon("warn", 22),
    h("div", { class: "stack gap-4" },
      h("h3", { text: t("result.protocolTitle", { provider, api: apiLabel(issue.api) }) }),
      h("p", { text: t(preflight ? "result.protocolNotSent" : "result.protocolRejected") }),
      preflight ? h("p", { text: alternatives.length ? t("result.protocolAvailable", { apis: alternatives.join(" / ") }) : t("result.protocolChange") }) : null));
}

export async function exportRuns(ids) {
  const data = await api.exportRuns(ids);
  const text = JSON.stringify(data, null, 2);
  textDialog({ title: t("export.title"), text, note: t("export.note"), save: () => api.saveExport(ids) });
}

export function rankingList(analysis, { verdict, expanded = false, onToggle } = {}) {
  const results = analysis?.results || [];
  if (!results.length) return h("p", { class: "note", text: t("result.noRanking") });
  const shown = expanded ? results : results.slice(0, TOP_N);
  const claimedRank = verdict && "claimedRank" in verdict ? verdict.claimedRank : results.findIndex((item) => item.model === verdict?.matched?.model) + 1;
  const scored = results.some((item) => typeof item.probability === "number");
  const list = h("div", { class: "rank", role: "list" });
  shown.forEach((item, index) => {
    const p = typeof item.probability === "number" ? item.probability : null;
    const row = h("div", { class: "rank-row", role: "listitem" },
      h("span", { class: "idx", text: String(index + 1).padStart(2, "0") }),
      h("span", { class: "name ellipsis", text: item.display_name || item.model, title: item.model }),
      h("span", { class: "fam faint small ellipsis", text: item.family_name || item.family || "" }),
      scored && p !== null ? ticks(p, { count: 24 }) : h("span", {}),
      h("span", { class: "pct", text: p === null ? "—" : fmtPct(p) }));
    if (index === 0) {
      row.dataset.top = "";
      if (verdict?.verdict) row.dataset.v = verdict.verdict;
    }
    if (index + 1 === claimedRank) row.dataset.claimed = t("result.claimedTag");
    add(list, row);
  });
  if (results.length > TOP_N) {
    add(list, button(expanded ? t("result.showTop", { n: TOP_N }) : t("result.showAll", { n: results.length }),
      { variant: "ghost", sm: true, cls: "rank-more", onClick: () => onToggle?.(!expanded) }));
  }
  return list;
}

/**
 * resultPanel({ readOnly, onVerify(run) })
 * el.update(run | null)
 */
export function resultPanel({ readOnly = false, onVerify, onReveal } = {}) {
  let run = null;
  let tab = "all";
  let expanded = false;
  let lastKey = "";
  const body = h("div", { class: "panel-body" });
  const headActions = h("div", { class: "row gap-4" });
  const tabSlot = h("div", {});
  const el = h("section", { class: "panel result", "aria-label": t("result.title") },
    h("div", { class: "panel-head" }, h("h2", { class: "panel-title", text: t("result.title") }), h("span", { class: "grow" }), headActions),
    tabSlot, body);

  const keyOf = () => {
    if (!run) return "none";
    const samples = (run.rounds || []).map((round) => (round.samples || []).map((s) => (s ? s.state : "-")).join("")).join("|");
    return [run.id, run.status, tab, expanded, getLang(), run.verdict?.verdict, run.verdict?.probability, run.analysis ? 1 : 0, run.error || "", samples, run.finishedAt || "", (run.notes || []).length].join("~");
  };

  function paint() {
    const key = keyOf();
    if (key === lastKey) return;
    lastKey = key;
    headActions.replaceChildren();
    tabSlot.replaceChildren();
    body.replaceChildren();

    if (!run) {
      add(body, h("p", { class: "note", text: t("result.empty") }));
      return;
    }
    add(headActions, 
      button(t("result.export"), { sm: true, variant: "ghost", icon: "download", onClick: () => exportRuns([run.id]) }),
      readOnly ? null : h("a", { class: "btn btn-ghost btn-sm", href: `#/history/${encodeURIComponent(run.id)}` }, icon("arrow", 14), h("span", { text: t("result.openHistory") })),
    );
    const active = isActive(run);
    const { valid, total } = validSamples(run);
    const fallback = run.apiFallback?.from && run.apiFallback?.to
      ? t("result.apiFallback", { from: apiLabel(run.apiFallback.from), to: apiLabel(run.apiFallback.to) }) : "";
    const issue = protocolNotice(run);
    if (issue) {
      if (fallback) add(body, h("div", { class: "banner-line" }, icon("warn", 14), h("span", { text: fallback })));
      add(body, issue);
      return;
    }
    if (active) {
      add(body, h("p", { class: "note", text: t("result.running", { valid, total }) }));
      return;
    }
    if (run.error && !run.verdict) {
      add(body, h("div", { class: "banner-line error", role: "alert" }, icon("warn", 14), h("span", { text: run.error })));
    }

    for (const note of Array.isArray(run.notes) ? run.notes : []) {
      add(body, h("div", { class: "banner-line" }, icon("warn", 14), h("span", { text: String(note) })));
    }

    const rounds = run.rounds || [];
    const multi = rounds.length > 1;
    if (multi) {
      const topModel = run.verdict?.top?.model ?? run.analysis?.prediction ?? null;
      const agree = Number.isFinite(run.analysis?.agreement) ? Math.round(run.analysis.agreement * rounds.length)
        : run.analysis?.aggregated?.agree ?? rounds.filter((round) => round.analysis && round.analysis.prediction === topModel).length;
      add(tabSlot, h("div", { class: "row", style: "padding:0 14px" },
        tabs({
          label: t("result.rounds"), value: tab,
          items: [{ id: "all", label: t("result.round.all") }, ...rounds.map((round, i) => ({ id: i, label: t("result.round.n", { n: i + 1 }) }))],
          onChange: (next) => {
            tab = next;
            expanded = false;
            paint();
          },
        }),
        h("span", { class: "right small muted nowrap", text: topModel ? t("result.agreement", { k: agree, n: rounds.length, pct: Math.round((agree / rounds.length) * 100) }) : "" })));
    } else tab = "all";

    const round = tab === "all" ? null : rounds[tab];
    const analysis = round ? round.analysis : run.analysis;
    const verdict = asVerdict(round ? round.verdict : run.verdict);

    if (!verdict && !analysis) {
      const done = valid > 0;
      add(body, h("div", { class: "row wrap" },
        h("p", { class: "note grow", text: done ? t("result.unverified") : t("result.noSamples") }),
        done && !readOnly && onVerify ? button(t("result.verify"), { variant: "primary", onClick: () => onVerify(run) }) : null));
      return;
    }

    const v = verdict?.verdict || "none";
    const top = verdict?.top || (analysis?.results?.[0] ? { model: analysis.results[0].model, display_name: analysis.results[0].display_name, family: analysis.results[0].family } : null);
    const probability = verdict?.probability ?? analysis?.probability ?? null;
    const numbers = round ? (round.samples || []).flatMap((s) => numbersOf(s)) : poolNumbers(run);
    const topName = top?.display_name || top?.model || t("result.noTop");

    add(body, h("div", { class: "verdict-banner", dataset: { v } },
      h("div", { class: "lead" },
        verdictBadge(v, verdict?.label),
        h("div", { class: "verdict-name", text: topName })),
      h("p", { class: "verdict-reason" },
        h("span", { text: verdictReason(verdict) || t(`verdict.reason.${v}`) }),
        fallback ? h("span", { class: "verdict-fallback", text: fallback }) : null),
      h("div", { class: "verdict-field" },
        h("div", { class: "scan" }, lineField({ mode: "dist", numbers, ink: `--verdict-${v === "none" ? "unlisted" : v}`, bins: 48, pad: 4 })),
        h("div", { class: "cap" }, h("span", { text: t("result.pooled") }), h("span", { text: `n ${numbers.length}` })))));

    const matched = verdict?.matched;
    const facts = h("div", { class: "facts" },
      fact(t("result.claimed"), run.target?.model || "—", true, matched ? matched.display_name : v === "unlisted" ? t("result.claimed.unlisted") : ""),
      fact(t("result.detected"), top?.display_name || top?.model || "—", false, top?.model && top?.display_name ? top.model : ""),
      fact(t("result.confidence"), probability === null ? t("result.rankOnly") : fmtPct(probability), true,
        probability !== null && probability < 0.75 ? t("result.lowConfidence") : ""),
      fact(t("result.validSamples"), round ? `${(round.samples || []).filter((s) => s && (s.state === "done" || s.state === "capped")).length}/${(round.samples || []).length || 3}` : `${valid}/${total}`, true),
      fact(t("result.route"), `${apiLabel(run.api || run.config?.api)} · ${clientLabel(run.client || run.config?.client)}`, false,
        run.target?.route === "gateway" ? [t("kind.gateway"), run.routeCheck ? t(`result.routeCheck.${run.routeCheck.status}`) : ""].filter(Boolean).join(" · ") : run.target?.route === "direct" ? t("kind.key") : ""),
      fact(t("result.bank"), run.bank?.builtAt ? fmtDate(run.bank.builtAt) : "—", true, run.bank?.sdkVersion ? `SDK ${run.bank.sdkVersion}` : ""));
    add(body, facts);

    if (probability !== null && probability < 0.75 && verdict?.cause !== "route-mismatch") {
      add(body, h("div", { class: "note warn" }, icon("warn", 14), h("span", { text: t("result.lowConfidence.note") })));
    }
    // 路由对不上：结论已改成“未能判定”，这里补一句原来的指纹结论，方便排查。
    const original = run.routeCheck?.status === "mismatch" ? run.routeCheck.original : null;
    if (original) {
      add(body, h("div", { class: "note warn" }, icon("warn", 14), h("span", { text: t("result.routeCheck.original", {
        top: original.top || "—", pct: original.probability === null || original.probability === undefined ? "—" : fmtPct(original.probability) }) })));
    }
    add(body, rankingList(analysis, { verdict, expanded, onToggle: (next) => {
      expanded = next;
      paint();
    } }));
    add(body, h("p", { class: "disclaimer", text: t("result.disclaimer") }));
  }

  function fact(label, value, mono, sub) {
    return h("div", { class: "fact" }, h("span", { class: "label", text: label }), h("b", { class: mono ? "mono" : "", text: value }), sub ? h("span", { class: "small faint", text: sub }) : null);
  }

  // revealNew：换成另一条检测时是否滚到结果区。同一条检测出结果时总会滚过去。
  el.update = (next, { revealNew = false } = {}) => {
    const changedRun = next?.id !== run?.id;
    const stage = resultStage(next);
    const reveal = stage && (changedRun ? revealNew : stage !== resultStage(run));
    if (changedRun) {
      tab = "all";
      expanded = false;
    }
    run = next || null;
    paint();
    if (reveal) requestAnimationFrame(() => {
      if (!el.isConnected || run?.id !== next.id || resultStage(run) !== stage) return;
      glideTo(el);
      onReveal?.(run);
    });
  };
  el.refresh = () => {
    lastKey = "";
    paint();
  };
  paint();
  return el;
}
