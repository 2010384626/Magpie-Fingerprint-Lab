// 基础控件：按钮、分段、开关、下拉、可搜索下拉、菜单、对话框、提示条、标签页、三种状态。
import { add, h, icon, mount } from "../dom.js";
import { t, getLang } from "../i18n.js";
import { mountEmptyArt } from "../emptyart.js";
import { reloading } from "../recovery.js";

let seq = 0;
export const uid = (prefix = "u") => `${prefix}${++seq}`;

/* ───────── 提示条 ───────── */
let toastHost = null;
export function toast(message, kind = "info", { timeout } = {}) {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h("div", { class: "toasts", role: "status", "aria-live": "polite", "aria-atomic": "false" });
    add(document.body, toastHost);
  }
  // 对话框开着时把提示挪进最上层的对话框，否则会被模态层盖住。
  const top = [...document.querySelectorAll("dialog[open]")].pop();
  const host = top || document.body;
  if (toastHost.parentNode !== host) add(host, toastHost);
  const el = h("div", { class: "toast", dataset: { k: kind } }, h("span", { class: "grow", text: message }));
  const close = () => el.remove();
  add(el, h("button", { class: "btn btn-ghost btn-sm btn-icon", type: "button", "aria-label": t("common.close"), onclick: close }, icon("x", 14)));
  add(toastHost, el);
  while (toastHost.children.length > 4) toastHost.firstChild.remove();
  setTimeout(close, timeout ?? (kind === "error" ? 8000 : 3600));
}

export function errorText(error) {
  if (!error) return t("err.unknown");
  if (error.name === "ApiError" && error.status === 0) return t("err.network");
  return String(error.message || error);
}
export const toastError = (error, prefix) => {
  if (error?.name === "AbortError" || (reloading && error?.status === 401)) return;
  toast((prefix ? `${prefix}：` : "") + errorText(error), "error");
};

/* ───────── 按钮 ───────── */
export function setBusy(btn, busy) {
  btn.classList.toggle("is-busy", busy);
  if (busy) btn.setAttribute("aria-busy", "true");
  else btn.removeAttribute("aria-busy");
}

// 处理函数返回 Promise 时自动进入忙碌态（尺寸不变）；抛错统一弹提示。
export async function runBusy(btn, fn) {
  if (btn.classList.contains("is-busy")) return;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      setBusy(btn, true);
      await result;
    }
  } catch (error) {
    toastError(error);
  } finally {
    setBusy(btn, false);
  }
}

export function button(label, opts = {}) {
  const classes = ["btn"];
  if (opts.variant) classes.push(`btn-${opts.variant}`);
  if (opts.sm) classes.push("btn-sm");
  if (!label) classes.push("btn-icon");
  if (opts.cls) classes.push(opts.cls);
  const el = h("button", {
    type: opts.type || "button", class: classes.join(" "), title: opts.title,
    "aria-label": opts.aria || (label ? null : opts.title), disabled: opts.disabled,
  });
  if (opts.icon) add(el, icon(opts.icon, opts.sm ? 14 : 16));
  if (label) add(el, h("span", { text: label }));
  if (opts.onClick) el.addEventListener("click", (event) => runBusy(el, () => opts.onClick(event, el)));
  return el;
}

