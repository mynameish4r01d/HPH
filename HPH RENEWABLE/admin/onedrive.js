// The admin page's OneDrive page (styles in onedrive.css): the files in our app's
// own folder in one connected OneDrive, and its subfolders. Owners connect it. OneDrive is the
// real storage; this lists, uploads and hands out download links through our
// server (functions/onedrive.js), which talks to Microsoft. Files open in a viewer
// on this page, not on OneDrive's website. No Microsoft key or
// sign-in is ever in the browser.
//
// admin.js wires it up: initOneDrive() once, showOneDrive() when the page opens,
// resetOneDrive() on sign-out, and oneDriveBusy() / oneDriveUploads() so leaving
// or the automatic sign-out doesn't cut an upload short.

const ENDPOINT = "https://us-central1-hphrenewable-7c146.cloudfunctions.net/onedrive";
// Keep these three in step with functions/onedrive.js.
const SIMPLE_MAX = 4 * 1024 * 1024;
const CHUNK = 24 * 320 * 1024;
const MAX_SIZE = 2 * 1024 * 1024 * 1024;
const TRIES = 4;

let ctx = null;        // { pane, el, can, token, owner }
let ui = null;
let folder = "";       // the open folder's id ("" = the shared folder)
let shown = null;      // the last list drawn
let loadNumber = 0;    // a slower, older answer never replaces a newer one
let uploads = [];      // { file, folder, folderName, state, sent, error, note, xhr, session, row }
let running = null;    // the promise of the upload queue while it works
let leavingForDownload = false;
let listed = [];              // the files in the list as drawn, for the viewer's previous and next
let sort = { by: "name", down: false };   // the column the list is sorted by
let search = null;            // while searching: { text, items, total, partial }
let searchTimer = 0;
const ROOT = "OneDrive";      // what the first folder is called here (its own name isn't shown)
const picked = new Map();     // the ticked files and folders: id -> item
const drawn = new Set();      // the ids in the list as drawn; only these can stay ticked
let moving = null;            // the promise of a copy or move while it works
let saving = null;            // the promise of a file saved here by another page (saveToOneDrive())
let picking = false;          // touch screens: the circles are showing
const unfolded = new Map();   // folders unfolded in the list: id -> { items, note }

export function initOneDrive(options) {
    ctx = options;
}

export function showOneDrive() {
    if (!ui) build();
    ui.upload.hidden = ui.make.hidden = !shown || !ctx.can("edit");
    load(folder);
}

export function resetOneDrive() {
    closeViewer();
    clearTimeout(goneTimer);
    folded = false;
    for (const u of uploads) stop(u);
    uploads = [];
    folder = "";
    shown = null;
    unfolded.clear();
    picked.clear();
    picking = false;
    search = null;
    clearTimeout(searchTimer);
    loadNumber++;
    ui = null;
    if (ctx) ctx.pane.replaceChildren();
}

const waiting = () => uploads.some((u) => u.state === "waiting" || u.state === "sending");
// Whether closing the page would lose an upload or cut a copy or move short (starting a download isn't closing it).
export const oneDriveBusy = () => (waiting() || Boolean(moving) || Boolean(saving)) && !leavingForDownload;
// Settles when the uploads, copies and moves are done, for the automatic sign-out.
export const oneDriveUploads = () => Promise.allSettled([running, moving, saving]);

// ---------------------------------------------------------------- the server

class Problem extends Error {
    constructor(message, status = 0, connect = false) { super(message); this.status = status; this.connect = connect; }
}
const OFFLINE = "Couldn't reach the server. Check your connection and try again.";

async function signedIn() {
    try {
        return await ctx.token();
    } catch {
        throw new Problem(OFFLINE);   // Firebase couldn't renew the sign-in
    }
}

// `file`: the answer is a file rather than JSON.
async function ask(body, { file = false, signal } = {}) {
    const token = await signedIn();
    let res;
    try {
        res = await fetch(ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
            signal,
        });
        if (file && res.ok) return await res.blob();
    } catch {
        throw new Problem(OFFLINE);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Problem(data.error || "Something went wrong. Please try again.", res.status, data.connect === true);
    return data;
}

// Sends part of a file. XMLHttpRequest, because fetch can't report upload progress.
async function send(u, params, blob, onProgress) {
    const token = await signedIn();
    if (u.state !== "sending") throw new Problem("Cancelled");
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        u.xhr = xhr;
        xhr.open("POST", `${ENDPOINT}?${new URLSearchParams(params)}`);
        xhr.setRequestHeader("Authorization", `Bearer ${token}`);
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.responseType = "json";
        xhr.upload.addEventListener("progress", (e) => onProgress(e.loaded));
        xhr.addEventListener("load", () => {
            if (xhr.status === 200 && xhr.response) resolve(xhr.response);
            else reject(new Problem((xhr.response && xhr.response.error) || "Something went wrong. Please try again.", xhr.status));
        });
        xhr.addEventListener("error", () => reject(new Problem(OFFLINE)));
        xhr.addEventListener("abort", () => reject(new Problem("Cancelled")));
        xhr.send(blob);
    });
}

// ------------------------------------------------------------------ the page

const icon = (name) => {
    const node = ctx.el("span", "material-symbols-rounded", name);
    node.setAttribute("aria-hidden", "true");
    return node;
};

function button(className, iconName, label) {
    const node = ctx.el("button", className);
    node.type = "button";
    node.append(icon(iconName), ctx.el("span", "", label));
    return node;
}

// The page's actions are icons without boxes; the name shows on hover and is read out.
function tool(node, className, iconName, label) {
    node.className = `od-tool ${className}`;
    node.title = label;
    node.setAttribute("aria-label", label);
    node.append(icon(iconName));
    return node;
}

function toolButton(className, iconName, label) {
    const node = tool(ctx.el("button"), className, iconName, label);
    node.type = "button";
    return node;
}

function build() {
    const { el, pane } = ctx;
    const head = el("div", "od-head");
    const tools = el("div", "od-tools");
    const open = tool(el("a"), "od-open", "open_in_new", "Open in OneDrive");
    open.target = "_blank";
    open.rel = "noopener";
    open.hidden = true;
    const refresh = toolButton("od-refresh", "refresh", "Refresh");
    refresh.addEventListener("click", () => load(folder));
    const make = toolButton("od-new", "create_new_folder", "New folder");
    make.addEventListener("click", () => { closeSearch(); askFolderName(); });
    const upload = toolButton("od-upload-btn", "upload", "Upload files");
    const input = el("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    upload.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
        add([...input.files]);
        input.value = "";
    });
    // Touch screens have no hover, so this shows the circles (onedrive.css).
    const select = toolButton("od-select", "check_circle", "Select");
    select.addEventListener("click", () => {
        picking = !picking;
        if (!picking) picked.clear();
        drawPicked();
    });
    tools.append(open, refresh, select, make, upload);
    head.append(el("h1", "admin-title", "OneDrive"), tools);

    const crumbs = el("nav", "od-crumbs");
    crumbs.setAttribute("aria-label", "Folders");
    // Looks through every folder, not just the open one.
    const find = el("input", "od-search");
    find.type = "search";
    find.placeholder = "Search files and folders";
    find.setAttribute("aria-label", "Search files and folders");
    find.autocomplete = "off";
    find.maxLength = 100;
    find.hidden = true;
    find.addEventListener("input", () => searchSoon(400));
    find.addEventListener("keydown", (e) => {
        if (e.key === "Enter") searchSoon(0);
        if (e.key === "Escape") closeSearch();
    });
    // Desktop: beside the icons (onedrive.css). Phones: below them, always on screen.
    const holder = el("div", "od-search-bar");
    holder.append(find);
    const queue = buildQueue();
    const message = el("p", "od-message");
    message.setAttribute("role", "status");
    const naming = el("div", "od-naming");
    const list = el("div", "od-list");
    // Owners: which account is connected, and the button to connect one.
    const account = el("p", "od-account");
    account.hidden = true;
    const drop = el("div", "od-drop", "Drop files to upload them to this folder");
    const bar = el("div", "od-picked");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Selected files");
    bar.hidden = true;
    pane.replaceChildren(head, holder, crumbs, naming, message, list, account, input, drop, bar, queue.box);
    ui = { bar, select, open, make, upload, naming, crumbs, find, queue, message, list, account };
    new ResizeObserver(applyWidths).observe(list);
}

