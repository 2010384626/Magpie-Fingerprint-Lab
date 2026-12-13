// 样本卡片：提示词 + 回复（等待线场 → 实时分布线场 + 数字流）+ 底部统计行。
import { h, icon } from "../dom.js";
import { t } from "../i18n.js";
import { LineField } from "../linefield.js";
import { sampleStatus, isLiveStatus, isFailedSample, numbersOf, statsLine, langName } from "../format.js";
import { button, menuButton, copyText, statusBadge } from "./ui.js";

/**
 * sampleCard({ index, readOnly, actions })
 *   actions: { swapPrompt(index), resample(index), canSwap(index), canResample(index) }
 * el.update({ challenge, sample })
 */
export function sampleCard({ index, readOnly = false, actions = {} }) {
  let challenge = null;
  let sample = null;
  let timer = 0;
  let open = false;

  const badgeSlot = h("span", {});
  // 自动重试过的样本在标题旁标出次数；悬停看每次重试前的错误。
  const retryChip = h("span", { class: "chip small", hidden: true });
  const errorMessage = () => sample?.error || (sampleStatus(sample) === "short" ? t("sample.shortNote", { n: sample.count ?? 0 }) : "");
  const copyableReply = () => sample?.rawText || sample?.text || (isFailedSample(sample) ? errorMessage() : "");
  const menu = menuButton({
    title: t("sample.menu"),
    items: () => [
      readOnly ? null : { label: t("sample.swapPrompt"), icon: "refresh", disabled: !actions.canSwap?.(index), onSelect: () => actions.swapPrompt?.(index) },
      readOnly ? null : { label: t(!sample || isFailedSample(sample) ? "sample.submit" : "sample.resample"), icon: "play", disabled: !actions.canResample?.(index), onSelect: () => actions.resample?.(index) },
      { label: t("sample.copyReply"), icon: "copy", disabled: !copyableReply(), onSelect: () => copyText(copyableReply(), { title: t("sample.copyReply") }) },
    ],
  });

  const langChip = h("span", { class: "chip lang" });
  const expected = h("span", { class: "mono small faint" });
  const promptEl = h("p", { class: "scard-prompt" });
  const expandBtn = button(t("common.expand"), { sm: true, variant: "ghost", onClick: () => {
    open = !open;
    promptEl.classList.toggle("open", open);
    expandBtn.setAttribute("aria-expanded", open ? "true" : "false");
    expandBtn.querySelector("span").textContent = open ? t("common.collapse") : t("common.expand");
  } });
  expandBtn.setAttribute("aria-expanded", "false");
  const copyBtn = button("", { icon: "copy", sm: true, variant: "ghost", title: t("sample.copyPrompt"), onClick: () => copyText(challenge?.prompt || "", { title: t("sample.copyPrompt") }) });

  const canvas = document.createElement("canvas");
  const readout = h("span", {});
  const field = new LineField(canvas, {
    mode: "idle", seed: 3 + index * 13,
    onHover: (col) => {
      if (col < 0 || field.o.mode !== "dist") {
        readout.textContent = "";
        return;
      }
      const bins = field.geo?.n || 71;
      const size = 355 / bins;
      const from = Math.floor(col * size) + 1;
      const to = Math.min(355, Math.floor((col + 1) * size));
      const n = (field.o.numbers || []).filter((v) => v >= from && v <= to).length;
      readout.textContent = `x ${from}–${to} · n ${n}`;
    },
  });
  const idleTag = h("div", { class: "idle-tag" }, h("span", {}));
  const axis = h("div", { class: "axis" }, h("span", { text: "1" }), readout, h("span", { text: "355" }));
  const box = h("div", { class: "field-box" }, canvas, axis, idleTag);
  const nums = h("div", { class: "scard-nums", tabIndex: 0, role: "group", "aria-label": t("sample.reply") });
  const err = h("div", { class: "scard-err", role: "alert", hidden: true });
  const warn = h("div", { class: "note warn", hidden: true }, icon("warn", 14), h("span", { text: t("sample.anomalous") }));
  const stats = h("span", { class: "grow" });
  const retry = button(t("common.retry"), { sm: true, variant: "ghost", icon: "refresh", title: t("sample.submit"), onClick: () => actions.resample?.(index) });
  const meta = h("span", { class: "mono small faint ellipsis" });

  const el = h("article", { class: "scard", "aria-label": t("sample.title", { n: index + 1 }) },
    h("header", { class: "scard-head" }, h("h3", { text: t("sample.title", { n: index + 1 }) }), badgeSlot, retryChip, h("span", { class: "grow" }), menu),
    h("div", { class: "scard-body" },
      h("section", { class: "scard-sec" },
        h("div", { class: "scard-sec-head" }, h("span", { class: "label", text: t("sample.prompt") }), langChip, expected, h("span", { class: "grow" }), copyBtn, expandBtn),
        promptEl),
      h("section", { class: "scard-sec" },
        h("div", { class: "scard-sec-head" }, h("span", { class: "label", text: t("sample.reply") }), h("span", { class: "grow" }), meta),
        box, nums, err, warn)),
    h("footer", { class: "scard-foot" }, stats, retry));

  function paintStats() {
    stats.textContent = (sample && statsLine(sample)) || t("sample.noStats");
  }

  function paint() {
    const status = sampleStatus(sample);
    const live = isLiveStatus(status);
    badgeSlot.replaceChildren(statusBadge(status, t(`sample.status.${status}`)));
    const retried = Number(sample?.retries) || 0;
    retryChip.hidden = !retried;
    retryChip.textContent = retried ? t("sample.retried", { n: retried }) : "";
    const reasons = Array.isArray(sample?.retryErrors) ? sample.retryErrors : sample?.retryError ? [sample.retryError] : [];
    retryChip.title = reasons.map((reason, i) => `${i + 1}. ${reason}`).join("\n");

    langChip.textContent = challenge ? langName(challenge.lang) : "";
    langChip.hidden = !challenge;
    const want = challenge?.expected_count ?? sample?.expectedCount ?? null;
    expected.textContent = want ? t("sample.expected", { n: want }) : "";
    promptEl.textContent = challenge?.prompt || t("sample.noPrompt");
    copyBtn.disabled = !challenge?.prompt;
    expandBtn.disabled = !challenge?.prompt;

    const numbers = numbersOf(sample);
    if (!numbers.length && (status === "idle" || live)) {
      field.set({ mode: "idle", numbers: [], live: false });
      idleTag.hidden = false;
      idleTag.firstChild.textContent = live && retried ? t("sample.retrying", { n: retried }) : status === "idle" ? t("sample.waiting") : status === "requesting" ? t("sample.requesting") : t("sample.firstToken");
      axis.hidden = true;
    } else {
      // 结束了但一个数字都没有（出错 / 被拒）时，留一张空网格。
      field.set({ mode: "dist", numbers, live: status === "streaming" });
      idleTag.hidden = true;
      axis.hidden = false;
    }

    const text = sample ? (sample.text ?? sample.rawText ?? "") : "";
    if (nums.textContent !== text) {
      const stick = nums.scrollTop + nums.clientHeight >= nums.scrollHeight - 24;
      nums.textContent = text;
      if (live && stick) nums.scrollTop = nums.scrollHeight;
    }
    const failed = status === "error" || status === "short";
    const message = errorMessage();
    err.hidden = !(failed && message);
    err.textContent = failed ? message : "";
    const odd = Boolean(sample?.anomalous);
    warn.hidden = !odd;
    if (odd) el.dataset.warn = "";
    else delete el.dataset.warn;

    const bits = [];
    if (sample?.responseModel) bits.push(sample.responseModel);
    if (typeof sample?.httpStatus === "number" && sample.httpStatus >= 400) bits.push(`HTTP ${sample.httpStatus}`);
    meta.textContent = bits.join(" · ");
    meta.title = sample?.responseModel ? t("sample.responseModel") : "";

    paintStats();
    clearInterval(timer);
    timer = 0;
    if (live) {
      timer = setInterval(() => {
        if (!el.isConnected) {
          clearInterval(timer);
          timer = 0;
          return;
        }
        paintStats();
      }, 200);
    }
  }

  el.update = (next = {}) => {
    if ("readOnly" in next) readOnly = next.readOnly;
    if ("challenge" in next) challenge = next.challenge || null;
    if ("sample" in next) sample = next.sample || null;
    paint();
    el.refreshActions();
  };
  el.refreshActions = () => {
    retry.hidden = readOnly || !isFailedSample(sample);
    retry.disabled = retry.hidden || !actions.canResample?.(index);
    menu.refreshDisabled?.();
  };
  paint();
  el.refreshActions();
  return el;
}
