// 可拖动排序的 .list 列表（和供应商列表同一套手感）：左侧手柄拖动，1px 线标出落点，松手提交、Esc 取消；
// 手柄上可用 ↑ ↓ Home End；右侧菜单有上移 / 下移 / 置顶 / 置底。不显示序号。
//
//   const sorter = sortable({ ids: () => [...], move: (ids, announce) => {...}, live })
//   sorter.handle(id, row, label)  → 手柄按钮（row 要带 dataset.id）
//   sorter.menu(id, label)         → 排序菜单按钮
//   sorter.busy()                  → 是否正在拖（拖动中不要重画列表）
import { h, icon } from "../dom.js";
import { t } from "../i18n.js";
import { menuButton } from "./ui.js";

export function sortable({ ids, move, live }) {
  let drag = null;

  const announce = (text) => {
    if (live) live.textContent = text;
  };
  function moveTo(id, to) {
    const list = ids();
    const from = list.indexOf(id);
    const target = Math.max(0, Math.min(list.length - 1, to));
    if (from < 0 || from === target) return;
    list.splice(target, 0, list.splice(from, 1)[0]);
    move(list, t("prov.order.moved", { n: target + 1 }));
  }

  function place() {
    const d = drag;
    if (!d) return;
    const rect = d.listEl.getBoundingClientRect();
    const last = d.rows.length - 1;
    const min = -d.tops[d.index];
    const max = d.tops[last] + d.heights[last] - (d.tops[d.index] + d.heights[d.index]);
    const offset = Math.max(min, Math.min(max, d.clientY - rect.top - d.grab - d.tops[d.index]));
    d.row.style.transform = `translateY(${offset}px)`;
    const top = d.tops[d.index] + offset;
    const bottom = top + d.heights[d.index];
    let target = d.index;
    for (let i = 0; i < d.rows.length; i++) {
      if (i === d.index) continue;
      const mid = d.tops[i] + d.heights[i] / 2;
      if (i < d.index && top < mid) target = Math.min(target, i);
      if (i > d.index && bottom > mid) target = Math.max(target, i);
    }
    d.target = target;
    d.marker.hidden = target === d.index;
    if (target !== d.index) d.marker.style.top = `${(target < d.index ? d.tops[target] : d.tops[target] + d.heights[target]) - 0.5}px`;
  }

  function tick() {
    const d = drag;
    if (!d) return;
    if (d.scroller) {
      const box = d.scroller.getBoundingClientRect();
      const edge = 56;
      const before = d.scroller.scrollTop;
      if (d.clientY < box.top + edge) d.scroller.scrollTop -= Math.ceil((box.top + edge - d.clientY) / 5);
      else if (d.clientY > box.bottom - edge) d.scroller.scrollTop += Math.ceil((d.clientY - (box.bottom - edge)) / 5);
      if (d.scroller.scrollTop !== before) place();
    }
    d.raf = requestAnimationFrame(tick);
  }

  function endDrag(apply) {
    const d = drag;
    if (!d) return;
    drag = null;
    cancelAnimationFrame(d.raf);
    document.removeEventListener("keydown", d.onKey, true);
    d.row.classList.remove("dragging");
    d.row.style.transform = "";
    d.marker.remove();
    try {
      d.handle.releasePointerCapture(d.pointerId);
    } catch {
      // 已经释放了。
    }
    if (apply && d.target !== d.index) {
      const order = [...d.ids];
      order.splice(d.target, 0, order.splice(d.index, 1)[0]);
      const have = new Set(ids());
      const final = order.filter((id) => have.has(id));
      for (const id of have) if (!final.includes(id)) final.push(id);
      move(final, t("prov.order.moved", { n: final.indexOf(d.id) + 1 }));
    } else if (!apply) announce(t("prov.order.cancelled"));
  }

  function startDrag(event, row, handle, id) {
    if (drag || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    const listEl = row.parentElement;
    const rows = [...listEl.children].filter((el) => el.classList.contains("list-row"));
    const index = rows.indexOf(row);
    const tops = rows.map((el) => el.offsetTop);
    const marker = h("div", { class: "drop-line", hidden: true });
    listEl.append(marker);
    const onKey = (keyEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      endDrag(false);
    };
    drag = { id, row, handle, index, target: index, rows, tops, ids: rows.map((el) => el.dataset.id), heights: rows.map((el) => el.offsetHeight), marker, listEl,
      grab: event.clientY - listEl.getBoundingClientRect().top - tops[index], clientY: event.clientY,
      scroller: listEl.closest(".view"), pointerId: event.pointerId, onKey, raf: 0 };
    row.classList.add("dragging");
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // 捕获不了也能拖。
    }
    document.addEventListener("keydown", onKey, true);
    handle.focus();
    drag.raf = requestAnimationFrame(tick);
  }

  function handle(id, row, label) {
    const list = ids();
    const button = h("button", { type: "button", class: "btn btn-ghost btn-icon btn-sm drag-handle", dataset: { role: "handle" },
      title: t("prov.order.handle.tip"), "aria-label": t("prov.order.handle", { name: label, n: list.indexOf(id) + 1, total: list.length }) }, icon("grip", 14));
    button.addEventListener("pointerdown", (event) => startDrag(event, row, button, id));
    button.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.clientY = event.clientY;
      place();
    });
    button.addEventListener("pointerup", (event) => {
      if (drag && event.pointerId === drag.pointerId) endDrag(true);
    });
    button.addEventListener("pointercancel", () => endDrag(false));
    button.addEventListener("keydown", (event) => {
      if (drag) return;
      const now = ids();
      const at = now.indexOf(id);
      const to = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1 : event.key === "Home" ? 0 : event.key === "End" ? now.length - 1 : null;
      if (to === null) return;
      event.preventDefault();
      moveTo(id, to);
    });
    return button;
  }

  function menu(id, label) {
    const el = menuButton({
      title: t("prov.order.menu", { name: label }),
      items: () => {
        const now = ids();
        const index = now.indexOf(id);
        const last = now.length - 1;
        return [
          { label: t("prov.order.up"), icon: "up", disabled: index === 0, onSelect: () => moveTo(id, index - 1) },
          { label: t("prov.order.down"), icon: "down", disabled: index === last, onSelect: () => moveTo(id, index + 1) },
          "sep",
          { label: t("prov.order.top"), disabled: index === 0, onSelect: () => moveTo(id, 0) },
          { label: t("prov.order.bottom"), disabled: index === last, onSelect: () => moveTo(id, last) },
        ];
      },
    });
    el.dataset.role = "menu";
    return el;
  }

  return { handle, menu, busy: () => Boolean(drag) };
}