// Owners: off to Microsoft's sign-in and back to this page (finishConnect() in
// functions/onedrive.js, then oneDriveReturned()).
async function connect(btn) {
    btn.disabled = true;
    try {
        const { url } = await ask({ action: "connect", returnTo: location.origin + location.pathname });
        if (!/^https:\/\/login\.microsoftonline\.com\//.test(url)) throw new Problem("Something went wrong. Please try again.");
        location.assign(url);
    } catch (err) {
        if (ui) say(err.message, true);
        btn.disabled = false;
    }
}

// Not connected (or no longer): the button for owners, the message for everyone.
function drawConnect() {
    const { el } = ctx;
    shown = null;
    folder = "";
    search = null;
    picked.clear();
    picking = false;
    drawPicked();
    clearTimeout(searchTimer);
    ui.find.value = "";
    ui.find.hidden = true;
    ui.open.hidden = true;
    ui.upload.hidden = true;
    ui.make.hidden = true;
    ui.naming.replaceChildren();
    ui.account.hidden = true;
    ui.crumbs.replaceChildren();
    ui.list.replaceChildren();
    if (!ctx.owner()) return;
    const btn = button("admin-action admin-action-primary", "link", "Connect OneDrive");
    btn.addEventListener("click", () => connect(btn));
    ui.list.append(btn, el("p", "od-empty", "Sign in with the Microsoft account that will hold the files. It makes one folder for this page, inside Apps in that OneDrive, and can't see anything else there."));
}

function drawAccount() {
    ui.account.hidden = !ctx.owner();
    if (ui.account.hidden) return;
    const change = ctx.el("button", "od-quiet", "Reconnect or change account");
    change.type = "button";
    change.addEventListener("click", () => connect(change));
    ui.account.replaceChildren(ctx.el("span", "", shown.account ? `Connected to ${shown.account}` : "Connected"), change);
}

// Coming back from Microsoft's sign-in: ?onedrive=<result>, taken off the address.
const RESULTS = {
    connected: "", cancelled: "OneDrive wasn't connected: the sign-in was cancelled.",
    expired: "That sign-in took too long. Please connect again.",
    permission: "OneDrive wasn't connected: Microsoft gave a different permission than the one folder. Check the app's permissions in Entra.",
    failed: "OneDrive couldn't be connected. Please try again.",
};
let returned = null;
export function oneDriveReturned() {
    const url = new URL(location.href);
    const result = url.searchParams.get("onedrive");
    if (result === null) return false;
    url.searchParams.delete("onedrive");
    history.replaceState(null, "", url);
    returned = Object.hasOwn(RESULTS, result) ? RESULTS[result] : RESULTS.failed;
    return true;
}

// "New folder": a name to type above the list, for the open folder.
function askFolderName() {
    const { el } = ctx;
    if (!shown) return;
    const already = ui.naming.querySelector("input");
    if (already) { already.focus(); return; }
    const parent = shown.path[shown.path.length - 1].id;
    const form = el("form", "od-name-form");
    const input = el("input", "od-name-input");
    input.type = "text";
    input.maxLength = 120;
    input.placeholder = "Folder name";
    input.setAttribute("aria-label", "Folder name");
    input.autocomplete = "off";
    const save = el("button", "admin-action admin-action-primary", "Create");
    save.type = "submit";
    const cancel = el("button", "od-quiet", "Cancel");
    cancel.type = "button";
    const close = () => form.remove();
    cancel.addEventListener("click", close);
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) { input.focus(); return; }
        save.disabled = true;
        try {
            await ask({ action: "folder", folder: parent, name });
            close();
            if (ui && shown && shown.path[shown.path.length - 1].id === parent) load(folder);
        } catch (err) {
            save.disabled = false;
            if (ui && form.isConnected) say(err.message, true);
        }
    });
    form.append(icon("folder"), input, save, cancel);
    ui.naming.replaceChildren(form);
    input.focus();
}

