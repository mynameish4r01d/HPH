// To-do and Calendar pages of the admin page (body[data-view="todo"|"calendar"]).
// admin.js imports this and calls initPlanner() once, then showTodo() /
// showCalendar() when the pages open. Styles: planner.css.
//
// - To-do: personal, organised like Todoist. Firestore todos/{email, lower-case}/items/{id}
//   { title, notes, due ("YYYY-MM-DD" or ""), time ("HH:MM" or ""), deadline
//     ("YYYY-MM-DD" or ""), priority (1–4, 1 = most urgent), project (a project id,
//     "" = Inbox), labels (names), done, doneAt, viaTangee, createdAt, updatedAt },
//   plus todos/{email}/projects|labels/{id} { name, color, order, createdAt,
//   updatedAt }. Only its owner can read it (firestore.rules). Older to-dos
//   without the newer fields read as Inbox, priority 4, no deadline or labels.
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
const mapsSearch = (query) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_CHIPS = 3;

let ctx = null;
let todoPane, calPane, todoCount;
let todos = [];
let todosLoaded = false;
let editingTodo = null;
let events = [];
let month = null;          // first day of the shown month (Date)
let selectedDay = "";      // "YYYY-MM-DD"
let linkedEvent = "";      // the event a link opened, marked in its day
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
    projects = [];
    labels = [];
    todoEditor = null;
    events = [];
    editingTodo = null;
    calPanel = null;
    linkedEvent = "";
    month = null;
    if (todoCount) todoCount.textContent = "";
    todoPane?.replaceChildren();
    calPane?.replaceChildren();
}


// ------------------------------------------------------------------ to-do
// Organised like Todoist, in black and white (the owner's choice): an Inbox,
// projects and labels, priorities 1–4 (a heavier tick circle and a flag), a due date and
// time, and a separate deadline. Views in the page's own sidebar: Inbox, Today,
// Upcoming, Completed, each project and each label. Quick add reads Todoist's
// shorthand: "Call Maria tomorrow 3pm p1 #Sales @calls {Friday}".
// Projects and labels: todos/{email}/projects|labels/{id} { name, color, order,
// createdAt, updatedAt }. A to-do's project is a project id ("" = Inbox) and its
// labels are label names. Keep TODO_COLORS in step with the rules and
// functions/planner.js.

export const TODO_COLORS = [
    ["berry_red", "Berry red", "#B8255F"], ["red", "Red", "#DC4C3E"], ["orange", "Orange", "#C77100"],
    ["yellow", "Yellow", "#B29104"], ["olive_green", "Olive green", "#949C31"], ["lime_green", "Lime green", "#65A33A"],
    ["green", "Green", "#369307"], ["mint_green", "Mint green", "#42A393"], ["teal", "Teal", "#148FAD"],
    ["sky_blue", "Sky blue", "#319DC0"], ["light_blue", "Light blue", "#6988A4"], ["blue", "Blue", "#4180FF"],
    ["grape", "Grape", "#692EC2"], ["violet", "Violet", "#CA3FEE"], ["lavender", "Lavender", "#A4698C"],
    ["magenta", "Magenta", "#E05095"], ["salmon", "Salmon", "#C9766F"], ["charcoal", "Charcoal", "#808080"],
    ["grey", "Grey", "#999999"], ["taupe", "Taupe", "#8F7A69"],
];
// TODO_COLORS: Todoist's colour keys, saved on projects and labels (Tangee can set one)
// but not shown, since the page is black and white.
const PRIORITY_NAMES = { 1: "Priority 1", 2: "Priority 2", 3: "Priority 3", 4: "Priority 4" };
const MAX_LABELS = 10;

let projects = [];
let labels = [];
let todoView = (() => { try { return localStorage.getItem("hph-todo-view") || "inbox"; } catch { return "inbox"; } })();
let todoEditor = null;     // the project / label form: { kind: "project"|"label", item: {...}|null }

const todoCol = () => fs().collection(ctx.db, "todos", ctx.email(), "items");
const projectCol = () => fs().collection(ctx.db, "todos", ctx.email(), "projects");
const labelCol = () => fs().collection(ctx.db, "todos", ctx.email(), "labels");

const prio = (t) => (t.priority >= 1 && t.priority <= 4 ? t.priority : 4);
const projectOf = (t) => projects.find((p) => p.id === t.project) || null;
const labelNamed = (name) => labels.find((l) => l.name.toLowerCase() === String(name).toLowerCase()) || null;
const tLabels = (t) => (Array.isArray(t.labels) ? t.labels : []);
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name);
const nextOrder = (list) => list.reduce((m, x) => Math.max(m, x.order ?? 0), 0) + 1;

export async function loadTodos() {
    if (!ctx.email()) return;
    const [items, projs, labs] = await Promise.allSettled([fs().getDocs(todoCol()), fs().getDocs(projectCol()), fs().getDocs(labelCol())]);
    if (items.status === "fulfilled") {
        todos = items.value.docs.map((d) => ({ id: d.id, ...d.data() }));
        todosLoaded = true;
    } else {
        console.warn("Admin: couldn't load the to-do list", items.reason);
        todosLoaded = "error";
    }
    // Projects and labels load on their own, so the list still works before their rules are published.
    projects = projs.status === "fulfilled" ? projs.value.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byOrder) : [];
    labels = labs.status === "fulfilled" ? labs.value.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byOrder) : [];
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

function setTodoView(view) {
    todoView = view;
    try { localStorage.setItem("hph-todo-view", view); } catch { /* private mode */ }
    editingTodo = null;
    todoEditor = null;
    listsOpen = false;
    drawTodos();
    todoPane.querySelector(".pl-todo-main")?.scrollTo?.({ top: 0 });
}

// "Colour-code priorities" (the switch at the bottom of the lists column): P1–P3
// circles and flags in Todoist's red, orange and blue. Off by default (the page
// is black and white); remembered per browser.
let todoColors = (() => { try { return localStorage.getItem("hph-todo-colors") === "on"; } catch { return false; } })();
function setTodoColors(on) {
    todoColors = on;
    try { localStorage.setItem("hph-todo-colors", on ? "on" : "off"); } catch { /* private mode */ }
    todoPane.classList.toggle("pl-colored", on);
}

// Phones: the lists are a drawer from the left, like Tangee's chats.
let listsOpen = false;
function setListsOpen(open) {
    listsOpen = open;
    todoPane.classList.toggle("lists-open", open);
    todoPane.querySelector(".pl-lists-btn")?.setAttribute("aria-expanded", String(open));
}

