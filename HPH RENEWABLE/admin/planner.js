// To-do and Calendar pages of the admin page (body[data-view="todo"|"calendar"]).
// admin.js imports this and calls initPlanner() once, then showTodo() /
// showCalendar() when the pages open. Styles: planner.css.
//
// - To-do: personal. Firestore todos/{email, lower-case}/items/{id}
//   { title, notes, due ("YYYY-MM-DD" or ""), time ("HH:MM" or ""), done, doneAt,
//     viaTangee, createdAt, updatedAt }. Only its owner can read it (firestore.rules).
// - Calendar: one calendar shared by the team, the Calendar page in Accounts.
//   Firestore calendarEvents/{id} { title, kind, date, endDate, start, end,
//   location, notes, visitId, viaTangee, createdAt/By, updatedAt/By }.
//   View reads; Edit adds and changes any event and deletes their own; Edit +
//   delete deletes any.
// Tangee changes both too (functions/planner.js): his items carry viaTangee and
// show "Added by Tangee". When he changes something, tangee.js fires
// "tangee:changed" and the pages reload. Keep the fields, limits and kinds in step
// with isValidTodo / isValidCalendarEvent in /firestore.rules and functions/planner.js.

export const CAL_KINDS = [
    ["visit", "Site visit"], ["install", "Installation"], ["meeting", "Meeting"], ["delivery", "Delivery"], ["other", "Other"],
];
const KIND_NAME = Object.fromEntries(CAL_KINDS);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_CHIPS = 3;

let ctx = null;
let todoPane, calPane, todoCount;
let todos = [];
let todosLoaded = false;
let todoTab = "open";
let editingTodo = null;
let events = [];
let month = null;          // first day of the shown month (Date)
let selectedDay = "";      // "YYYY-MM-DD"
let calPanel = null;       // what the side panel shows: null (the day), { edit: event|null }

// ---------------------------------------------------------------- helpers
const el = (...a) => ctx.el(...a);
const fs = () => ctx.firestore;

