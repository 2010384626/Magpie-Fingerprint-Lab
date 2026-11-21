// 参考库线场：侧栏卡片和「设置 › 参考库」里那块会动的竖线。
// 所有画法都在这一个文件里，别处只给一块画布。
//
//   mountBankField(canvas, { getBank, getTheme, getStyle, onHover }) -> { setBusy, setBank, destroy }
//     getBank   () => 当前的 bank.info()（索引样式按它的 models 画线；没有也能画）
//     getTheme  () => 'light' | 'dark'（变了就重读墨色）
//     getStyle  () => 'index' | 'moire' | 'fall'（索引 / 光栅 / 落线；设置里可选，默认 index）
//     onHover   (text | null) => void  指针指到某个模型时给出它的名字（只有索引样式会给）
//     setBusy   (busy, { changed }?)  检查 / 更新参考库期间为 true；结束时线场自己收一个尾
//
// 三种样式共用的规矩：只有竖线；线宽只有四档；线条不铺满，留白是画面的一部分；
// 自身的动画很慢，指针的反馈用弹簧，松手后回到原位；「检查中」不叠任何框，由线自己表达。

export const BANK_FIELD_STYLES = ["index", "moire", "fall"];

const WIDTH = [0.75, 1.1, 1.7, 2.5]; // 四档线宽（CSS 像素）
const ALPHA = [0.4, 0.62, 0.86, 1];

const motionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const reduced = () => Boolean(motionQuery?.matches);

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const levelOf = (v, cuts) => (v < cuts[0] ? 0 : v < cuts[1] ? 1 : v < cuts[2] ? 2 : 3);
const bump = (z) => (Math.abs(z) >= 1 ? 0 : Math.cos((Math.PI * z) / 2) ** 2);
const easeInOut = (k) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);

// 确定性的一维值噪声：同一个种子永远是同一幅画，动画过程中不用 Math.random。
function lattice(seed, size = 256) {
  let state = seed >>> 0 || 1;
  const values = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    values[i] = state / 4294967295;
  }
  return (x) => {
    const base = Math.floor(x), t = x - base, s = t * t * (3 - 2 * t);
    const a = values[((base % size) + size) % size], b = values[(((base + 1) % size) + size) % size];
    return a + (b - a) * s;
  };
}

