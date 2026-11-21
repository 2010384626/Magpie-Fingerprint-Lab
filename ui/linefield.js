// 量化线场：Canvas 2D。所有数据墨迹都是竖线，线宽只有四档，没有连续线宽、没有模糊。
//   dist     一条样本的数字分布（355 个取值分箱成列），取样时实时长出来
//   idle     等待取样的占位：四档竖线的种子噪声缓慢下移
//   compare  两个分布叠在一张网格上：A 朝上，B 镜像朝下
//   strip    12–24 列的小条（看板色块、表格行）
//   timeline 趋势：每次检测一根线，高度 = 置信度，颜色 = 判定
//   hours    24 列小时热力
// 墨色从 CSS 变量读，主题切换后调用 refreshLineFields() 重读。
import { svg } from "./dom.js";

export const WEIGHTS = [1, 2, 3, 4];
export const ALPHAS = [0.3, 0.58, 0.86, 1];
// 时间线的线更少更稀：「一致」加粗到 2px 以便看清，仍比「不符」的 4px 细一截。
const TIMELINE_WEIGHTS = [2, 2.5, 3, 4];
const TIMELINE_ALPHAS = [0.62, 0.72, 0.86, 1];
const VALUE_MAX = 355;
const MONO = '10px ui-monospace, "JetBrains Mono", "Cascadia Code", Consolas, monospace';

const fields = new Set();
const reducedQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const reduced = () => Boolean(reducedQuery?.matches);

// 共享的种子噪声格（xorshift，种子 7319）；动画里不调 Math.random。
const LATTICE = 128;
const lattice = (() => {
  const out = new Float32Array(LATTICE * LATTICE);
  let s = 7319;
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    out[i] = (s / 4294967295) * 2 - 1;
  }
  return out;
})();
const smooth = (v) => v * v * (3 - 2 * v);
function noise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = smooth(x - xi), fy = smooth(y - yi);
  const at = (a, b) => lattice[(((b % LATTICE) + LATTICE) % LATTICE) * LATTICE + (((a % LATTICE) + LATTICE) % LATTICE)];
  const top = at(xi, yi) * (1 - fx) + at(xi + 1, yi) * fx;
  const bottom = at(xi, yi + 1) * (1 - fx) + at(xi + 1, yi + 1) * fx;
  return top * (1 - fy) + bottom * fy;
}

const ro = typeof ResizeObserver === "function" ? new ResizeObserver((entries) => {
  for (const entry of entries) entry.target.__lf?.resize();
}) : null;
const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const field = entry.target.__lf;
    if (!field) continue;
    field.visible = entry.isIntersecting;
    if (field.visible) field.draw();
  }
  kick();
}) : null;

let raf = 0;
function frame(ts) {
  raf = 0;
  if (document.hidden || reduced()) return;
  let any = false;
  for (const field of fields) {
    if (!field.animated || !field.visible) continue;
    if (!field.canvas.isConnected) continue;
    any = true;
    if (ts - field.lastTs >= field.interval) {
      field.lastTs = ts;
      field.draw(ts);
    }
  }
  if (any) raf = requestAnimationFrame(frame);
}
function kick() {
  if (!raf && !document.hidden && !reduced()) raf = requestAnimationFrame(frame);
}
document.addEventListener("visibilitychange", kick);
reducedQuery?.addEventListener?.("change", () => {
  for (const field of fields) field.draw();
  kick();
});

export function refreshLineFields() {
  for (const field of [...fields]) {
    if (!field.canvas.isConnected) {
      // 视图换掉后画布已经不在文档里：顺手回收。
      field.destroy();
      continue;
    }
    field.inks = null;
    field.draw();
  }
}

// 回收不在文档里的线场（视图切换后调用）。
export function sweepLineFields() {
  for (const field of [...fields]) if (!field.canvas.isConnected) field.destroy();
}

function levelOf(ratio) {
  if (ratio <= 0) return -1;
  if (ratio < 0.25) return 0;
  if (ratio < 0.5) return 1;
  if (ratio < 0.8) return 2;
  return 3;
}

export function binCounts(numbers, bins) {
  const out = new Array(bins).fill(0);
  const size = VALUE_MAX / bins;
  for (const n of numbers || []) {
    if (!(n >= 1 && n <= VALUE_MAX)) continue;
    out[Math.min(bins - 1, Math.floor((n - 1) / size))] += 1;
  }
  return out;
}