// What a view shows: { kind, title, project?, label? }, or null if it's gone.
function viewInfo(view) {
    if (view.startsWith("p:")) {
        const project = projects.find((p) => p.id === view.slice(2));
        return project ? { kind: "project", title: project.name, project } : null;
    }
    if (view.startsWith("l:")) {
        const label = labels.find((l) => l.id === view.slice(2));
        return label ? { kind: "label", title: label.name, label } : null;
    }
    return { inbox: { kind: "inbox", title: "Inbox" }, today: { kind: "today", title: "Today" },
        upcoming: { kind: "upcoming", title: "Upcoming" }, done: { kind: "done", title: "Completed" } }[view] || null;
}

function inView(t, info, today) {
    switch (info.kind) {
        case "inbox": return !projectOf(t);
        case "today": return Boolean(t.due && t.due <= today);
        case "upcoming": return Boolean(t.due);
        case "project": return t.project === info.project.id;
        case "label": return tLabels(t).some((n) => n.toLowerCase() === info.label.name.toLowerCase());
        default: return true;
    }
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
// Within a group: priority first, then time, then name (as Todoist sorts by priority).
const byPriority = (a, b) => prio(a) - prio(b) || (a.due || "9999").localeCompare(b.due || "9999")
    || (a.time || "99").localeCompare(b.time || "99") || (a.title || "").localeCompare(b.title || "");
const millis = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : 0);

// Todoist's date colours: overdue red, today green, tomorrow orange, this week purple.
function dateTone(date, today) {
    if (date < today) return "overdue";
    if (date === today) return "today";
    if (date === addDays(today, 1)) return "tomorrow";
    if (date <= addDays(today, 6)) return "week";
    return "later";
}
function shortDate(date, today) {
    if (date === today) return "Today";
    if (date === addDays(today, 1)) return "Tomorrow";
    if (date === addDays(today, -1)) return "Yesterday";
    if (date > today && date <= addDays(today, 6)) return dayLabel(date, { weekday: "long" });
    return dayLabel(date, { month: "short", day: "numeric", ...(date.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}) });
}

function projectMark(color) {
    const mark = icon("tag");
    mark.classList.add("pl-mark");
    return mark;
}
function labelMark(color) {
    const mark = icon("label");
    mark.classList.add("pl-mark");
    return mark;
}

function drawTodos() {
    if (!todoPane || todoPane.hidden) return;
    let info = viewInfo(todoView);
    if (!info) { todoView = "inbox"; info = viewInfo("inbox"); }
    const layout = el("div", "pl-todo-layout");
    const main = el("div", "pl-todo-main");
    // Phones only: opens the lists drawer (like Tangee's "Chats" button).
    const listsBtn = button("pl-lists-btn", info.title, () => setListsOpen(!listsOpen), "menu");
    listsBtn.setAttribute("aria-expanded", String(listsOpen));
    const scrim = el("div", "pl-lists-scrim");
    scrim.setAttribute("aria-hidden", "true");
    scrim.addEventListener("click", () => setListsOpen(false));
    const inner = el("div", "pl-todo-inner");
    inner.append(...(todoEditor ? [listEditor()] : todoBody(info)));
    main.append(listsBtn, inner);
    layout.append(todoSidebar(), scrim, main);
    // Keep the main column's scroll position through redraws (ticking, editing).
    const scroll = todoPane.querySelector(".pl-todo-main")?.scrollTop || 0;
    todoPane.replaceChildren(layout);
    todoPane.classList.toggle("lists-open", listsOpen);
    todoPane.classList.toggle("pl-colored", todoColors);
    main.scrollTop = scroll;
}

function todoSidebar() {
    const today = todayIso();
    const open = todos.filter((t) => !t.done);
    const side = el("nav", "pl-todo-side");
    side.setAttribute("aria-label", "To-do lists");
    side.addEventListener("keydown", (e) => { if (e.key === "Escape" && listsOpen) setListsOpen(false); });
    const top = el("div", "pl-side-top");
    top.append(el("h2", "", "To-do"));
    side.append(top);
    const scrollArea = el("div", "pl-side-list");
    const item = (view, mark, name, count) => {
        const b = button(`pl-side-item${todoView === view && !todoEditor ? " on" : ""}`, "", () => setTodoView(view));
        b.title = name;
        b.append(mark, el("span", "pl-side-name", name));
        if (count) b.append(el("span", "pl-side-count", String(count)));
        if (todoView === view) b.setAttribute("aria-current", "page");
        return b;
    };
    const tinted = (name, cls) => {
        const i = icon(name);
        i.classList.add("pl-mark", cls);
        return i;
    };
    const views = el("div", "pl-side-group");
    views.append(
        item("inbox", tinted("inbox", "pl-mark-inbox"), "Inbox", open.filter((t) => !projectOf(t)).length),
        item("today", tinted("today", "pl-mark-today"), "Today", open.filter((t) => t.due && t.due <= today).length),
        item("upcoming", tinted("calendar_month", "pl-mark-upcoming"), "Upcoming", 0),
        item("done", tinted("check_circle", "pl-mark-done"), "Completed", 0),
    );
    scrollArea.append(views);

    for (const [kind, title, list, mark] of [["project", "My projects", projects, projectMark], ["label", "Labels", labels, labelMark]]) {
        const group = el("div", "pl-side-group");
        const head = el("div", "pl-side-head");
        const add = button("pl-side-add", "", () => { todoEditor = { kind, item: null }; editingTodo = null; listsOpen = false; drawTodos(); }, "add");
        add.setAttribute("aria-label", kind === "project" ? "Add a project" : "Add a label");
        add.title = add.getAttribute("aria-label");
        head.append(el("span", "pl-side-title", title), add);
        group.append(head);
        for (const x of list) {
            const count = kind === "project"
                ? open.filter((t) => t.project === x.id).length
                : open.filter((t) => tLabels(t).some((n) => n.toLowerCase() === x.name.toLowerCase())).length;
            group.append(item(`${kind === "project" ? "p" : "l"}:${x.id}`, mark(x.color), x.name, count));
        }
        if (!list.length) group.append(el("p", "pl-side-empty", kind === "project" ? "No projects yet" : "No labels yet"));
        scrollArea.append(group);
    }
    side.append(scrollArea);
    // At the bottom, like Tangee's settings gear: the colour option.
    const foot = el("label", "pl-side-foot");
    const sw = el("input", "pl-switch");
    sw.type = "checkbox";
    sw.setAttribute("role", "switch");
    sw.checked = todoColors;
    sw.addEventListener("change", () => setTodoColors(sw.checked));
    const dots = el("span", "pl-color-dots");
    dots.setAttribute("aria-hidden", "true");
    for (const n of [1, 2, 3]) dots.append(el("span", `pl-color-dot pl-color-dot-p${n}`));
    foot.append(el("span", "pl-side-foot-text", "Colour-code priorities"), dots, sw);
    side.append(foot);
    return side;
}

