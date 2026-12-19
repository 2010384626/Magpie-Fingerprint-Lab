// DOM 小工具：h() 建节点、icon() 画内联 SVG。不用 innerHTML，不写内联事件（CSP）。

const PROPS = new Set([
  "value", "checked", "disabled", "hidden", "tabIndex", "type", "href", "id", "title", "placeholder", "name",
  "min", "max", "step", "rows", "readOnly", "selected", "htmlFor", "open", "indeterminate", "colSpan",
  "autocomplete", "spellcheck", "required", "multiple", "inputMode", "maxLength",
]);

function append(el, kid) {
  if (kid === null || kid === undefined || kid === false || kid === true) return;
  if (Array.isArray(kid)) {
    for (const item of kid) append(el, item);
    return;
  }
  el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
}

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = String(value);
      else if (key === "style") {
        if (typeof value === "string") el.style.cssText = value;
        else for (const [name, v] of Object.entries(value)) {
          if (name.startsWith("--")) el.style.setProperty(name, v);
          else el.style[name] = v;
        }
      } else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (PROPS.has(key)) el[key] = value;
      else el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  append(el, kids);
  return el;
}

/** 和原生 append 一样，但跳过 null / undefined / false，并摊平数组。 */
export function add(el, ...kids) {
  append(el, kids);
  return el;
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

export function mount(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [key, value] of Object.entries(attrs)) if (value !== null && value !== undefined) el.setAttribute(key, String(value));
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

// 24 格线性图标，统一 1.6 线宽。
const ICONS = {
  sun: "M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8zM12 2.5v2M12 19.5v2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M2.5 12h2M19.5 12h2M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
  monitor: "M4 5h16v11H4zM9 20h6M12 16v4",
  check: "M5 12.5l4.5 4.5L19 7.5",
  calendar: "M5 6h14v14H5zM5 10h14M9 4v4M15 4v4",
  clock: "M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM12 8v4.5l3 2",
  x: "M6 6l12 12M18 6L6 18",
  copy: "M9 9h10v11H9zM5 15V4h10",
  refresh: "M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6",
  plus: "M12 5v14M5 12h14",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4",
  play: "M8 5.5l10.5 6.5L8 18.5z",
  stop: "M7 7h10v10H7z",
  warn: "M12 4l9 16H3zM12 10v5M12 17.6v.01",
  down: "M6 9l6 6l6-6",
  up: "M6 15l6-6l6 6",
  right: "M9 6l6 6l-6 6",
  left: "M15 6l-6 6l6 6",
  eye: "M2 12s3.6-7 10-7s10 7 10 7s-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z",
  eyeoff: "M2 12s3.6-7 10-7s10 7 10 7s-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM4 4l16 16",
  download: "M12 4v11M7 11l5 5l5-5M5 20h14",
  arrow: "M5 12h14M13 6l6 6l-6 6",
  edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  detect: "M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M9 9.5v5M12 7.5v9M15 10.5v3",
  board: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  caps: "M4 18a8 8 0 1 1 16 0M12 18l3.5-5M7 14.5l-1.5-.8M17 14.5l1.5-.8M12 10V8.5",
  history: "M4 6h16M4 12h16M4 18h10",
  schedules: "M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM12 8v4l3 2",
  settings: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
  trend: "M5 19v-8M9.5 19V5M14 19v-6M18.5 19V9",
  compare: "M5 8h10M12 5l3 3l-3 3M19 16H9M12 13l-3 3l3 3",
  bank: "M4 20h16M6 20V10M10 20V10M14 20V10M18 20V10M3 10l9-6l9 6z",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  // 判定字形
  "v-match": "M5 12.5l4.5 4.5L19 7.5",
  "v-weak": "M4.5 9.5c2.4-2.6 5-2.6 7.5 0s5.1 2.6 7.5 0M4.5 15.5c2.4-2.6 5-2.6 7.5 0s5.1 2.6 7.5 0",
  "v-family": "M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM12 4v16",
  "v-mismatch": "M6 6l12 12M18 6L6 18",
  "v-unlisted": "M9 9.2a3 3 0 1 1 4.6 2.5c-1 .7-1.6 1.3-1.6 2.6M12 17.8v.01",
  "v-failed": "M12 5v9M12 17.8v.01",
  "v-none": "M6 12h12",
};

// 由圆点组成的图标（⋮ 菜单、拖动手柄）：用粗一点的圆头短线画点。
const DOTS = {
  more: "M12 5.5v.01M12 12v.01M12 18.5v.01",
  grip: "M9 6v.01M15 6v.01M9 12v.01M15 12v.01M9 18v.01M15 18v.01",
};

export function icon(name, size = 16) {
  const dots = DOTS[name];
  const el = svg("svg", { viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor",
    "stroke-width": dots ? 2.6 : 1.7, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon" });
  el.append(svg("path", { d: dots || ICONS[name] || ICONS["v-none"] }));
  return el;
}

// 产品标识：七根竖线，四档线宽，拱成指纹的一段。静态，不做动画。
export function brandMark(size = 22) {
  const el = svg("svg", { viewBox: "0 0 22 22", width: size, height: size, "aria-hidden": "true", class: "mark" });
  const cols = [
    [2, 9, 13, 1, 0.45], [5, 6, 16, 2, 0.7], [8.5, 4, 18, 3, 0.9], [12.5, 3, 19, 4, 1],
    [16, 5, 17, 2, 0.7], [18.6, 8, 14, 1, 0.45], [20.6, 10.5, 11.5, 1, 0.3],
  ];
  for (const [x, y1, y2, w, o] of cols) {
    el.append(svg("rect", { x: x - w / 2, y: y1, width: w, height: y2 - y1, fill: "currentColor", opacity: o }));
  }
  return el;
}

export function on(target, type, fn, options) {
  target.addEventListener(type, fn, options);
  return () => target.removeEventListener(type, fn, options);
}