/* ───────── 分段 ───────── */
export function segmented({ options, value, onChange, label, labelledby, disabled }) {
  const el = h("div", { class: "seg", role: "radiogroup", "aria-label": label, "aria-labelledby": labelledby });
  let current = value;
  // 带 icon 的选项只画图标，名字放进 aria-label 和 title。
  const buttons = options.map((option) => (option.icon
    ? h("button", { type: "button", class: "seg-opt seg-icon", role: "radio", title: option.title || option.label, "aria-label": option.label,
      dataset: { value: String(option.value) }, disabled: disabled || option.disabled }, icon(option.icon, 14))
    : h("button", {
      type: "button", class: "seg-opt", role: "radio", text: option.label, title: option.title,
      dataset: { value: String(option.value) }, disabled: disabled || option.disabled,
    })));
  const paint = () => {
    buttons.forEach((btn, index) => {
      const selected = options[index].value === current;
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      btn.tabIndex = selected || (!options.some((o) => o.value === current) && index === 0) ? 0 : -1;
    });
  };
  const pick = (index, focus) => {
    const option = options[index];
    if (!option || option.disabled) return;
    if (focus) buttons[index].focus();
    if (option.value === current) return;
    current = option.value;
    paint();
    onChange?.(current);
  };
  buttons.forEach((btn, index) => {
    btn.addEventListener("click", () => pick(index, false));
    btn.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      let next = index;
      for (let i = 0; i < options.length; i++) {
        next = (next + step + options.length) % options.length;
        if (!options[next].disabled) break;
      }
      pick(next, true);
    });
  });
  add(el, ...buttons);
  paint();
  el.set = (next) => {
    current = next;
    paint();
  };
  el.get = () => current;
  return el;
}

/* ───────── 开关 ───────── */
export function toggle({ label, hint, checked, onChange, disabled }) {
  const input = h("input", { type: "checkbox", role: "switch", checked: Boolean(checked), disabled });
  input.addEventListener("change", () => onChange?.(input.checked));
  const el = h("label", { class: "switch" }, input, h("span", { class: "track", "aria-hidden": "true" }),
    h("span", { class: "switch-text" }, h("b", { text: label }), hint ? h("span", { text: hint }) : null));
  el.input = input;
  el.set = (value) => {
    input.checked = Boolean(value);
  };
  return el;
}

/* ───────── 原生下拉 ───────── */
export function select({ options, value, onChange, cls, aria, disabled, id }) {
  const el = h("select", { class: `select ${cls || ""}`, "aria-label": aria, disabled, id });
  for (const option of options) {
    add(el, h("option", { value: String(option.value), text: option.label, disabled: option.disabled }));
  }
  el.value = String(value ?? "");
  if (onChange) el.addEventListener("change", () => onChange(el.value));
  return el;
}

/* ───────── 浮层定位 ───────── */
// inside：把弹层放进这个元素（需 position: relative），用 CSS 贴着锚点定位，不按视口坐标计算。
// 这样页面整体缩放（WebView 缩放、CSS zoom）或锚点宽度变化时，对齐关系都不会错位。
export function openPop(anchor, pop, { onClose, matchWidth = true, align = "left", fit = true, inside = null } = {}) {
  const host = inside || anchor.closest("dialog") || document.body;
  add(host, pop);
  const placeInside = () => {
    pop.classList.add("pop-inside");
    pop.style.top = `${anchor.offsetTop + anchor.offsetHeight + 4}px`;
    pop.style[align === "right" ? "right" : "left"] = "0px";
    pop.style[align === "right" ? "left" : "right"] = "auto";
    // 只有放不下时才向内挪：出了窗口的那一侧往回推。
    const box = pop.getBoundingClientRect();
    const scale = box.width / pop.offsetWidth || 1;
    if (align === "right" && box.left < 8) pop.style.right = `${-(8 - box.left) / scale}px`;
    if (align !== "right" && box.right > window.innerWidth - 8) pop.style.left = `${-(box.right - window.innerWidth + 8) / scale}px`;
  };
  const place = () => {
    if (inside) return placeInside();
    const rect = anchor.getBoundingClientRect();
    if (matchWidth) pop.style.minWidth = `${Math.max(180, rect.width)}px`;
    const height = pop.offsetHeight;
    const width = pop.offsetWidth;
    const below = window.innerHeight - rect.bottom - 8;
    const top = below >= Math.min(height, 200) || below >= rect.top ? rect.bottom + 4 : Math.max(8, rect.top - 4 - height);
    if (fit) pop.style.maxHeight = `${Math.max(120, Math.min(320, top > rect.top ? window.innerHeight - top - 8 : rect.top - 12))}px`;
    let left = align === "right" ? rect.right - width : rect.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  };
  let closed = false;
  const close = (reason) => {
    if (closed) return;
    closed = true;
    document.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("resize", place);
    document.removeEventListener("scroll", scrolled, true);
    pop.remove();
    onClose?.(reason);
  };
  const outside = (event) => {
    if (pop.contains(event.target) || anchor.contains(event.target)) return;
    close("outside");
  };
  const scrolled = (event) => {
    if (pop.contains(event.target)) return;
    place();
  };
  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("resize", place);
  document.addEventListener("scroll", scrolled, true);
  place();
  return { close, place };
}

