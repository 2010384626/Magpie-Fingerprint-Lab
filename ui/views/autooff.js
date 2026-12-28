// 设置 → 自动禁用：管理密钥、规则、当前被插件停用的渠道（立即复测 / 立即启用 / 移除记录）。
// 管理密钥服务端只回 keySaved + 掩码；留空保存 = 不修改。
import { add, h, icon, mount as fill } from "../dom.js";
import { t } from "../i18n.js";
import { api } from "../api.js";
import { state, on, emit } from "../store.js";
import { relTime, fmtFull } from "../format.js";
import { button, segmented, toggle, toast, confirmDialog, field, empty, passwordInput, toastError } from "../components/ui.js";

const SOURCES = ["schedule", "checkup", "manual"];
const DEFAULTS = { enabled: false, threshold: 50, restoreAt: 75, strikes: 2, mode: "recover", hours: 6, maxHours: 24, recheckMinutes: 60, passes: 2,
  sources: { schedule: true, checkup: true, manual: false }, protectLast: true, wholeProvider: false, notify: true, scope: "model", entries: [], keySaved: false, keyHint: "" };
const current = () => ({ ...DEFAULTS, ...(state.autoOff || {}) });
const pct = (value) => (typeof value === "number" && Number.isFinite(value) ? `${Math.round(value * 100)}%` : "—");

async function save(patch) {
  const saved = await api.saveAutoOff(patch);
  state.autoOff = saved;
  emit("autoOff");
  return saved;
}