function iso(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const fromIso = (s) => new Date(`${s}T00:00:00`);
const todayIso = () => iso(new Date());
function addDays(s, n) {
    const d = fromIso(s);
    d.setDate(d.getDate() + n);
    return iso(d);
}
function timeLabel(t) {
    if (!t) return "";
    const [h, m] = t.split(":").map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function dayLabel(s, opts = { weekday: "long", month: "long", day: "numeric" }) {
    return fromIso(s).toLocaleDateString(undefined, opts);
}
function icon(name) {
    const i = el("span", "material-symbols-rounded", name);
    i.setAttribute("aria-hidden", "true");
    return i;
}
function button(className, label, onClick, iconName) {
    const b = el("button", className);
    b.type = "button";
    if (iconName) b.append(icon(iconName));
    if (label) b.append(el("span", "", label));
    if (onClick) b.addEventListener("click", onClick);
    return b;
}
function field(label, input, className = "") {
    const wrap = el("label", `pl-field ${className}`.trim());
    wrap.append(el("span", "pl-label", label), input);
    return wrap;
}
function input(type, value = "", attrs = {}) {
    const node = el(type === "textarea" ? "textarea" : "input", "pl-input");
    if (type !== "textarea") node.type = type;
    node.value = value;
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
}
function tangeeTag() {
    const tag = el("span", "pl-tag pl-tag-tangee");
    tag.append(el("span", "pl-tangee-mark"), "Tangee");
    tag.title = "Added by Tangee";
    return tag;
}
function oops(err, what) {
    console.error(`Admin: ${what} failed`, err);
    alert(err && err.code === "permission-denied"
        ? `Couldn't ${what}: this account isn't allowed (or the new Firestore rules aren't published yet).`
        : `Couldn't ${what}. Check your connection and try again.`);
}

export function initPlanner(options) {
    ctx = options;
    todoPane = document.querySelector(".admin-todo");
    calPane = document.querySelector(".admin-calendar");
    todoCount = document.querySelector('.admin-tab-count[data-count="todo"]');
    // Tangee changed the list or calendar: reload whichever is affected.
    document.addEventListener("tangee:changed", (e) => {
        const changed = e.detail || [];
        if (changed.includes("todo")) loadTodos().then(() => { if (!todoPane.hidden) drawTodos(); });
        if (changed.includes("calendar") && !calPane.hidden) loadEvents();
    });
}

// Signed out: forget everything.
export function resetPlanner() {
    todos = [];
    todosLoaded = false;
    events = [];
    editingTodo = null;
    calPanel = null;
    month = null;
    if (todoCount) todoCount.textContent = "";
    todoPane?.replaceChildren();
    calPane?.replaceChildren();
}


// ------------------------------------------------------------------ to-do

const todoCol = () => fs().collection(ctx.db, "todos", ctx.email(), "items");

export async function loadTodos() {
    if (!ctx.email()) return;
    try {
        const snap = await fs().getDocs(todoCol());
        todos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        todosLoaded = true;
    } catch (err) {
        console.warn("Admin: couldn't load the to-do list", err);
        todosLoaded = "error";
    }
    updateTodoCount();
}

// The navigation's count: open to-dos that are due today or overdue.
function updateTodoCount() {
    if (!todoCount) return;
    const today = todayIso();
    const due = todos.filter((t) => !t.done && t.due && t.due <= today).length;
    todoCount.textContent = due ? String(due) : "";
}

export function showTodo() {
    drawTodos();
    loadTodos().then(drawTodos);
}

function todoGroup(t, today) {
    if (!t.due) return "none";
    if (t.due < today) return "overdue";
    if (t.due === today) return "today";
    if (t.due === addDays(today, 1)) return "tomorrow";
    if (t.due <= addDays(today, 7)) return "week";
    return "later";
}
const GROUPS = [["overdue", "Overdue"], ["today", "Today"], ["tomorrow", "Tomorrow"], ["week", "Next 7 days"], ["later", "Later"], ["none", "No date"]];
const byDue = (a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (a.time || "99").localeCompare(b.time || "99")
    || (a.title || "").localeCompare(b.title || "");
const millis = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : 0);

function drawTodos() {
    if (!todoPane || todoPane.hidden) return;
    const head = el("div", "pl-head");
    const titles = el("div", "pl-titles");
    titles.append(el("h1", "admin-title", "To-do"), el("p", "pl-sub", "Only you can see this list. Tangee can add to it and tick things off for you."));
    head.append(titles);

    const open = todos.filter((t) => !t.done);
    const done = todos.filter((t) => t.done);
    const tabs = el("div", "pl-seg");
    tabs.setAttribute("role", "tablist");
    for (const [key, label, n] of [["open", "Open", open.length], ["done", "Done", done.length]]) {
        const b = button(`pl-seg-btn${todoTab === key ? " on" : ""}`, `${label}${n ? ` ${n}` : ""}`, () => { todoTab = key; editingTodo = null; drawTodos(); });
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(todoTab === key));
        tabs.append(b);
    }
    head.append(tabs);

    const body = el("div", "pl-todo-body");
    if (todosLoaded === "error") {
        body.append(el("p", "pl-empty", "Couldn't load your to-do list. If this keeps happening, the new Firestore rules may not be published yet."));
    } else if (!todosLoaded) {
        body.append(el("p", "pl-empty", "Loading…"));
    } else if (todoTab === "open") {
        body.append(addTodoForm());
        const today = todayIso();
        if (!open.length) {
            const empty = el("div", "pl-empty-big");
            empty.append(icon("task_alt"), el("p", "", "Nothing to do. Add something above, or ask Tangee: “remind me to call Maria on Friday”."));
            body.append(empty);
        }
        for (const [key, label] of GROUPS) {
            const items = open.filter((t) => todoGroup(t, today) === key).sort(byDue);
            if (!items.length) continue;
            const section = el("section", `pl-group pl-group-${key}`);
            const h = el("h2", "pl-group-title", label);
            h.append(el("span", "pl-group-count", String(items.length)));
            const list = el("ul", "pl-list");
            list.append(...items.map((t) => todoRow(t, today)));
            section.append(h, list);
            body.append(section);
        }
    } else {
        if (!done.length) body.append(el("p", "pl-empty", "Nothing done yet."));
        const list = el("ul", "pl-list");
        list.append(...done.sort((a, b) => millis(b.doneAt) - millis(a.doneAt)).slice(0, 200).map((t) => todoRow(t, todayIso())));
        body.append(list);
    }
    todoPane.replaceChildren(head, body);
}

function addTodoForm() {
    const form = el("form", "pl-add");
    const mark = el("span", "pl-add-plus");
    mark.append(icon("add"));
    const title = input("text", "", { placeholder: "Add a to-do", maxlength: "200", "aria-label": "New to-do" });
    const due = input("date", "", { "aria-label": "Due date" });
    const time = input("time", "", { "aria-label": "Time" });
    time.hidden = true;
    // A picked date keeps the options shown after the field is left (planner.css).
    const dated = () => form.classList.toggle("pl-add-dated", Boolean(due.value));
    due.addEventListener("input", () => { time.hidden = !due.value; if (!due.value) time.value = ""; dated(); });
    const quick = el("div", "pl-quick");
    for (const [label, n] of [["Today", 0], ["Tomorrow", 1]]) {
        quick.append(button("pl-chip", label, () => { due.value = addDays(todayIso(), n); time.hidden = false; dated(); title.focus(); }));
    }
    const add = el("button", "admin-action admin-action-primary pl-add-btn", "Add");
    add.type = "submit";
    const row = el("div", "pl-add-row");
    row.append(mark, title);
    const more = el("div", "pl-add-more");
    more.append(quick, due, time, add);
    form.append(row, more);
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const text = title.value.replace(/\s+/g, " ").trim();
        if (!text) { title.focus(); return; }
        add.disabled = true;
        const item = {
            title: text.slice(0, 200), notes: "", due: due.value || "", time: due.value ? time.value || "" : "",
            done: false, doneAt: null, viaTangee: false,
            createdAt: fs().serverTimestamp(), updatedAt: fs().serverTimestamp(),
        };
        try {
            const ref = fs().doc(todoCol());
            await fs().setDoc(ref, item);
            todos.push({ id: ref.id, ...item, createdAt: null });
            updateTodoCount();
            drawTodos();
            todoPane.querySelector(".pl-add input").focus();
        } catch (err) {
            add.disabled = false;
            oops(err, "add the to-do");
        }
    });
    return form;
}