export class LineField {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.o = { mode: "dist", ...options };
    this.visible = true;
    this.inks = null;
    this.w = 0;
    this.h = 0;
    this.dpr = 0;
    this.hoverCol = -1;
    this.lastTs = 0;
    canvas.__lf = this;
    canvas.classList.add("lf");
    if (!canvas.hasAttribute("role")) canvas.setAttribute("aria-hidden", "true");
    fields.add(this);
    ro?.observe(canvas);
    io?.observe(canvas);
    if (this.o.onHover || this.o.onPick) this.bindPointer();
    this.resize();
    if (this.animated) kick();
  }

  get animated() {
    return this.o.mode === "idle";
  }

  // 等待态漂移很慢，12fps 足够，也省电。
  get interval() {
    return 80;
  }

  set(patch) {
    const before = this.animated;
    Object.assign(this.o, patch);
    this.draw();
    if (this.animated && !before) kick();
  }

  bindPointer() {
    const at = (event) => {
      const rect = this.canvas.getBoundingClientRect();
      const geo = this.geo;
      if (!geo || !rect.width) return -1;
      const x = event.clientX - rect.left;
      const col = Math.round((x - geo.x0) / geo.pitch);
      return col >= 0 && col < geo.n ? col : -1;
    };
    this.canvas.addEventListener("pointermove", (event) => {
      const col = at(event);
      if (col === this.hoverCol) return;
      this.hoverCol = col;
      this.o.onHover?.(col);
      this.draw();
    });
    this.canvas.addEventListener("pointerleave", () => {
      this.hoverCol = -1;
      this.o.onHover?.(-1);
      this.draw();
    });
    if (this.o.onPick) {
      this.canvas.style.cursor = "pointer";
      this.canvas.addEventListener("click", (event) => {
        const col = at(event);
        if (col >= 0) this.o.onPick(col);
      });
    }
  }

  resize() {
    const canvas = this.canvas;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (!w || !h) return;
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    this.draw();
  }

  ink(name) {
    if (!this.inks) this.inks = new Map();
    let value = this.inks.get(name);
    if (!value) {
      value = getComputedStyle(this.canvas).getPropertyValue(name).trim() || "#888";
      this.inks.set(name, value);
    }
    return value;
  }

  // 一根竖线：x 为列中心，从 y1 到 y0（y0 在下），按档位取线宽和不透明度，分节画。
  column(ctx, x, y0, y1, level, color, scale = 1, seg = 5, gap = 1, weights = WEIGHTS, alphas = ALPHAS) {
    const width = Math.max(1 / this.dpr, weights[level] * scale);
    const left = Math.round((x - width / 2) * this.dpr) / this.dpr;
    ctx.globalAlpha = alphas[level];
    ctx.fillStyle = color;
    if (!seg) {
      ctx.fillRect(left, y1, width, y0 - y1);
      return;
    }
    for (let y = y0; y - 0.5 > y1; y -= seg + gap) {
      const top = Math.max(y1, y - seg);
      ctx.fillRect(left, top, width, y - top);
    }
  }

  draw(ts) {
    if (!this.canvas.isConnected) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (dpr !== this.dpr || this.canvas.clientWidth !== this.w || this.canvas.clientHeight !== this.h) {
      // 只改了像素密度时 ResizeObserver 不会触发：这里补一次。
      this.w = 0;
      this.resize();
      if (!this.w) return;
    }
    if (!this.w || !this.h) return;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.globalAlpha = 1;
    const mode = this.o.mode;
    if (mode === "idle") this.drawIdle(ctx, ts);
    else if (mode === "compare") this.drawCompare(ctx);
    else if (mode === "strip") this.drawStrip(ctx);
    else if (mode === "timeline") this.drawTimeline(ctx);
    else if (mode === "hours") this.drawHours(ctx);
    else this.drawDist(ctx);
    ctx.globalAlpha = 1;
  }

  layout(n, pad = 8) {
    const inner = this.w - pad * 2;
    const pitch = inner / n;
    const geo = { n, pitch, x0: pad + pitch / 2, scale: Math.min(1, Math.max(0.5, pitch / 5.5)) };
    this.geo = geo;
    return geo;
  }

  drawDist(ctx) {
    const { w, h } = this;
    const numbers = this.o.numbers || [];
    const bins = this.o.bins || (w >= 300 ? 71 : w >= 150 ? 36 : 24);
    const counts = binCounts(numbers, bins);
    const geo = this.layout(bins, this.o.pad ?? 8);
    const inkName = this.o.ink || "--line-ink";
    const ink = this.ink(inkName);
    const grid = this.ink("--grid");
    const top = this.o.live || this.hoverCol >= 0 ? 16 : 6;
    const base = h - 4;
    const seg = h < 48 ? 4 : 5;
    const span = base - top;
    const max = Math.max(4, ...counts);
    // 列网格：每一列都有一段最细的底线。
    ctx.globalAlpha = 1;
    ctx.fillStyle = grid;
    for (let i = 0; i < bins; i++) {
      const x = Math.round((geo.x0 + i * geo.pitch - 0.5) * this.dpr) / this.dpr;
      ctx.fillRect(x, base - 2, 1, 2);
    }
    for (let i = 0; i < bins; i++) {
      if (!counts[i]) continue;
      const ratio = counts[i] / max;
      const height = Math.max(seg, Math.round((ratio * span) / (seg + 1)) * (seg + 1));
      this.column(ctx, geo.x0 + i * geo.pitch, base - 3, Math.max(top, base - 3 - height), levelOf(ratio), ink, geo.scale, seg, 1);
    }
    let mark = -1;
    let text = "";
    if (this.hoverCol >= 0) {
      mark = this.hoverCol;
    } else if (this.o.live && numbers.length) {
      const last = numbers[numbers.length - 1];
      mark = Math.min(bins - 1, Math.floor((last - 1) / (VALUE_MAX / bins)));
      text = String(last);
    }
    if (mark >= 0) this.bracket(ctx, geo.x0 + mark * geo.pitch, top - 3, base + 1, Math.max(7, geo.pitch + 3), text);
  }

  // 检测蓝角标 + 等宽坐标：唯一的叠加装饰。
  bracket(ctx, x, y1, y2, width, text) {
    const blue = this.ink("--detect");
    const half = width / 2;
    const left = Math.round(x - half) + 0.5;
    const right = Math.round(x + half) + 0.5;
    const tick = 3;
    ctx.globalAlpha = 1;
    ctx.strokeStyle = blue;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const [cx, dx] of [[left, tick], [right, -tick]]) {
      ctx.moveTo(cx + dx, y1 + 0.5); ctx.lineTo(cx, y1 + 0.5); ctx.lineTo(cx, y1 + 0.5 + tick);
      ctx.moveTo(cx + dx, y2 - 0.5); ctx.lineTo(cx, y2 - 0.5); ctx.lineTo(cx, y2 - 0.5 - tick);
    }
    ctx.stroke();
    if (text) {
      ctx.font = MONO;
      ctx.fillStyle = blue;
      ctx.textBaseline = "alphabetic";
      const tw = ctx.measureText(text).width;
      const tx = Math.min(this.w - tw - 4, Math.max(4, x - tw / 2));
      ctx.fillText(text, tx, y1 - 3);
    }
  }

  drawIdle(ctx, ts) {
    const { w, h } = this;
    const pitch = 7;
    const cols = Math.max(4, Math.floor((w - 8) / pitch));
    const x0 = (w - (cols - 1) * pitch) / 2;
    const seg = 9;
    const rows = Math.ceil(h / (seg + 2));
    const time = reduced() || !ts ? 0 : ts / 1000;
    const seed = this.o.seed || 3;
    const ink = this.ink(this.o.ink || "--line-ink");
    const dim = this.o.dim ?? 0.5;
    const buckets = [[], [], [], []];
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        const v = noise(c * 0.15 + seed * 7.3, r * 0.16 - time * 0.17) * 0.5 + 0.5;
        const level = v < 0.44 ? 0 : v < 0.58 ? 1 : v < 0.72 ? 2 : 3;
        buckets[level].push(c, r);
      }
    }
    ctx.fillStyle = ink;
    for (let level = 0; level < 4; level++) {
      const list = buckets[level];
      const width = WEIGHTS[level];
      ctx.globalAlpha = ALPHAS[level] * dim;
      for (let i = 0; i < list.length; i += 2) {
        const x = Math.round(x0 + list[i] * pitch - width / 2);
        ctx.fillRect(x, list[i + 1] * (seg + 2) + 1, width, seg);
      }
    }
  }

  drawCompare(ctx) {
    const { w, h } = this;
    const bins = w >= 320 ? 71 : 36;
    const a = binCounts(this.o.a || [], bins);
    const b = binCounts(this.o.b || [], bins);
    const sumA = a.reduce((x, y) => x + y, 0) || 1;
    const sumB = b.reduce((x, y) => x + y, 0) || 1;
    const fa = a.map((v) => v / sumA);
    const fb = b.map((v) => v / sumB);
    const max = Math.max(0.0001, ...fa, ...fb);
    const geo = this.layout(bins, 10);
    const mid = Math.round(h / 2);
    const span = mid - 16;
    const seg = 5;
    const inkA = this.ink("--line-ink");
    const inkB = this.ink("--line-ink-2");
    const grid = this.ink("--grid");
    ctx.fillStyle = grid;
    for (let i = 0; i < bins; i++) {
      const x = Math.round((geo.x0 + i * geo.pitch - 0.5) * this.dpr) / this.dpr;
      ctx.fillRect(x, mid - 1, 1, 2);
    }
    for (let i = 0; i < bins; i++) {
      const x = geo.x0 + i * geo.pitch;
      if (fa[i] > 0) {
        const ratio = fa[i] / max;
        const height = Math.max(seg, Math.round((ratio * span) / (seg + 1)) * (seg + 1));
        this.column(ctx, x, mid - 3, mid - 3 - height, levelOf(ratio), inkA, geo.scale, seg, 1);
      }
      if (fb[i] > 0) {
        const ratio = fb[i] / max;
        const height = Math.max(seg, Math.round((ratio * span) / (seg + 1)) * (seg + 1));
        const width = Math.max(1 / this.dpr, WEIGHTS[levelOf(ratio)] * geo.scale);
        const left = Math.round((x - width / 2) * this.dpr) / this.dpr;
        ctx.globalAlpha = ALPHAS[levelOf(ratio)];
        ctx.fillStyle = inkB;
        for (let y = mid + 3; y + 0.5 < mid + 3 + height; y += seg + 1) ctx.fillRect(left, y, width, Math.min(seg, mid + 3 + height - y));
      }
    }
    if (this.hoverCol >= 0) this.bracket(ctx, geo.x0 + this.hoverCol * geo.pitch, 6, h - 6, Math.max(7, geo.pitch + 3), "");
  }

  // columns: [{ level: 0–4 (0 = 空位), tall?: 0–1, ink?: '--css-var' }]
  drawStrip(ctx) {
    const { w, h } = this;
    const columns = this.o.columns || [];
    const n = Math.max(1, this.o.slots || columns.length);
    const geo = this.layout(n, this.o.pad ?? 4);
    const defaultInk = this.o.ink || "--line-ink";
    const grid = this.ink("--grid");
    const base = h - 2;
    const top = 2;
    const offset = n - columns.length; // 靠右对齐：最新的在最右
    for (let i = 0; i < n; i++) {
      const col = columns[i - offset];
      const x = geo.x0 + i * geo.pitch;
      if (!col || !col.level) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = grid;
        ctx.fillRect(Math.round(x - 0.5), base - Math.max(3, (base - top) * 0.22), 1, Math.max(3, (base - top) * 0.22));
        continue;
      }
      const tall = col.tall ?? 1;
      this.column(ctx, x, base, base - Math.max(4, (base - top) * tall), col.level - 1, this.ink(col.ink || defaultInk), Math.min(1, geo.pitch / 6), this.o.seg ?? 6, 1);
    }
  }

  // points: [{ p: 0–1 | null, ink: '--css-var', level: 1–4 }]，最新的在最右。
  drawTimeline(ctx) {
    const { w, h } = this;
    const points = this.o.points || [];
    const pad = 10;
    const maxCols = Math.floor((w - pad * 2) / 5);
    const shown = points.slice(-maxCols);
    this.shownOffset = points.length - shown.length;
    const n = Math.max(shown.length, Math.min(maxCols, 24));
    const pitch = Math.min(12, (w - pad * 2) / n);
    const x0 = w - pad - pitch / 2 - (n - 1) * pitch;
    this.geo = { n, pitch, x0, shift: n - shown.length };
    const base = h - 6;
    const top = 14;
    const span = base - top;
    const grid = this.ink("--grid");
    ctx.fillStyle = grid;
    for (let i = 0; i < n; i++) ctx.fillRect(Math.round(x0 + i * pitch - 0.5), base, 1, 2);
    // 0.75 阈值刻度：只在两端各画一小段，不画横贯的线。
    const ty = Math.round(base - span * 0.75) + 0.5;
    ctx.fillRect(0, ty, 6, 1);
    ctx.fillRect(w - 6, ty, 6, 1);
    const scale = Math.min(1, pitch / 6);
    shown.forEach((point, index) => {
      const x = x0 + (index + n - shown.length) * pitch;
      const p = typeof point.p === "number" ? Math.max(0, Math.min(1, point.p)) : null;
      const height = p === null ? 6 : Math.max(6, Math.round((p * span) / 6) * 6);
      const level = Math.min(3, Math.max(0, (point.level || 1) - 1));
      this.column(ctx, x, base - 2, base - 2 - height, level, this.ink(point.ink || "--line-ink"), scale, 5, 1, TIMELINE_WEIGHTS, TIMELINE_ALPHAS);
    });
    if (this.hoverCol >= 0) this.bracket(ctx, x0 + this.hoverCol * pitch, top - 6, base + 3, Math.max(7, pitch + 1), "");
  }

  // hours: 24 个 { total, bad }
  drawHours(ctx) {
    const { h } = this;
    const hours = this.o.hours || [];
    const geo = this.layout(24, 8);
    const base = h - 6;
    const top = 14;
    const span = base - top;
    const max = Math.max(1, ...hours.map((x) => x?.total || 0));
    const grid = this.ink("--grid");
    const ink = this.ink("--line-ink");
    const bad = this.ink("--verdict-mismatch");
    for (let i = 0; i < 24; i++) {
      const x = geo.x0 + i * geo.pitch;
      const item = hours[i] || { total: 0, bad: 0 };
      ctx.globalAlpha = 1;
      ctx.fillStyle = grid;
      ctx.fillRect(Math.round(x - 0.5), base, 1, 2);
      if (!item.total) continue;
      const share = item.bad / item.total;
      const level = share <= 0 ? 0 : share <= 0.25 ? 1 : share <= 0.5 ? 2 : 3;
      const height = Math.max(6, Math.round(((item.total / max) * span) / 6) * 6);
      this.column(ctx, x, base - 2, base - 2 - height, level, share > 0 ? bad : ink, Math.min(1, geo.pitch / 6), 5, 1);
    }
    if (this.hoverCol >= 0) this.bracket(ctx, geo.x0 + this.hoverCol * geo.pitch, top - 6, base + 3, Math.max(7, geo.pitch - 2), "");
  }

  destroy() {
    fields.delete(this);
    ro?.unobserve(this.canvas);
    io?.unobserve(this.canvas);
    delete this.canvas.__lf;
  }
}

