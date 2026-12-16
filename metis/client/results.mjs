const overscan = 4;

function finalItem(page, pdf) {
  return pdf ? page?.hits.at(-1)?.itemId : page?.items.at(-1)?.id;
}

export async function readResultPages(read, previous, {append, depth, pdf, changedItems, signal}) {
  const pages = append ? [...previous] : [];
  while (pages.length < depth) {
    signal.throwIfAborted();
    const index = pages.length;
    const prior = previous[index - 1];
    const after = pages.at(-1)?.next ?? null;
    let value = previous[index];
    const lower = finalItem(prior, pdf);
    const upper = index < previous.length - 1 ? finalItem(value, pdf) : undefined;
    // A PDF can have hits on both sides of a page boundary for the same item.
    const changed = !changedItems || changedItems.some(id =>
      (!lower || id > lower || (pdf && id === lower)) && (!upper || id <= upper));
    // An insertion or removal can shift the next cursor. Read subsequent
    // pages until their starting cursor agrees with the previously loaded one.
    if (!value || changed || after !== (prior?.next ?? null)) value = await read(after);
    pages.push(value);
    if (!value.next) break;
  }
  return pages;
}

export function resultWindow({viewport, list, measure, activate}) {
  let entries = [], selected, cursor = 0;
  const mounted = new Map();
  const rowHeight = () => measure.getBoundingClientRect().height;
  const focusedIndex = () => list.contains(document.activeElement) ? Number(document.activeElement.dataset.index) : null;

  function makeRow(entry, index) {
    const row = document.createElement("li");
    const cell = document.createElement("div");
    const button = document.createElement("button");
    const title = document.createElement("span");
    button.type = "button";
    button.dataset.index = index;
    button.setAttribute("aria-controls", "inspector");
    title.className = "result-title";
    title.textContent = entry.title;
    button.append(title);
    cell.className = "result-cell";
    cell.setAttribute("role", "gridcell");
    cell.append(button);
    row.append(cell);
    let excerpt;
    if (entry.excerpt) {
      excerpt = document.createElement("p");
      excerpt.className = "search-excerpt";
      excerpt.id = "result-excerpt-" + index;
      excerpt.textContent = entry.excerpt;
      button.setAttribute("aria-describedby", excerpt.id);
      cell.append(excerpt);
    }
    row.setAttribute("role", "row");
    row.setAttribute("aria-rowindex", index + 1);
    return {row, button, title, excerpt};
  }

  function render(focused = focusedIndex()) {
    const height = rowHeight();
    if (!height) return;
    list.style.blockSize = entries.length * height + "px";
    const first = Math.min(Math.floor(viewport.scrollTop / height), Math.max(0, entries.length - 1));
    const start = Math.max(0, first - overscan);
    const end = Math.min(entries.length, Math.ceil((viewport.scrollTop + viewport.clientHeight) / height) + overscan);
    if (focused !== null) cursor = focused;
    else if (cursor < start || cursor >= end) cursor = first;
    const visible = Array.from({length: end - start}, (_, index) => start + index);
    // Retain the focused button when someone scrolls with a pointer.
    if (focused !== null && focused < start) visible.unshift(focused);
    if (focused !== null && focused >= end) visible.push(focused);
    const keep = new Set(visible);
    for (const [index, {row}] of mounted) {
      if (!keep.has(index)) {
        row.remove();
        mounted.delete(index);
      }
    }
    let following = null;
    for (const index of visible.reverse()) {
      const entry = entries[index];
      let node = mounted.get(index);
      if (!node) {
        node = makeRow(entry, index);
        mounted.set(index, node);
        list.insertBefore(node.row, following);
      }
      const {row, button} = node;
      following = row;
      row.style.insetBlockStart = index * height + "px";
      button.tabIndex = index === cursor ? 0 : -1;
      if (entry.id === selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  function updateTotal(total) {
    const value = String(total), previous = list.getAttribute("aria-rowcount");
    if (previous === value) return;
    if (previous === null) {
      list.setAttribute("aria-rowcount", value);
      return;
    }
    // Some screen readers cache table dimensions for the life of the grid.
    // Publish a fresh grid when its total changes, retaining existing rows.
    const replacement = list.cloneNode(false);
    replacement.setAttribute("aria-rowcount", value);
    replacement.append(...list.children);
    list.replaceWith(replacement);
    list = replacement;
  }

  function focus(index) {
    if (!entries.length) return false;
    index = Math.max(0, Math.min(index, entries.length - 1));
    const height = rowHeight();
    const top = index * height, bottom = top + height;
    if (top < viewport.scrollTop || height > viewport.clientHeight) viewport.scrollTop = top;
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
    render();
    mounted.get(index)?.button.focus({preventScroll: true});
    return mounted.has(index);
  }

  let frame;
  viewport.addEventListener("scroll", () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = undefined; render(); });
  }, {passive: true});
  const sizes = new ResizeObserver(() => render());
  sizes.observe(viewport);
  sizes.observe(measure);
  viewport.addEventListener("focusin", () => render());
  viewport.addEventListener("click", event => {
    const button = event.target.closest("button[data-index]");
    if (button) void activate(entries[Number(button.dataset.index)]);
  });
  viewport.addEventListener("keydown", event => {
    const index = focusedIndex();
    if (index === null || event.altKey || event.metaKey || event.shiftKey || (event.ctrlKey && !["Home", "End"].includes(event.key))) return;
    const page = Math.max(1, Math.floor(viewport.clientHeight / rowHeight()));
    const steps = {ArrowUp: index - 1, ArrowDown: index + 1, PageUp: index - page, PageDown: index + page,
      Home: 0, End: entries.length - 1};
    if (!Object.hasOwn(steps, event.key)) return;
    event.preventDefault();
    focus(steps[event.key]);
  });

  return {
    get count() { return entries.length; },
    set(rows, {append = false, preserve = false, pdf = false, next = false, reveal = false} = {}) {
      const focused = focusedIndex();
      if (append) {
        const firstNew = entries.length;
        entries.push(...rows);
        updateTotal(next ? -1 : entries.length);
        render(focused);
        if (rows.length && reveal) focus(firstNew);
        else if (focused !== null && focusedIndex() === null) mounted.get(focused)?.button.focus({preventScroll: true});
        return;
      }
      const focusKey = preserve && focused !== null ? entries[focused]?.key : undefined;
      const oldCursor = preserve ? entries[cursor]?.key : undefined;
      const oldScroll = preserve ? viewport.scrollTop : 0;
      const oldHeight = preserve ? rowHeight() : 0;
      const topIndex = oldHeight ? Math.floor(oldScroll / oldHeight) : 0;
      const topKey = oldScroll > 0 ? entries[topIndex]?.key : undefined;
      for (const [index, node] of mounted) {
        const before = entries[index], after = rows[index];
        if (preserve && before.key === after?.key && Boolean(before.excerpt) === Boolean(after.excerpt)) {
          if (before.title !== after.title) node.title.textContent = after.title;
          if (node.excerpt && before.excerpt !== after.excerpt) node.excerpt.textContent = after.excerpt;
        } else {
          node.row.remove();
          mounted.delete(index);
        }
      }
      entries = rows;
      updateTotal(next ? -1 : entries.length);
      viewport.toggleAttribute("data-pdf", pdf);
      viewport.hidden = !rows.length;
      const height = rowHeight();
      list.style.blockSize = entries.length * height + "px";
      const newTop = topKey === undefined ? -1 : entries.findIndex(entry => entry.key === topKey);
      viewport.scrollTop = newTop < 0 ? oldScroll : newTop * height + oldScroll - topIndex * oldHeight;
      cursor = Math.max(0, entries.findIndex(entry => entry.key === oldCursor));
      const retained = focusKey === undefined ? -1 : entries.findIndex(entry => entry.key === focusKey);
      render(retained < 0 ? null : retained);
      if (focused !== null && focusedIndex() === null) {
        if (retained >= 0) {
          mounted.get(retained)?.button.focus({preventScroll: true});
          return;
        }
        if (!focus(focusKey ? focused : 0)) return false;
      }
    },
    select(id) { selected = id; render(); },
    restoreFocus() { return focus(cursor); }
  };
}