function todoRow(t, today) {
    if (editingTodo === t.id) return todoEditRow(t);
    const li = el("li", `pl-row${t.done ? " done" : ""}`);
    const check = el("button", "pl-check");
    check.type = "button";
    check.setAttribute("aria-label", t.done ? `Mark “${t.title}” as not done` : `Mark “${t.title}” as done`);
    check.setAttribute("aria-pressed", String(!!t.done));
    check.addEventListener("click", () => toggleTodo(t, li));
    const main = el("div", "pl-row-main");
    const title = el("button", "pl-row-title", t.title);
    title.type = "button";
    title.title = "Edit";
    title.addEventListener("click", () => { editingTodo = t.id; drawTodos(); });
    main.append(title);
    if (t.notes) main.append(el("p", "pl-row-notes", t.notes));
    const meta = el("div", "pl-row-meta");
    if (t.due) {
        const overdue = !t.done && t.due < today;
        const when = t.due === today ? "Today" : t.due === addDays(today, 1) ? "Tomorrow"
            : dayLabel(t.due, { weekday: "short", month: "short", day: "numeric", ...(t.due.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}) });
        const chip = el("span", `pl-due${overdue ? " overdue" : t.due === today ? " today" : ""}`);
        chip.append(icon("event"), `${when}${t.time ? `, ${timeLabel(t.time)}` : ""}`);
        meta.append(chip);
    }
    if (t.viaTangee) meta.append(tangeeTag());
    if (meta.children.length) main.append(meta);
    const del = button("pl-icon-btn pl-row-del", "", () => deleteTodo(t), "delete");
    del.setAttribute("aria-label", `Delete “${t.title}”`);
    del.title = "Delete";
    li.append(check, main, del);
    return li;
}