/* ───────── 可搜索下拉（可选自由输入） ─────────
   options(): [{ value, label, sub?, chips?: [{ text, cls }], disabled? }] */
export function combobox({ value = "", options, onChange, placeholder, free = false, aria, labelledby, emptyText, mono }) {
  const listId = uid("lb");
  const input = h("input", {
    class: `input${mono ? " mono" : ""}`, type: "text", role: "combobox", autocomplete: "off", spellcheck: false, placeholder,
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": listId, "aria-label": aria, "aria-labelledby": labelledby,
  });
  const el = h("div", { class: "combo" }, input);
  let current = value;
  let pop = null;
  let handle = null;
  let active = -1;
  let shown = [];
  let typed = false;

  const all = () => (typeof options === "function" ? options() : options) || [];
  const labelOf = (v) => {
    const found = all().find((option) => option.value === v);
    return found ? found.label : free ? String(v ?? "") : "";
  };
  const sync = () => {
    input.value = labelOf(current);
  };

  const renderList = () => {
    const query = typed ? input.value.trim().toLowerCase() : "";
    shown = all().filter((option) => !query || `${option.label} ${option.value} ${option.sub || ""}`.toLowerCase().includes(query));
    const nodes = shown.map((option, index) => {
      const node = h("div", {
        class: "pop-opt", role: "option", id: `${listId}-${index}`,
        "aria-selected": option.value === current ? "true" : "false", "aria-disabled": option.disabled ? "true" : null,
      },
      h("span", { class: "opt-main" }, h("span", { class: `ellipsis${mono ? " mono small" : ""}`, text: option.label }), option.sub ? h("small", { class: "ellipsis", text: option.sub }) : null),
      (option.chips || []).map((chip) => h("span", { class: `chip ${chip.cls || ""}`, text: chip.text })),
      option.value === current ? icon("check", 14) : null);
      node.addEventListener("pointerdown", (event) => event.preventDefault());
      node.addEventListener("click", () => {
        if (!option.disabled) commit(option.value);
      });
      return node;
    });
    if (!nodes.length) {
      nodes.push(h("div", { class: "pop-empty", text: free && input.value.trim() ? t("combo.useTyped", { v: input.value.trim() }) : emptyText || t("combo.empty") }));
    }
    mount(pop, nodes);
    active = shown.findIndex((option) => option.value === current && !option.disabled);
    if (query) active = shown.findIndex((option) => !option.disabled);
    paintActive();
    handle?.place();
  };
  const paintActive = () => {
    [...pop.children].forEach((node, index) => node.classList.toggle("is-active", index === active));
    if (active >= 0 && shown[active]) {
      input.setAttribute("aria-activedescendant", `${listId}-${active}`);
      pop.children[active]?.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  };
  const open = () => {
    if (pop) return;
    pop = h("div", { class: "pop", role: "listbox", id: listId });
    handle = openPop(el, pop, {
      onClose: () => {
        pop = null;
        handle = null;
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
      },
    });
    input.setAttribute("aria-expanded", "true");
    renderList();
  };
  const close = () => handle?.close();
  const commit = (next) => {
    const changed = next !== current;
    current = next;
    typed = false;
    sync();
    close();
    if (changed) onChange?.(current);
  };
  const settle = () => {
    // 失焦：自由输入就收下打的字，否则恢复成当前选中项的名字。
    if (free && typed) commit(input.value.trim());
    else {
      typed = false;
      sync();
      close();
    }
  };

  input.addEventListener("focus", () => input.select());
  input.addEventListener("click", open);
  input.addEventListener("input", () => {
    typed = true;
    open();
    renderList();
  });
  input.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== input) settle();
  }, 0));
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!pop) {
        open();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      let next = active;
      for (let i = 0; i < shown.length; i++) {
        next = (next + step + shown.length) % shown.length;
        if (!shown[next].disabled) break;
      }
      active = shown.length ? next : -1;
      paintActive();
    } else if (event.key === "Enter") {
      if (pop && active >= 0 && shown[active] && !shown[active].disabled) {
        event.preventDefault();
        commit(shown[active].value);
      } else if (free && typed) {
        event.preventDefault();
        commit(input.value.trim());
      }
    } else if (event.key === "Escape") {
      if (pop) {
        event.preventDefault();
        event.stopPropagation();
        typed = false;
        sync();
        close();
      }
    }
  });

  sync();
  el.input = input;
  // 重启时也保留还没按回车的自由输入，不触发 onChange 或提交。
  el.pendingValue = () => free && typed ? input.value.trim() : undefined;
  el.set = (next) => {
    current = next;
    typed = false;
    sync();
  };
  el.get = () => current;
  return el;
}