// Files dragged onto the page go into the open folder.
let dropReady = false;
export function setupOneDriveDrop() {
    if (dropReady) return;
    dropReady = true;
    const { pane } = ctx;
    const files = (e) => ctx.can("edit") && shown && e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    pane.addEventListener("dragover", (e) => {
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();   // admin.js refuses drops everywhere else
        e.dataTransfer.dropEffect = "copy";
        pane.classList.add("od-dragging");
    });
    pane.addEventListener("dragleave", (e) => {
        if (!pane.contains(e.relatedTarget)) pane.classList.remove("od-dragging");
    });
    pane.addEventListener("drop", (e) => {
        pane.classList.remove("od-dragging");
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        // A dropped folder arrives as an entry that can't be read as a file.
        const items = [...e.dataTransfer.items].filter((i) => i.kind === "file");
        const folders = items.filter((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()?.isDirectory).length;
        const picked = items.filter((i) => !(i.webkitGetAsEntry && i.webkitGetAsEntry()?.isDirectory)).map((i) => i.getAsFile()).filter(Boolean);
        add(picked);
        if (folders) say("Folders can't be uploaded here. Open the folder and drop its files, or add it in OneDrive.", true);
    });
}

function say(text, error = false) {
    ui.message.textContent = text;
    ui.message.classList.toggle("od-error", error);
    ui.message.hidden = !text;
}

async function load(id) {
    const mine = ++loadNumber;
    const page = ui;
    const same = shown && id === folder;
    ctx.pane.setAttribute("aria-busy", "true");
    if (!same) page.list.classList.add("od-waiting");
    say("");
    if (!shown) page.list.replaceChildren(ctx.skeleton());
    try {
        const got = await ask({ action: "list", folder: id });
        if (mine !== loadNumber || page !== ui) return;
        got.path[0].name = ROOT;
        shown = got;
        folder = id;
        say(got.more ? "This folder has more than 2,000 items; only some are shown. Open it in OneDrive to see everything." : "");
        ui.find.hidden = false;
        ui.upload.hidden = ui.make.hidden = !ctx.can("edit");
        if (!same) { ui.naming.replaceChildren(); unfolded.clear(); }
        draw();
        for (const inside of unfolded.keys()) lookInside(inside);
        drawAccount();
        if (search) await runSearch();   // after an upload or Refresh
        if (returned) say(returned, true);
        returned = null;
    } catch (err) {
        if (mine !== loadNumber || page !== ui) return;
        say(returned || err.message, Boolean(returned) || !err.connect);
        returned = null;
        if (!shown) page.list.replaceChildren();
        if (err.connect) { drawConnect(); return; }
        // The open folder was moved or deleted: offer the way back up.
        if (err.status === 404 && id && id === folder) { folder = ""; shown = null; page.list.replaceChildren(); page.crumbs.replaceChildren(crumb("", "Back to the first folder")); page.crumbs.hidden = false; picked.clear(); drawPicked(); }
    } finally {
        if (mine === loadNumber && page === ui) {
            ctx.pane.removeAttribute("aria-busy");
            page.list.classList.remove("od-waiting");
        }
    }
}

function openFolder(id) {
    closeSearch();
    load(id);
}

// ---- search: the results take the list's place until the box is cleared.
function searchSoon(wait) {
    clearTimeout(searchTimer);
    const text = ui.find.value.trim();
    if (!text) { closeSearch(); return; }
    if (text.length < 2 && wait) return;   // one letter finds almost everything
    searchTimer = setTimeout(() => {
        search = { ...(search || { items: null }), text };
        runSearch();
    }, wait);
}

function closeSearch() {
    clearTimeout(searchTimer);
    if (ui) ui.find.value = "";
    if (!search) return;
    search = null;
    ui.list.classList.remove("od-waiting");
    say("");
    if (shown) draw();
}

async function runSearch() {
    const mine = search = { ...search };
    ui.list.classList.add("od-waiting");
    say("Searching…");
    try {
        const got = await ask({ action: "search", text: mine.text });
        if (search !== mine) return;   // typed on, or closed
        for (const item of got.items) item.where[0].name = ROOT;
        Object.assign(mine, got);
        const n = got.total;
        say([
            n ? `${n} result${n === 1 ? "" : "s"} for “${mine.text}”${n > got.items.length ? `; showing the newest ${got.items.length}` : ""}.` : `Nothing found for “${mine.text}”.`,
            got.partial ? "There are too many files to look through them all, so some may be missing." : "",
        ].filter(Boolean).join(" "));
        draw();
        // Searched from further down the list: back up to the first result.
        ui.message.scrollIntoView({ block: "nearest" });
    } catch (err) {
        if (search !== mine) return;
        say(err.message, !err.connect);
        if (err.connect) drawConnect();
    } finally {
        if (ui && search === mine) ui.list.classList.remove("od-waiting");
    }
}

function crumb(id, name) {
    const node = ctx.el("button", "od-crumb", name);
    node.type = "button";
    node.addEventListener("click", () => openFolder(id));
    return node;
}

const safeLink = (url) => (/^https:\/\//i.test(url || "") ? url : "");

function draw() {
    drawn.clear();
    drawList();
    // What's folded away, deleted or in another folder isn't ticked any more.
    for (const id of picked.keys()) if (!drawn.has(id)) picked.delete(id);
    drawPicked();
}

function drawList() {
    const { el } = ctx;
    ui.crumbs.hidden = shown.path.length === 1;   // in the first folder there's nowhere to go back to
    ui.crumbs.replaceChildren(...shown.path.flatMap((f, i) => {
        const last = i === shown.path.length - 1;
        const here = last ? el("span", "od-crumb od-here", f.name) : crumb(i ? f.id : "", f.name);
        if (last) here.setAttribute("aria-current", "page");
        return i ? [icon("chevron_right"), here] : [here];
    }));
    const link = safeLink(shown.webUrl);
    ui.open.hidden = !link;
    if (link) ui.open.href = link;

    if (search && search.items) {
        ui.list.replaceChildren(...(search.items.length ? [fileTable(search.items)] : []));
        applyWidths();
        return;
    }
    if (!shown.items.length) {
        ui.list.replaceChildren(el("p", "od-empty", ctx.can("edit") ? "This folder is empty. Upload files, or drop them here." : "This folder is empty."));
        return;
    }
    ui.list.replaceChildren(fileTable(shown.items));
    applyWidths();
}

// ---- how wide each column is: drag the line on its left. The column before it
// gives or takes the room (Name simply has what's left). Kept in this browser.
// Name is the longest; Uploaded by is only as wide as its circle.
const WIDTHS = { date: 188, size: 84, kind: 125, by: 48 };
const narrowest = (key) => (key === "by" ? 48 : 64);
const NAME_NARROWEST = 160;
const WIDTHS_KEY = "hph-onedrive-columns-2";   // 2: new usual widths, so older kept ones don't hide them
let widths = { ...WIDTHS };
try {
    const kept = JSON.parse(localStorage.getItem(WIDTHS_KEY)) || {};
    for (const key of Object.keys(WIDTHS)) if (kept[key] >= narrowest(key) && kept[key] <= 1000) widths[key] = Math.round(kept[key]);
} catch { /* the usual widths */ }

const headOf = (key) => ui.list.querySelector(`th.od-${key}`);
const visibleColumns = () => Object.keys(WIDTHS).filter((key) => headOf(key)?.offsetWidth);

function applyWidths() {
    if (!ui) return;
    // In a smaller window they shrink together, so Name always keeps some room.
    const cols = visibleColumns();
    const room = ui.list.clientWidth - (ui.list.querySelector("th.od-act")?.offsetWidth || 0) - NAME_NARROWEST;
    const wanted = cols.reduce((sum, key) => sum + widths[key], 0);
    const scale = cols.length && room > 0 && wanted > room ? room / wanted : 1;
    for (const key of Object.keys(WIDTHS)) ui.list.style.setProperty(`--od-w-${key}`, `${Math.floor(widths[key] * scale)}px`);
}

function widthHandle(key) {
    const label = COLUMNS.find(([k]) => k === key)[1];
    const handle = ctx.el("span", "od-resize");
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", `Width of ${label}`);
    handle.setAttribute("aria-valuenow", widths[key]);
    handle.setAttribute("aria-valuemin", narrowest(key));
    handle.tabIndex = 0;
    handle.title = "Drag to resize. Double-click for the usual widths.";
    const keep = () => {
        handle.setAttribute("aria-valuenow", widths[key]);
        try { localStorage.setItem(WIDTHS_KEY, JSON.stringify(widths)); } catch { /* just not kept */ }
    };
    // Starts from the widths on screen, which may be scaled down.
    const begin = () => {
        const cols = visibleColumns();
        for (const k of cols) widths[k] = headOf(k).offsetWidth;
        const before = cols[cols.indexOf(key) - 1] || "";
        return { before, own: widths[key], other: before ? widths[before] : headOf("name").offsetWidth };
    };
    const move = ({ before, own, other }, by) => {
        const most = Math.max(0, own - narrowest(key));
        const least = Math.min(0, (before ? narrowest(before) : NAME_NARROWEST) - other);
        const d = Math.round(Math.max(least, Math.min(most, by)));
        widths[key] = own - d;
        if (before) widths[before] = other + d;
        applyWidths();
    };
    handle.addEventListener("pointerdown", (e) => {
        if (e.button) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const from = begin();
        const x = e.clientX;
        const drag = (ev) => move(from, ev.clientX - x);
        handle.classList.add("od-resizing");
        handle.addEventListener("pointermove", drag);
        handle.addEventListener("lostpointercapture", () => {
            handle.removeEventListener("pointermove", drag);
            handle.classList.remove("od-resizing");
            keep();
        }, { once: true });
    });
    handle.addEventListener("dblclick", () => { widths = { ...WIDTHS }; applyWidths(); keep(); });
    handle.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        move(begin(), e.key === "ArrowLeft" ? -16 : 16);
        keep();
    });
    return handle;
}