export function lineField(options = {}, attrs = {}) {
  const canvas = document.createElement("canvas");
  for (const [key, value] of Object.entries(attrs)) canvas.setAttribute(key, value);
  const field = new LineField(canvas, options);
  canvas.field = field;
  return canvas;
}

/**
 * 置信度条：一排量化的竖刻度，填充的刻度数 ∝ 概率。不是平滑进度条。
 * 填充的刻度按位置分四档线宽（越靠后越粗），空刻度是最细的一档。
 */
export function ticks(probability, { count = 24, height = 12, pitch = 5 } = {}) {
  const p = typeof probability === "number" && Number.isFinite(probability) ? Math.max(0, Math.min(1, probability)) : 0;
  const filled = Math.round(p * count);
  const width = count * pitch;
  const el = svg("svg", { class: "ticks", width, height, viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" });
  for (let i = 0; i < count; i++) {
    const on = i < filled;
    const level = on ? Math.min(3, Math.floor((i / count) * 4)) : 0;
    const w = WEIGHTS[level];
    const rect = svg("rect", { x: i * pitch + (pitch - w) / 2, y: on ? 0 : height - 4, width: w, height: on ? height : 4, fill: "currentColor" });
    if (!on) rect.setAttribute("class", "off");
    else rect.setAttribute("opacity", ALPHAS[Math.max(1, level)]);
    el.append(rect);
  }
  return el;
}