/* ───────── 菜单 ─────────
   items(): [{ label, icon?, onSelect, disabled?, danger? } | "sep"] */
export function menuButton({ label, title, icon: iconName = "more", items, sm = true, variant = "ghost" }) {
  const btn = button(label || "", { icon: iconName, title, sm, variant });
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  let handle = null;
  const open = () => {
    if (handle) {
      handle.close();
      return;
    }
    const pop = h("div", { class: "pop", role: "menu", "aria-label": title || label });
    const entries = [];
    for (const item of items()) {
      if (!item) continue;
      if (item === "sep") {
        add(pop, h("div", { class: "pop-sep", role: "separator" }));
        continue;
      }
      // 带 checked 的是单选项（menuitemradio）：选中的那项右端打勾。
      const radio = typeof item.checked === "boolean";
      const node = h("button", { type: "button", class: `menu-item${item.danger ? " danger" : ""}`, role: radio ? "menuitemradio" : "menuitem",
        "aria-checked": radio ? String(item.checked) : null, disabled: item.disabled, tabIndex: -1 },
      item.icon ? icon(item.icon, 14) : null, h("span", { class: radio ? "grow" : "", text: item.label }),
      radio ? h("span", { class: "menu-check" }, item.checked ? icon("check", 14) : null) : null);
      node.addEventListener("click", () => {
        handle?.close("select");
        Promise.resolve().then(() => item.onSelect?.()).catch(toastError);
      });
      entries.push(node);
      add(pop, node);
    }
    pop.addEventListener("keydown", (event) => {
      const enabled = entries.filter((node) => !node.disabled);
      const at = enabled.indexOf(document.activeElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = enabled[(at + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length];
        next?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        enabled[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        enabled[enabled.length - 1]?.focus();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handle?.close("esc");
      } else if (event.key === "Tab") {
        handle?.close("tab");
      }
    });
    handle = openPop(btn, pop, {
      matchWidth: false, align: "right",
      onClose: (reason) => {
        handle = null;
        delete btn.refreshDisabled;
        btn.setAttribute("aria-expanded", "false");
        if (reason !== "outside" && reason !== "tab") btn.focus();
      },
    });
    btn.refreshDisabled = () => {
      const current = items().filter((item) => item && item !== "sep");
      if (current.length !== entries.length) return handle?.close();
      entries.forEach((node, index) => {
        node.disabled = Boolean(current[index].disabled);
        node.querySelector("span").textContent = current[index].label;
      });
    };
    btn.setAttribute("aria-expanded", "true");
    (entries.find((node) => !node.disabled && node.getAttribute("aria-checked") === "true") || entries.find((node) => !node.disabled) || pop).focus?.();
  };
  // 按钮上的图标可以换（主题按钮显示当前模式的图标）。
  btn.setIcon = (name) => btn.querySelector("svg.icon")?.replaceWith(icon(name, sm ? 14 : 16));
  btn.addEventListener("click", open);
  btn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !handle) {
      event.preventDefault();
      open();
    }
  });
  return btn;
}