function todoEditRow(t) {
    const li = el("li", "pl-row pl-row-edit");
    const form = el("form", "pl-edit");
    const title = input("text", t.title, { maxlength: "200", required: "" });
    const notes = input("textarea", t.notes || "", { maxlength: "2000", rows: "3", placeholder: "Notes" });
    const due = input("date", t.due || "");
    const time = input("time", t.time || "");
    const when = el("div", "pl-edit-when");
    when.append(field("Due", due), field("Time", time));
    const actions = el("div", "pl-edit-actions");
    const save = el("button", "admin-action admin-action-primary", "Save");
    save.type = "submit";
    actions.append(
        button("admin-action pl-danger", "Delete", () => deleteTodo(t), "delete"),
        el("span", "pl-spacer"),
        button("admin-action", "Cancel", () => { editingTodo = null; drawTodos(); }),
        save,
    );
    form.append(field("To-do", title), field("Notes", notes), when, actions);
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") { editingTodo = null; drawTodos(); } });
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const change = {
            title: title.value.replace(/\s+/g, " ").trim().slice(0, 200),
            notes: notes.value.trim().slice(0, 2000),
            due: due.value || "",
            time: due.value ? time.value || "" : "",
        };
        if (!change.title) { title.focus(); return; }
        save.disabled = true;
        try {
            await fs().updateDoc(fs().doc(todoCol(), t.id), { ...change, updatedAt: fs().serverTimestamp() });
            Object.assign(t, change);
            editingTodo = null;
            updateTodoCount();
            drawTodos();
        } catch (err) {
            save.disabled = false;
            oops(err, "save the to-do");
        }
    });
    li.append(form);
    queueMicrotask(() => title.focus());
    return li;
}

async function toggleTodo(t, li) {
    const done = !t.done;
    li.classList.add(done ? "ticking" : "unticking");
    try {
        await fs().updateDoc(fs().doc(todoCol(), t.id), {
            done, doneAt: done ? fs().serverTimestamp() : null, updatedAt: fs().serverTimestamp(),
        });
        t.done = done;
        t.doneAt = done ? fs().Timestamp.now() : null;
        updateTodoCount();
        // Let the tick show for a moment before the row moves.
        setTimeout(drawTodos, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 450);
    } catch (err) {
        li.classList.remove("ticking", "unticking");
        oops(err, "update the to-do");
    }
}

async function deleteTodo(t) {
    if (!confirm(`Delete “${t.title}” from your to-do list?`)) return;
    try {
        await fs().deleteDoc(fs().doc(todoCol(), t.id));
        todos = todos.filter((x) => x.id !== t.id);
        editingTodo = null;
        updateTodoCount();
        drawTodos();
    } catch (err) {
        oops(err, "delete the to-do");
    }
}


// --------------------------------------------------------------- calendar

const eventCol = () => fs().collection(ctx.db, "calendarEvents");
const canEditCal = () => ctx.can("calendar", "edit");
const canDeleteEvent = (e) => ctx.can("calendar", "delete")
    || (ctx.can("calendar", "edit") && (e.createdBy || "").toLowerCase() === ctx.email());

// The 6 weeks shown for the month, Sunday first.
function gridDays() {
    const first = new Date(month);
    first.setDate(1 - first.getDay());
    return Array.from({ length: 42 }, (_, i) => {
        const d = new Date(first);
        d.setDate(first.getDate() + i);
        return iso(d);
    });
}

let loadToken = 0;
async function loadEvents() {
    const days = gridDays();
    const token = ++loadToken;
    try {
        const snap = await fs().getDocs(fs().query(eventCol(), fs().where("endDate", ">=", days[0])));
        if (token !== loadToken) return;
        events = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((e) => e.date <= days[41]);
        calPane.classList.remove("pl-cal-error");
    } catch (err) {
        if (token !== loadToken) return;
        console.warn("Admin: couldn't load the calendar", err);
        events = [];
        calPane.classList.add("pl-cal-error");
    }
    drawCalendar();
}