function todoBody(info) {
    const today = todayIso();
    const head = el("div", "pl-head");
    const titles = el("div", "pl-titles");
    const h = el("h1", "admin-title pl-view-title");
    if (info.kind === "project") h.append(projectMark(info.project.color));
    if (info.kind === "label") h.append(labelMark(info.label.color));
    h.append(el("span", "", info.title));
    titles.append(h, el("p", "pl-sub", info.kind === "today" ? dayLabel(today)
        : "Only you can see this list. Tangee can add to it and tick things off for you."));
    head.append(titles);
    if (info.kind === "project" || info.kind === "label") {
        const tools = el("div", "pl-view-tools");
        const item = info.project || info.label;
        tools.append(button("admin-action", "Edit", () => { todoEditor = { kind: info.kind, item }; drawTodos(); }, "edit"));
        tools.append(button("admin-action pl-danger", "Delete", () => (info.kind === "project" ? deleteProject(item) : deleteLabel(item)), "delete"));
        head.append(tools);
    }

    const body = el("div", "pl-todo-body");
    if (todosLoaded === "error") {
        body.append(el("p", "pl-empty", "Couldn't load your to-do list. If this keeps happening, the new Firestore rules may not be published yet."));
        return [head, body];
    }
    if (!todosLoaded) {
        body.append(el("p", "pl-empty", "Loading…"));
        return [head, body];
    }
    if (info.kind === "done") {
        const done = todos.filter((t) => t.done || leaving(t)).sort((a, b) => millis(b.doneAt) - millis(a.doneAt));
        if (!done.length) body.append(el("p", "pl-empty", "Nothing completed yet."));
        const list = el("ul", "pl-list");
        list.append(...done.slice(0, 200).map((t) => todoRow(t, today, info)));
        body.append(list);
        return [head, body];
    }

    body.append(addTodoForm(info));
    const open = todos.filter((t) => (!t.done || leaving(t)) && inView(t, info, today));
    if (!open.length) {
        const empty = el("div", "pl-empty-big");
        empty.append(icon("task_alt"), el("p", "", info.kind === "today" ? "Nothing due today. Enjoy it."
            : info.kind === "upcoming" ? "Nothing with a date coming up."
            : "Nothing here. Add a task above, or ask Tangee: “remind me to call Maria on Friday”."));
        body.append(empty);
    }
    // Upcoming: one group per day. Elsewhere: Overdue, Today, Tomorrow, …
    const groups = info.kind === "upcoming"
        ? [["overdue", "Overdue", (t) => t.due < today],
            ...[...new Set(open.filter((t) => t.due >= today).map((t) => t.due))].sort()
                .map((d) => [d, `${dayLabel(d, { weekday: "short", month: "short", day: "numeric" })}${d === today ? " · Today" : d === addDays(today, 1) ? " · Tomorrow" : ""}`, (t) => t.due === d])]
        : GROUPS.map(([key, label]) => [key, label, (t) => todoGroup(t, today) === key]);
    for (const [key, label, test] of groups) {
        const items = open.filter(test).sort(byPriority);
        if (!items.length) continue;
        const section = el("section", `pl-group pl-group-${key === "overdue" ? "overdue" : "day"}`);
        const h2 = el("h2", "pl-group-title", label);
        h2.append(el("span", "pl-group-count", String(items.length)));
        const list = el("ul", "pl-list");
        list.append(...items.map((t) => todoRow(t, today, info)));
        section.append(h2, list);
        body.append(section);
    }
    return [head, body];
}


// ---- quick add: Todoist's shorthand
const MONTH_RE = "january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec";
// No "sun" / "sat": a solar team writes "sun" as a word.
const WEEKDAY_RE = "sunday|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday";
const WEEKDAY_NUM = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const monthNum = (word) => ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(word.slice(0, 3).toLowerCase());
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function dateFrom(year, month, day) {
    const d = new Date(year, month, day);
    return d.getMonth() === month && d.getDate() === day ? iso(d) : "";
}
// A month and day without a year: this year, or next year once it's passed.
function nextDate(month, day, year) {
    const today = todayIso();
    if (year) return dateFrom(Number(year), month, day);
    const now = new Date();
    const date = dateFrom(now.getFullYear(), month, day);
    return date && date >= today ? date : dateFrom(now.getFullYear() + 1, month, day);
}
function nextWeekday(n) {
    const d = new Date();
    d.setDate(d.getDate() + (((n - d.getDay()) + 7) % 7 || 7));
    return iso(d);
}

// The first date in the text: { date, match } or null.
function findDate(s) {
    const today = todayIso();
    const tests = [
        [/\b(today|tod)\b/i, () => today],
        [/\b(tomorrow|tmrw?)\b/i, () => addDays(today, 1)],
        [/\bnext week\b/i, () => nextWeekday(1)],
        [/\bin (\d{1,3}) (days?|weeks?)\b/i, (m) => addDays(today, Number(m[1]) * (/^w/i.test(m[2]) ? 7 : 1))],
        [new RegExp(`\\b(?:next |on )?(${WEEKDAY_RE})\\b`, "i"), (m) => nextWeekday(WEEKDAY_NUM[m[1].slice(0, 3).toLowerCase()])],
        [new RegExp(`\\b(?:on )?(${MONTH_RE})\\.? (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?\\b`, "i"), (m) => nextDate(monthNum(m[1]), Number(m[2]), m[3])],
        [new RegExp(`\\b(?:on )?(\\d{1,2})(?:st|nd|rd|th)? (${MONTH_RE})(?: (\\d{4}))?\\b`, "i"), (m) => nextDate(monthNum(m[2]), Number(m[1]), m[3])],
    ];
    let best = null;
    for (const [re, make] of tests) {
        const m = s.match(re);
        if (!m) continue;
        const date = make(m);
        if (date && (!best || m.index < best.match.index)) best = { date, match: m };
    }
    return best;
}
function findTime(s) {
    let m = s.match(/\b(?:at )?(\d{1,2})(?::([0-5]\d))? ?(am|pm)\b/i);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) {
        const h = (Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
        return { time: `${String(h).padStart(2, "0")}:${m[2] || "00"}`, match: m };
    }
    m = s.match(/\b(?:at )?([01]?\d|2[0-3]):([0-5]\d)\b/);
    return m ? { time: `${m[1].padStart(2, "0")}:${m[2]}`, match: m } : null;
}