/* ───────── 对话框（原生 <dialog>：自带焦点圈定、Esc、焦点归还） ───────── */
export function dialog({ title, body, footer, cls = "", onClose }) {
  const titleId = uid("dt");
  const el = h("dialog", { class: `dlg ${cls}`, "aria-labelledby": titleId });
  let result;
  const close = (value) => {
    result = value;
    if (el.open) el.close();
    else finish();
  };
  let done;
  const closed = new Promise((resolve) => {
    done = resolve;
  });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    // 提示条可能正挂在这个对话框里（保存成功后马上关窗）：先挪回页面，免得跟着一起消失。
    if (toastHost && el.contains(toastHost)) document.body.append(toastHost);
    el.remove();
    onClose?.(result);
    done(result);
  };
  const bodyEl = h("div", { class: "dlg-body" }, body);
  const footEl = footer ? h("div", { class: "dlg-foot" }, footer) : null;
  add(el, 
    h("div", { class: "dlg-head" }, h("h2", { id: titleId, text: title }),
      h("button", { type: "button", class: "btn btn-ghost btn-icon btn-sm", "aria-label": t("common.close"), onclick: () => close(undefined) }, icon("x", 16))),
    bodyEl, footEl,
  );
  el.addEventListener("close", finish);
  add(document.body, el);
  try {
    el.showModal();
  } catch {
    el.setAttribute("open", "");
  }
  return { el, body: bodyEl, foot: footEl, close, closed };
}

export function confirmDialog({ title, message, confirm, danger = false, cancel }) {
  return new Promise((resolve) => {
    const ok = button(confirm || t("common.confirm"), { variant: danger ? "danger" : "primary", onClick: () => dlg.close(true) });
    const no = button(cancel || t("common.cancel"), { onClick: () => dlg.close(false) });
    const dlg = dialog({
      title, cls: "narrow", body: h("p", { class: "muted", text: message }), footer: [no, ok],
      onClose: (value) => resolve(value === true),
    });
    no.focus();
  });
}

export function promptDialog({ title, label, value = "", placeholder, confirm, hint }) {
  return new Promise((resolve) => {
    const id = uid("in");
    const input = h("input", { class: "input", id, type: "text", value, placeholder, maxLength: 80 });
    const submit = () => {
      const text = input.value.trim();
      if (!text) {
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }
      dlg.close(text);
    };
    const form = h("form", { class: "stack", onsubmit: (event) => {
      event.preventDefault();
      submit();
    } }, h("div", { class: "field" }, h("label", { class: "field-label", htmlFor: id, text: label }), input, hint ? h("div", { class: "field-hint", text: hint }) : null));
    const dlg = dialog({
      title, cls: "narrow", body: form,
      footer: [button(t("common.cancel"), { onClick: () => dlg.close(null) }), button(confirm || t("common.save"), { variant: "primary", onClick: submit })],
      onClose: (result) => resolve(typeof result === "string" ? result : null),
    });
    input.focus();
    input.select();
  });
}