export function showCalendar() {
    if (!month) {
        const now = new Date();
        month = new Date(now.getFullYear(), now.getMonth(), 1);
        selectedDay = todayIso();
    }
    calPanel = null;
    drawCalendar();
    loadEvents();
}

function goMonth(n) {
    month = new Date(month.getFullYear(), month.getMonth() + n, 1);
    // Keep the selected day in the shown month.
    if (fromIso(selectedDay).getMonth() !== month.getMonth() || fromIso(selectedDay).getFullYear() !== month.getFullYear()) {
        selectedDay = iso(month);
    }
    calPanel = null;
    drawCalendar();
    loadEvents();
}

const eventsOn = (day) => events.filter((e) => e.date <= day && (e.endDate || e.date) >= day)
    .sort((a, b) => (a.start ? 1 : 0) - (b.start ? 1 : 0) || (a.start || "").localeCompare(b.start || "") || a.title.localeCompare(b.title));

function drawCalendar() {
    if (!calPane || calPane.hidden || !month) return;
    const head = el("div", "pl-head pl-cal-head");
    const titles = el("div", "pl-titles");
    titles.append(el("h1", "admin-title", month.toLocaleDateString(undefined, { month: "long", year: "numeric" })),
        el("p", "pl-sub", "Shared with the team. Tangee can add and move events for you."));
    const nav = el("div", "pl-cal-nav");
    const prev = button("pl-icon-btn", "", () => goMonth(-1), "chevron_left");
    prev.setAttribute("aria-label", "Previous month");
    const next = button("pl-icon-btn", "", () => goMonth(1), "chevron_right");
    next.setAttribute("aria-label", "Next month");
    const today = button("admin-action", "Today", () => {
        const now = new Date();
        month = new Date(now.getFullYear(), now.getMonth(), 1);
        selectedDay = todayIso();
        calPanel = null;
        drawCalendar();
        loadEvents();
    });
    nav.append(today, prev, next);
    if (canEditCal()) nav.append(button("admin-action admin-action-primary pl-new-event", "New event", () => { calPanel = { edit: null }; drawCalendar(); }, "add"));
    head.append(titles, nav);

    const layout = el("div", "pl-cal-layout");
    const grid = el("div", "pl-cal-grid");
    grid.setAttribute("role", "grid");
    for (const w of WEEKDAYS) grid.append(el("div", "pl-cal-wd", w));
    const today0 = todayIso();
    for (const day of gridDays()) {
        const cell = el("button", "pl-cal-day");
        cell.type = "button";
        const d = fromIso(day);
        if (d.getMonth() !== month.getMonth()) cell.classList.add("other");
        if (day === today0) cell.classList.add("today");
        if (day === selectedDay) cell.classList.add("selected");
        cell.setAttribute("aria-label", dayLabel(day));
        cell.append(el("span", "pl-cal-num", String(d.getDate())));
        const list = eventsOn(day);
        const chips = el("span", "pl-cal-chips");
        for (const e of list.slice(0, list.length > MAX_CHIPS ? MAX_CHIPS - 1 : MAX_CHIPS)) {
            const chip = el("span", `pl-cal-chip kind-${e.kind || "other"}${e.start ? "" : " allday"}`);
            if (e.start) chip.append(el("span", "pl-cal-chip-time", timeLabel(e.start).replace(":00", "").replace(" ", "").toLowerCase()));
            chip.append(el("span", "pl-cal-chip-title", e.title));
            chips.append(chip);
        }
        if (list.length > MAX_CHIPS) chips.append(el("span", "pl-cal-more", `+${list.length - (MAX_CHIPS - 1)} more`));
        // Phones: dots instead of chips.
        const dots = el("span", "pl-cal-dots");
        for (const e of list.slice(0, 4)) dots.append(el("span", `pl-cal-dot kind-${e.kind || "other"}`));
        cell.append(chips, dots);
        cell.addEventListener("click", () => { selectedDay = day; calPanel = null; drawCalendar(); });
        cell.addEventListener("dblclick", () => { if (canEditCal()) { selectedDay = day; calPanel = { edit: null }; drawCalendar(); } });
        grid.append(cell);
    }
    const side = el("aside", "pl-cal-side");
    side.append(calPanel ? eventForm(calPanel.edit) : dayPanel());
    layout.append(grid, side);
    const parts = [head];
    if (calPane.classList.contains("pl-cal-error")) {
        parts.push(el("p", "pl-empty pl-cal-warn", "Couldn't load the calendar. If this keeps happening, the new Firestore rules may not be published yet."));
    }
    parts.push(layout);
    calPane.replaceChildren(...parts);
}