// What the typed text sets. Skips the kinds in `ignored` (the person took the
// chip off), and the labels in `ignoredLabels`. Unset kinds are left undefined.
function parseQuick(raw, ignored = new Set(), ignoredLabels = new Set()) {
    let s = ` ${raw} `;
    const out = { labels: [] };
    const cut = (m) => { s = s.slice(0, m.index) + " " + s.slice(m.index + m[0].length); };
    if (!ignored.has("deadline")) {
        const m = s.match(/\{([^}]+)\}/);
        const d = m && findDate(m[1]);
        if (d) { out.deadline = d.date; cut(m); }
    }
    if (!ignored.has("priority")) {
        const m = s.match(/(?<=\s)p([1-4])(?=\s)/i);
        if (m) { out.priority = Number(m[1]); cut(m); }
    }
    if (!ignored.has("project")) {
        for (const p of [...projects].sort((a, b) => b.name.length - a.name.length)) {
            const m = s.match(new RegExp(`(?<=\\s)#${escapeRe(p.name)}(?=\\s)`, "i"));
            if (m) { out.project = p.id; cut(m); break; }
        }
        if (out.project === undefined) {
            const m = s.match(/(?<=\s)#inbox(?=\s)/i);
            if (m) { out.project = ""; cut(m); }
        }
    }
    for (const m of [...s.matchAll(/(?<=\s)@([\p{L}\p{N}_-]{1,40})(?=\s)/gu)]) {
        if (ignoredLabels.has(m[1].toLowerCase())) continue;
        out.labels.push(labelNamed(m[1])?.name || m[1]);
    }
    s = s.replace(/(?<=\s)@([\p{L}\p{N}_-]{1,40})(?=\s)/gu, (all, name) => (ignoredLabels.has(name.toLowerCase()) ? all : " "));
    if (!ignored.has("due")) {
        const d = findDate(s);
        if (d) { out.due = d.date; cut(d.match); }
    }
    if (!ignored.has("time")) {
        const t = findTime(s);
        if (t) {
            out.time = t.time;
            cut(t.match);
            if (out.due === undefined && !ignored.has("due")) out.due = todayIso();
        }
    }
    out.title = s.replace(/\s+/g, " ").trim();
    return out;
}

// A hidden date input opened from a chip (showPicker), so the chip can look like Todoist's.
function datePicker(iconName, label, onPick) {
    const wrap = el("span", "pl-picker");
    const b = button("pl-tool", label, () => {
        try { picker.showPicker(); } catch { picker.focus(); picker.click(); }
    }, iconName);
    const picker = input("date", "", { tabindex: "-1", "aria-label": label });
    picker.classList.add("pl-picker-input");
    picker.addEventListener("change", () => onPick(picker.value));
    wrap.append(b, picker);
    return wrap;
}
function selectTool(iconName, options, value, onChange, label) {
    const wrap = el("label", "pl-tool pl-tool-select");
    wrap.append(icon(iconName));
    const select = el("select", "");
    select.setAttribute("aria-label", label);
    for (const [v, text] of options) {
        const o = el("option", "", text);
        o.value = String(v);
        select.append(o);
    }
    select.value = String(value);
    select.addEventListener("change", () => onChange(select.value, select));
    wrap.append(select);
    return wrap;
}

function addTodoForm(info) {
    const today = todayIso();
    // Set with the buttons; what's typed wins unless its chip was taken off.
    const pick = {
        due: info.kind === "today" ? today : "", time: "", deadline: "", priority: 4,
        project: info.kind === "project" ? info.project.id : "",
        labels: info.kind === "label" ? [info.label.name] : [],
    };
    const defaults = { ...pick, labels: [...pick.labels] };
    const ignored = new Set();
    const ignoredLabels = new Set();
    const form = el("form", "pl-add");
    const mark = el("span", "pl-add-plus");
    mark.append(icon("add"));
    const title = input("text", "", { placeholder: "Add a task", maxlength: "300", "aria-label": "New task" });
    title.title = "Shorthand works too: tomorrow 3pm, p1, #Project, @label, {Friday} for a deadline";
    const row = el("div", "pl-add-row");
    row.append(mark, title);
    const chips = el("div", "pl-add-chips");
    const tools = el("div", "pl-add-tools");
    const timeIn = input("time", "", { "aria-label": "Time" });
    timeIn.classList.add("pl-tool-time");

    const final = () => {
        const p = parseQuick(title.value, ignored, ignoredLabels);
        const due = p.due ?? pick.due;
        const all = [...pick.labels, ...p.labels];
        return {
            p, title: p.title,
            due, time: due ? p.time ?? (p.due !== undefined ? "" : pick.time) : "",
            deadline: p.deadline ?? pick.deadline,
            priority: p.priority ?? pick.priority,
            project: p.project ?? pick.project,
            labels: all.filter((n, i) => all.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === i).slice(0, MAX_LABELS),
        };
    };
    const chip = (cls, text, onRemove) => {
        const c = el("span", `pl-qchip ${cls}`);
        c.append(el("span", "", text));
        const x = button("pl-qchip-x", "", onRemove, "close");
        x.setAttribute("aria-label", `Remove ${text}`);
        c.append(x);
        return c;
    };
    const refresh = () => {
        const f = final();
        const list = [];
        if (f.due) {
            list.push(chip(`pl-tone-${dateTone(f.due, today)}`, `${shortDate(f.due, today)}${f.time ? ` ${timeLabel(f.time)}` : ""}`, () => {
                if (f.p.due !== undefined) { ignored.add("due"); ignored.add("time"); } else { pick.due = ""; pick.time = ""; }
                refresh();
            }));
        }
        if (f.deadline) {
            list.push(chip("pl-qchip-deadline", `Deadline ${shortDate(f.deadline, today)}`, () => {
                if (f.p.deadline !== undefined) ignored.add("deadline"); else pick.deadline = "";
                refresh();
            }));
        }
        if (f.priority < 4) {
            list.push(chip(`pl-qchip-p${f.priority}`, `P${f.priority}`, () => {
                if (f.p.priority !== undefined) ignored.add("priority"); else pick.priority = 4;
                refresh();
            }));
        }
        const project = projects.find((p) => p.id === f.project);
        if (project) {
            list.push(chip("pl-qchip-project", `#${project.name}`, () => {
                if (f.p.project !== undefined) ignored.add("project"); else pick.project = "";
                refresh();
            }));
        }
        for (const name of f.labels) {
            list.push(chip("pl-qchip-label", `@${name}`, () => {
                if (f.p.labels.some((n) => n.toLowerCase() === name.toLowerCase())) ignoredLabels.add(name.toLowerCase());
                pick.labels = pick.labels.filter((n) => n.toLowerCase() !== name.toLowerCase());
                refresh();
            }));
        }
        chips.replaceChildren(...list);
        chips.hidden = !list.length;
        // Only what differs from the view's own default keeps the tools open.
        const changed = f.due !== defaults.due || f.time || f.deadline || f.priority < 4 || f.project !== defaults.project
            || f.labels.length !== defaults.labels.length;
        form.classList.toggle("pl-add-dated", Boolean(changed));
        timeIn.hidden = !f.due;
        if (document.activeElement !== timeIn) timeIn.value = f.time;
        projectTool.querySelector("select").value = f.project && project ? f.project : "";
        prioTool.querySelector("select").value = String(f.priority);
    };

    const dateTool = datePicker("event", "Date", (v) => { pick.due = v; ignored.add("due"); refresh(); title.focus(); });
    timeIn.addEventListener("input", () => { pick.time = timeIn.value; ignored.add("time"); refresh(); });
    const deadlineTool = datePicker("target", "Deadline", (v) => { pick.deadline = v; ignored.add("deadline"); refresh(); title.focus(); });
    const prioTool = selectTool("flag", [1, 2, 3, 4].map((n) => [n, PRIORITY_NAMES[n]]), 4, (v) => {
        pick.priority = Number(v); ignored.add("priority"); refresh();
    }, "Priority");
    const projectTool = selectTool("tag", [["", "Inbox"], ...projects.map((p) => [p.id, p.name])], pick.project, (v) => {
        pick.project = v; ignored.add("project"); refresh();
    }, "Project");
    const labelTool = selectTool("label", [["", "Label"], ...labels.map((l) => [l.name, l.name])], "", (v, select) => {
        if (v && !pick.labels.some((n) => n.toLowerCase() === v.toLowerCase())) pick.labels.push(v);
        ignoredLabels.delete(v.toLowerCase());
        select.value = "";
        refresh();
    }, "Add a label");
    const add = el("button", "admin-action admin-action-primary pl-add-btn", "Add task");
    add.type = "submit";
    tools.append(dateTool, timeIn, deadlineTool, prioTool, projectTool);
    if (labels.length) tools.append(labelTool);
    tools.append(el("span", "pl-spacer"), add);
    const more = el("div", "pl-add-more");
    more.append(chips, tools);
    form.append(row, more);
    title.addEventListener("input", refresh);
    refresh();

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const f = final();
        const text = (f.title || title.value.replace(/\s+/g, " ").trim()).slice(0, 200);
        if (!text) { title.focus(); return; }
        add.disabled = true;
        const item = {
            title: text, notes: "", due: f.due || "", time: f.due ? f.time || "" : "",
            deadline: f.deadline || "", priority: f.priority, project: f.project || "", labels: f.labels,
            done: false, doneAt: null, viaTangee: false,
            createdAt: fs().serverTimestamp(), updatedAt: fs().serverTimestamp(),
        };
        try {
            const batch = fs().writeBatch(ctx.db);
            const ref = fs().doc(todoCol());
            batch.set(ref, item);
            const created = newLabels(item.labels, batch);
            await batch.commit();
            labels.push(...created);
            todos.push({ id: ref.id, ...item, createdAt: null });
            updateTodoCount();
            drawTodos();
            todoPane.querySelector(".pl-add input").focus();
        } catch (err) {
            add.disabled = false;
            oops(err, "add the task");
        }
    });
    return form;
}

