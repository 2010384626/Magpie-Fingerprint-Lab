// 入口：读 URL 参数 → 拉 bootstrap → 画外壳（左栏 + 顶栏）→ hash 路由 → 接 SSE。
import { h, icon, brandMark, mount as fill } from "./dom.js";
import { t } from "./i18n.js";
import { api, connectEvents, sessionExpired } from "./api.js";
import { interrupted, recoverSession, trackEdits } from "./recovery.js";
import { state, on, emit, setRun, isActive, local, runSeenAt } from "./store.js";
import { applyTheme, applyLang, resolveLang, saveSettings, setBank, checkBank, applyBootstrap, reloadBootstrap, applyItem, setList, applyProviders } from "./actions.js";
import { sweepLineFields } from "./linefield.js";
import { mountBankField } from "./bankfield.js";
import { fmtDate, fmtFull, relTime, channelName } from "./format.js";
import { button, menuButton, toast, toastError, skeleton, errorState, sweepEmptyArt } from "./components/ui.js";
import * as detect from "./views/detect.js";
import * as caps from "./views/caps.js";
import * as board from "./views/board.js";
import * as history from "./views/history.js";
import * as schedules from "./views/schedules.js";
import * as settings from "./views/settings.js";
import { showPopup } from "./views/notify.js";

const VIEWS = { detect, caps, board, history, schedules, settings };
const NAV = ["detect", "caps", "board", "history", "schedules", "settings"];

/* ── URL 参数（只在首次加载读一次） ── */
const params = new URLSearchParams(location.search);
state.params = {
  theme: params.get("theme") === "dark" ? "dark" : params.get("theme") === "light" ? "light" : "",
  lang: params.get("lang") === "en" ? "en" : params.get("lang") === "zh" ? "zh" : "",
  embedded: params.get("embedded") === "1",
  provider: params.get("provider") || "",
};
// 设置还没拉回来之前，先用上次记住的主题 / 语言，避免闪一下。
const cachedTheme = local.get("theme");
if (cachedTheme === "light" || cachedTheme === "dark") state.settings.theme = cachedTheme;
const cachedLang = local.get("lang");
if (cachedLang === "zh" || cachedLang === "en") state.settings.lang = cachedLang;
applyLang();
applyTheme();

const app = document.getElementById("app");
trackEdits(app);
if (state.params.embedded) app.dataset.embedded = "";

let unmount = null;
let viewEl = null;
let titleEl = null;
let navEls = {};
let connEl = null;
let manualReload = null;
let themeBtn = null;
let bankParts = null;
let activeCount = null;

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart, queryPart = ""] = raw.split("?");
  const path = pathPart.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (!path.length || !VIEWS[path[0]]) return { path: ["detect"], query: new URLSearchParams(queryPart) };
  return { path, query: new URLSearchParams(queryPart) };
}

const ctx = {
  relang() {
    applyLang();
    renderShell();
    if (manualReload) {
      // 只翻译外壳和恢复提示，保留原视图，避免丢失输入或重复请求失效的服务。
      const id = parseRoute().path[0];
      titleEl.textContent = t(state.ready ? `nav.${id}` : "app.title");
      if (state.ready) navEls[id].setAttribute("aria-current", "page");
    } else route();
  },
};