// ---- the list, laid out like Finder's: striped rows, folders on top with
// an arrow that unfolds them in place, and headings that sort.
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });   // "2" before "10"
const COLUMNS = [
    ["name", "Name", "od-name", byName],
    ["date", "Date Modified", "od-date", (a, b) => (a.modified || "").localeCompare(b.modified || "")],
    ["size", "Size", "od-size", (a, b) => (a.size ?? -1) - (b.size ?? -1)],
    ["kind", "Kind", "od-kind", (a, b) => kindOf(a).localeCompare(kindOf(b))],
    ["by", "Uploaded by", "od-by", (a, b) => (a.by || "").localeCompare(b.by || "")],
];

// Folders stay above the files whichever way the list is sorted.
function sorted(items) {
    const isFile = (item) => item.type !== "folder";
    const compare = COLUMNS.find(([key]) => key === sort.by)[3];
    return [...items].sort((a, b) => isFile(a) - isFile(b) || (sort.down ? -1 : 1) * compare(a, b) || byName(a, b));
}

function fileTable(items) {
    const { el } = ctx;
    const table = el("table", `od-table${ctx.can("edit") ? " od-can-pick" : ""}${items.some(canDelete) || [...unfolded.values()].some((f) => f.items && f.items.some(canDelete)) ? " od-with-delete" : ""}`);
    const heads = el("tr");
    for (const [key, label, cls] of COLUMNS) {
        const th = el("th", cls);
        th.scope = "col";
        const on = sort.by === key;
        th.setAttribute("aria-sort", on ? (sort.down ? "descending" : "ascending") : "none");
        const btn = el("button", "od-sort");
        btn.type = "button";
        if (key === "by") {   // too narrow for the words
            btn.append(icon("person"));
            btn.title = label;
            btn.setAttribute("aria-label", label);
        } else btn.append(el("span", "", label));
        if (on) btn.append(icon(sort.down ? "keyboard_arrow_down" : "keyboard_arrow_up"));
        btn.addEventListener("click", () => {
            sort = { by: key, down: on && !sort.down };
            draw();
            ui.list.querySelector(`th.${cls} .od-sort`)?.focus();
        });
        th.append(btn);
        if (key !== "name") th.append(widthHandle(key));
        heads.append(th);
    }
    listed = [];
    const last = el("th", "od-act");
    last.scope = "col";
    last.append(el("span", "od-hidden", "Actions"));
    heads.append(last);
    const thead = el("thead");
    thead.append(heads);
    const body = el("tbody");
    body.append(...rows(items, 0));
    table.append(thead, body);
    return table;
}

function rows(items, depth) {
    return sorted(items).flatMap((item) => {
        const inside = item.type === "folder" && !item.where && unfolded.get(item.id);
        if (!inside) return [row(item, depth)];
        const under = inside.items && inside.items.length ? rows(inside.items, depth + 1) : [noteRow(inside.note || "Empty folder", depth + 1)];
        return [row(item, depth), ...under];
    });
}

function noteRow(text, depth) {
    const tr = ctx.el("tr", "od-note");
    const td = ctx.el("td", "", text);
    td.colSpan = COLUMNS.length + 1;
    td.style.setProperty("--od-depth", depth);
    tr.append(td);
    return tr;
}

function unfold(item) {
    if (unfolded.has(item.id)) {
        unfolded.delete(item.id);
        draw();
    } else {
        unfolded.set(item.id, { items: null, note: "Loading…" });
        draw();
        lookInside(item.id);
    }
    [...ui.list.querySelectorAll(".od-arrow")].find((b) => b.dataset.id === item.id)?.focus();
}

// Fetches what's in an unfolded folder. The answer is dropped if it was folded,
// or another folder opened, meanwhile.
async function lookInside(id) {
    const entry = { ...unfolded.get(id) };
    unfolded.set(id, entry);
    try {
        const got = await ask({ action: "list", folder: id });
        entry.items = got.items;
        entry.note = "";
    } catch (err) {
        entry.items = null;
        entry.note = err.message;
    }
    if (!ui || !shown || unfolded.get(id) !== entry) return;
    const focused = document.activeElement?.closest?.(".od-arrow")?.dataset.id;
    draw();
    if (focused) [...ui.list.querySelectorAll(".od-arrow")].find((b) => b.dataset.id === focused)?.focus();
}

const KINDS = [
    [/\.pdf$/i, "PDF document"], [/\.jpe?g$/i, "JPEG image"], [/\.(heic|heif)$/i, "HEIF image"], [/\.(png|gif|webp|bmp|tiff?|svg)$/i, (x) => `${x} image`],
    [/\.(mp4|mov|avi|mkv|webm|m4v)$/i, (x) => `${x} video`], [/\.(mp3|m4a|wav|aac|flac)$/i, (x) => `${x} audio`],
    [/\.(xlsx?|xlsm)$/i, "Excel workbook"], [/\.docx?$/i, "Word document"], [/\.pptx?$/i, "PowerPoint presentation"],
    [/\.csv$/i, "CSV document"], [/\.(txt|md)$/i, "Plain text"], [/\.(zip|rar|7z)$/i, (x) => `${x} archive`],
];

function kindOf(item) {
    if (item.type === "folder") return "Folder";
    if (item.type === "other") return "Opens in OneDrive";
    const ending = (/\.([a-z0-9]{1,8})$/i.exec(item.name) || [])[1];
    const kind = (KINDS.find(([test]) => test.test(item.name)) || [])[1];
    if (typeof kind === "function") return kind(ending.toUpperCase());
    return kind || (ending ? `${ending.toUpperCase()} file` : "Document");
}

const ICONS = [
    [/\.pdf$/i, "draft"], [/\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?|svg)$/i, "image"], [/\.(mp4|mov|avi|mkv|webm|m4v)$/i, "movie"],
    [/\.(xlsx?|xlsm|csv|numbers)$/i, "table"], [/\.(docx?|pages|txt|rtf|md)$/i, "description"], [/\.(pptx?|key)$/i, "slideshow"], [/\.(mp3|m4a|wav|aac|flac)$/i, "music_note"], [/\.(zip|rar|7z)$/i, "folder_zip"],
];

// Whoever uploaded it: their initials in a circle, like the account at the bottom of
// the navigation. The full name shows on hover and is read out.
function face(name) {
    const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
    const letters = parts.length > 1 ? [...parts[0]][0] + [...parts[parts.length - 1]][0] : [...(parts[0] || "?")].slice(0, 2).join("");
    const node = ctx.el("span", "od-face", letters.toUpperCase());
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", name);
    node.title = name;
    return node;
}