function seedOf(bank) {
  const text = String(bank?.sha256 || bank?.builtAt || "fingerprint-lab");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

// 参考库里的模型，按家族首次出现的顺序排在一起。
function groupedModels(bank) {
  const list = Array.isArray(bank?.models) ? bank.models : [];
  const order = new Map();
  for (const model of list) {
    const family = model.family_name || model.family || "";
    if (!order.has(family)) order.set(family, []);
    order.get(family).push({ name: model.display_name || model.model || "", family });
  }
  const out = [];
  for (const group of order.values()) group.forEach((item, i) => out.push({ ...item, first: i === 0 }));
  return out;
}

/* ───────── 样式一：索引 ─────────
   一根线就是参考库里的一个模型，按家族分组，每组第一根略高，像尺子上的主刻度。
   平时一道「阅读窗」慢慢来回扫过；指针进来后阅读窗跟着指针，并报出指到的是谁。
   检查中：阅读窗换成强调色，从左到右一遍遍读过去，读过的线余韵未消。
   结束：从中间向两侧荡开一圈，然后归于平静。 */
function indexField(w, h, bank) {
  const models = groupedModels(bank);
  const empty = models.length === 0;
  const count = empty ? 28 : models.length;
  const big = w > 420;
  const padX = big ? 20 : 10;
  const families = empty ? 0 : models.filter((m) => m.first).length - 1;
  const gap = empty ? 0 : Math.min(big ? 9 : 3.2, (w - padX * 2) / (count * 2));
  const pitch = (w - padX * 2 - families * gap) / Math.max(1, count - 1);
  // 画布很宽时模型线之间会空出一大截：像尺子那样在两根模型线之间补几根更短的细分刻度，
  // 把线距拉回到 4 像素上下。细分刻度不跨家族，所以家族之间自然留出一道空隙。
  const sub = pitch > 7 ? Math.round(pitch / 4) : 1;
  const tx = [], owner = [];
  let x = padX;
  for (let i = 0; i < count; i++) {
    if (i && !empty && models[i].first) x += gap;
    tx.push(x);
    owner.push(i);
    const nextStartsFamily = i + 1 >= count || (!empty && models[i + 1].first);
    if (!nextStartsFamily) for (let k = 1; k < sub; k++) { tx.push(x + (k * pitch) / sub); owner.push(-1); }
    x += pitch;
  }
  const ticks = tx.length;
  const heights = [0.22, 0.4, 0.62, 0.84];
  const subHeights = [0.12, 0.24, 0.42, 0.6];
  const reach = big ? clamp(w * 0.05, 46, 72) : 26;
  // 线距很小时（侧栏里几十根线挤在两百来像素里），最粗的一档也不能宽过线距的六成，否则相邻的线会糊成一块。
  const widthScale = Math.min(1, ((pitch / sub) * 0.6) / (WIDTH[3] * (big ? 1.3 : 1)));
  const trail = new Float32Array(ticks);
  // 平时自己流动的「阅读窗」：窄的侧栏卡片一道就够（再多就整片都被带起来了），宽的画布放五道。
  // 各有各的速度、起点、强弱和宽窄，来回的节奏互不相同，所以不会排成队一起走。
  const windows = big
    ? [
      { speed: 0.2, phase: 0.4, gain: 0.58, span: 1 },
      { speed: 0.131, phase: 2.6, gain: 0.46, span: 0.8 },
      { speed: 0.273, phase: 4.5, gain: 0.5, span: 0.9 },
      { speed: 0.167, phase: 5.6, gain: 0.54, span: 0.72 },
      { speed: 0.229, phase: 1.5, gain: 0.44, span: 0.84 },
    ]
    : [{ speed: 0.2, phase: 0, gain: 0.55, span: 1 }];
  const at = new Float32Array(windows.length);
  // 指针另有一道自己的窗：进来时淡入并用弹簧跟着指针，离开后淡出；平时那几道照常流动，只是让出一点亮度。
  let focus = w / 2, focusV = 0, strength = 0, sweep = -reach, picked = -1, ring = -1, ringAccent = false;

  return {
    widthScale,
    settle(changed) { ring = 0; ringAccent = Boolean(changed); },
    draw(env) {
      const { t, dt, pointer, busyK, still } = env;
      for (let k = 0; k < windows.length; k++) at[k] = w / 2 + Math.sin(t * windows[k].speed + windows[k].phase) * (w / 2 - reach * 0.85);
      if (pointer.inside) {
        if (strength < 0.05 || still) { focus = pointer.x; focusV = 0; } // 刚进来：窗直接出现在指针下，不从别处飞过来
        else {
          focusV += (120 * (pointer.x - focus) - 20 * focusV) * dt;
          focus += focusV * dt;
        }
      }
      strength = still ? (pointer.inside ? 1 : 0) : strength + ((pointer.inside ? 1 : 0) - strength) * Math.min(1, dt * 6);
      const quiet = 1 - strength * 0.4;
      if (busyK > 0.01 && !still) {
        sweep += (dt * (w + reach * 2)) / 1.7;
        if (sweep > w + reach) sweep = -reach;
      } else sweep = -reach;
      if (ring >= 0) {
        ring += dt / 0.95;
        if (ring >= 1) ring = -1;
      }
      const ringR = ring >= 0 ? easeInOut(ring) * (w / 2 + reach) : 0;
      const ringGain = ring >= 0 ? Math.sqrt(1 - ring) : 0;

      const lines = [];
      for (let i = 0; i < ticks; i++) {
        const px = tx[i], model = owner[i];
        let idle = bump((px - focus) / reach) * strength;
        for (let k = 0; k < windows.length; k++) idle = Math.max(idle, bump((px - at[k]) / (reach * windows[k].span)) * windows[k].gain * quiet);
        idle *= 1 - busyK;
        const read = busyK > 0.01 ? bump((px - sweep) / reach) * busyK : 0;
        trail[i] = Math.max(trail[i] * Math.exp(-dt * 1.7), read);
        const wave = ringGain ? bump((Math.abs(px - w / 2) - ringR) / (reach * 0.9)) * ringGain : 0;
        const lift = Math.max(idle, read, trail[i] * 0.42, wave * 0.9);
        // 细分刻度不代表模型：起点最低，被阅读窗带起来的幅度也小一些。
        const base = model < 0 ? 0 : empty ? 0.1 : models[model].first ? 0.34 : 0.12;
        const level = levelOf(base + lift * (model < 0 ? 0.8 : 1), [0.3, 0.58, 0.9]);
        const half = (h * (model < 0 ? subHeights : heights)[level]) / 2;
        const accent = (read > 0.3 && busyK > 0.5) || (still && busyK > 0.5 && level > 0) || (ringAccent && wave > 0.3);
        lines.push([level, px, h / 2 - half, px, h / 2 + half, accent]);
      }
      picked = -1;
      if (pointer.inside && !empty && busyK < 0.5) {
        let best = 1e9;
        for (let i = 0; i < ticks; i++) {
          if (owner[i] < 0) continue;
          const d = Math.abs(tx[i] - pointer.x);
          if (d < best) { best = d; picked = owner[i]; }
        }
      }
      return lines;
    },
    label() {
      return picked < 0 ? null : models[picked].name;
    },
    lively() { return ring >= 0 || Math.abs(focusV) > 0.5 || (strength > 0.01 && strength < 0.99); },
  };
}

/* ───────── 样式二：光栅 ─────────
   两组间距略有差别的竖线叠在一起会产生「拍」：只画两组线重合的地方，其余留白，
   于是出现一道道斜带，缓慢平移。指针像一枚透镜，附近的条带跟着弯。
   检查中：条带走得快起来，最密的地方换成强调色。结束：慢慢缓回原来的速度。 */
function moireField(w, h) {
  const big = w > 420;
  const pitch = big ? 6 : 5, rows = big ? 7 : 5, padX = big ? 20 : 12, padY = big ? 14 : 7;
  const cols = Math.floor((w - padX * 2) / pitch) + 1;
  const x0 = (w - (cols - 1) * pitch) / 2;
  const cell = (h - padY * 2) / rows;
  const p2 = pitch * 1.085, slope = pitch * 0.124, reach = big ? 84 : 52;
  const IDLE = 0.42;
  let lens = 0, drift = 0, speed = IDLE;

  return {
    widthScale: big ? 1 : 1.4,
    settle() {},
    draw(env) {
      const { dt, pointer, busyK, still } = env;
      const wantLens = pointer.inside && busyK < 0.5 ? 1 : 0;
      lens = still ? wantLens : lens + (wantLens - lens) * Math.min(1, dt * 7);
      speed += ((busyK > 0.5 ? 3.4 : IDLE) - speed) * Math.min(1, dt * 2.5);
      if (!still) drift += speed * dt;
      const lines = [];
      for (let r = 0; r < rows; r++) {
        const y = padY + r * cell;
        for (let c = 0; c < cols; c++) {
          const px = x0 + c * pitch;
          const infl = lens > 0.01 ? Math.max(0, 1 - Math.hypot(px - pointer.x, (y + cell / 2 - pointer.y) * 1.6) / reach) : 0;
          const phase = (c * pitch + r * slope + drift + lens * infl * infl * p2 * 0.5) / p2;
          const near = 1 - Math.abs(phase - Math.floor(phase) - 0.5) * 2; // 1 = 两组线正好重合
          if (near < 0.5) continue; // 不重合处留白
          const level = levelOf(near, [0.62, 0.78, 0.92]);
          lines.push([level, px, y + 0.8, px, y + cell - 0.8, busyK > 0.5 && level >= 2]);
        }
      }
      return lines;
    },
    lively() { return Math.abs(speed - IDLE) > 0.02 || (lens > 0.01 && lens < 0.99); },
  };
}

/* ───────── 样式三：落线 ─────────
   稀疏的列里，短线各自以很慢的速度下落，像很安静的雨。指针划过会把它们拨开。
   检查中：雨下得急起来，线被拉长，粗的几根换成强调色。结束：慢慢缓下来。 */
function fallField(w, h, bank) {
  const big = w > 420;
  const pitch = big ? 8 : 6, pad = big ? 20 : 12, edge = big ? 8 : 4;
  const cols = Math.floor((w - pad * 2) / pitch) + 1;
  const x0 = (w - (cols - 1) * pitch) / 2;
  const noise = lattice(seedOf(bank));
  const scale = h / 56;
  const col = [];
  for (let c = 0; c < cols; c++) {
    if (noise(c * 2.7 + 90) < 0.24) { col.push(null); continue; } // 空列：留白
    const level = levelOf(noise(c * 0.33 + 5) * 0.7 + noise(c * 1.9 + 40) * 0.3, [0.5, 0.66, 0.8]);
    col.push({
      level,
      speed: (2.4 + 4.2 * noise(c * 3.3 + 11)) * (1 - level * 0.16) * scale,
      phase: noise(c * 5.1 + 70) * 80 * scale,
      dash: (14 + level * 3 + noise(c * 4.3) * 10) * scale,
      period: (58 + noise(c * 1.3 + 8) * 34) * scale,
    });
  }
  const dx = new Float32Array(cols), dv = new Float32Array(cols);
  let fallen = 0, rate = 1, moving = false;

  return {
    settle() {},
    draw(env) {
      const { dt, pointer, busyK, still } = env;
      rate += ((busyK > 0.5 ? 7 : 1) - rate) * Math.min(1, dt * 2.4);
      if (!still) fallen += dt * rate;
      const stretch = 1 + (rate - 1) * 0.14;
      const lines = [];
      moving = false;
      for (let c = 0; c < cols; c++) {
        const px = x0 + c * pitch;
        const d = px - pointer.x;
        const infl = pointer.inside ? Math.max(0, 1 - Math.abs(d) / (big ? 70 : 44)) : 0;
        const target = Math.sign(d) * infl * infl * pointer.pulse * (big ? 12 : 8);
        if (still) dx[c] = 0;
        else {
          dv[c] += (145 * (target - dx[c]) - 19 * dv[c]) * dt;
          dx[c] += dv[c] * dt;
          if (Math.abs(dv[c]) > 0.5 || Math.abs(dx[c]) > 0.05) moving = true;
        }
        const item = col[c];
        if (!item) continue;
        const dash = item.dash * stretch;
        const offset = (item.phase + fallen * item.speed) % item.period;
        for (let y = offset - item.period; y < h; y += item.period) {
          const from = Math.max(edge, y), to = Math.min(h - edge, y + dash);
          if (to - from < 2) continue;
          lines.push([item.level, px + dx[c], from, px + dx[c], to, busyK > 0.5 && item.level >= 2]);
        }
      }
      return lines;
    },
    lively() { return moving || Math.abs(rate - 1) > 0.05; },
  };
}

const MAKERS = { index: indexField, moire: moireField, fall: fallField };

export function mountBankField(canvas, { getBank = () => null, getTheme = () => "", getStyle = () => "index", onHover = null } = {}) {
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, dpr = 0;
  let field = null, fieldKey = "";
  let inks = null, theme = getTheme();
  let busy = false, busyK = 0;
  let visible = true, raf = 0, prevTs = 0, lastDraw = 0, time = 3, dead = false, hover = null;
  const pointer = { x: -999, y: -999, cx: 0, cy: 0, inside: false, pending: false, pulse: 0, lastX: -999 };

  const ink = (name) => {
    if (!inks) inks = new Map();
    let value = inks.get(name);
    if (!value) {
      value = getComputedStyle(canvas).getPropertyValue(name).trim() || "#888";
      inks.set(name, value);
    }
    return value;
  };

  function measure() {
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (!cw || !ch) return false;
    if (cw !== w || ch !== h || ratio !== dpr) {
      w = cw; h = ch; dpr = ratio;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    return true;
  }

  function ensureField() {
    const style = BANK_FIELD_STYLES.includes(getStyle()) ? getStyle() : "index";
    const bank = getBank();
    const key = `${style}:${w}x${h}:${seedOf(bank)}:${bank?.models?.length ?? 0}`;
    if (key !== fieldKey) {
      fieldKey = key;
      field = MAKERS[style](w, h, bank);
    }
  }

  function say(text) {
    if (text === hover) return;
    hover = text;
    try { onHover?.(text); } catch { /* 标签显示不了不影响线场 */ }
  }

  function draw(ts) {
    if (dead || !measure()) return;
    const now = getTheme();
    if (now !== theme) { theme = now; inks = null; }
    ensureField();
    const still = reduced();
    const dt = ts && prevTs ? Math.min((ts - prevTs) / 1000, 1 / 30) : 0;
    prevTs = ts || 0;
    if (!still) time += dt;

    if (pointer.pending) {
      const box = canvas.getBoundingClientRect();
      pointer.x = pointer.cx - box.left;
      pointer.y = pointer.cy - box.top;
      pointer.pending = false;
      if (Math.abs(pointer.x - pointer.lastX) > 1.5) { pointer.pulse = 1; pointer.lastX = pointer.x; }
    }
    pointer.pulse *= Math.exp(-dt * 5.5);
    busyK = still ? (busy ? 1 : 0) : busyK + ((busy ? 1 : 0) - busyK) * Math.min(1, dt * 5);
    if (busyK < 0.002) busyK = 0;

    const lines = field.draw({ w, h, t: time, dt, pointer, busyK, still });
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "butt";
    const scale = (w > 420 ? 1.3 : 1) * (field.widthScale ?? 1);
    // 每档、每种墨色只描一次边。
    for (const accent of [false, true]) {
      ctx.strokeStyle = ink(accent ? "--line-ink-2" : "--line-ink");
      for (let level = 0; level < 4; level++) {
        let any = false;
        ctx.beginPath();
        for (const line of lines) {
          if (line[0] !== level || Boolean(line[5]) !== accent) continue;
          ctx.moveTo(line[1], line[2]);
          ctx.lineTo(line[3], line[4]);
          any = true;
        }
        if (!any) continue;
        ctx.lineWidth = Math.max(0.6, WIDTH[level] * scale);
        ctx.globalAlpha = accent ? Math.max(ALPHA[level], 0.8) : ALPHA[level];
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    say(field.label ? field.label() : null);
  }

  // 平时 30fps 足够；指针在动、检查中或收尾时逐帧画。隐藏、离屏、减少动态效果时不跑循环。
  function frame(ts) {
    raf = 0;
    if (dead || document.hidden || !visible || reduced() || !canvas.isConnected) { prevTs = 0; return; }
    const lively = pointer.inside || pointer.pulse > 0.01 || busy || busyK > 0 || field?.lively?.();
    if (lively || ts - lastDraw >= 33) {
      lastDraw = ts;
      draw(ts);
    }
    raf = requestAnimationFrame(frame);
  }
  function kick() {
    if (!raf && !dead && !document.hidden && visible && !reduced()) raf = requestAnimationFrame(frame);
  }

  const note = (event) => {
    pointer.cx = event.clientX;
    pointer.cy = event.clientY;
    pointer.inside = true;
    pointer.pending = true;
    if (reduced()) draw();
    else kick();
  };
  const onLeave = () => {
    pointer.inside = false;
    pointer.pending = false;
    if (reduced()) draw();
  };
  canvas.addEventListener("pointerenter", note);
  canvas.addEventListener("pointerdown", note);
  canvas.addEventListener("pointermove", note);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("pointercancel", onLeave);

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => draw()) : null;
  ro?.observe(canvas);
  const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.isIntersecting);
    if (visible) { draw(); kick(); }
  }) : null;
  io?.observe(canvas);
  const onVisibility = () => { prevTs = 0; kick(); };
  document.addEventListener("visibilitychange", onVisibility);
  const onMotion = () => { draw(); kick(); };
  motionQuery?.addEventListener?.("change", onMotion);
  // 主题换了（data-theme 变化）就重读墨色；没有循环在跑时也要补画一帧。
  const themeWatch = typeof MutationObserver === "function" ? new MutationObserver(() => requestAnimationFrame(() => draw())) : null;
  themeWatch?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  draw();
  kick();

  return {
    setBusy(value, { changed = false } = {}) {
      const next = Boolean(value);
      if (busy && !next) field?.settle?.(changed);
      busy = next;
      if (reduced()) draw();
      else kick();
    },
    // 参考库或样式变了：下一帧按新的重建（ensureField 自己比对）。
    setBank() {
      if (reduced()) draw();
      else kick();
    },
    refresh() {
      draw();
      kick();
    },
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      ro?.disconnect();
      io?.disconnect();
      themeWatch?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      motionQuery?.removeEventListener?.("change", onMotion);
      canvas.removeEventListener("pointerenter", note);
      canvas.removeEventListener("pointerdown", note);
      canvas.removeEventListener("pointermove", note);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointercancel", onLeave);
    },
  };
}