async function tryClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 沙盒框架里常被拒绝：走下面的兜底。
  }
  try {
    const area = h("textarea", { style: "position:fixed;left:-999px;top:0;opacity:0", value: text, readOnly: true, "aria-hidden": "true", tabIndex: -1 });
    (document.querySelector("dialog[open]") || document.body).append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

// 先试剪贴板；被拦就给一个可以手动全选的文本框。
export async function copyText(text, { title } = {}) {
  if (!text) return;
  if (await tryClipboard(text)) {
    toast(t("common.copied"), "ok");
    return;
  }
  textDialog({ title: title || t("common.copy"), text, note: t("copy.blocked") });
}

// save：由本地服务把文件写到导出目录，返回 { path }。保存后路径显示在窗口底部，复制路径后窗口自动关上。
export function textDialog({ title, text, note, save }) {
  const area = h("textarea", { class: "textarea mono", readOnly: true, rows: 16, value: text, "aria-label": title, spellcheck: false, style: "min-height:300px" });
  const footer = [];
  const savedLine = h("div", { class: "saved-path", role: "status", hidden: true });
  if (save) {
    const download = button(t("common.download"), { icon: "download", onClick: async () => {
      download.disabled = true;
      try {
        const { path } = await save();
        mount(savedLine,
          icon("check", 14),
          h("span", { class: "saved-label", text: t("export.savedTo") }),
          h("span", { class: "mono ellipsis grow", text: path, title: path }),
          button(t("export.copyPath"), { sm: true, icon: "copy", onClick: async () => {
            if (await tryClipboard(path)) {
              toast(t("export.pathCopied"), "ok");
              dlg.close();
            } else toast(t("copy.blocked"), "info");
          } }));
        savedLine.hidden = false;
      } catch (error) {
        toast(`${t("export.saveFailed")}：${error.message || error}`, "error");
      } finally {
        download.disabled = false;
      }
    } });
    footer.push(download);
  }
  footer.push(button(t("common.copy"), { icon: "copy", variant: "primary", onClick: async () => {
    if (await tryClipboard(text)) toast(t("common.copied"), "ok");
    else {
      area.focus();
      area.select();
      toast(t("copy.blocked"), "info");
    }
  } }));
  const dlg = dialog({ title, cls: "wide", body: [note ? h("p", { class: "note", text: note }) : null, area, savedLine], footer });
  area.focus();
  area.select();
  return dlg;
}

/* ───────── 标签页 ───────── */
export function tabs({ items, value, onChange, label }) {
  const el = h("div", { class: "tabs", role: "tablist", "aria-label": label });
  let current = value;
  const buttons = items.map((item) => h("button", { type: "button", class: "tab", role: "tab", dataset: { id: String(item.id) } },
    h("span", { text: item.label }), item.badge !== undefined && item.badge !== null ? h("span", { class: "mono", text: String(item.badge) }) : null));
  const paint = () => buttons.forEach((btn, index) => {
    const selected = items[index].id === current;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
  });
  const pick = (index, focus) => {
    if (focus) buttons[index].focus();
    if (items[index].id === current) return;
    current = items[index].id;
    paint();
    onChange?.(current);
  };
  buttons.forEach((btn, index) => {
    btn.addEventListener("click", () => pick(index, false));
    btn.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (step) {
        event.preventDefault();
        pick((index + step + items.length) % items.length, true);
      } else if (event.key === "Home") {
        event.preventDefault();
        pick(0, true);
      } else if (event.key === "End") {
        event.preventDefault();
        pick(items.length - 1, true);
      }
    });
  });
  add(el, ...buttons);
  paint();
  el.set = (next) => {
    current = next;
    paint();
  };
  return el;
}

/* ───────── 表单零件 ───────── */
export function field(label, control, hint, { full = false, error } = {}) {
  const id = control.id || uid("f");
  const target = control.matches?.("input,select,textarea") ? control : control.querySelector?.("input,select,textarea");
  const labelId = uid("fl");
  let labelEl;
  if (target && !control.matches?.(".seg")) {
    if (!target.id) target.id = id;
    labelEl = h("label", { class: "field-label", htmlFor: target.id, id: labelId, text: label });
  } else {
    labelEl = h("span", { class: "field-label", id: labelId, text: label });
    control.setAttribute?.("aria-labelledby", labelId);
  }
  const hintEl = h("div", { class: "field-hint", text: hint || "", hidden: !hint });
  const el = h("div", { class: `field${full ? " full" : ""}` }, labelEl, control, hintEl, error ? h("div", { class: "field-error", text: error }) : null);
  el.setHint = (text) => {
    hintEl.textContent = text || "";
    hintEl.hidden = !text;
  };
  return el;
}