function renderShell() {
  document.title = t("app.title");
  navEls = {};
  const nav = h("nav", { class: "rail-nav", "aria-label": t("nav.label") }, NAV.map((id) => {
    const count = id === "detect" ? (activeCount = h("span", { class: "count", hidden: true })) : null;
    const link = h("a", { class: "nav-item", href: `#/${id}`, title: t(`nav.${id}`) }, icon(id, 16), h("span", { text: t(`nav.${id}`) }), count);
    navEls[id] = link;
    return link;
  }));
  // 参考库卡片：节点只建一次，之后只改文字和线场参数（检查更新时按钮和扫光都不会被重建打断）。
  // 线场本身全在 bankfield.js 里，这里只给它一块画布。
  const bankStrip = h("canvas", { class: "lf" });
  bankParts?.field.destroy();
  bankParts = {
    date: h("span", { class: "mono small" }),
    info: h("span", { class: "small faint ellipsis" }),
    field: mountBankField(bankStrip, {
      getBank: () => state.bank,
      getTheme: () => document.documentElement.dataset.theme,
      getStyle: () => state.settings.bankField,
      // 索引样式：指到哪根线，下面那行就报出它是哪个模型；移开后恢复原来的文字。
      onHover: (text) => {
        bankHover = text;
        paintBank();
      },
    }),
  };
  const bankEl = h("div", { class: "bank-status" },
    h("div", { class: "line" }, h("span", { class: "label", text: t("bank.title") }), bankParts.date),
    h("div", { class: "field-box bank-field" }, bankStrip),
    h("div", { class: "line" }, bankParts.info,
      button(t("bank.check"), { sm: true, variant: "ghost", onClick: async () => {
        const result = await checkBank(true);
        if (result.bank?.error || result.error) toast(String(result.bank?.error || result.error), "error");
        else toast((result.changed ? t("bank.updated") : t("bank.upToDate")) + (result.sdk?.restartNeeded ? ` · ${t("bank.restart")}` : ""), "ok");
      } })));
  const rail = h("aside", { class: "rail" },
    h("div", { class: "rail-mark" }, brandMark(22), h("div", {}, h("b", { text: "Fingerprint Lab" }), h("span", { text: t("app.subtitle") }))),
    nav,
    h("div", { class: "rail-foot" }, bankEl, h("div", { class: "rail-ver", text: state.version ? `v${state.version}` : "" })));

  titleEl = h("h1", { class: "topbar-title" });
  connEl = h("span", { class: "conn", dataset: { s: state.conn }, role: "status" }, h("i", {}), h("span", {}));
  // 主题：一个图标按钮（显示当前模式），点开是三项单选菜单。对应 settings.theme = light | dark | auto。
  themeBtn = menuButton({
    icon: THEME_ICONS[themeMode()], sm: false, title: t("top.theme"),
    items: () => ["light", "dark", "auto"].map((mode) => ({
      label: t(`theme.${mode}`), icon: THEME_ICONS[mode], checked: themeMode() === mode,
      onSelect: () => saveSettings({ theme: mode }),
    })),
  });
  const langBtn = h("button", { type: "button", class: "btn btn-ghost", style: "min-width:38px;padding:0 8px", title: t("top.lang"), "aria-label": t("top.lang") },
    h("span", { class: "small", text: resolveLang() === "zh" ? "EN" : "中文" }));
  langBtn.addEventListener("click", () => {
    const next = resolveLang() === "zh" ? "en" : "zh";
    // 失效时只在本页切换语言，不再提交设置或重建尚未保存的表单。
    if (sessionExpired) state.settings.lang = next;
    else saveSettings({ lang: next }).catch(toastError);
    ctx.relang();
  });
  if (!manualReload) viewEl = h("main", { class: "view", id: "view", tabIndex: -1 });
  fill(app, rail, h("div", { class: "main" },
    h("header", { class: "topbar" }, titleEl, h("div", { class: "topbar-actions" }, connEl, langBtn, themeBtn)),
    viewEl));
  paintConn();
  paintTheme();
  paintBank();
  paintActive();
}

function paintConn() {
  if (!connEl) return;
  if (manualReload) {
    // 只在无法自动恢复时把提示和顶栏放在同一行网格，不重绘正在编辑的视图。
    const topbar = titleEl.parentElement;
    const row = h("div", {});
    topbar.replaceWith(row);
    connEl.remove();
    connEl = null;
    row.append(topbar, h("div", { class: "banner-line error", role: "alert" },
      h("span", { class: "grow", text: t(manualReload.unsaved ? "conn.unsaved" : "conn.expired") }),
      button(t("conn.reload"), { icon: "refresh", sm: true, onClick: () => location.reload() })));
    return;
  }
  if (sessionExpired) connEl.hidden = true;
  connEl.dataset.s = state.conn;
  connEl.lastChild.textContent = t(`conn.${state.conn}`);
  connEl.title = t(`conn.${state.conn}`);
}