// Labels typed that don't exist yet: added to the batch (charcoal, like Todoist's default).
function newLabels(names, batch) {
    const created = [];
    let order = nextOrder(labels);
    for (const name of names) {
        if (labelNamed(name) || created.some((l) => l.name.toLowerCase() === name.toLowerCase())) continue;
        const ref = fs().doc(labelCol());
        const label = { name: name.slice(0, 60), color: "charcoal", order: order++, createdAt: fs().serverTimestamp(), updatedAt: fs().serverTimestamp() };
        batch.set(ref, label);
        created.push({ id: ref.id, ...label });
    }
    return created;
}

function todoRow(t, today, info) {
    if (editingTodo === t.id) return todoEditRow(t);
    const p = prio(t);
    const li = el("li", `pl-row pl-p${p}${t.done ? " done" : ""}`);
    li.dataset.id = t.id;
    const check = el("button", "pl-check");
    check.type = "button";
    check.setAttribute("aria-label", `${t.done ? "Mark as not done" : "Mark as done"}: “${t.title}”${p < 4 ? `, priority ${p}` : ""}`);
    check.setAttribute("aria-pressed", String(!!t.done));
    check.addEventListener("click", () => toggleTodo(t, li));
    const main = el("div", "pl-row-main");
    const title = el("button", "pl-row-title");
    title.append(el("span", "pl-strike", t.title));
    title.type = "button";
    title.title = "Edit";
    title.addEventListener("click", () => { editingTodo = t.id; drawTodos(); });
    main.append(title);
    if (t.notes) main.append(el("p", "pl-row-notes", t.notes));
    const meta = el("div", "pl-row-meta");
    if (t.due) {
        const chip = el("span", `pl-due pl-tone-${t.done ? "later" : dateTone(t.due, today)}`);
        chip.append(icon("event"), `${shortDate(t.due, today)}${t.time ? ` ${timeLabel(t.time)}` : ""}`);
        meta.append(chip);
    }
    if (p < 4) {
        const flag = el("span", "pl-due pl-prio");
        flag.title = PRIORITY_NAMES[p];
        flag.append(icon("flag"), `P${p}`);
        meta.append(flag);
    }
    if (t.deadline) {
        const chip = el("span", `pl-due pl-deadline${!t.done && t.deadline < today ? " pl-tone-overdue" : ""}`);
        chip.title = "Deadline";
        chip.append(icon("target"), shortDate(t.deadline, today));
        meta.append(chip);
    }
    for (const name of tLabels(t)) {
        const label = labelNamed(name);
        const chip = el("span", "pl-label-chip");
        chip.append(icon("label"), name);
        meta.append(chip);
    }
    if (t.viaTangee) meta.append(tangeeTag());
    // Where it lives, outside its own project's view (Todoist shows it on the right).
    if (info.kind !== "project" && info.kind !== "inbox") {
        const project = projectOf(t);
        const where = el("span", "pl-row-project");
        where.append(project ? project.name : "Inbox", project ? projectMark(project.color) : icon("inbox"));
        meta.append(where);
    }
    if (meta.children.length) main.append(meta);
    // Edit and delete, shown on hover (always on touch screens).
    const tools = el("div", "pl-row-tools");
    const edit = button("pl-icon-btn pl-row-btn pl-row-pencil", "", () => { editingTodo = t.id; drawTodos(); }, "edit");
    edit.setAttribute("aria-label", `Edit “${t.title}”`);
    edit.title = "Edit";
    const del = button("pl-icon-btn pl-row-btn pl-row-del", "", () => deleteTodo(t), "delete");
    del.setAttribute("aria-label", `Delete “${t.title}”`);
    del.title = "Delete";
    tools.append(edit, del);
    li.append(check, main, tools);
    return li;
}

