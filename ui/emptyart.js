// 空状态图形（定时 / 记录 / 覆盖规则 / 看板 …）。
//
// 所有空状态的图都从这里出：别处没有任何空状态的绘制代码，要换动画只改这个文件的内部实现，
// 对外接口保持不变：
//
//   mountEmptyArt(canvas, kind, { getTheme, getVariant }) -> { destroy() }
//     canvas      调用方给的 <canvas>（尺寸由 CSS 决定）
//     kind        'history' | 'schedules' | 'notify' | 'overrides' | 'board' | 'generic'
//     getTheme    () => 'light' | 'dark'（变了就重读墨色）
//     getVariant  留给以后的多套设计，现在没用到
//
// 每一处讲自己的事：
//   history    「走纸」：一条记录纸带向左走，笔尖停在右侧，每过一格落一笔；还没有记录，落下的都是空白的短线。
//   schedules  「间隔」：时间线向左流。淡的短线是本该触发的整点，粗线是实际触发的时刻，带一点随机抖动——
//              正是定时检测「固定间隔加抖动」的做法；粗线经过「现在」那条细线时亮一下。
//   其余       等待态线场（和原来一样，只是各用各的种子）。
import { LineField } from "./linefield.js";

const SEEDS = { overrides: 37, board: 51, generic: 5 };
const WIDTH = [0.75, 1.1, 1.7, 2.5]; // 四档线宽（CSS 像素）
const ALPHA = [0.4, 0.62, 0.86, 1];

const motionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const reduced = () => Boolean(motionQuery?.matches);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const easeOut = (k) => 1 - (1 - clamp(k, 0, 1)) ** 3;
const bump = (z) => (Math.abs(z) >= 1 ? 0 : Math.cos((Math.PI * z) / 2) ** 2);
// 确定性的伪随机：同一个序号永远得到同一个值，动画里不用 Math.random。
const hash = (n) => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const centred = (h, share) => [h / 2 - (h * share) / 2, h / 2 + (h * share) / 2];
// 一条线：[档位, x, y0, y1, 强调色?, 不透明度倍数]
const V = (level, x, y0, y1, accent = false, alpha = 1) => [level, x, y0, y1, accent, alpha];

function tape(w, h) {
  const pitch = 6, pen = Math.min(w - 16, w * 0.78), speed = 9;
  return (t) => {
    const lines = [];
    const scroll = t * speed;
    for (let k = Math.floor(scroll / pitch); k >= 0; k--) {
      const x = pen - (scroll - k * pitch);
      if (x < 8) break;
      const born = clamp((scroll - k * pitch) / pitch, 0, 1); // 刚落笔时从无到有
      const mark = k % 11 === 0;
      const [y0, y1] = centred(h, (mark ? 0.5 : 0.28) * easeOut(born));
      lines.push(V(mark ? 1 : 0, x, y0, y1, false, clamp((x - 8) / 54, 0, 1)));
    }
    const [p0, p1] = centred(h, 0.74);
    lines.push(V(2, pen + 0.5, p0, p1, true));
    return lines;
  };
}

function interval(w, h) {
  const gap = 46, speed = 15, now = w * 0.68, jitter = 10;
  return (t) => {
    const scroll = t * speed;
    const lines = [];
    const first = Math.floor((scroll - now) / gap) - 1;
    for (let k = first; k < first + Math.ceil(w / gap) + 3; k++) {
      const ideal = k * gap - scroll + now;
      if (ideal > 6 && ideal < w - 6) {
        const [a, b] = centred(h, 0.26);
        lines.push(V(0, ideal, a, b));
      }
      const x = ideal + (hash(k + 40) - 0.5) * 2 * jitter;
      if (x < 6 || x > w - 6) continue;
      const flash = bump((x - now) / 9);
      const future = x > now;
      const [y0, y1] = centred(h, future ? 0.5 : 0.7 + flash * 0.14);
      lines.push(V(future ? 1 : flash > 0.2 ? 3 : 2, x, y0, y1, flash > 0.2, future ? 0.7 : clamp((x - 6) / 40, 0, 1)));
    }
    lines.push(V(0, now, 5, h - 5, true, 0.75));
    return lines;
  };
}

