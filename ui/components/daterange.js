// 时间区间：一排预设（今天 / 24 小时 / 7 天 / 30 天 / 全部）加一个“自定义”。
// 自定义打开一个弹层：最近 N 小时、快捷区间（昨天 / 本月 / 上个月 / 90 天）、
// 自己画的月历（先点第一天、再点最后一天）、起止时刻。月历、星期、月份名都跟界面语言走，
// 不用原生日期框（它的文字跟浏览器语言走，界面切成英文仍显示中文）。
//
// 值的形状：
//   { kind: "today" | "24h" | "7d" | "30d" | "all" }
//   { kind: "custom", spec }，spec 是下面三种之一：
//     { mode: "hours", n }                      最近 n 小时
//     { mode: "lastDays", n }                   最近 n 天
//     { mode: "days", a, b, t1, t2 }            a、b 为 yyyy-mm-dd，t1、t2 为 HH:MM（t2 可以是 24:00）
// rangeBounds(value) 在查询时才换算成毫秒，所以“今天”“最近 24 小时”总是相对现在。
import { h, icon, mount } from "../dom.js";
import { t, getLang } from "../i18n.js";
import { openPop } from "./ui.js";

const PRESETS = ["today", "24h", "7d", "30d", "all"];
const HOUR = 3600e3;
const DAY = 24 * HOUR;

const pad = (n) => String(n).padStart(2, "0");
const isoOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const dateOf = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const startOfDay = (ms) => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};
const minutesOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && total <= 24 * 60 ? total : null;
};
const atTime = (iso, hhmm) => {
  const date = dateOf(iso);
  date.setMinutes(minutesOf(hhmm) ?? 0);
  return date.getTime();
};

/** 区间换成毫秒：{ from?, to? }，from 含、to 不含。 */
export function rangeBounds(value, now = Date.now()) {
  const kind = value?.kind || "all";
  if (kind === "today") return { from: startOfDay(now) };
  if (kind === "24h") return { from: now - DAY };
  if (kind === "7d") return { from: now - 7 * DAY };
  if (kind === "30d") return { from: now - 30 * DAY };
  if (kind !== "custom" || !value.spec) return {};
  const spec = value.spec;
  if (spec.mode === "hours") return { from: now - spec.n * HOUR };
  if (spec.mode === "lastDays") return { from: now - spec.n * DAY };
  if (spec.mode === "days") return { from: atTime(spec.a, spec.t1 || "00:00"), to: atTime(spec.b, spec.t2 || "24:00") };
  return {};
}

export const rangeIsAll = (value) => !value || value.kind === "all";

// 快捷区间：都换成按天的 spec，月历上能看到选中的是哪几天。
function chipSpec(name, now = Date.now()) {
  const today = new Date(startOfDay(now));
  if (name === "yesterday") {
    const day = isoOf(new Date(today.getTime() - DAY / 2));
    return { mode: "days", a: day, b: day, t1: "00:00", t2: "24:00" };
  }
  if (name === "thisMonth") return { mode: "days", a: isoOf(new Date(today.getFullYear(), today.getMonth(), 1)), b: isoOf(today), t1: "00:00", t2: "24:00" };
  if (name === "lastMonth") {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 0);
    return { mode: "days", a: isoOf(first), b: isoOf(last), t1: "00:00", t2: "24:00" };
  }
  return { mode: "lastDays", n: 90 };
}
const sameSpec = (x, y) => Boolean(x && y) && JSON.stringify(x) === JSON.stringify(y);