const THEME_ICONS = { auto: "monitor", light: "sun", dark: "moon" };
const themeMode = () => (["light", "dark"].includes(state.settings.theme) ? state.settings.theme : "auto");

// 按钮显示当前模式的图标，名字里带上当前模式（“主题：跟随系统”）。
function paintTheme() {
  if (!themeBtn) return;
  const mode = themeMode();
  const label = t("top.theme.current", { mode: t(`theme.${mode}`) });
  themeBtn.setIcon(THEME_ICONS[mode]);
  themeBtn.title = label;
  themeBtn.setAttribute("aria-label", label);
}

let bankHover = null;
function paintBank() {
  if (!bankParts) return;
  const bank = state.bank;
  // 这里的每个值都来自服务端的 bank（bootstrap / bank 事件）；数据没到之前只放骨架，不放任何占位数字。
  bankParts.field.setBank(bank);
  bankParts.field.setBusy(state.bankBusy, { changed: state.bankChanged });
  if (!bank) {
    fill(bankParts.date, h("span", { class: "skel", style: "width:64px" }));
    fill(bankParts.info, h("span", { class: "skel", style: "width:56px" }));
    bankParts.date.title = "";
    bankParts.info.title = "";
    return;
  }
  const loaded = Boolean(bank.builtAt && (bank.loaded || bank.cached || bank.models?.length));
  const from = (bank.channels || []).find((item) => item.id === bank.channel) || bank.channel;
  bankParts.date.textContent = loaded ? fmtDate(bank.builtAt) : t("bank.notLoaded");
  bankParts.date.title = loaded ? [from ? t("bank.rail.channel", { name: channelName(from) }) : "", t("bank.rail.built", { date: fmtFull(bank.builtAt) })].filter(Boolean).join(" · ") : "";
  bankParts.info.textContent = bankHover || (bank.error ? t("bank.error") : loaded ? t("bank.modelsN", { n: bank.models?.length ?? 0 }) : t("bank.waiting"));
  bankParts.info.classList.toggle("mono", Boolean(bankHover));
  bankParts.info.title = bank.error || (bank.checkedAt ? t("bank.checkedRel", { when: relTime(bank.checkedAt) }) : "");
}

function paintActive() {
  if (!activeCount) return;
  let n = 0;
  for (const run of state.runs.values()) if (isActive(run)) n += 1;
  activeCount.hidden = n === 0;
  activeCount.textContent = String(n);
  activeCount.title = t("nav.activeRuns", { n });
}