function dayPanel() {
    const wrap = el("div", "pl-day");
    const h = el("h2", "pl-day-title", dayLabel(selectedDay));
    if (selectedDay === todayIso()) h.append(el("span", "pl-day-today", "Today"));
    wrap.append(h);
    const list = eventsOn(selectedDay);
    if (!list.length) wrap.append(el("p", "pl-empty", "Nothing on this day."));
    const ul = el("ul", "pl-events");
    for (const e of list) {
        const li = el("li", `pl-event kind-${e.kind || "other"}`);
        const when = el("div", "pl-event-when");
        when.textContent = e.start ? `${timeLabel(e.start)}${e.end ? ` – ${timeLabel(e.end)}` : ""}` : "All day";
        if (e.endDate && e.endDate !== e.date) {
            when.textContent += ` · ${dayLabel(e.date, { month: "short", day: "numeric" })} – ${dayLabel(e.endDate, { month: "short", day: "numeric" })}`;
        }
        const title = el("div", "pl-event-title", e.title);
        const meta = el("div", "pl-row-meta");
        meta.append(el("span", `pl-tag pl-kind kind-${e.kind || "other"}`, KIND_NAME[e.kind] || "Other"));
        if (e.viaTangee) meta.append(tangeeTag());
        li.append(when, title);
        if (e.location) {
            const loc = el("div", "pl-event-loc");
            loc.append(icon("location_on"), e.location);
            li.append(loc);
        }
        if (e.notes) li.append(el("p", "pl-row-notes", e.notes));
        li.append(meta);
        const foot = el("div", "pl-event-foot");
        foot.append(el("span", "pl-event-by", `Added by ${e.createdBy || "someone"}${e.updatedBy && e.updatedBy !== e.createdBy ? ` · changed by ${e.updatedBy}` : ""}`));
        const tools = el("span", "pl-event-tools");
        if (e.visitId && ctx.can("visits") && ctx.openVisit) tools.append(button("pl-link", "Open client", () => ctx.openVisit(e.visitId)));
        if (canEditCal()) tools.append(button("pl-link", "Edit", () => { calPanel = { edit: e }; drawCalendar(); }));
        if (canDeleteEvent(e)) tools.append(button("pl-link pl-danger", "Delete", () => deleteEvent(e)));
        foot.append(tools);
        li.append(foot);
        ul.append(li);
    }
    wrap.append(ul);
    if (canEditCal()) wrap.append(button("admin-action pl-day-add", "Add event on this day", () => { calPanel = { edit: null }; drawCalendar(); }, "add"));
    return wrap;
}

