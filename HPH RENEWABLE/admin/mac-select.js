// Mac-style dropdown menus for every <select> on the admin page.
//
// The browser's own list looks different on every device, so this opens our
// own menu instead, styled like a macOS pop-up button's menu (frosted panel,
// tick beside the chosen item, blue highlight, the chosen item opening over
// the box). The <select> itself stays in the page and keeps its own look, so
// forms, saving and `change` listeners work exactly as before: picking an
// item sets the select's value and fires `input` and `change`.
//
// It works by catching the press (mouse, touch or keyboard) on any <select>
// before the browser opens its list, through listeners on the window, so
// dropdowns added later are covered with no setup. Opt one out with
// `data-native-select` on it or a parent. Multi-selects and list boxes are
// left alone. Styles: mac-select.css.
(() => {
    "use strict";

    const MARGIN = 8;          // gap kept between the menu and the window's edge
    const HOLD_MS = 300;       // a release sooner than this after opening is the opening click
    const TYPE_MS = 700;       // type-ahead: letters typed within this count as one search
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const canPopover = typeof HTMLElement.prototype.showPopover === "function";

    let open = null;           // { select, menu, items, active, openedAt, moved, busy }
    let justClosed = null;     // { select, at }: stops a press that closed a menu reopening it
    let touch = null;          // { select, x, y }
    let typed = "", typedAt = 0;
    let uid = 0;

    const usable = (s) => s instanceof HTMLSelectElement
        && !s.multiple && s.size <= 1 && !s.disabled
        && !s.closest("[data-native-select]");

    const selectFrom = (target) => target && target.closest ? target.closest("select") : null;

    const recentlyClosed = (s) => justClosed && justClosed.select === s && Date.now() - justClosed.at < 400;

    // ----- building the menu -----

    const CHECK = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4l2.5 2.5 5.1-5.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    function addItem(menu, items, option) {
        if (option.hidden) return;
        const item = document.createElement("div");
        item.className = "ms-item";
        item.id = "ms-item-" + (++uid);
        item.setAttribute("role", "option");
        const selected = option.selected;
        item.setAttribute("aria-selected", selected ? "true" : "false");
        if (option.disabled || (option.parentElement && option.parentElement.disabled)) {
            item.classList.add("ms-disabled");
            item.setAttribute("aria-disabled", "true");
        }
        const check = document.createElement("span");
        check.className = "ms-check";
        if (selected) check.innerHTML = CHECK;
        const label = document.createElement("span");
        label.className = "ms-label";
        label.textContent = option.label || option.textContent;
        item.append(check, label);
        item.msOption = option;
        item.msIndex = items.length;
        items.push(item);
        menu.appendChild(item);
    }

    function build(select) {
        const menu = document.createElement("div");
        menu.className = "ms-menu";
        menu.setAttribute("role", "listbox");
        const name = select.getAttribute("aria-label")
            || (select.labels && select.labels[0] && select.labels[0].textContent.trim());
        if (name) menu.setAttribute("aria-label", name);
        if (canPopover) menu.setAttribute("popover", "manual");

        const items = [];
        let lastWasRule = true;
        for (const child of select.children) {
            if (child instanceof HTMLOptionElement) {
                addItem(menu, items, child);
                lastWasRule = false;
            } else if (child instanceof HTMLOptGroupElement) {
                if (!lastWasRule && menu.lastChild) {
                    menu.appendChild(Object.assign(document.createElement("div"), { className: "ms-rule" }));
                }
                if (child.label) {
                    const head = document.createElement("div");
                    head.className = "ms-head";
                    head.setAttribute("role", "presentation");
                    head.textContent = child.label;
                    menu.appendChild(head);
                }
                for (const option of child.children) {
                    if (option instanceof HTMLOptionElement) addItem(menu, items, option);
                }
                lastWasRule = false;
            } else if (child instanceof HTMLHRElement && !lastWasRule) {
                menu.appendChild(Object.assign(document.createElement("div"), { className: "ms-rule" }));
                lastWasRule = true;
            }
        }
        return { menu, items };
    }

    // ----- placing it: the chosen item sits over the box, like on a Mac -----

    function place(select, menu, items) {
        const box = select.getBoundingClientRect();
        const cs = getComputedStyle(select);
        const vw = document.documentElement.clientWidth;
        const vh = window.innerHeight;

        // Line the item text up with the box's text: the menu starts left of
        // the box by the menu padding and tick column, less the box's padding.
        const sample = items[0];
        let inset = 0;
        if (sample) {
            menu.style.left = "0px";
            menu.style.top = "0px";
            const mr = menu.getBoundingClientRect();
            const lr = sample.querySelector(".ms-label").getBoundingClientRect();
            inset = lr.left - mr.left;
        }
        const textLeft = box.left + parseFloat(cs.paddingLeft || 0) + parseFloat(cs.borderLeftWidth || 0);
        // At least as wide as the box, measured from where the menu starts.
        menu.style.minWidth = Math.max(box.right - (textLeft - inset), 120) + "px";
        menu.style.maxWidth = (vw - MARGIN * 2) + "px";
        menu.style.maxHeight = (vh - MARGIN * 2) + "px";

        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        let left = textLeft - inset;
        left = Math.min(Math.max(left, MARGIN), vw - MARGIN - width);

        const chosen = items.find((i) => i.getAttribute("aria-selected") === "true") || items[0];
        const centre = box.top + box.height / 2;
        const want = chosen ? centre - (chosen.offsetTop + chosen.offsetHeight / 2) : box.bottom;
        const top = Math.min(Math.max(want, MARGIN), vh - MARGIN - height);

        menu.style.left = Math.round(left) + "px";
        menu.style.top = Math.round(top) + "px";
        // Pushed down by the top edge: scroll so the chosen item still meets the box.
        if (top > want && menu.scrollHeight > menu.clientHeight) menu.scrollTop = top - want;
        if (chosen) {
            const r = chosen.getBoundingClientRect(), m = menu.getBoundingClientRect();
            if (r.bottom > m.bottom || r.top < m.top) chosen.scrollIntoView({ block: "nearest" });
        }
    }

    // ----- opening and closing -----

    function openMenu(select, how) {
        closeMenu(false);
        if (!select.options.length) return;
        const { menu, items } = build(select);
        document.body.appendChild(menu);
        if (canPopover) { try { menu.showPopover(); } catch (e) { /* already shown */ } }
        place(select, menu, items);
        if (!reduced.matches) menu.classList.add("ms-in");
        // The list pages' filters and the add/edit forms have 4px corners,
        // so their menus do too.
        if (select.closest(".admin-sidebar, .admin-install-form")) menu.classList.add("ms-tight");

        open = { select, menu, items, active: -1, openedAt: Date.now(), moved: false, busy: false, how };
        select.setAttribute("aria-expanded", "true");
        select.classList.add("ms-open");

        // From the keyboard the chosen item starts highlighted; from a pointer
        // nothing is until it moves over an item, as on a Mac.
        if (how === "key") {
            const chosen = items.findIndex((i) => i.getAttribute("aria-selected") === "true");
            setActive(chosen >= 0 ? chosen : nextEnabled(-1, 1));
        }

        // Pressing in the menu mustn't take focus off the box.
        menu.addEventListener("mousedown", (e) => e.preventDefault());
        menu.addEventListener("pointermove", onMenuMove);
        menu.addEventListener("pointerleave", () => { if (open && !open.busy && open.how !== "key") setActive(-1); });
        menu.addEventListener("pointerup", onMenuUp);
        menu.addEventListener("click", onMenuClick);
        menu.addEventListener("contextmenu", (e) => e.preventDefault());
    }

    function closeMenu(animate) {
        if (!open) return;
        const { select, menu } = open;
        open = null;
        select.removeAttribute("aria-expanded");
        select.removeAttribute("aria-activedescendant");
        select.classList.remove("ms-open");
        const remove = () => {
            if (canPopover) { try { menu.hidePopover(); } catch (e) { /* gone */ } }
            menu.remove();
        };
        if (animate && !reduced.matches) {
            menu.classList.add("ms-out");
            setTimeout(remove, 160);
        } else {
            remove();
        }
    }

    function setActive(index) {
        if (!open) return;
        const { items, select } = open;
        if (open.active >= 0 && items[open.active]) items[open.active].classList.remove("ms-active");
        open.active = index;
        if (index >= 0 && items[index]) {
            items[index].classList.add("ms-active");
            select.setAttribute("aria-activedescendant", items[index].id);
            if (open.how === "key") items[index].scrollIntoView({ block: "nearest" });
        } else {
            select.removeAttribute("aria-activedescendant");
        }
    }

    function nextEnabled(from, step) {
        const items = open ? open.items : [];
        for (let i = from + step; i >= 0 && i < items.length; i += step) {
            if (!items[i].classList.contains("ms-disabled")) return i;
        }
        return from;
    }

    // Picking: the item blinks once, as a Mac menu does, then the menu fades.
    function choose(index) {
        if (!open || open.busy) return;
        const item = open.items[index];
        if (!item || item.classList.contains("ms-disabled")) return;
        const { select } = open;
        const option = item.msOption;
        open.busy = true;

        const finish = () => {
            closeMenu(true);
            if (!option.selected) {
                option.selected = true;
                select.dispatchEvent(new Event("input", { bubbles: true }));
                select.dispatchEvent(new Event("change", { bubbles: true }));
            }
        };
        if (reduced.matches) { finish(); return; }
        setActive(index);
        item.classList.add("ms-blink");
        setTimeout(finish, 110);
    }

    // ----- pointer inside the menu -----

    function itemFrom(target) {
        const item = target && target.closest ? target.closest(".ms-item") : null;
        return item && open && open.items.includes(item) ? item : null;
    }

    function onMenuMove(e) {
        if (!open || open.busy) return;
        open.how = "pointer";
        const item = itemFrom(e.target);
        const index = item && !item.classList.contains("ms-disabled") ? item.msIndex : -1;
        if (index !== open.active) {
            if (Date.now() - open.openedAt > 60) open.moved = true;
            setActive(index);
        }
    }

    // Press on the box, drag to an item, let go: picks it (the Mac way).
    // A quick click just opens the menu, and a second click picks.
    function onMenuUp(e) {
        if (!open || open.busy || e.pointerType === "touch") return;
        const item = itemFrom(e.target);
        if (!item) return;
        if (Date.now() - open.openedAt < HOLD_MS && !open.moved) return;
        e.preventDefault();
        choose(item.msIndex);
    }

    function onMenuClick(e) {
        if (!open || open.busy) return;
        const item = itemFrom(e.target);
        if (item) choose(item.msIndex);
    }

    // ----- catching the press before the browser opens its own list -----

    window.addEventListener("pointerdown", (e) => {
        if (!open) return;
        if (open.menu.contains(e.target)) return;
        const s = open.select;
        if (selectFrom(e.target) === s) justClosed = { select: s, at: Date.now() };
        closeMenu(false);
    }, true);

    window.addEventListener("mousedown", (e) => {
        const s = selectFrom(e.target);
        if (!usable(s)) return;
        e.preventDefault();               // no browser list, no focus change yet
        if (e.button !== 0) return;
        if (recentlyClosed(s)) { justClosed = null; return; }
        s.focus({ preventScroll: true });
        openMenu(s, "pointer");
    }, true);

    // Touch: a tap opens our menu; a swipe that starts on a dropdown still scrolls.
    window.addEventListener("touchstart", (e) => {
        const s = selectFrom(e.target);
        touch = usable(s) && e.touches.length === 1
            ? { select: s, x: e.touches[0].clientX, y: e.touches[0].clientY }
            : null;
    }, { capture: true, passive: true });

    window.addEventListener("touchend", (e) => {
        const t = touch;
        touch = null;
        if (!t || !e.cancelable) return;
        const p = e.changedTouches[0];
        if (Math.hypot(p.clientX - t.x, p.clientY - t.y) > 10) return;
        if (selectFrom(document.elementFromPoint(p.clientX, p.clientY)) !== t.select) return;
        e.preventDefault();               // stops the phone's own picker and the focus
        if (recentlyClosed(t.select)) { justClosed = null; return; }
        openMenu(t.select, "pointer");
    }, { capture: true, passive: false });

    // ----- keyboard -----

    window.addEventListener("keydown", (e) => {
        if (open) {
            if (open.busy) { e.preventDefault(); e.stopImmediatePropagation(); return; }
            const key = e.key;
            let handled = true;
            open.how = "key";
            if (key === "ArrowDown") setActive(open.active < 0 ? nextEnabled(-1, 1) : nextEnabled(open.active, 1));
            else if (key === "ArrowUp") setActive(open.active < 0 ? nextEnabled(open.items.length, -1) : nextEnabled(open.active, -1));
            else if (key === "Home" || key === "PageUp") setActive(nextEnabled(-1, 1));
            else if (key === "End" || key === "PageDown") setActive(nextEnabled(open.items.length, -1));
            else if (key === "Enter" || (key === " " && !typed)) { if (open.active >= 0) choose(open.active); else closeMenu(true); }
            else if (key === "Escape") closeMenu(true);
            else if (key === "Tab") { closeMenu(false); handled = false; }
            else if (key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) typeAhead(key);
            else handled = false;
            if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
            return;
        }
        const s = selectFrom(e.target);
        if (!usable(s) || e.target !== s) return;
        const opens = e.key === " " || e.key === "F4"
            || ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.ctrlKey && !e.metaKey);
        if (!opens) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        openMenu(s, "key");
    }, true);

    // Typing letters jumps to the first item that starts with them.
    function typeAhead(ch) {
        const now = Date.now();
        typed = now - typedAt > TYPE_MS ? ch : typed + ch;
        typedAt = now;
        setTimeout(() => { if (Date.now() - typedAt >= TYPE_MS) typed = ""; }, TYPE_MS + 20);
        const query = typed.toLowerCase();
        const items = open.items;
        const repeat = query.length > 1 && [...query].every((c) => c === query[0]);
        const find = repeat ? query[0] : query;
        const start = repeat || query.length === 1 ? open.active + 1 : Math.max(open.active, 0);
        for (let n = 0; n < items.length; n++) {
            const i = (start + n) % items.length;
            const item = items[i];
            if (item.classList.contains("ms-disabled")) continue;
            if (item.textContent.trim().toLowerCase().startsWith(find)) { setActive(i); return; }
        }
    }

    // ----- anything else that should close it -----

    window.addEventListener("scroll", (e) => {
        if (open && !(e.target instanceof Node && open.menu.contains(e.target))) closeMenu(false);
    }, true);
    window.addEventListener("resize", () => closeMenu(false));
    window.addEventListener("blur", () => closeMenu(false));
    document.addEventListener("visibilitychange", () => { if (document.hidden) closeMenu(false); });
    document.addEventListener("focusin", (e) => {
        if (open && e.target !== open.select && !open.menu.contains(e.target)) closeMenu(false);
    });
})();