function dayLabel(iso, withYear) {
  const date = dateOf(iso);
  if (getLang() === "en") {
    const text = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return withYear ? `${text}, ${date.getFullYear()}` : text;
  }
  return `${withYear ? `${date.getFullYear()}年` : ""}${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 自定义区间在按钮上的名字。 */
export function customLabel(spec) {
  if (!spec) return t("range.custom");
  if (spec.mode === "hours") return t("range.lastHours", { n: spec.n });
  if (spec.mode === "lastDays") return t("range.lastDays", { n: spec.n });
  const year = new Date().getFullYear();
  const withYear = dateOf(spec.a).getFullYear() !== year || dateOf(spec.b).getFullYear() !== year;
  const t1 = spec.t1 && spec.t1 !== "00:00" ? ` ${spec.t1}` : "";
  const t2 = spec.t2 && spec.t2 !== "24:00" ? ` ${spec.t2}` : "";
  if (spec.a === spec.b && !t1 && !t2) return dayLabel(spec.a, withYear);
  return `${dayLabel(spec.a, withYear)}${t1} – ${dayLabel(spec.b, withYear)}${t2}`;
}

function monthTitle(year, month) {
  if (getLang() === "en") return new Date(year, month, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  return `${year}年${month + 1}月`;
}

/**
 * 区间选择：value 见文件头；onChange(next) 在区间确定后调用。
 * 从自定义切回预设时，“自定义”按钮的名字恢复成“自定义”。
 */
export function dateRange({ value = { kind: "all" }, onChange }) {
  let current = value;
  let lastCustom = value.kind === "custom" ? value.spec : null; // 再打开弹层时停在上次的区间
  let handle = null;

  const el = h("div", { class: "seg range", role: "radiogroup", "aria-label": t("range.label") });
  const presetBtns = PRESETS.map((kind) => h("button", { type: "button", class: "seg-opt", role: "radio", text: t(`range.${kind}`), dataset: { value: kind } }));
  const customText = h("span", {});
  const customBtn = h("button", { type: "button", class: "seg-opt range-custom", role: "radio", "aria-haspopup": "dialog", "aria-expanded": "false" }, icon("calendar", 13), customText);
  // 弹层挂在这个包装里，左边缘始终和“自定义”按钮的左边缘对齐。
  const customWrap = h("span", { class: "range-custom-wrap" }, customBtn);

  const paint = () => {
    presetBtns.forEach((btn) => {
      const on = btn.dataset.value === current.kind;
      btn.setAttribute("aria-checked", on ? "true" : "false");
      btn.tabIndex = on ? 0 : -1;
    });
    const custom = current.kind === "custom";
    customBtn.setAttribute("aria-checked", custom ? "true" : "false");
    customBtn.tabIndex = custom ? 0 : -1;
    customText.textContent = custom ? customLabel(current.spec) : t("range.custom");
  };
  const set = (next) => {
    current = next;
    if (next.kind === "custom") lastCustom = next.spec;
    paint();
    onChange?.(next);
  };

  presetBtns.forEach((btn) => btn.addEventListener("click", () => {
    handle?.close();
    if (current.kind !== btn.dataset.value) set({ kind: btn.dataset.value });
  }));
  customBtn.addEventListener("click", () => (handle ? handle.close() : open()));
  const all = [...presetBtns, customBtn];
  all.forEach((btn, index) => btn.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    all[(index + step + all.length) % all.length].focus();
  }));

  function open() {
    const now = Date.now();
    const todayIso = isoOf(new Date(now));
    // 弹层自己的草稿：先点的那天（anchor）、悬停的那天（hover）。
    let spec = lastCustom;
    let anchor = null;
    let hover = null;
    const focusDay = spec?.mode === "days" ? dateOf(spec.b) : new Date(now);
    let year = focusDay.getFullYear();
    let month = focusDay.getMonth();

    const hint = h("div", { class: "rp-hint" });
    const hours = h("input", { class: "input rp-hours mono", type: "text", inputMode: "numeric", value: spec?.mode === "hours" ? String(spec.n) : "24", "aria-label": t("range.hoursAria") });
    const hoursRow = h("div", { class: "rp-row" }, h("span", { class: "rp-ico" }, icon("clock", 14)), hours, h("span", { class: "rp-unit", text: t("range.hoursUnit") }));
    const chips = ["yesterday", "thisMonth", "lastMonth", "90d"].map((name) => h("button", { type: "button", class: "rp-chip", text: t(`range.chip.${name}`), dataset: { name } }));
    const prev = h("button", { type: "button", class: "rp-nav", "aria-label": t("range.prevMonth") }, icon("left", 15));
    const next = h("button", { type: "button", class: "rp-nav", "aria-label": t("range.nextMonth") }, icon("right", 15));
    const title = h("div", { class: "rp-title" });
    const grid = h("div", { class: "rp-grid", role: "grid" });
    const t1 = h("input", { class: "input rp-time mono", type: "text", inputMode: "numeric", value: spec?.mode === "days" ? spec.t1 : "00:00", "aria-label": t("range.timeFrom") });
    const t2 = h("input", { class: "input rp-time mono", type: "text", inputMode: "numeric", value: spec?.mode === "days" ? spec.t2 : "24:00", "aria-label": t("range.timeTo") });
    const pop = h("div", { class: "pop range-pop", role: "dialog", "aria-label": t("range.custom") },
      hint, hoursRow, h("div", { class: "rp-chips" }, chips),
      h("div", { class: "rp-cal" }, h("div", { class: "rp-head" }, prev, title, next), grid),
      h("div", { class: "rp-row rp-times" }, h("span", { class: "rp-ico" }, icon("clock", 14)), t1, h("span", { class: "rp-dash", text: "–" }), t2));

    const apply = (nextSpec) => {
      spec = nextSpec;
      anchor = null;
      set({ kind: "custom", spec: nextSpec });
      render();
    };
    const range = () => {
      if (anchor) {
        const other = hover || anchor;
        return anchor <= other ? [anchor, other] : [other, anchor];
      }
      return spec?.mode === "days" ? [spec.a, spec.b] : null;
    };

    function render() {
      hint.textContent = anchor ? t("range.hintLast") : t("range.hintFirst");
      chips.forEach((chip) => chip.setAttribute("aria-pressed", sameSpec(spec, chipSpec(chip.dataset.name, now)) ? "true" : "false"));
      title.textContent = monthTitle(year, month);
      next.disabled = year > new Date(now).getFullYear() || (year === new Date(now).getFullYear() && month >= new Date(now).getMonth());
      const weekdays = t("range.weekdays").split(",");
      const first = new Date(year, month, 1);
      const lead = (first.getDay() + 6) % 7; // 周一开头
      const days = new Date(year, month + 1, 0).getDate();
      const span = range();
      const cells = weekdays.map((name) => h("div", { class: "rp-wd", role: "columnheader", text: name }));
      for (let i = 0; i < lead; i++) cells.push(h("div", { class: "rp-day is-blank" }));
      for (let d = 1; d <= days; d++) {
        const iso = `${year}-${pad(month + 1)}-${pad(d)}`;
        const future = iso > todayIso;
        const inSpan = span && iso >= span[0] && iso <= span[1];
        const cls = ["rp-day"];
        if (iso === todayIso) cls.push("is-today");
        if (inSpan) cls.push("in-range");
        if (span && iso === span[0]) cls.push("is-start");
        if (span && iso === span[1]) cls.push("is-end");
        const cell = h("button", { type: "button", class: cls.join(" "), text: String(d), disabled: future, "aria-label": dayLabel(iso, true), "aria-selected": inSpan ? "true" : "false", dataset: { iso } });
        cells.push(cell);
      }
      mount(grid, cells);
    }

    grid.addEventListener("click", (event) => {
      const cell = event.target.closest(".rp-day[data-iso]");
      if (!cell || cell.disabled) return;
      const iso = cell.dataset.iso;
      if (!anchor) {
        anchor = iso;
        hover = iso;
        render();
        return;
      }
      const [a, b] = anchor <= iso ? [anchor, iso] : [iso, anchor];
      apply({ mode: "days", a, b, t1: minutesOf(t1.value) !== null ? t1.value.trim() : "00:00", t2: minutesOf(t2.value) !== null ? t2.value.trim() : "24:00" });
    });
    grid.addEventListener("pointerover", (event) => {
      const cell = event.target.closest(".rp-day[data-iso]");
      if (!anchor || !cell || cell.disabled || cell.dataset.iso === hover) return;
      hover = cell.dataset.iso;
      render();
    });
    prev.addEventListener("click", () => {
      month -= 1;
      if (month < 0) { month = 11; year -= 1; }
      render();
    });
    next.addEventListener("click", () => {
      month += 1;
      if (month > 11) { month = 0; year += 1; }
      render();
    });
    chips.forEach((chip) => chip.addEventListener("click", () => {
      const nextSpec = chipSpec(chip.dataset.name, now);
      if (nextSpec.mode === "days") {
        const end = dateOf(nextSpec.b);
        year = end.getFullYear();
        month = end.getMonth();
        t1.value = "00:00";
        t2.value = "24:00";
      }
      apply(nextSpec);
    }));
    const commitHours = () => {
      const n = Number(hours.value.trim());
      if (!Number.isInteger(n) || n < 1 || n > 24 * 365) {
        hours.setAttribute("aria-invalid", "true");
        return;
      }
      hours.removeAttribute("aria-invalid");
      apply({ mode: "hours", n });
    };
    hours.addEventListener("keydown", (event) => {
      if (event.key === "Enter") commitHours();
    });
    hours.addEventListener("change", commitHours);
    // 改起止时刻：已经选了日期就立刻生效；格式不对标红、不生效。
    const commitTime = (input) => {
      if (minutesOf(input.value) === null) {
        input.setAttribute("aria-invalid", "true");
        return;
      }
      input.removeAttribute("aria-invalid");
      const [hh, mm] = input.value.trim().split(":");
      input.value = `${pad(Number(hh))}:${mm}`;
      if (spec?.mode !== "days") return;
      const nextSpec = { ...spec, t1: minutesOf(t1.value) !== null ? t1.value : spec.t1, t2: minutesOf(t2.value) !== null ? t2.value : spec.t2 };
      if (atTime(nextSpec.a, nextSpec.t1) >= atTime(nextSpec.b, nextSpec.t2)) {
        input.setAttribute("aria-invalid", "true");
        return;
      }
      apply(nextSpec);
    };
    for (const input of [t1, t2]) {
      input.addEventListener("change", () => commitTime(input));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") commitTime(input);
      });
    }
    pop.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      handle?.close();
      customBtn.focus();
    });

    handle = openPop(customBtn, pop, { matchWidth: false, align: "left", fit: false, inside: customWrap, onClose: () => {
      handle = null;
      customBtn.setAttribute("aria-expanded", "false");
    } });
    customBtn.setAttribute("aria-expanded", "true");
    render();
    handle.place();
  }

  add(el);
  paint();
  el.set = (next) => {
    current = next;
    paint();
  };
  return el;

  function add(root) {
    root.append(...presetBtns, customWrap);
  }
}