function row(item, depth) {
    const { el } = ctx;
    const tr = el("tr");
    const name = el("td", "od-name");
    name.style.setProperty("--od-depth", depth);
    const isFolder = item.type === "folder";
    const isFile = item.type === "file";
    if (isFile) listed.push(item);
    // Folders and files open on this page. Only a notebook, or a shortcut to a
    // folder kept elsewhere, opens in OneDrive.
    const url = isFolder || isFile ? "" : safeLink(item.webUrl);
    const title = el(isFolder || isFile ? "button" : url ? "a" : "span", isFolder ? "od-title od-folder" : "od-title");
    if (isFolder) {
        title.type = "button";
        title.title = item.name;
        title.addEventListener("click", () => openFolder(item.id));
    } else if (isFile) {
        title.type = "button";
        title.title = item.name;
        title.addEventListener("click", () => openViewer(item));
    } else if (url) {
        title.href = url;
        title.target = "_blank";
        title.rel = "noopener";
        title.title = "Open in OneDrive";
    }
    const picture = isFolder ? "folder" : item.type === "other" ? "open_in_new" : (ICONS.find(([test]) => test.test(item.name)) || [0, "draft"])[1];
    title.append(icon(picture), el("span", "", item.name));
    if (ctx.can("edit") && item.type !== "other") name.append(pickCircle(item));
    const line = el("div", "od-line");
    if (isFolder && !item.where) {
        const open = unfolded.has(item.id);
        const arrow = el("button", "od-arrow");
        arrow.type = "button";
        arrow.dataset.id = item.id;
        arrow.setAttribute("aria-expanded", String(open));
        arrow.setAttribute("aria-label", `Show what's in ${item.name}`);
        arrow.append(icon("chevron_right"));
        arrow.addEventListener("click", () => unfold(item));
        line.append(arrow);
    }
    line.append(title);
    const size = item.type === "file" ? formatSize(item.size) : "";
    const date = formatDate(item.modified);
    // Phones show this line under the name in place of the columns.
    const count = isFolder && item.count !== null ? `${item.count} item${item.count === 1 ? "" : "s"}` : "";
    name.append(line);
    // A search result: the folder it's in, to open.
    if (item.where) {
        const parent = item.where[item.where.length - 1];
        const place = el("button", "od-place", item.where.map((f) => f.name).join(" › "));
        place.type = "button";
        place.title = `Open ${parent.name}`;
        place.addEventListener("click", () => openFolder(item.where.length > 1 ? parent.id : ""));
        name.append(place);
    }
    const meta = el("span", "od-meta");
    if (item.by) meta.append(face(item.by));
    meta.append([size || count, date].filter(Boolean).join(" · "));
    name.append(meta);
    const by = el("td", "od-by");
    if (item.by) by.append(face(item.by));
    const act = el("td", "od-act");
    if (item.type === "file") {
        const get = el("button", "od-get");
        get.type = "button";
        get.title = "Download";
        get.setAttribute("aria-label", `Download ${item.name}`);
        get.append(icon("download"));
        get.addEventListener("click", () => download(item, get));
        act.append(get);
    }
    if (canDelete(item)) {
        const bin = el("button", "od-get od-delete");
        bin.type = "button";
        bin.title = "Delete";
        bin.setAttribute("aria-label", `Delete ${item.name}`);
        bin.append(icon("delete"));
        bin.addEventListener("click", () => remove(item, bin));
        act.append(bin);
    }
    tr.append(name, el("td", "od-date", date), el("td", "od-size", size || "--"), el("td", "od-kind", kindOf(item)), by, act);
    return tr;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB"];
    let n = bytes / 1024;
    let i = 0;
    while (n >= 999.5 && i < 2) { n /= 1024; i++; }
    return `${n < 10 ? Number(n.toFixed(1)) : Math.round(n)} ${units[i]}`;
}

function formatDate(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return "";
    return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} at ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

// Deleting and moving. Edit: files this account uploaded here. Edit + delete, and
// owners: everything. The server checks it too.
const canDelete = (item) => ctx.can("delete") || (ctx.can("edit") && item.mine === true);

async function remove(item, bin) {
    const inside = item.type !== "folder" || item.count === 0 ? "" : item.count ? ` and the ${item.count === 1 ? "item" : `${item.count} items`} in it` : " and everything in it";
    if (!confirm(`Delete “${item.name}”${inside}? It goes to the recycle bin of the connected OneDrive, where it can be restored for a while.`)) return;
    bin.disabled = true;
    try {
        await ask({ action: "delete", id: item.id });
        unfolded.delete(item.id);
        if (ui && shown) load(folder);
    } catch (err) {
        bin.disabled = false;
        if (!ui) return;
        if (err.status === 404) await load(folder);   // already gone: show the list as it is now
        say(err.message, true);
    }
}

// ---- picking files and folders to copy or move

const things = (n) => `${n} item${n === 1 ? "" : "s"}`;

// The circle at a row's left: on hover, or on every row once something is picked.
function pickCircle(item) {
    const node = ctx.el("button", "od-pick");
    node.type = "button";
    node.dataset.id = item.id;
    node.setAttribute("role", "checkbox");
    node.setAttribute("aria-label", `Select ${item.name}`);
    node.append(icon("check"));
    node.addEventListener("click", () => {
        if (moving) return;
        if (!picked.delete(item.id)) picked.set(item.id, item);
        drawPicked();
    });
    drawn.add(item.id);
    if (picked.has(item.id)) picked.set(item.id, item);   // as the list has it now
    return node;
}

// "Select all": every row of the open folder or of the results. What's in an
// unfolded folder goes along with it.
const allRows = () => ((search && search.items) || (shown && shown.items) || []).filter((item) => item.type !== "other");

// The ticked items, without those inside a ticked folder: they go with that folder,
// so handling them again would take them out of it.
function toHandle() {
    const inside = new Set();
    const addInside = (id) => {
        for (const item of (unfolded.get(id) || {}).items || []) {
            inside.add(item.id);
            addInside(item.id);
        }
    };
    for (const id of picked.keys()) addInside(id);
    return [...picked.values()].filter((item) => !inside.has(item.id) && !(item.where || []).some((f) => picked.has(f.id)));
}

// The circles, and the bar with Copy and Move while anything is picked.
function drawPicked(progress = "") {
    const { el } = ctx;
    for (const node of ui.list.querySelectorAll(".od-pick")) {
        const on = picked.has(node.dataset.id);
        node.setAttribute("aria-checked", String(on));
        node.closest("tr").classList.toggle("od-on", on);
    }
    ui.list.classList.toggle("od-picking", picking || picked.size > 0);
    ui.select.hidden = !shown || !ctx.can("edit");
    ui.select.setAttribute("aria-pressed", String(picking));
    ui.bar.hidden = !picked.size && !progress;
    ctx.pane.classList.toggle("od-has-bar", !ui.bar.hidden);
    if (moving && !progress) return;   // the bar is showing how far it is
    const count = el("span", "od-picked-count", progress || `${picked.size} selected`);
    count.setAttribute("role", "status");
    if (progress) { ui.bar.replaceChildren(count); return; }
    const copy = button("admin-action", "content_copy", "Copy to");
    copy.addEventListener("click", () => chooseFolder("copy"));
    const move = button("admin-action", "drive_file_move", "Move to");
    move.disabled = ![...picked.values()].every(canDelete);
    if (move.disabled) move.title = "Your account can only move files it uploaded here";
    move.addEventListener("click", () => chooseFolder("move"));
    const clear = toolButton("od-picked-clear", "close", "Clear selection");
    clear.addEventListener("click", () => { picked.clear(); picking = false; drawPicked(); });
    const all = el("button", "od-quiet od-picked-all", "Select all");
    all.type = "button";
    all.disabled = allRows().every((item) => picked.has(item.id));
    all.addEventListener("click", () => {
        for (const item of allRows()) picked.set(item.id, item);
        drawPicked();
        ui.bar.querySelector(".od-picked-clear").focus({ preventScroll: true });
    });
    ui.bar.replaceChildren(count, all, copy, move, clear);
}