export function autoOffTab(root) {
  const head = h("div", { class: "stack gap-12", style: "max-width:760px" });
  const keyBox = h("section", { class: "stack gap-12", style: "max-width:640px", "aria-label": t("autooff.key") });
  const rules = h("section", { class: "stack gap-12", style: "max-width:760px", "aria-label": t("autooff.rules") });
  const list = h("div", { class: "stack gap-12" });
  let ruleBody = null;
  // 规则区随总开关变淡 / 恢复：开关一变就跟着改，不重画规则（免得打断正在改的输入框）。
  const syncDim = () => {
    if (ruleBody) ruleBody.classList.toggle("is-off", !current().enabled);
  };
  add(root, h("div", { class: "stack gap-16" }, head, h("hr", { class: "divider" }), keyBox, h("hr", { class: "divider" }), rules, h("hr", { class: "divider" }), list));

  const update = (patch) => save(patch).then(() => toast(t("common.saved"), "ok")).catch((error) => {
    toastError(error);
    paint();
  });

  function paintHead() {
    const s = current();
    const master = toggle({ label: t("autooff.enabled"), hint: t("autooff.enabled.hint"), checked: s.enabled, onChange: (v) => {
      if (v && !current().keySaved) toast(t("autooff.needKey"), "error", { timeout: 6000 });
      update({ enabled: v });
    } });
    fill(head, h("h2", { class: "sub-title", text: t("autooff.title") }), master);
  }

  // 管理密钥：保存 / 测试 / 清除。测试时用输入框里的（没填就用已保存的）。
  function paintKey() {
    const s = current();
    const secret = passwordInput({ placeholder: s.keySaved ? t("autooff.key.saved", { hint: s.keyHint }) : t("autooff.key.placeholder"), aria: t("autooff.key") });
    const result = h("p", { class: "note mono", role: "status" });
    const show = (reply) => {
      result.className = reply.ok ? "note mono note-ok" : "note mono warn";
      result.textContent = reply.ok ? t("autooff.test.ok") : t(`autooff.test.${reply.reason || "error"}`, { error: reply.error || "" });
    };
    const saveBtn = button(t("common.save"), { sm: true, onClick: async () => {
      const value = secret.input.value.trim();
      if (!value) return toast(t("autooff.key.empty"), "error");
      const reply = await api.testAutoOff(value).catch((e) => ({ ok: false, reason: "error", error: String(e.message || e) }));
      show(reply);
      if (!reply.ok) return;
      await save({ adminKey: value }).then(() => {
        toast(t("common.saved"), "ok");
        paintKey();
        paintHead();
      }).catch(toastError);
    } });
    const testBtn = button(t("autooff.test"), { sm: true, variant: "ghost", icon: "link", onClick: async () => {
      result.className = "note mono";
      result.textContent = t("autooff.testing");
      show(await api.testAutoOff(secret.input.value.trim()).catch((e) => ({ ok: false, reason: "error", error: String(e.message || e) })));
    } });
    const clearBtn = s.keySaved ? button(t("autooff.key.clear"), { sm: true, variant: "ghost", icon: "trash", onClick: async () => {
      const ok = await confirmDialog({ title: t("autooff.key.clear"), message: t("autooff.key.clear.msg"), confirm: t("common.delete"), danger: true });
      if (ok) save({ clearKey: true, enabled: false }).then(() => {
        toast(t("common.saved"), "ok");
        paintKey();
        paintRules();
      }).catch(toastError);
    } }) : null;
    fill(keyBox,
      h("h2", { class: "sub-title", text: t("autooff.key") }),
      field(t("autooff.key.label"), secret, t("autooff.key.hint")),
      h("div", { class: "row gap-8" }, saveBtn, testBtn, clearBtn),
      result);
  }

  function paintRules() {
    const s = current();
    const number = (key, min, max, step = 1) => {
      const input = h("input", { class: "input input-num mono", type: "number", min, max, step, value: String(s[key]) });
      input.addEventListener("change", () => {
        const n = Number(input.value);
        if (Number.isFinite(n) && n >= min && n <= max) update({ [key]: n });
        else input.value = String(current()[key]);
      });
      return input;
    };
    const inline = (...parts) => h("div", { class: "row gap-8 wrap" }, ...parts.map((part) => (typeof part === "string" ? h("span", { class: "small", text: part }) : part)));
    const check = (key, label, hint) => {
      const box = h("input", { type: "checkbox", class: "check", checked: Boolean(s[key]) });
      box.addEventListener("change", () => update({ [key]: box.checked }));
      return h("label", { class: "check-row" }, box, h("span", { class: "stack gap-2" }, h("span", { text: label }), hint ? h("span", { class: "small muted", text: hint }) : null));
    };
    const sources = h("div", { class: "check-list inline" }, SOURCES.map((name) => {
      const box = h("input", { type: "checkbox", class: "check", checked: Boolean(s.sources?.[name]) });
      box.addEventListener("change", () => update({ sources: { ...current().sources, [name]: box.checked } }));
      return h("label", { class: "check-row" }, box, h("span", { text: t(`autooff.source.${name}`) }));
    }));
    const recover = h("div", { class: "stack gap-8" },
      inline(t("autooff.recover.every"), number("recheckMinutes", 10, 1440), t("autooff.recover.minutes")),
      inline(t("autooff.recover.reach"), number("restoreAt", 1, 100), t("autooff.recover.times"), number("passes", 1, 5), t("autooff.recover.restore")),
      inline(t("autooff.recover.max"), number("maxHours", 1, 720), t("autooff.recover.maxUnit")));
    const timed = h("div", { class: "stack gap-8" },
      inline(t("autooff.timed.for"), number("hours", 0.25, 720, 0.25), t("autooff.timed.unit")),
      h("p", { class: "note", text: t("autooff.timed.note", { restore: s.restoreAt }) }));
    recover.hidden = s.mode !== "recover";
    timed.hidden = s.mode !== "timed";
    const mode = segmented({
      value: s.mode, label: t("autooff.mode"),
      options: ["recover", "timed"].map((value) => ({ value, label: t(`autooff.mode.${value}`) })),
      onChange: (value) => {
        recover.hidden = value !== "recover";
        timed.hidden = value !== "timed";
        update({ mode: value });
      },
    });
    const scope = segmented({
      value: s.scope === "channel" ? "channel" : "model", label: t("autooff.scope"),
      options: ["model", "channel"].map((value) => ({ value, label: t(`autooff.scope.${value}`) })),
      onChange: (value) => update({ scope: value }),
    });
    fill(rules,
      h("h2", { class: "sub-title", text: t("autooff.rules") }),
      ruleBody = h("div", { class: `stack gap-12 rules-body${s.enabled ? "" : " is-off"}` },
        field(t("autooff.sources"), sources, t("autooff.sources.hint")),
        field(t("autooff.trigger"), inline(t("autooff.trigger.below"), number("threshold", 1, 99), t("autooff.trigger.times"), number("strikes", 1, 5), t("autooff.trigger.unit")), t("autooff.trigger.hint")),
        field(t("autooff.scope"), scope, t("autooff.scope.hint")),
        field(t("autooff.mode"), mode, t("autooff.mode.hint")),
        recover,
        timed,
        h("div", { class: "check-list" },
          check("protectLast", t("autooff.protectLast"), t("autooff.protectLast.hint")),
          check("wholeProvider", t("autooff.wholeProvider"), t("autooff.wholeProvider.hint")),
          check("notify", t("autooff.notify"), t("autooff.notify.hint")))));
  }

  function paintList() {
    const s = current();
    const header = h("div", { class: "row gap-8" }, h("h2", { class: "sub-title grow", text: t("autooff.list") }));
    if (!s.entries.length) {
      fill(list, header, empty(t("autooff.empty"), null, "notify"));
      return;
    }
    const act = (entry, action) => api.autoOffEntry(entry.id, action).then((data) => {
      if (data?.entries) {
        state.autoOff = data;
        emit("autoOff");
      }
      toast(t(`autooff.done.${action}`), "ok");
    }).catch(toastError);
    fill(list, header, h("div", { class: "list" }, [...s.entries].sort((a, b) => b.at - a.at).map((entry) => {
      const name = `${entry.providerName}${entry.label ? ` · ${entry.label}` : ""}`;
      const facts = [t("autooff.row.conf", { pct: pct(entry.confidence) })];
      if (entry.top) facts.push(t("autooff.row.top", { name: entry.top }));
      facts.push(t("autooff.row.since", { when: relTime(entry.at) }));
      const until = entry.until ? t("autooff.row.until", { at: fmtFull(entry.until) }) : "";
      const check = entry.lastCheckAt
        ? t("autooff.row.checked", { when: relTime(entry.lastCheckAt), pct: pct(entry.lastConfidence), passes: entry.passes || 0, need: s.passes })
        : entry.level === "provider" ? t("autooff.row.noCheck") : t("autooff.row.next", { at: fmtFull(entry.nextCheckAt) });
      return h("div", { class: "list-row", dataset: { id: entry.id } },
        h("div", { class: "main" },
          h("b", {}, h("span", { text: `${name} / ${entry.model}` }), h("span", { class: "chip", text: t(`autooff.level.${entry.level}`) }),
            entry.scope === "model" ? h("span", { class: "chip accent", text: t("autooff.level.model") }) : null),
          h("span", { text: facts.join(" · ") }),
          h("span", { class: "small faint", text: [until, check].filter(Boolean).join(" · ") })),
        h("div", { class: "acts" },
          entry.level !== "provider" ? button(t("autooff.recheck"), { sm: true, variant: "ghost", icon: "play", onClick: () => act(entry, "recheck") }) : null,
          button(t("autooff.restore"), { sm: true, onClick: async () => {
            const ok = await confirmDialog({ title: t("autooff.restore"), message: t("autooff.restore.msg", { name }), confirm: t("autooff.restore") });
            if (ok) act(entry, "restore");
          } }),
          button("", { sm: true, variant: "ghost", icon: "x", title: t("autooff.forget"), onClick: async () => {
            const ok = await confirmDialog({ title: t("autooff.forget"), message: t("autooff.forget.msg", { name }), confirm: t("autooff.forget"), danger: true });
            if (ok) act(entry, "forget");
          } })));
    })));
  }

  const paint = () => {
    paintHead();
    paintKey();
    paintRules();
    paintList();
  };
  // 列表里的相对时间每分钟刷新一次；输入框所在的部分不重画，免得打断输入。
  const timer = setInterval(paintList, 60000);
  paint();
  api.getAutoOff().then((data) => {
    state.autoOff = data;
    paint();
  }).catch(() => {});
  return [on("autoOff", () => {
    paintHead();
    syncDim();
    paintList();
  }), () => clearInterval(timer)];
}