export function passwordInput({ value = "", placeholder, aria, id }) {
  const input = h("input", { class: "input mono", type: "password", value, placeholder, autocomplete: "off", spellcheck: false, "aria-label": aria, id });
  const btn = h("button", { type: "button", class: "btn btn-ghost btn-icon", "aria-label": t("common.show"), "aria-pressed": "false" }, icon("eye", 14));
  btn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.setAttribute("aria-pressed", show ? "true" : "false");
    btn.setAttribute("aria-label", show ? t("common.hide") : t("common.show"));
    mount(btn, icon(show ? "eyeoff" : "eye", 14));
  });
  const el = h("div", { class: "input-wrap" }, input, btn);
  el.input = input;
  return el;
}

// 键值对编辑（额外请求头等）。get() 返回 { name: value }，空名字的行丢掉。
export function kvEditor(initial = {}, { keyPlaceholder, valuePlaceholder, addLabel } = {}) {
  const rows = h("div", { class: "kvrows" });
  const addRow = (key = "", value = "") => {
    const row = h("div", { class: "kvrow" },
      h("input", { class: "input input-sm mono", type: "text", value: key, placeholder: keyPlaceholder || "header-name", "aria-label": t("kv.name"), spellcheck: false, autocomplete: "off" }),
      h("input", { class: "input input-sm mono", type: "text", value, placeholder: valuePlaceholder || "value", "aria-label": t("kv.value"), spellcheck: false, autocomplete: "off" }),
      button("", { icon: "x", title: t("common.remove"), sm: true, variant: "ghost", onClick: () => row.remove() }));
    add(rows, row);
    return row;
  };
  for (const [key, value] of Object.entries(initial || {})) addRow(key, String(value));
  const el = h("div", { class: "stack" }, rows,
    h("div", {}, button(addLabel || t("kv.add"), { icon: "plus", sm: true, variant: "ghost", onClick: () => addRow().querySelector("input").focus() })));
  el.get = () => {
    const out = {};
    for (const row of rows.children) {
      const [key, value] = row.querySelectorAll("input");
      const name = key.value.trim();
      if (name) out[name] = value.value;
    }
    return out;
  };
  return el;
}

/* ───────── 三种状态 ───────── */
export function skeleton(rows = 6, widths = [18, 30, 14, 22]) {
  return h("div", { class: "list", "aria-busy": "true", "aria-label": t("common.loading") },
    Array.from({ length: rows }, (_, r) => h("div", { class: "skel-row" },
      widths.map((width, i) => h("span", { class: "skel", style: { width: `${Math.max(8, width - ((r * 7 + i * 3) % 9))}%`, animationDelay: `${(r * 60) % 400}ms` } })))));
}

// 空状态：一句话 + 能解决它的那个操作。图形全部交给 emptyart.js（kind 决定画哪一种）。
const emptyArts = new Set();
let sweepTimer = 0;
export function sweepEmptyArt() {
  for (const item of [...emptyArts]) {
    if (item.canvas.isConnected) continue;
    item.handle.destroy();
    emptyArts.delete(item);
  }
}
export function empty(text, action, kind = "generic") {
  const canvas = h("canvas", { class: "empty-art", "aria-hidden": "true" });
  const handle = mountEmptyArt(canvas, kind, { getTheme: () => document.documentElement.dataset.theme, getVariant: () => null });
  emptyArts.add({ canvas, handle });
  // 等这一轮渲染把新画布挂上去之后，再回收已经不在页面里的旧画布。
  clearTimeout(sweepTimer);
  sweepTimer = setTimeout(sweepEmptyArt, 0);
  return h("div", { class: "empty" }, canvas, h("p", { text }), action || null);
}

// 定时 / 覆盖规则里存的供应商或路由组已经不在列表里了：照样显示存下来的名字，旁边打一个灰标签。
// status: 'hidden' = 在 magpie 里停用了；其余 = 停用或移除（分不清是哪种）。
export const goneTag = (status) => h("span", { class: "chip off", text: t(status === "hidden" ? "provider.hidden" : "provider.gone") });