function todoEditRow(t) {
    const li = el("li", "pl-row pl-row-edit");
    const form = el("form", "pl-edit");
    const title = input("text", t.title, { maxlength: "200", required: "" });
    const notes = input("textarea", t.notes || "", { maxlength: "2000", rows: "3", placeholder: "Notes" });
    const due = input("date", t.due || "");
    const time = input("time", t.time || "");
    const deadline = input("date", t.deadline || "");
    const when = el("div", "pl-edit-when pl-edit-when3");
    when.append(field("Due date", due), field("Time", time), field("Deadline", deadline));

    // Priority: four flags, like Todoist's menu.
    let priority = prio(t);
    const flags = el("div", "pl-flags");
    flags.setAttribute("role", "radiogroup");
    flags.setAttribute("aria-label", "Priority");
    const drawFlags = () => {
        for (const b of flags.children) {
            const on = Number(b.dataset.p) === priority;
            b.classList.toggle("on", on);
            b.setAttribute("aria-checked", String(on));
        }
    };
    for (const n of [1, 2, 3, 4]) {
        const b = button(`pl-flag pl-flag-p${n}`, `P${n}`, () => { priority = n; drawFlags(); }, "flag");
        b.dataset.p = String(n);
        b.setAttribute("role", "radio");
        b.title = PRIORITY_NAMES[n];
        flags.append(b);
    }
    drawFlags();
    const flagsField = el("div", "pl-field");
    flagsField.append(el("span", "pl-label", "Priority"), flags);

    const project = el("select", "pl-input");
    for (const [v, text] of [["", "Inbox"], ...projects.map((p) => [p.id, p.name])]) {
        const o = el("option", "", text);
        o.value = v;
        project.append(o);
    }
    project.value = projectOf(t) ? t.project : "";
    const row2 = el("div", "pl-edit-when");
    row2.append(flagsField, field("Project", project));

    // Labels: tick the ones it has; type a new one and press Enter.
    const chosen = [...tLabels(t)];
    const labelBox = el("div", "pl-label-pick");
    const newLabel = input("text", "", { placeholder: "New label", maxlength: "40", "aria-label": "New label" });
    newLabel.classList.add("pl-label-new");
    const drawLabels = () => {
        const names = [...labels.map((l) => l.name), ...chosen.filter((n) => !labelNamed(n))];
        labelBox.replaceChildren(...names.map((name) => {
            const on = chosen.some((n) => n.toLowerCase() === name.toLowerCase());
            const b = button(`pl-label-toggle${on ? " on" : ""}`, name, () => {
                const i = chosen.findIndex((n) => n.toLowerCase() === name.toLowerCase());
                if (i >= 0) chosen.splice(i, 1); else if (chosen.length < MAX_LABELS) chosen.push(name);
                drawLabels();
            }, "label");
            b.setAttribute("aria-pressed", String(on));
            return b;
        }), newLabel);
    };
    newLabel.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        const name = newLabel.value.replace(/^@/, "").replace(/\s+/g, "_").trim();
        if (name && chosen.length < MAX_LABELS && !chosen.some((n) => n.toLowerCase() === name.toLowerCase())) chosen.push(labelNamed(name)?.name || name);
        drawLabels();
        labelBox.querySelector(".pl-label-new").focus();
    });
    drawLabels();
    const labelField = el("div", "pl-field");
    labelField.append(el("span", "pl-label", "Labels"), labelBox);

    const actions = el("div", "pl-edit-actions");
    const save = el("button", "admin-action admin-action-primary", "Save");
    save.type = "submit";
    actions.append(
        button("admin-action pl-danger", "Delete", () => deleteTodo(t), "delete"),
        el("span", "pl-spacer"),
        button("admin-action", "Cancel", () => { editingTodo = null; drawTodos(); }),
        save,
    );
    form.append(field("Task", title), field("Notes", notes), when, row2, labelField, actions);
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") { editingTodo = null; drawTodos(); } });
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const change = {
            title: title.value.replace(/\s+/g, " ").trim().slice(0, 200),
            notes: notes.value.trim().slice(0, 2000),
            due: due.value || "",
            time: due.value ? time.value || "" : "",
            deadline: deadline.value || "",
            priority,
            project: project.value,
            labels: chosen.slice(0, MAX_LABELS),
        };
        if (!change.title) { title.focus(); return; }
        save.disabled = true;
        try {
            const batch = fs().writeBatch(ctx.db);
            batch.update(fs().doc(todoCol(), t.id), { ...change, updatedAt: fs().serverTimestamp() });
            const created = newLabels(change.labels, batch);
            await batch.commit();
            labels.push(...created);
            Object.assign(t, change);
            editingTodo = null;
            updateTodoCount();
            drawTodos();
        } catch (err) {
            save.disabled = false;
            oops(err, "save the task");
        }
    });
    li.append(form);
    queueMicrotask(() => title.focus());
    return li;
}

// Ticking a task: the circle fills and a line draws across its text at once;
// after LEAVE_MS the row folds away (it's now under Completed). Unticking in
// Completed does the same the other way. A second click while it waits undoes
// it, and the row stays. Rows waiting to leave stay drawn through redraws
// (leaveTimers), so other changes don't cut the animation short.
const LEAVE_MS = 1500;
const leaveTimers = new Map();
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const leaving = (t) => leaveTimers.has(t.id);

async function toggleTodo(t, li) {
    const done = !t.done;
    const before = { done: t.done, doneAt: t.doneAt };
    clearTimeout(leaveTimers.get(t.id));
    leaveTimers.delete(t.id);
    t.done = done;
    t.doneAt = done ? fs().Timestamp.now() : null;
    li.classList.toggle("done", done);
    li.querySelector(".pl-check")?.setAttribute("aria-pressed", String(done));
    updateTodoCount();
    // In Completed an unticked row leaves; everywhere else a ticked one does.
    if ((todoView === "done") !== done) {
        leaveTimers.set(t.id, setTimeout(() => leaveRow(t, li), reducedMotion() ? 0 : LEAVE_MS));
    }
    try {
        await fs().updateDoc(fs().doc(todoCol(), t.id), {
            done, doneAt: done ? fs().serverTimestamp() : null, updatedAt: fs().serverTimestamp(),
        });
    } catch (err) {
        clearTimeout(leaveTimers.get(t.id));
        leaveTimers.delete(t.id);
        Object.assign(t, before);
        li.classList.toggle("done", before.done);
        updateTodoCount();
        oops(err, "update the task");
    }
}