// Where to: the folders, one at a time, starting from the open one.
function chooseFolder(action) {
    const { el, pane } = ctx;
    const items = toHandle();
    if (!items.length || moving) return;
    const word = action === "copy" ? "Copy" : "Move";
    const box = el("dialog", "od-to");
    const title = el("h2", "", `${word} ${items.length === 1 ? `“${items[0].name}”` : things(items.length)} to`);
    title.id = "od-to-title";
    box.setAttribute("aria-labelledby", title.id);
    const way = el("nav", "od-crumbs");
    way.setAttribute("aria-label", "Folders");
    const list = el("div", "od-to-list");
    const foot = el("div", "od-to-foot");
    const cancel = el("button", "admin-action", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => box.close());
    const go = el("button", "admin-action admin-action-primary", `${word} here`);
    go.type = "button";
    foot.append(cancel, go);
    box.append(title, way, list, foot);
    let turn = 0;
    let dest = null;
    const show = async (id) => {
        const mine = ++turn;
        go.disabled = true;
        list.setAttribute("aria-busy", "true");
        try {
            const got = await ask({ action: "list", folder: id });
            if (mine !== turn) return;
            got.path[0].name = ROOT;
            const here = got.path[got.path.length - 1];
            dest = { id: got.path.length > 1 ? here.id : "", name: here.name };
            way.replaceChildren(...got.path.flatMap((f, i) => {
                const last = i === got.path.length - 1;
                const node = el(last ? "span" : "button", `od-crumb${last ? " od-here" : ""}`, f.name);
                if (last) node.setAttribute("aria-current", "page");
                else { node.type = "button"; node.addEventListener("click", () => show(i ? f.id : "")); }
                return i ? [icon("chevron_right"), node] : [node];
            }));
            const inside = got.items.filter((f) => f.type === "folder").sort(byName);
            list.replaceChildren(...(inside.length ? inside.map((f) => {
                const node = button("od-to-folder", "folder", f.name);
                node.append(icon("chevron_right"));
                node.disabled = items.some((x) => x.id === f.id);   // not into itself
                node.addEventListener("click", () => show(f.id));
                return node;
            }) : [el("p", "od-empty", "No folders in here.")]));
            // Moving to where they all already are does nothing.
            const already = new Set(got.items.map((f) => f.id));
            go.disabled = action === "move" && items.every((x) => already.has(x.id));
            go.title = go.disabled ? "Already in this folder" : "";
        } catch (err) {
            if (mine !== turn) return;
            list.replaceChildren(el("p", "od-empty od-error", err.message));
            if (id) {
                const back = el("button", "od-quiet", "Back to the first folder");
                back.type = "button";
                back.addEventListener("click", () => show(""));
                list.append(back);
            }
        } finally {
            if (mine === turn) list.removeAttribute("aria-busy");
        }
    };
    go.addEventListener("click", () => {
        box.close();
        for (const id of picked.keys()) if (!items.some((x) => x.id === id)) picked.delete(id);
        moving = transfer(action, items, dest).finally(() => { moving = null; if (ui) drawPicked(); });
    });
    box.addEventListener("click", (e) => { if (e.target === box) box.close(); });
    box.addEventListener("close", () => { turn++; box.remove(); });
    pane.append(box);
    box.showModal();
    show(folder);
}

// One at a time, so a problem with one doesn't stop the others.
async function transfer(action, items, dest) {
    const page = ui;
    const failed = [];
    let pending = 0;
    let done = 0;
    for (const item of items) {
        drawPicked(`${action === "copy" ? "Copying" : "Moving"} ${done + failed.length + 1} of ${items.length}…`);
        try {
            const got = await ask({ action, id: item.id, to: dest.id });
            if (got.pending) pending++;
            done++;
            picked.delete(item.id);
        } catch (err) {
            failed.push(`“${item.name}”: ${err.message}`);
        }
        if (page !== ui) return;   // signed out meanwhile
    }
    if (!failed.length) picking = false;
    await load(folder);
    if (page !== ui || !shown) return;
    const past = action === "copy" ? "Copied" : "Moved";
    say([
        done ? `${past} ${things(done)} to ${dest.name}.` : "",
        pending ? "OneDrive is still finishing a large copy; refresh in a few minutes to see it." : "",
        failed.length ? `Not ${past.toLowerCase()}: ${failed.join(" ")}` : "",
    ].filter(Boolean).join(" "), failed.length > 0);
}

// The link is made on the click and stops working by itself, so it's never kept.
async function download(item, get, tell = (text) => { if (ui) say(text, true); }) {
    get.disabled = true;
    try {
        const { url } = await ask({ action: "link", id: item.id });
        if (!safeLink(url)) throw new Problem("That download link didn't work.");
        const a = ctx.el("a");
        a.href = url;
        a.rel = "noreferrer";
        a.download = item.name;
        document.body.append(a);
        // Starting a download looks like leaving the page to the browser, which
        // would ask about uploads still going.
        leavingForDownload = true;
        setTimeout(() => { leavingForDownload = false; }, 1500);
        a.click();
        a.remove();
        say("");
    } catch (err) {
        tell(err.message);
    } finally {
        get.disabled = false;
    }
}

// -------------------------------------------------------------------- viewer

// A file over the whole page, in the same dark viewer as the Ocular Visits photos
// (.admin-viewer in styles.css). Photos, video and sound play from a download link
// that ends by itself; the rest comes through our server ("view"), which has
// OneDrive turn Office files into PDFs.
const PLAYS = [
    [/\.(jpe?g|png|gif|webp|bmp|svg|avif)$/i, "img"],
    [/\.(mp4|mov|m4v|webm)$/i, "video"],
    [/\.(mp3|m4a|wav|aac|flac|ogg)$/i, "audio"],
];
const THROUGH_SERVER = /\.(pdf|docx?|xlsx?|xlsm|pptx?|ppsx?|odt|ods|odp|rtf|heic|heif|tiff?|txt|csv|md|log|json)$/i;
const CANT_SHOW = "This file can't be shown here. Download it to open it.";
let viewer = null;   // { dialog, caption, get, body, prev, next, files, at, stop }

function buildViewer() {
    const { el } = ctx;
    const dialog = el("dialog", "admin-viewer od-viewer");
    dialog.setAttribute("aria-label", "File viewer");
    const bar = el("div", "admin-viewer-bar");
    const caption = el("span", "admin-viewer-caption");
    const get = button("od-viewer-get", "download", "Download");
    const round = (className, iconName, label) => {
        const node = el("button", className);
        node.type = "button";
        node.setAttribute("aria-label", label);
        node.append(icon(iconName));
        return node;
    };
    const close = round("admin-viewer-close", "close", "Close");
    const prev = round("admin-viewer-nav admin-viewer-prev", "chevron_left", "Previous file");
    const next = round("admin-viewer-nav admin-viewer-next", "chevron_right", "Next file");
    const stage = el("div", "admin-viewer-stage");
    const body = el("div", "od-viewer-body");
    bar.append(caption, get, close);
    stage.append(prev, body, next);
    dialog.append(bar, stage);
    document.body.append(dialog);
    viewer = { dialog, caption, get, body, prev, next, files: [], at: 0, stop: null };
    get.addEventListener("click", () => download(viewer.files[viewer.at], get, (text) => viewerSays(text)));
    close.addEventListener("click", () => dialog.close());
    prev.addEventListener("click", () => showFile(viewer.at - 1));
    next.addEventListener("click", () => showFile(viewer.at + 1));
    dialog.addEventListener("click", (e) => { if ([dialog, stage, body].includes(e.target)) dialog.close(); });
    dialog.addEventListener("keydown", (e) => {
        if (e.target.closest("video, audio")) return;   // its own arrow keys
        if (e.key === "ArrowLeft") showFile(viewer.at - 1);
        if (e.key === "ArrowRight") showFile(viewer.at + 1);
    });
    dialog.addEventListener("close", clearViewer);
}

function openViewer(item) {
    if (!viewer) buildViewer();
    viewer.files = [...listed];
    if (!viewer.dialog.open) viewer.dialog.showModal();
    showFile(Math.max(0, viewer.files.indexOf(item)));
}