// notify  「无人接收」（还没有通知渠道）：中间那根粗线是插件，每隔一会儿向两侧发出一圈信号
//          （一对线往外走、逐渐变淡），走到两边都没有接收端，信号就散了。
function notifyPulse(w, h) {
  const cx = w / 2, period = 2.6, speed = 46, reach = w / 2 - 10;
  return (t) => {
    const lines = [];
    // 背景的静止短线：远处的“空位”
    for (let x = 10; x < w - 8; x += 11) {
      if (Math.abs(x - cx) < 12) continue;
      const [a, b] = centred(h, 0.16);
      lines.push(V(0, x, a, b, false, 0.55));
    }
    for (let k = 0; k < 3; k++) {
      const age = ((t + k * period / 3) % period) * speed;
      if (age > reach) continue;
      const fade = 1 - age / reach;
      const [y0, y1] = centred(h, 0.66 * (0.55 + 0.45 * fade));
      for (const dir of [-1, 1]) lines.push(V(age < 30 ? 2 : 1, cx + dir * (8 + age), y0, y1, age < 24, fade));
    }
    const beat = bump((((t % period) + period) % period) / 0.35);
    const [c0, c1] = centred(h, 0.7 + beat * 0.12);
    lines.push(V(3, cx, c0, c1, true));
    return lines;
  };
}


const SCENES = { history: tape, schedules: interval, notify: notifyPulse };

// 自己画的两种场景共用这一个小播放器：按设备像素比开画布、主题变了重读墨色、
// 看不见或页面隐藏时不跑、「减少动态效果」时只画静止的一帧。
function play(canvas, make, getTheme) {
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, dpr = 0, scene = null, inks = null, theme = getTheme();
  let raf = 0, last = 0, clock = 40, visible = true, dead = false; // 从第 40 秒起播：一打开纸带就已经走了一段

  const ink = (name) => {
    if (!inks) inks = {};
    if (!inks[name]) inks[name] = getComputedStyle(canvas).getPropertyValue(name).trim() || "#888";
    return inks[name];
  };

  function draw() {
    if (dead) return;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (!cw || !ch) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (cw !== w || ch !== h || ratio !== dpr) {
      w = cw; h = ch; dpr = ratio;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      scene = make(w, h);
    }
    const now = getTheme();
    if (now !== theme) { theme = now; inks = null; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "butt";
    for (const line of scene(clock)) {
      ctx.strokeStyle = ink(line[4] ? "--line-ink-2" : "--line-ink");
      ctx.lineWidth = WIDTH[line[0]];
      ctx.globalAlpha = (line[4] ? Math.max(ALPHA[line[0]], 0.82) : ALPHA[line[0]]) * line[5];
      ctx.beginPath();
      ctx.moveTo(line[1], line[2]);
      ctx.lineTo(line[1], line[3]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function frame(ts) {
    raf = 0;
    if (dead || document.hidden || !visible || reduced() || !canvas.isConnected) { last = 0; return; }
    clock += last ? Math.min((ts - last) / 1000, 1 / 30) : 0;
    last = ts;
    draw();
    raf = requestAnimationFrame(frame);
  }
  const kick = () => {
    if (!raf && !dead && !document.hidden && visible && !reduced()) raf = requestAnimationFrame(frame);
  };

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => draw()) : null;
  ro?.observe(canvas);
  const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.isIntersecting);
    if (visible) { draw(); kick(); }
  }) : null;
  io?.observe(canvas);
  const onVisibility = () => { last = 0; kick(); };
  document.addEventListener("visibilitychange", onVisibility);
  const onMotion = () => { draw(); kick(); };
  motionQuery?.addEventListener?.("change", onMotion);
  const themeWatch = typeof MutationObserver === "function" ? new MutationObserver(() => requestAnimationFrame(draw)) : null;
  themeWatch?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  draw();
  kick();

  return {
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      ro?.disconnect();
      io?.disconnect();
      themeWatch?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      motionQuery?.removeEventListener?.("change", onMotion);
    },
  };
}

export function mountEmptyArt(canvas, kind = "generic", { getTheme = () => document.documentElement.dataset.theme } = {}) {
  if (SCENES[kind]) {
    // 这几段动画是按 220×56 设计的，比通用的空状态图大一圈；窄屏时不超出容器。
    canvas.style.width = "220px";
    canvas.style.maxWidth = "100%";
    canvas.style.height = "56px";
    return play(canvas, SCENES[kind], getTheme);
  }
  const field = new LineField(canvas, { mode: "idle", seed: SEEDS[kind] ?? SEEDS.generic, dim: 0.55 });
  return {
    destroy() {
      field.destroy();
    },
  };
}