// Fold the row shut, then redraw without it.
function leaveRow(t, li) {
    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        leaveTimers.delete(t.id);
        drawTodos();
    };
    // Redrawn meanwhile: fold the row that's on screen now.
    if (!li.isConnected) li = todoPane.querySelector(`.pl-row[data-id="${CSS.escape(t.id)}"]`) || li;
    if (!li.isConnected || reducedMotion()) return finish();
    leaveTimers.set(t.id, 0);   // still drawn until it's gone
    li.style.height = `${li.offsetHeight}px`;
    void li.offsetHeight;
    li.classList.add("leaving");
    li.style.height = "0px";
    li.addEventListener("transitionend", (e) => { if (e.target === li && e.propertyName === "height") finish(); });
    setTimeout(finish, 500);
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
        oops(err, "delete the task");
    }
}


// ---- projects and labels: name and colour
function listEditor() {
    const { kind, item } = todoEditor;
    const noun = kind === "project" ? "project" : "label";
    const form = el("form", "pl-list-form");
    form.append(el("h1", "admin-title", item ? `Edit ${noun}` : `Add a ${noun}`));
    const name = input("text", item ? item.name : "", { maxlength: kind === "project" ? "60" : "40", required: "", placeholder: kind === "project" ? "e.g. Sales follow-ups" : "e.g. calls" });
    // Monochrome page: the colour isn't picked or shown, but kept (the rules want one).
    const color = item ? item.color : "charcoal";
    const error = el("p", "admin-action-error");
    error.hidden = true;
    const save = el("button", "admin-action admin-action-primary", item ? "Save" : `Add ${noun}`);
    save.type = "submit";
    const actions = el("div", "pl-edit-actions");
    if (item) actions.append(button("admin-action pl-danger", "Delete", () => (kind === "project" ? deleteProject(item) : deleteLabel(item)), "delete"));
    actions.append(el("span", "pl-spacer"), button("admin-action", "Cancel", () => { todoEditor = null; drawTodos(); }), save);
    form.append(field("Name", name), error, actions);
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") { todoEditor = null; drawTodos(); } });
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fail = (msg) => { error.textContent = msg; error.hidden = false; };
        let value = name.value.replace(/\s+/g, " ").trim();
        if (kind === "label") value = value.replace(/^@/, "").replace(/\s/g, "_");
        if (!value) return fail("Give it a name.");
        const list = kind === "project" ? projects : labels;
        if (list.some((x) => x !== item && x.name.toLowerCase() === value.toLowerCase())) return fail(`There's already a ${noun} called “${value}”.`);
        if (kind === "project" && value.toLowerCase() === "inbox") return fail("Inbox is already there.");
        save.disabled = true;
        const col = kind === "project" ? projectCol() : labelCol();
        try {
            const batch = fs().writeBatch(ctx.db);
            let view;
            if (item) {
                batch.update(fs().doc(col, item.id), { name: value, color, updatedAt: fs().serverTimestamp() });
                // A renamed label: its tasks keep it.
                const renamed = kind === "label" && item.name !== value ? todos.filter((t) => tLabels(t).some((n) => n.toLowerCase() === item.name.toLowerCase())) : [];
                for (const t of renamed.slice(0, 450)) {
                    t.labels = tLabels(t).map((n) => (n.toLowerCase() === item.name.toLowerCase() ? value : n));
                    batch.update(fs().doc(todoCol(), t.id), { labels: t.labels, updatedAt: fs().serverTimestamp() });
                }
                await batch.commit();
                Object.assign(item, { name: value, color });
                view = `${kind === "project" ? "p" : "l"}:${item.id}`;
            } else {
                const ref = fs().doc(col);
                const data = { name: value, color, order: nextOrder(list), createdAt: fs().serverTimestamp(), updatedAt: fs().serverTimestamp() };
                batch.set(ref, data);
                await batch.commit();
                list.push({ id: ref.id, ...data });
                view = `${kind === "project" ? "p" : "l"}:${ref.id}`;
            }
            list.sort(byOrder);
            setTodoView(view);
        } catch (err) {
            save.disabled = false;
            if (err && err.code === "permission-denied") fail("Couldn't save: the new Firestore rules may not be published yet.");
            else fail("Couldn't save. Check your connection and try again.");
            console.error(`Admin: saving the ${noun} failed`, err);
        }
    });
    queueMicrotask(() => name.focus());
    return form;
}

// Deleting a project keeps its tasks: they move to the Inbox.
async function deleteProject(p) {
    const tasks = todos.filter((t) => t.project === p.id);
    if (!confirm(`Delete the project “${p.name}”?${tasks.length ? ` Its ${tasks.length} task${tasks.length === 1 ? "" : "s"} will move to your Inbox.` : ""}`)) return;
    try {
        const batch = fs().writeBatch(ctx.db);
        batch.delete(fs().doc(projectCol(), p.id));
        for (const t of tasks.slice(0, 450)) batch.update(fs().doc(todoCol(), t.id), { project: "", updatedAt: fs().serverTimestamp() });
        await batch.commit();
        for (const t of tasks.slice(0, 450)) t.project = "";
        projects = projects.filter((x) => x.id !== p.id);
        setTodoView("inbox");
    } catch (err) {
        oops(err, "delete the project");
    }
}