function route() {
  if (!viewEl) return;
  const current = parseRoute();
  const id = current.path[0];
  if (unmount) {
    try {
      unmount();
    } catch (error) {
      console.error("[fplab] unmount", error);
    }
    unmount = null;
  }
  for (const [name, link] of Object.entries(navEls)) {
    if (name === id) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  titleEl.textContent = t(`nav.${id}`);
  const inner = h("div", { class: "view-inner" });
  fill(viewEl, inner);
  viewEl.scrollTop = 0;
  try {
    unmount = VIEWS[id].mount(inner, current, ctx) || null;
  } catch (error) {
    console.error("[fplab] view", error);
    fill(inner, errorState(t("err.view"), error, route));
  }
  sweepLineFields();
  sweepEmptyArt();
}

/* ── 启动 ── */
async function boot() {
  renderShell();
  titleEl.textContent = t("app.title");
  fill(viewEl, h("div", { class: "view-inner" }, skeleton(8)));
  try {
    applyBootstrap(await api.bootstrap());
  } catch (error) {
    if (sessionExpired) {
      fill(viewEl); // 恢复入口由顶栏提供，移除加载骨架，不再显示第二条错误。
      return;
    }
    fill(viewEl, h("div", { class: "view-inner" }, errorState(t("err.bootstrap"), error, boot)));
    return;
  }
  local.set("theme", state.settings.theme || "auto");
  local.set("lang", state.settings.lang || "auto");
  applyLang();
  applyTheme();
  renderShell();
  route();
  startEvents();
  if (interrupted) toast(t("conn.interrupted"), "info", { timeout: 8000 });
}

let stopEvents = null;
// 服务重启时通过正常的页面导航取新口令。对话框、密钥等编辑内容不能存入历史记录。
on("sessionExpired", (notice) => {
  stopEvents?.();
  recoverSession(notice, () => ({
    detect: detect.snapshot(), caps: caps.snapshot(), history: history.snapshot(), board: board.snapshot(),
  }), (reason) => {
    manualReload = reason;
    paintConn();
  });
});

function startEvents() {
  stopEvents?.();
  stopEvents = connectEvents((name, data) => {
    if (name === "run") {
      if (data?.id) setRun(data);
    } else if (name === "row") {
      emit("row", data);
    } else if (name === "caps") {
      emit("caps", data);
    } else if (name === "capsBank") {
      emit("capsBank", data);
    } else if (name === "providers") {
      if (!applyProviders(data)) reloadBootstrap().catch(() => {});
    } else if (name === "bank") {
      setBank(data);
    } else if (name === "popup") {
      showPopup(data);
    } else if (name === "notifySettings") {
      if (data?.settings) state.notify = data.settings;
      emit("notify");
    } else if (name === "autoOff") {
      if (data?.autoOff) state.autoOff = data.autoOff;
      emit("autoOff");
    } else if (name === "notifyStatus") {
      // 各渠道上次发送的结果。
      const list = Array.isArray(data?.channels) ? data.channels : [];
      if (state.notify) {
        state.notify = { ...state.notify, channels: state.notify.channels.map((channel) => {
          const fresh = list.find((item) => item.id === channel.id);
          if (!fresh) return channel;
          const next = { ...channel, lastOkAt: fresh.lastOkAt };
          if (fresh.lastError) next.lastError = fresh.lastError;
          else delete next.lastError;
          return next;
        }) };
        emit("notify");
      }
    } else if (name === "schedule") {
      if (!setList("schedules", data)) {
        if (data?.schedule?.id || data?.id) applyItem("schedules", data, "schedule");
        else api.listSchedules().then((list) => setList("schedules", list)).catch(() => {});
      }
    }
  }, (status, info) => {
    if (status === "open") {
      state.conn = "open";
      // 首次连上也补拉一次：bootstrap 和订阅事件之间有个空档，这期间完成的同步（服务刚启动时很常见）事件收不到。
      if (info && !info.first) resync();
      else reloadBootstrap().catch(() => {});
    } else if (status === "retry") state.conn = "retry";
    paintConn();
  });
}

// 重连后：把断线期间可能错过的状态补回来（进行中的检测、供应商、参考库）。
async function resync() {
  const pending = [...state.runs.values()].filter(isActive).map((run) => run.id);
  try {
    await reloadBootstrap();
  } catch {
    // 下一次重连再试。
  }
  for (const id of pending) {
    try {
      const run = await api.getRun(id);
      if (run?.id) setRun(run);
    } catch {
      // 已被删除的记录不用管。
    }
  }
  for (const run of state.runs.values()) if (isActive(run)) emit("run", run);
  emit("row", null);
}

// 兜底：显示为进行中、但 6 秒没收到任何更新的检测，主动去问一次。
// 事件丢了、或者操作的响应和事件到达的先后颠倒时，靠它把状态拉回正轨。
setInterval(() => {
  if (document.hidden || sessionExpired) return;
  const now = Date.now();
  for (const run of state.runs.values()) {
    if (!isActive(run) || now - (runSeenAt.get(run.id) || 0) < 6000) continue;
    runSeenAt.set(run.id, now);
    api.getRun(run.id).then((fresh) => {
      if (fresh?.id) setRun(fresh);
    }).catch((error) => {
      if (error?.status === 404) state.runs.delete(run.id);
    });
  }
}, 3000);

on("theme", paintTheme);
on("settings", paintTheme);
on("settings", () => bankParts?.field.refresh());
on("bank", paintBank);
on("bankBusy", paintBank);
on("run", paintActive);
window.addEventListener("hashchange", route);

boot();