function eventForm(e) {
    const form = el("form", "pl-event-form");
    form.append(el("h2", "pl-day-title", e ? "Edit event" : "New event"));
    const title = input("text", e ? e.title : "", { maxlength: "200", required: "", placeholder: "e.g. Site visit: Maria Santos" });
    const kind = el("select", "pl-input");
    for (const [key, label] of CAL_KINDS) {
        const o = el("option", "", label);
        o.value = key;
        kind.append(o);
    }
    kind.value = e ? e.kind || "other" : "visit";
    const date = input("date", e ? e.date : selectedDay, { required: "" });
    const endDate = input("date", e && e.endDate !== e.date ? e.endDate : "");
    const allDay = input("checkbox");
    allDay.checked = e ? !e.start : false;
    const start = input("time", e ? e.start || "" : "09:00");
    const end = input("time", e ? e.end || "" : "10:00");
    const times = el("div", "pl-edit-when");
    times.append(field("Starts", start), field("Ends", end));
    const syncAllDay = () => { times.hidden = allDay.checked; };
    allDay.addEventListener("change", syncAllDay);
    syncAllDay();
    const allDayRow = el("label", "pl-check-field");
    allDayRow.append(allDay, el("span", "", "All day"));
    const dates = el("div", "pl-edit-when");
    dates.append(field("Date", date), field("Until (optional)", endDate));
    const location = input("text", e ? e.location || "" : "", { maxlength: "300", placeholder: "Address or place" });
    const notes = input("textarea", e ? e.notes || "" : "", { maxlength: "2000", rows: "3" });
    const error = el("p", "admin-action-error");
    error.hidden = true;
    const save = el("button", "admin-action admin-action-primary", e ? "Save" : "Add event");
    save.type = "submit";
    const actions = el("div", "pl-edit-actions");
    if (e && canDeleteEvent(e)) actions.append(button("admin-action pl-danger", "Delete", () => deleteEvent(e), "delete"));
    actions.append(el("span", "pl-spacer"), button("admin-action", "Cancel", () => { calPanel = null; drawCalendar(); }), save);
    form.append(field("Title", title), field("Type", kind), dates, allDayRow, times, field("Location", location), field("Notes", notes), error, actions);

    form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fail = (msg) => { error.textContent = msg; error.hidden = false; };
        const data = {
            title: title.value.replace(/\s+/g, " ").trim().slice(0, 200),
            kind: kind.value,
            date: date.value,
            endDate: endDate.value || date.value,
            start: allDay.checked ? "" : start.value,
            end: allDay.checked || !start.value ? "" : end.value,
            location: location.value.replace(/\s+/g, " ").trim().slice(0, 300),
            notes: notes.value.trim().slice(0, 2000),
        };
        if (!data.title) return fail("Give the event a title.");
        if (!data.date) return fail("Pick a date.");
        if (data.endDate < data.date) return fail("“Until” can't be before the date.");
        if (data.end && data.endDate === data.date && data.end <= data.start) return fail("The end time must be after the start.");
        save.disabled = true;
        const who = ctx.tokenEmail();
        try {
            if (e) {
                const change = { ...data, updatedAt: fs().serverTimestamp(), updatedBy: who };
                await fs().updateDoc(fs().doc(eventCol(), e.id), change);
                Object.assign(e, change);
            } else {
                const ref = fs().doc(eventCol());
                const item = {
                    ...data, visitId: "", viaTangee: false,
                    createdAt: fs().serverTimestamp(), createdBy: who, updatedAt: fs().serverTimestamp(), updatedBy: who,
                };
                await fs().setDoc(ref, item);
                events.push({ id: ref.id, ...item });
            }
            selectedDay = data.date;
            calPanel = null;
            const shown = fromIso(data.date);
            if (shown.getMonth() !== month.getMonth() || shown.getFullYear() !== month.getFullYear()) {
                month = new Date(shown.getFullYear(), shown.getMonth(), 1);
                loadEvents();
            }
            drawCalendar();
        } catch (err) {
            save.disabled = false;
            if (err && err.code === "permission-denied") fail("This account can't change the calendar, or the new Firestore rules aren't published yet.");
            else fail("Couldn't save. Check your connection and try again.");
            console.error("Admin: saving calendar event failed", err);
        }
    });
    form.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { calPanel = null; drawCalendar(); } });
    queueMicrotask(() => title.focus());
    return form;
}

async function deleteEvent(e) {
    if (!confirm(`Delete “${e.title}” from the team calendar? Everyone will stop seeing it.`)) return;
    try {
        await fs().deleteDoc(fs().doc(eventCol(), e.id));
        events = events.filter((x) => x.id !== e.id);
        calPanel = null;
        drawCalendar();
    } catch (err) {
        oops(err, "delete the event");
    }
}