// Deleting a label takes it off its tasks.
async function deleteLabel(l) {
    const key = l.name.toLowerCase();
    const tasks = todos.filter((t) => tLabels(t).some((n) => n.toLowerCase() === key));
    if (!confirm(`Delete the label “${l.name}”?${tasks.length ? ` It comes off ${tasks.length} task${tasks.length === 1 ? "" : "s"}; the tasks stay.` : ""}`)) return;
    try {
        const batch = fs().writeBatch(ctx.db);
        batch.delete(fs().doc(labelCol(), l.id));
        for (const t of tasks.slice(0, 450)) {
            batch.update(fs().doc(todoCol(), t.id), { labels: tLabels(t).filter((n) => n.toLowerCase() !== key), updatedAt: fs().serverTimestamp() });
        }
        await batch.commit();
        for (const t of tasks.slice(0, 450)) t.labels = tLabels(t).filter((n) => n.toLowerCase() !== key);
        labels = labels.filter((x) => x.id !== l.id);
        setTodoView("inbox");
    } catch (err) {
        oops(err, "delete the label");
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
    linkedEvent = "";
    if (!month) {
        const now = new Date();
        month = new Date(now.getFullYear(), now.getMonth(), 1);
        selectedDay = todayIso();
    }
    calPanel = null;
    drawCalendar();
    loadEvents();
}

// Opens the calendar on one event's day with the event marked (a link to it).
// False if it isn't there anymore.
export async function showCalendarEvent(id) {
    const snap = await fs().getDoc(fs().doc(eventCol(), id));
    if (!snap.exists()) return false;
    const e = snap.data();
    const day = fromIso(e.date);
    month = new Date(day.getFullYear(), day.getMonth(), 1);
    selectedDay = e.date;
    calPanel = null;
    linkedEvent = id;
    await loadEvents();
    calPane.querySelector(".pl-event-linked")?.scrollIntoView({ block: "nearest" });
    return true;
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

// Laid out like the To-do page (2026-12-09, at the owner's request): a full-height column
// beside the navigation, headed "Calendar", with "New event" and the chosen day (or the
// event form); the month fills the rest. Black and white, hairlines, small corners.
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
    // Phones only (desktop has the "New event" row in the column).
    if (canEditCal()) nav.append(button("admin-action admin-action-primary pl-new-event", "New event", () => { calPanel = { edit: null }; drawCalendar(); }, "add"));
    head.append(titles, nav);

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
            const chip = el("span", `pl-cal-chip${e.start ? "" : " allday"}`);
            chip.title = `${KIND_NAME[e.kind] || "Other"}: ${e.title}`;
            if (e.start) chip.append(el("span", "pl-cal-chip-time", timeLabel(e.start).replace(":00", "").replace(" ", "").toLowerCase()));
            chip.append(el("span", "pl-cal-chip-title", e.title));
            chips.append(chip);
        }
        if (list.length > MAX_CHIPS) chips.append(el("span", "pl-cal-more", `+${list.length - (MAX_CHIPS - 1)} more`));
        // Phones: dots instead of chips.
        const dots = el("span", "pl-cal-dots");
        for (let k = 0; k < Math.min(list.length, 4); k++) dots.append(el("span", "pl-cal-dot"));
        cell.append(chips, dots);
        cell.addEventListener("click", () => { selectedDay = day; calPanel = null; drawCalendar(); });
        cell.addEventListener("dblclick", () => { if (canEditCal()) { selectedDay = day; calPanel = { edit: null }; drawCalendar(); } });
        grid.append(cell);
    }

    const side = el("aside", "pl-cal-side");
    side.setAttribute("aria-label", "Day");
    const top = el("div", "pl-side-top");
    top.append(el("h2", "", "Calendar"));
    side.append(top);
    const sideList = el("div", "pl-cal-side-list");
    if (canEditCal()) {
        const add = button(`pl-side-item pl-cal-new${calPanel && !calPanel.edit ? " on" : ""}`, "", () => { calPanel = { edit: null }; drawCalendar(); });
        const mark = icon("add");
        mark.classList.add("pl-mark");
        add.append(mark, el("span", "pl-side-name", "New event"));
        sideList.append(add);
    }
    sideList.append(calPanel ? eventForm(calPanel.edit) : dayPanel());
    side.append(sideList);

    const main = el("div", "pl-cal-main");
    main.append(head);
    if (calPane.classList.contains("pl-cal-error")) {
        main.append(el("p", "pl-empty pl-cal-warn", "Couldn't load the calendar. If this keeps happening, the new Firestore rules may not be published yet."));
    }
    main.append(grid);
    const layout = el("div", "pl-cal-layout");
    layout.append(side, main);
    const scroll = calPane.querySelector(".pl-cal-side-list")?.scrollTop || 0;
    calPane.replaceChildren(layout);
    sideList.scrollTop = scroll;
}

function dayPanel() {
    const wrap = el("div", "pl-day");
    const h = el("h3", "pl-day-title", dayLabel(selectedDay));
    if (selectedDay === todayIso()) h.append(el("span", "pl-day-today", "Today"));
    wrap.append(h);
    const list = eventsOn(selectedDay);
    if (!list.length) wrap.append(el("p", "pl-empty", "Nothing on this day."));
    const ul = el("ul", "pl-events");
    for (const e of list) {
        const li = el("li", `pl-event${e.id === linkedEvent ? " pl-event-linked" : ""}`);
        const body = el("div", "pl-event-body");
        const when = el("div", "pl-event-when");
        when.textContent = e.start ? `${timeLabel(e.start)}${e.end ? ` – ${timeLabel(e.end)}` : ""}` : "All day";
        if (e.endDate && e.endDate !== e.date) {
            when.textContent += ` · ${dayLabel(e.date, { month: "short", day: "numeric" })} – ${dayLabel(e.endDate, { month: "short", day: "numeric" })}`;
        }
        body.append(el("div", "pl-event-title", e.title), when);
        if (e.location) {
            // "Address", linking to Google Maps: the client's roof pin when the
            // event is linked to a visit request that has one (ctx.mapUrl in
            // admin.js), else their picked place, else the address as typed.
            const loc = el("div", "pl-event-loc");
            const link = el("a", "pl-event-addr", e.location);
            link.href = (ctx.mapUrl && ctx.mapUrl(e)) || mapsSearch(e.location);
            link.target = "_blank";
            link.rel = "noopener";
            loc.append(el("span", "pl-event-label", "Address"), link);
            body.append(loc);
        }
        if (e.notes) body.append(el("p", "pl-row-notes", e.notes));
        const meta = el("div", "pl-event-by");
        meta.append(`${KIND_NAME[e.kind] || "Other"} · added by ${e.createdBy || "someone"}${e.updatedBy && e.updatedBy !== e.createdBy ? ` · changed by ${e.updatedBy}` : ""}`);
        if (e.viaTangee) { meta.append(" "); meta.append(tangeeTag()); }
        body.append(meta);
        const tools = el("div", "pl-event-tools");
        if (e.visitId && ctx.can("visits") && ctx.openVisit) tools.append(button("pl-link", "Open client", () => ctx.openVisit(e.visitId)));
        if (canEditCal()) tools.append(button("pl-link", "Edit", () => { calPanel = { edit: e }; drawCalendar(); }));
        if (canDeleteEvent(e)) tools.append(button("pl-link pl-danger", "Delete", () => deleteEvent(e)));
        if (tools.childNodes.length) body.append(tools);
        li.append(body);
        ul.append(li);
    }
    wrap.append(ul);
    return wrap;
}

function eventForm(e) {
    const form = el("form", "pl-event-form");
    form.append(el("h3", "pl-day-title", e ? "Edit event" : "New event"));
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
    const dates = el("div", "pl-edit-when pl-cal-dates");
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