/* ───────── 密钥 ───────── */
// 只显示名字和尾号，永远不显示完整密钥。
export const keyLabel = (key) => (key?.account ? `${key.name}${key.plan ? ` · ${key.plan}` : ""}` : `${key?.name || t("detect.keyUnnamed")} · ${key?.hint || "…"}`);

// 直连供应商的密钥选择：两把以上 → 下拉（第一项“自动”= 不发 keyId，停用的不可选）；
// 只有一把 → 只读显示；网关 / 没有密钥 → 不出控件（mode = 'none'）。
// spread：多一项“轮流使用启用的密钥”（值为 KEY_SPREAD），体检时把模型轮流分给各把密钥。
// 密钥在 magpie 里设了并发上限的，选项后面带上它。
export const KEY_SPREAD = "*spread";
// 订阅供应商（网关）的“密钥”是 magpie 里登录的各个账号；each：多一项“每个账号各测一次”（值为 KEY_EACH）。
export const KEY_EACH = "*each";
export function keyControl({ provider, value, onChange, cls, spread = false, each = false }) {
  const accounts = provider?.kind === "gateway";
  const keys = provider ? (accounts ? (provider.keys || []).filter((key) => key.account) : provider.keys || []) : [];
  if (accounts && keys.length >= 2) {
    const canEach = each;
    return { mode: "select", el: select({
      aria: t("detect.account"), cls, value: (canEach && value === KEY_EACH) || keys.some((key) => key.id === value) ? value : "",
      options: [{ value: "", label: t("detect.acctAuto") },
        ...(canEach ? [{ value: KEY_EACH, label: t("detect.acctEach", { n: keys.length }) }] : []),
        ...keys.map((key) => ({ value: key.id, label: keyLabel(key) }))],
      onChange,
    }) };
  }
  if (keys.length >= 2) {
    const usable = keys.filter((key) => !key.off).length;
    const withCap = (key) => (key.concurrency ? `${keyLabel(key)} · ${t("detect.keyCap", { n: key.concurrency })}` : keyLabel(key));
    const canSpread = spread && usable >= 2;
    return { mode: "select", el: select({
      aria: t("detect.key"), cls, value: (canSpread && value === KEY_SPREAD) || keys.some((key) => key.id === value && !key.off) ? value : "",
      options: [{ value: "", label: t("detect.keyAuto") },
        ...(canSpread ? [{ value: KEY_SPREAD, label: t("detect.keySpread", { n: usable }) }] : []),
        ...keys.map((key) => ({ value: key.id, label: key.off ? t("detect.keyOff", { label: keyLabel(key) }) : withCap(key), disabled: Boolean(key.off) }))],
      onChange,
    }) };
  }
  if (keys.length === 1) return { mode: "single", el: h("div", { class: `static-value mono ${cls || ""}`, text: keyLabel(keys[0]), title: keyLabel(keys[0]) }) };
  return { mode: "none", el: null };
}

export function errorState(what, error, retry) {
  if (reloading && error?.status === 401) return null;
  return h("div", { class: "empty error", role: "alert" },
    h("p", { text: what }), h("p", { class: "why", text: errorText(error) }),
    retry ? button(t("common.retry"), { icon: "refresh", onClick: retry }) : null);
}

// 服务端的 label 是 { zh, en }；也接受字符串，都没有就用本地文案。
export function verdictBadge(verdict, label) {
  const v = verdict || "none";
  const text = label && typeof label === "object" ? label[getLang()] || label.zh || label.en : typeof label === "string" ? label : "";
  return h("span", { class: "verdict", dataset: { v } }, icon(`v-${v}`, 14), h("span", { text: text || t(`verdict.${v}`) }));
}

export function statusBadge(status, label) {
  return h("span", { class: "status", dataset: { s: status }, text: label });
}