function closeViewer() {
    if (viewer && viewer.dialog.open) viewer.dialog.close();
}

function clearViewer() {
    if (viewer.stop) viewer.stop();
    viewer.stop = null;
    viewer.body.replaceChildren();
}

function viewerSays(text) {
    viewer.body.replaceChildren(ctx.el("p", "od-viewer-note", text));
}

async function showFile(index) {
    const { files, body } = viewer;
    if (!files.length || (index !== viewer.at && files.length < 2)) return;
    viewer.at = (index + files.length) % files.length;
    const item = files[viewer.at];
    clearViewer();
    viewer.caption.textContent = files.length > 1 ? `${item.name} · ${viewer.at + 1} of ${files.length}` : item.name;
    viewer.prev.hidden = viewer.next.hidden = files.length < 2;
    const ends = [];   // what to undo when another file shows, or the viewer closes
    const asked = new AbortController();
    let over = false;
    viewer.stop = () => { over = true; asked.abort(); ends.forEach((end) => end()); };
    const tag = (PLAYS.find(([test]) => test.test(item.name)) || [])[1];
    if (!tag && !THROUGH_SERVER.test(item.name)) { viewerSays(CANT_SHOW); return; }
    viewerSays("Loading…");
    try {
        if (tag) {
            const { url } = await ask({ action: "link", id: item.id }, { signal: asked.signal });
            if (over) return;
            if (!safeLink(url)) throw new Problem(CANT_SHOW);
            const media = ctx.el(tag, tag === "img" ? "admin-viewer-img" : "od-viewer-media");
            if (tag === "img") media.alt = item.name;
            else { media.controls = true; media.playsInline = true; }
            media.addEventListener("error", () => { if (!over) viewerSays(CANT_SHOW); });
            media.addEventListener(tag === "img" ? "load" : "loadedmetadata", () => { if (!over) body.querySelector(".od-viewer-note")?.remove(); });
            media.src = url;
            ends.push(() => media.removeAttribute("src"));
            body.append(media);
            return;
        }
        const blob = await ask({ action: "view", id: item.id }, { file: true, signal: asked.signal });
        if (over) return;
        const type = blob.type.split(";")[0];
        if (type === "text/plain") {
            const text = await blob.text();
            if (!over) body.replaceChildren(ctx.el("pre", "od-viewer-text", text));
        } else if (type === "image/jpeg") {
            const url = URL.createObjectURL(blob);
            ends.push(() => URL.revokeObjectURL(url));
            const img = ctx.el("img", "admin-viewer-img");
            img.alt = item.name;
            img.src = url;
            body.replaceChildren(img);
        } else if (type === "application/pdf") {
            await showPdf(blob, item, body, ends, () => over);
        } else {
            throw new Problem(CANT_SHOW);
        }
    } catch (err) {
        if (!over) viewerSays(err instanceof Problem ? err.message : CANT_SHOW);
    }
}

// Computers show PDFs with the browser's own viewer. Phones and tablets show
// nothing, or only the first page, that way, so there the pages are drawn with
// Mozilla's PDF.js (admin/pdfjs/, fetched the first time it's needed).
async function showPdf(blob, item, body, ends, over) {
    if (navigator.pdfViewerEnabled && matchMedia("(hover: hover) and (pointer: fine)").matches) {
        const url = URL.createObjectURL(blob);
        ends.push(() => URL.revokeObjectURL(url));
        const frame = ctx.el("iframe", "od-viewer-pdf");
        frame.title = item.name;
        frame.src = url;
        body.replaceChildren(frame);
        return;
    }
    const at = (path) => new URL(`pdfjs/${path}`, import.meta.url).href;
    const pdfjs = await import("./pdfjs/pdf.min.js");
    pdfjs.GlobalWorkerOptions.workerSrc = at("pdf.worker.min.js");
    const data = new Uint8Array(await blob.arrayBuffer());
    if (over()) return;
    const task = pdfjs.getDocument({ data, standardFontDataUrl: at("standard_fonts/"), wasmUrl: at("wasm/") });
    ends.push(() => task.destroy());
    const pdf = await task.promise;
    const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
    if (over()) return;
    const pages = ctx.el("div", "od-viewer-pages");
    // Pages are drawn as they come near and dropped once far away: phones have
    // little memory for canvases.
    const near = new IntersectionObserver((seen) => {
        for (const s of seen) if (s.isIntersecting) paint(s.target); else s.target.replaceChildren();
    }, { root: pages, rootMargin: "100% 0px" });
    const paint = async (box) => {
        if (box.firstChild) return;
        const canvas = ctx.el("canvas");
        box.append(canvas);
        try {
            const page = await pdf.getPage(Number(box.dataset.page));
            const size = page.getViewport({ scale: 1 });
            box.style.aspectRatio = `${size.width} / ${size.height}`;
            const viewport = page.getViewport({ scale: (box.clientWidth / size.width) * Math.min(3, Math.max(2, devicePixelRatio)) });
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            await page.render({ canvas, viewport }).promise;
            canvas.dataset.drawn = "";
        } catch (err) {
            if (!over()) console.warn("OneDrive: couldn't draw a page", err);
        }
    };
    for (let n = 1; n <= pdf.numPages; n++) {
        const box = ctx.el("div", "od-viewer-page");
        box.dataset.page = n;
        box.style.aspectRatio = `${first.width} / ${first.height}`;
        pages.append(box);
    }
    ends.push(() => near.disconnect());
    body.replaceChildren(pages);
    for (const box of pages.children) near.observe(box);
}

// ------------------------------------------------------------------- uploads

function add(files) {
    if (!files.length || !shown || !ctx.can("edit")) return;
    // Finished ones make way for a new batch; problems stay until dismissed.
    if (!waiting()) uploads = uploads.filter((u) => u.state !== "done");
    const here = shown.path[shown.path.length - 1];
    for (const file of files) {
        const u = { file, folder: here.id, folderName: here.name, state: "waiting", sent: 0, error: "", note: "" };
        if (file.size > MAX_SIZE) Object.assign(u, { state: "failed", error: "Over 2 GB. Add it in OneDrive instead.", final: true });
        uploads.push(u);
    }
    drawQueue();
    run();
}

// One file at a time, in order.
function run() {
    if (running) return;
    running = (async () => {
        let u;
        while ((u = uploads.find((x) => x.state === "waiting"))) {
            u.state = "sending";
            u.sent = 0;
            drawQueue();
            try {
                const done = await uploadOne(u);
                if (u.state !== "sending") continue;
                u.state = "done";
                if (done.name !== u.file.name) u.note = `Saved as “${done.name}”`;
            } catch (err) {
                if (u.state !== "sending") continue;   // cancelled
                u.state = "failed";
                u.error = err.message;
                if (ui) ui.queue.setFolded(false);   // so the problem is seen
            }
            drawQueue();
            if (ui && u.state === "done" && shown && shown.path[shown.path.length - 1].id === u.folder) load(folder);
        }
    })().finally(() => { running = null; });
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function uploadOne(u) {
    const { file } = u;
    if (file.size <= SIMPLE_MAX) {
        // Not repeated by itself: if only the reply was lost, it would be saved twice.
        return (await send(u, { action: "put", folder: u.folder, name: file.name }, file, (n) => progress(u, n))).done;
    }
    const { session } = await ask({ action: "start", folder: u.folder, name: file.name, size: file.size });
    u.session = session;
    if (u.state !== "sending") { stop(u); throw new Problem("Cancelled"); }
    let offset = 0;
    let tries = 0;
    for (;;) {
        try {
            const got = await send(u, { action: "chunk", session, offset }, file.slice(offset, offset + CHUNK), (n) => progress(u, offset + n));
            if (got.done) { u.session = ""; return got.done; }
            if (got.next <= offset) throw new Problem("OneDrive didn't take that part.");
            offset = got.next;
            tries = 0;
        } catch (err) {
            // A dropped connection or a busy server: the same part again. The server
            // knows which parts arrived, so nothing is saved twice.
            if (u.state !== "sending" || (err.status && err.status < 500) || err.status === 507 || ++tries >= TRIES) throw err;
            await pause(1500 * tries);
            if (u.state !== "sending") throw err;
        }
    }
}

// For other pages (the Quotation Template): saves a file in the first folder
// named one of `names` (capitals ignored), or in a new one with the first name.
// Returns { name, folder }, the names it was saved under: a name already there
// gets a number, nothing is replaced. Errors' messages are for the person.
export function saveToOneDrive(file, names, onProgress = () => {}) {
    const work = (async () => {
        const wanted = names.map((name) => name.toLowerCase());
        const { items } = await ask({ action: "list", folder: "" });
        const there = items.filter((item) => item.type === "folder" && wanted.includes(item.name.trim().toLowerCase()))
            .sort((a, b) => wanted.indexOf(a.name.trim().toLowerCase()) - wanted.indexOf(b.name.trim().toLowerCase()))[0]
            || await ask({ action: "folder", folder: "", name: names[0] });
        const u = { file, folder: there.id, state: "sending", sent: 0, onProgress };
        try {
            const done = await uploadOne(u);
            return { name: (done && done.name) || file.name, folder: there.name };
        } catch (err) {
            stop(u);
            throw err;
        }
    })();
    saving = work;
    const over = () => { if (saving === work) saving = null; };
    work.then(over, over);
    return work;
}

// Stops an upload, and tells OneDrive to drop what it has of it.
function stop(u) {
    if (u.state === "waiting" || u.state === "sending") u.state = "cancelled";
    if (u.xhr) u.xhr.abort();
    if (u.session) {
        ask({ action: "cancel", session: u.session }).catch(() => {});
        u.session = "";
    }
}

// ---- the pop-up at the bottom right: every file and how far along it is, folded to
// one line by its arrow. It goes away by itself once everything is uploaded; files
// that failed stay until they're tried again or dismissed.
const GONE_MS = 2500;
const GONE_NOTE_MS = 6000;   // a file was saved under another name: longer to read it
const FADE_MS = 200;
let goneTimer = 0;
let folded = false;

function ring() {
    const node = ctx.el("span", "od-ring");
    node.setAttribute("aria-hidden", "true");
    return node;
}

function buildQueue() {
    const { el } = ctx;
    const box = el("section", "od-queue");
    box.setAttribute("aria-label", "Uploads");
    box.hidden = true;
    const head = el("div", "od-queue-head");
    const total = ring();
    const title = el("span", "od-queue-title");
    title.setAttribute("role", "status");
    const fold = el("button", "od-get od-queue-fold");
    fold.type = "button";
    fold.append(icon("keyboard_arrow_down"));
    const rows = el("div", "od-queue-list");
    head.append(total, title, fold);
    box.append(head, rows);
    const setFolded = (on) => {
        folded = on;
        box.classList.toggle("od-folded", on);
        fold.title = on ? "Show the files" : "Minimize";
        fold.setAttribute("aria-label", fold.title);
        fold.setAttribute("aria-expanded", String(!on));
    };
    fold.addEventListener("click", () => setFolded(!folded));
    setFolded(folded);
    return { box, total, title, rows, setFolded };
}

const shareOf = (u) => (u.state === "done" ? 1 : u.state === "sending" && u.file.size ? u.sent / u.file.size : 0);

function progress(u, sent) {
    u.sent = Math.min(sent, u.file.size);
    if (u.row && u.state === "sending") drawProgress(u);
    if (u.onProgress) u.onProgress(u.sent / u.file.size);
}

function drawProgress(u) {
    // The browser finishes sending before OneDrive has saved it.
    const share = shareOf(u);
    u.row.ring.style.setProperty("--od-share", share);
    u.row.state.textContent = share >= 1 ? "Saving…" : `${Math.floor(share * 100)}% of ${formatSize(u.file.size)}`;
    drawTotal();
}

function drawTotal() {
    const counted = uploads.filter((u) => u.state !== "failed");
    const all = counted.reduce((sum, u) => sum + u.file.size, 0);
    ui.queue.total.style.setProperty("--od-share", all ? counted.reduce((sum, u) => sum + shareOf(u) * u.file.size, 0) / all : 1);
}

function drawQueue() {
    clearTimeout(goneTimer);
    if (!ui) return;
    const { el } = ctx;
    const { box, total, title, rows, setFolded } = ui.queue;
    box.hidden = !uploads.length;
    box.classList.remove("od-leaving");
    if (!uploads.length) { rows.replaceChildren(); setFolded(false); return; }

    const files = (n) => `${n} file${n === 1 ? "" : "s"}`;
    const done = uploads.filter((u) => u.state === "done");
    const failed = uploads.filter((u) => u.state === "failed");
    const going = waiting();
    const text = going ? `Uploading ${done.length + 1} of ${uploads.length - failed.length}`
        : failed.length ? `${files(failed.length)} not uploaded` : `${files(done.length)} uploaded`;
    if (title.textContent !== text) title.textContent = text;
    total.className = `od-ring${going ? "" : failed.length ? " od-ring-failed" : " od-ring-done"}`;

    const scrolled = rows.scrollTop;
    rows.replaceChildren(...uploads.map(uploadRow));
    rows.scrollTop = scrolled;
    drawTotal();

    if (!going && done.length) {
        goneTimer = setTimeout(() => {
            if (!failed.length) box.classList.add("od-leaving");
            goneTimer = setTimeout(() => {
                uploads = uploads.filter((u) => u.state !== "done");
                drawQueue();
            }, failed.length ? 0 : FADE_MS);
        }, done.some((u) => u.note) ? GONE_NOTE_MS : GONE_MS);
    }
}

function uploadRow(u) {
    const { el } = ctx;
    const line = el("div", `od-upload od-${u.state}`);
    const circle = ring();
    if (u.state === "done") circle.classList.add("od-ring-done");
    if (u.state === "failed") circle.classList.add("od-ring-failed");
    const text = el("div", "od-upload-text");
    const name = el("span", "od-upload-name", u.file.name);
    name.title = u.file.name;
    const state = el("span", "od-upload-state", { waiting: "Waiting", done: u.note || "Uploaded", failed: u.error }[u.state] || "");
    text.append(name, state);
    u.row = { ring: circle, state };
    line.append(circle, text);
    if (u.state === "failed" && !u.final) {
        const again = el("button", "od-quiet", "Try again");
        again.type = "button";
        again.addEventListener("click", () => {
            stop(u);
            Object.assign(u, { state: "waiting", error: "" });
            drawQueue();
            run();
        });
        line.append(again);
    }
    if (u.state !== "done") {
        const close = el("button", "od-get");
        close.type = "button";
        close.title = u.state === "failed" ? "Dismiss" : "Cancel";
        close.setAttribute("aria-label", `${close.title} ${u.file.name}`);
        close.append(icon("close"));
        close.addEventListener("click", () => {
            stop(u);
            uploads = uploads.filter((x) => x !== u);
            drawQueue();
        });
        line.append(close);
    }
    if (u.state === "sending") drawProgress(u);
    return line;
}
