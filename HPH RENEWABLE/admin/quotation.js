// The Quotation Template page (admin/): builds one finished quotation PDF.
//
// It opens as a ready template (see TEMPLATE): the HPH cover letter, filled in
// right on the page; the fixed pages (company profile, product, terms, wiring
// diagram) from quotation/pages.pdf; and two empty places, for the QuickBooks
// and the OpenSolar PDF. Pages can be reordered, turned, deleted and added,
// and any page can get text, cover-ups and pictures on top.
//
// Everything happens in the browser: PDF.js (pdfjs/) draws and reads the
// pages, pdf-lib with fontkit (quotation/) writes the PDF. Nothing is uploaded
// until "Save to client", which adds the PDF to that client's Quotations.
//
// The usual terms can be saved by owners in Firestore, settings/quotation.

import { tidyName } from "../text-format.js";

const A4 = { w: 595.28, h: 841.89 };
// Where element1.png goes on the cover letter, from the top left. The logo and
// name in it are off-centre, so this puts them in the page's middle. The two
// terms pages in pages.pdf have it in the same place.
const HEAD = { x: 92.6, y: 36, w: 416.7, h: 67.23 };
const DROP = 16;   // how far the letter's text sits below the original's, to clear it
const MAX_FILE = 50 * 1024 * 1024;
const FILES = new URL("./quotation/", import.meta.url).href;

// The pages it opens with, in order. `fixed` is a page of quotation/pages.pdf.
const TEMPLATE = [
    { kind: "cover", label: "Cover letter" },
    { kind: "fixed", index: 0, label: "Company profile" },
    { kind: "fixed", index: 1, label: "Micro inverter" },
    { kind: "slot", slot: "quickbooks", label: "QuickBooks quotation" },
    { kind: "fixed", index: 2, label: "Terms and conditions" },
    { kind: "fixed", index: 3, label: "Terms and conditions" },
    { kind: "fixed", index: 4, label: "Wiring diagram" },
    { kind: "slot", slot: "opensolar", label: "OpenSolar proposal" },
];
const SLOTS = {
    quickbooks: { name: "QuickBooks quotation", short: "QuickBooks" },
    opensolar: { name: "OpenSolar proposal", short: "OpenSolar" },
};

// The cover letter's parts. `saved` ones can be kept for every new quotation.
const FIELDS = {
    date: { label: "Date" },
    number: { label: "Quotation number", hint: "HPHR-2026-0000" },
    residence: { label: "Client or project", hint: "Client Residence" },
    address: { label: "Address", hint: "Address", lines: true },
    attention: { label: "Attention", hint: "Client's full name" },
    role: { label: "Role", hint: "Owner" },
    // The subject: the size, then the setup picked from a list.
    kwp: { label: "System size (kWp)", hint: "0.0KWp" },
    setup: { label: "Setup", hint: "CHOOSE THE SETUP" },
    greeting: { label: "Greeting", hint: "Dear Sir/Madam," },
    body: { label: "Opening paragraph", hint: "Opening paragraph", lines: true, saved: true },
    prices: { label: "Prices", hint: "See price summary", saved: true },
    validity: { label: "Tender validity", hint: "7 Days", saved: true },
    tax: { label: "Tax", hint: "Included", saved: true },
    payment: { label: "Terms of payment", hint: "Terms of payment", lines: true, saved: true },
    completion: { label: "Completion", hint: "To be discussed", saved: true },
    // HPH has one account, so these can't be changed on the letter. They're
    // public on purpose: clients pay into it (both at the owner's request).
    bank: { label: "Bank", hint: "Bank name", fixed: true },
    accountName: { label: "Account name", hint: "Account name", fixed: true },
    accountNumber: { label: "Account number", hint: "Account number", fixed: true },
};
// The subject's setups: what the list, the letter and the file's name say.
const SETUPS = {
    grid: ["Micro inverter grid tie", "MICRO INVERTER GRID TIE SET UP", "Micro Inverter Grid Tie"],
    ac: ["Micro inverter + AC coupled unit", "MICRO INVERTER + AC COUPLED UNIT SET UP", "Micro Inverter + AC Coupled Unit"],
    allinone: ["All-in-one inverter battery solution", "ALL-IN-ONE INVERTER BATTERY SOLUTION", "All-in-One Inverter Battery Solution"],
};
const DEFAULTS = {
    role: "Owner",
    greeting: "Dear Sir/Madam,",
    body: "In reference to your inquiry, we are pleased to submit the following commercial and technical information for your consideration. Our quotation is based on the 'Terms and Conditions of offer' unless these have been altered and supplemented as follows:",
    prices: "See price summary",
    validity: "7 Days",
    tax: "Included",
    payment: "50% Downpayment, 50% Payable after Commissioning\n(see bank details below)",
    completion: "To be discussed",
    bank: "BPI Bank Account",
    accountName: "HPH TECHNICAL SOLUTIONS INC",
    accountNumber: "6581-0313-17",
};
const SAVED = Object.keys(FIELDS).filter((key) => FIELDS[key].saved);
// What a part says.
const textOf = (d, key) => (FIELDS[key].fixed ? DEFAULTS[key] : d[key]) || "";
const FOOTER = [
    [43.8, 56.2, "Unit 111, 17 Vatican Bldg., Vatican Drive"],
    [43.8, 43.8, "BFRV Las Pinas City, 1740, Philippines"],
    [274.2, 48.1, "www.hphtechsolutions.com"],
    [449.3, 56.2, "Tel No."],
    [481.5, 56.2, "+632 85231142"],
    [481.5, 45.4, "+632 88084736"],
];

let ctx = null;      // what admin.js passes in (see initQuotation())
let ui = null;
let shown = false;
let draft = null;    // the quotation being made
let draftOwner = ""; // whose it is: kept over a sign-out for the same account only
let saved = null;    // settings/quotation, or null while not loaded
let tool = "";       // "", "text", "cover" or "edit"
let picked = "";     // the chosen mark's id
let ready = null;    // the libraries and fixed pages, loaded the first time
let lib = null;
let zoom = 1;        // 1 is the usual size (see fitSheet())
let drawRun = 0;
let busy = false;

const uid = () => Math.random().toString(36).slice(2, 10);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
const today = () => new Date().toLocaleDateString("en-US", { month: "long", day: "2-digit", year: "numeric" });
const phone = matchMedia("(max-width: 750px)");

function newDraft() {
    const details = Object.fromEntries(Object.keys(FIELDS).map((key) => [key, (saved && saved[key]) || DEFAULTS[key] || ""]));
    details.date = today();
    details.last = "";   // the client's last name in the file's name, if typed over
    return {
        details,
        pages: TEMPLATE.map((page) => ({ id: uid(), turn: 0, marks: [], ...page })),
        sources: new Map(),   // id -> { id, name, bytes, doc, slot, read }
        pictures: new Map(),  // id -> { bytes, type, url, image }
        at: 0,
        client: null,         // { id, name } from Ocular Visits
        undo: [],
        redo: [],
        changed: false,       // something to lose
    };
}

// ------------------------------------------------------------- libraries

function script(name, global) {
    return new Promise((done, fail) => {
        if (window[global]) return done(window[global]);
        const tag = document.createElement("script");
        tag.src = FILES + name;
        tag.onload = () => (window[global] ? done(window[global]) : fail(new Error(name)));
        tag.onerror = () => { tag.remove(); fail(new Error(name)); };
        document.head.append(tag);
    });
}

const bytesOf = async (name) => {
    const answer = await fetch(FILES + name);
    if (!answer.ok) throw new Error(name);
    return new Uint8Array(await answer.arrayBuffer());
};

function load() {
    if (!ready) {
        ready = (async () => {
            const [PDFLib, fontkit, pdfjs, pages, regular, bold, head] = await Promise.all([
                script("pdf-lib.min.js", "PDFLib"),
                script("fontkit.min.js", "fontkit"),
                import("./pdfjs/pdf.min.js"),
                bytesOf("pages.pdf"),
                bytesOf("liberation-sans.ttf"),
                bytesOf("liberation-sans-bold.ttf"),
                bytesOf("element1.png"),
            ]);
            pdfjs.GlobalWorkerOptions.workerSrc = new URL("./pdfjs/pdf.worker.min.js", import.meta.url).href;
            // The same font on screen and in the PDF, so lines break alike.
            for (const [data, weight] of [[regular, "400"], [bold, "600"]]) {
                document.fonts.add(await new FontFace("Quotation", data.slice().buffer, { weight }).load());
            }
            const headImage = await createImageBitmap(new Blob([head], { type: "image/png" }));
            lib = { PDFLib, fontkit, pdfjs, regular, bold, head, headImage };
            lib.fixed = { id: "fixed", bytes: pages, doc: await openPdf(pages) };
            return lib;
        })();
        ready.catch(() => { ready = null; });
    }
    return ready;
}

const openPdf = (bytes) => lib.pdfjs.getDocument({
    data: bytes.slice(),
    standardFontDataUrl: new URL("./pdfjs/standard_fonts/", import.meta.url).href,
    wasmUrl: new URL("./pdfjs/wasm/", import.meta.url).href,
    isEvalSupported: false,
}).promise;

// ------------------------------------------------------------ text layout

const ruler = document.createElement("canvas").getContext("2d");
function widthOf(text, size, bold) {
    ruler.font = `${bold ? 600 : 400} 100px Quotation`;
    return ruler.measureText(text).width * size / 100;
}

// Breaks text into lines that fit; `indent` is the first line's.
function wrap(text, size, bold, width, indent = 0) {
    const lines = [];
    for (const part of String(text).split("\n")) {
        let line = "";
        const room = () => width - (lines.length ? 0 : indent);
        for (let word of part.split(" ")) {
            const next = line ? `${line} ${word}` : word;
            if (widthOf(next, size, bold) <= room()) { line = next; continue; }
            if (line) lines.push(line);
            // A word longer than the line is cut.
            while (widthOf(word, size, bold) > room() && word.length > 1) {
                let n = word.length - 1;
                while (n > 1 && widthOf(word.slice(0, n), size, bold) > room()) n--;
                lines.push(word.slice(0, n));
                word = word.slice(n);
            }
            line = word;
        }
        lines.push(line);
    }
    return lines;
}

// Where everything on the cover letter goes, in points from the page's
// bottom left (measured from HPH's own letter). Both the page on screen and
// the PDF are drawn from this. Longer text pushes what follows down. `typing`
// leaves room for the hint of a blank size, on the page being typed on.
function letter(d, typing = false) {
    const items = [];
    const L = 14.4;
    const put = (x, y, text, bold = false, size = 11) => items.push({ x, y, lines: [text], bold, size, lead: L });
    const field = (key, x, y, width, { bold = false, size = 11, lead = L, indent = 0, least = 1 } = {}) => {
        const text = textOf(d, key);
        const lines = text ? wrap(text, size, bold, width, indent) : [""];
        items.push({ key, x, y, lines, bold, size, lead, indent, width });
        return Math.max(lines.length, least);
    };
    const row = (label, key, y, options) => {
        put(44.2, y, label);
        put(191.7, y, ":");
        return y - L * field(key, 216.7, y, 335, options);
    };
    field("date", 44.2, 720.5, 300);
    field("number", 44.2, 706.1, 300);
    field("residence", 44.2, 677.3, 507, { bold: true });
    let y = 662.7 - L * field("address", 44.2, 662.7, 507);
    y = Math.min(604.2, y - L);
    y = row("Attention", "attention", y);
    y -= L * field("role", 216.7, y, 335);
    // The size and the setup, on one line.
    const size = d.kwp.trim() ? `${d.kwp.trim()}KWp` : "";
    const room = size || typing ? widthOf(size || FIELDS.kwp.hint, 11, false) : 0;
    put(44.2, y, "Subject");
    put(191.7, y, ":");
    items.push({ key: "kwp", x: 216.7, y, lines: [size], bold: false, size: 11, lead: L, width: Math.max(room, 20) });
    const after = 216.7 + room + (room ? 4 : 0);
    const setup = d.setup ? wrap(SETUPS[d.setup][1], 11, false, 562 - after) : [""];
    items.push({ key: "setup", x: after, y, lines: setup, bold: false, size: 11, lead: L, width: 562 - after });
    y -= L * setup.length;
    y = Math.min(517.8, y - L * 1.5);
    field("greeting", 44.2, y, 400);
    y -= 20.2;
    y -= 12.35 * field("body", 44.2, y, 436, { size: 10, lead: 12.35, indent: 19.5 });
    y = Math.min(394.6, y - 16);
    y = row("Prices", "prices", y);
    y = row("Tender Validity", "validity", y);
    y = row("Tax", "tax", y);
    y = row("Terms of Payment", "payment", y);
    y = row("Completion", "completion", y);
    y = Math.min(221.8, y - L * 1.5);
    put(44.2, y, "BANK DETAILS:", true);
    y -= 29.7;
    field("bank", 44.2, y, 400, { bold: true });
    y -= 15.2;
    put(44.2, y, "Account: ");
    field("accountName", 90.3, y, 400, { bold: true });
    y -= 15.2;
    put(44.2, y, "Number: ");
    field("accountNumber", 89.4, y, 300);
    for (const item of items) item.y -= DROP;
    y -= DROP;
    for (const [x, fy, text] of FOOTER) put(x, fy, text, false, 8);
    return { items, bottom: y };
}

// ------------------------------------------------------------ the pages

const page = () => draft.pages[draft.at];
// `d`, here and below: the quotation it belongs to. The page's own, unless it's
// one of Tandem's (see "Tandem's quotations").
const sourceOf = (p, d = draft) => (p.kind === "fixed" ? lib.fixed : d.sources.get(p.source));

// Every page goes on an A4 sheet: the whole page, as large as fits, in the
// middle. `w`, `h`: the page's own size before it's turned here; a wide page
// gets a wide sheet.
function onA4(w, h, turn = 0) {
    const [long, short] = [A4.h, A4.w];
    const sheet = w > h ? { w: long, h: short } : { w: short, h: long };
    const fit = Math.min(sheet.w / w, sheet.h / h);
    const gap = { x: (sheet.w - w * fit) / 2, y: (sheet.h - h * fit) / 2 };
    return turn % 180 ? { w: sheet.h, h: sheet.w, fit, x: gap.y, y: gap.x } : { ...sheet, fit, ...gap };
}

// A page's size as shown (turned), and for a PDF's page how to draw it there:
// `view(scale)` is its PDF.js viewport.
async function look(p, d = draft) {
    if (p.kind === "cover" || p.kind === "slot") {
        const flat = p.kind === "cover" && p.turn % 180;
        return { w: flat ? A4.h : A4.w, h: flat ? A4.w : A4.h, proxy: null };
    }
    const proxy = await sourceOf(p, d).doc.getPage(p.index + 1);
    const own = proxy.getViewport({ scale: 1 });
    const on = onA4(own.width, own.height, p.turn);
    const view = (scale) => proxy.getViewport({ scale: scale * on.fit, rotation: (proxy.rotate + p.turn) % 360, offsetX: on.x * scale, offsetY: on.y * scale });
    return { ...on, proxy, view };
}

function drawLetter(c, d) {
    c.drawImage(lib.headImage, HEAD.x, HEAD.y, HEAD.w, HEAD.h);
    c.fillStyle = "#000";
    c.textBaseline = "alphabetic";
    for (const item of letter(d).items) {
        item.lines.forEach((line, n) => {
            c.font = `${item.bold ? 600 : 400} ${item.size}px Quotation`;
            c.fillText(line, item.x + (n ? 0 : item.indent || 0), A4.h - item.y + n * item.lead);
        });
    }
}

function drawMarks(c, p, d = draft) {
    for (const m of p.marks) {
        if (m.type === "cover") {
            c.fillStyle = m.color;
            c.fillRect(m.x, m.y, m.w, m.h);
        } else if (m.type === "picture") {
            const picture = d.pictures.get(m.picture);
            if (picture) c.drawImage(picture.image, m.x, m.y, m.w, m.h);
        } else {
            c.fillStyle = m.color;
            c.font = `${m.bold ? 600 : 400} ${m.size}px Quotation`;
            m.text.split("\n").forEach((line, n) => c.fillText(line, m.x, m.y + m.size * (0.95 + n * 1.2)));
        }
    }
}

// Draws a page into a canvas `scale` device pixels to the point.
async function paint(canvas, p, scale, { marks = true, text = true } = {}, d = draft) {
    const { w, h, x, y, proxy, view } = await look(p, d);
    const out = document.createElement("canvas");
    out.width = Math.round(w * scale);
    out.height = Math.round(h * scale);
    const c = out.getContext("2d");
    c.fillStyle = "#fff";
    c.fillRect(0, 0, out.width, out.height);
    if (proxy) {
        // Nothing from outside the page shows in the margins round it.
        c.save();
        c.beginPath();
        c.rect(x * scale, y * scale, (w - 2 * x) * scale, (h - 2 * y) * scale);
        c.clip();
        await proxy.render({ canvasContext: c, viewport: view(scale) }).promise;
        c.restore();
    }
    c.setTransform(scale, 0, 0, scale, 0, 0);
    if (p.kind === "cover") {
        c.save();
        if (p.turn === 90) { c.translate(w, 0); c.rotate(Math.PI / 2); }
        if (p.turn === 180) { c.translate(w, h); c.rotate(Math.PI); }
        if (p.turn === 270) { c.translate(0, h); c.rotate(-Math.PI / 2); }
        if (text) drawLetter(c, d.details);
        else c.drawImage(lib.headImage, HEAD.x, HEAD.y, HEAD.w, HEAD.h);
        c.restore();
    }
    if (marks) drawMarks(c, p, d);
    // Swapped in at once, so a slow page never shows half drawn.
    canvas.width = out.width;
    canvas.height = out.height;
    canvas.getContext("2d").drawImage(out, 0, 0);
    return { w, h };
}

// --------------------------------------------------------- reading PDFs

// The text as rows, top to bottom, with each piece's place.
async function rowsOf(doc, limit = 14) {
    const rows = [];
    for (let n = 1; n <= Math.min(doc.numPages, limit); n++) {
        const { items } = await (await doc.getPage(n)).getTextContent();
        const parts = items.filter((i) => i.str && i.str.trim()).map((i) => ({ x: i.transform[4], y: i.transform[5], text: i.str.trim() }));
        parts.sort((a, b) => b.y - a.y || a.x - b.x);
        for (const part of parts) {
            const last = rows.at(-1);
            if (last && last.page === n && Math.abs(last.y - part.y) < 2.5) last.parts.push(part);
            else rows.push({ page: n, y: part.y, parts: [part] });
        }
    }
    for (const row of rows) {
        row.parts.sort((a, b) => a.x - b.x);
        row.text = row.parts.map((part) => part.text).join(" ").replace(/\s+/g, " ");
    }
    return rows;
}

const firstMatch = (rows, pattern) => rows.map((row) => row.text.match(pattern)).find(Boolean);

// What a QuickBooks estimate or an OpenSolar proposal says. Anything not
// found is just left out.
async function readPdf(doc) {
    let rows = [];
    try { rows = await rowsOf(doc); } catch { /* unreadable text: nothing is filled in */ }
    const all = rows.map((row) => row.text).join("\n");
    const read = { kind: "" };
    if (/Estimate (no|details|date)/i.test(all)) {
        read.kind = "quickbooks";
        read.number = firstMatch(rows, /Estimate no\.?:?\s*([A-Z0-9][A-Z0-9-]*)/i)?.[1] || "";
        // "Bill to": the lines right under it, in its own column.
        const at = rows.findIndex((row) => row.parts.some((part) => /^Bill to$/i.test(part.text)));
        if (at >= 0) {
            const { x } = rows[at].parts.find((part) => /^Bill to$/i.test(part.text));
            const lines = [];
            let y = rows[at].y;
            for (const row of rows.slice(at + 1)) {
                if (row.page !== rows[at].page || y - row.y > 24) break;
                const part = row.parts.find((one) => Math.abs(one.x - x) < 4);
                if (part) lines.push(part.text);
                y = row.y;
            }
            [read.name = "", ...read.address] = lines.length ? lines : [""];
            read.address = read.address.join(" ");
        }
    } else if (/Solar Energy System Proposal|online proposal|OpenSolar|System Total losses/i.test(all)) {
        read.kind = "opensolar";
        const dear = firstMatch(rows, /^Dear (.+?),?$/i);
        read.name = dear ? dear[1] : "";
        const size = all.match(/([\d.]+)\s*kW\s*\n?\s*Total Module Power/i) || all.match(/([\d.]+)\s*kWp?\b[^\n]*\n[^\n]*System Size/i);
        if (size) read.kw = String(Number(size[1]));
    }
    return read;
}

const TITLES = /^(dr|mr|mrs|ms|engr|arch|atty|sir|madam)\.?$/i;
const SUFFIXES = /^(jr|sr|ii|iii|iv|v)\.?,?$/i;
// Names go on the letter in normal capitals (at the owner's request), also
// when QuickBooks has them in all caps.
// "DR. JUAN DELA CRUZ III" -> "Dela Cruz Residence".
function residence(name) {
    const words = tidyName(String(name)).replace(/,/g, " ").split(/\s+/).filter((word) => word && !TITLES.test(word) && !SUFFIXES.test(word));
    if (!words.length) return "";
    let from = words.length - 1;
    while (from > 1 && /^(de|la|del|dela|delos|de\s?los|las|los|san|santa|sta\.?|sto\.?|van|von)$/i.test(words[from - 1])) from--;
    return `${words.slice(from).join(" ")} Residence`;
}

const longNumber = (number) => number.replace(/^([A-Z]+)-(\d\d)-(\d+)$/i, "$1-20$2-$3");

// Fills in only what's still blank.
function fill(values, d = draft) {
    const added = [];
    for (const [key, value] of Object.entries(values)) {
        if (value && !d.details[key].trim()) {
            d.details[key] = value;
            added.push(FIELDS[key].label.toLowerCase());
        }
    }
    return added;
}

function fillFrom(read, d = draft) {
    if (read.kind === "quickbooks") {
        return fill({
            // QuickBooks' HPHR-26-0182 is the letter's HPHR-2026-0182.
            number: longNumber(read.number),
            attention: tidyName(read.name || ""),
            residence: residence(read.name || ""),
            address: read.address,
        }, d);
    }
    if (read.kind === "opensolar") {
        return fill({
            kwp: read.kw ? String(read.kw) : "",
            attention: tidyName(read.name || ""),
            residence: residence(read.name || ""),
        }, d);
    }
    return [];
}

// "2.6 kWp" -> "2.6": the letter adds KWp itself.
const tidyPart = (key, text) => (key === "kwp" ? text.replace(/\s*k\s*wp?\s*$/i, "").trim() : text.trim());

// The list of setups, on the letter and in the phones' form.
function setupList(className) {
    const list = ctx.el("select", className);
    list.setAttribute("aria-label", FIELDS.setup.label);
    const none = new Option("Choose the setup", "");
    none.disabled = true;
    list.append(none, ...Object.entries(SETUPS).map(([key, [name]]) => new Option(name, key)));
    list.value = draft.details.setup;
    return list;
}

// ------------------------------------------------------- undo and changes

const snapshot = () => JSON.stringify({ pages: draft.pages, details: draft.details, at: draft.at });

function remember() {
    const now = snapshot();
    if (draft.undo.at(-1) !== now) draft.undo.push(now);
    if (draft.undo.length > 100) draft.undo.shift();
    draft.redo = [];
    draft.changed = true;
}

function step(from, to) {
    if (!draft[from].length) return;
    finishEditing();
    draft[to].push(snapshot());
    Object.assign(draft, JSON.parse(draft[from].pop()));
    draft.changed = true;
    picked = "";
    say("");
    drawAll();
}

function change(work) {
    remember();
    work();
    drawAll();
}

function goTo(at) {
    finishEditing();
    draft.at = Math.max(0, Math.min(at, draft.pages.length - 1));
    picked = "";
    tool = "";
    say("");
    drawAll({ thumbs: false });
    ui.stage.scrollTop = 0;
}

// ---------------------------------------------------------- adding PDFs

async function readFile(file) {
    if (!isPdf(file)) throw new Error(`${file.name} isn't a PDF.`);
    if (file.size > MAX_FILE) throw new Error(`${file.name} is over 50 MB.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let doc;
    try {
        doc = await openPdf(bytes);
    } catch (err) {
        throw new Error(err && err.name === "PasswordException"
            ? `${file.name} is locked with a password. Save a copy without it, then add that.`
            : `${file.name} couldn't be opened. It may be damaged.`);
    }
    // Locked against editing: opens fine, but its pages can't be copied.
    try {
        await lib.PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
    } catch {
        throw new Error(`${file.name} is protected against editing. Print it to a new PDF, then add that one.`);
    }
    return { id: uid(), name: file.name, bytes, doc, read: await readPdf(doc) };
}

// OpenSolar sometimes leaves a page with only its header and footer. Returns
// the page indexes that have nothing in between (in real proposals the header
// ends at 7% of the height and the footer starts at 96%).
async function blankPages(doc) {
    const blank = new Set();
    for (let index = 0; index < doc.numPages; index += 1) {
        try {
            const proxy = await doc.getPage(index + 1);
            const viewport = proxy.getViewport({ scale: 0.5 });
            const canvas = document.createElement("canvas");
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            const c = canvas.getContext("2d", { willReadFrequently: true });
            c.fillStyle = "#fff";
            c.fillRect(0, 0, canvas.width, canvas.height);
            await proxy.render({ canvasContext: c, viewport }).promise;
            const top = Math.round(canvas.height * 0.1);
            const { data } = c.getImageData(0, top, canvas.width, Math.round(canvas.height * 0.93) - top);
            if (data.every((value) => value >= 245)) blank.add(index);
        } catch (err) {
            console.warn("Admin: couldn't check a page for being blank", err);   // kept
        }
    }
    return blank.size < doc.numPages ? blank : new Set();
}

// Puts a PDF's pages in: in its place, or after the page being looked at.
function placePdf(d, source, place, blank) {
    source.slot = place;
    d.sources.set(source.id, source);
    const pages = Array.from({ length: source.doc.numPages }, (_, index) => ({
        id: uid(), kind: "pdf", source: source.id, index, turn: 0, marks: [], ...(place ? { slot: place } : {}),
        label: place ? SLOTS[place].short : source.name.replace(/\.pdf$/i, ""),
    })).filter((p) => !blank.has(p.index));
    if (place) {
        const at = d.pages.findIndex((p) => p.slot === place);
        const where = at < 0 ? d.pages.length : at;
        d.pages = d.pages.filter((p) => p.slot !== place);
        d.pages.splice(where, 0, ...pages);
        d.at = where;
    } else {
        d.pages.splice(d.at + 1, 0, ...pages);
        d.at += 1;
    }
    return pages;
}

// `slot`: from that row's own button. Otherwise the text says which it is, and
// any other PDF goes in after the page being looked at.
async function addPdfs(files, slot = "") {
    if (!files.length || busy) return;
    busy = true;
    say(`Opening ${files.length === 1 ? files[0].name : `${files.length} PDFs`}…`);
    const notes = [];
    let wrong = "";
    const mine = draft;
    try {
        await load();
        for (const file of files) {
            let source;
            try { source = await readFile(file); } catch (err) { wrong = err.message; continue; }
            if (draft !== mine) return;
            const place = slot || (SLOTS[source.read.kind] && !slotSource(source.read.kind) ? source.read.kind : "");
            const blank = place === "opensolar" || source.read.kind === "opensolar" ? await blankPages(source.doc) : new Set();
            if (draft !== mine) return;
            remember();
            const pages = placePdf(draft, source, place, blank);
            const added = place ? fillFrom(source.read) : [];
            notes.push(`${place ? SLOTS[place].name : source.name} added, ${plural(pages.length, "page")}${blank.size ? ` (${plural(blank.size, "blank page")} left out)` : ""}.${added.length ? ` Filled in the ${list(added)}.` : ""}`);
        }
        picked = "";
        drawAll();
        say(wrong || notes.join(" "), Boolean(wrong));
    } catch (err) {
        console.error("Admin: adding a PDF failed", err);
        say("Couldn't open that PDF. Check your connection and try again.", true);
    } finally {
        busy = false;
    }
}

const list = (words) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const slotPages = (slot) => draft.pages.filter((p) => p.slot === slot && p.kind === "pdf");
const slotSource = (slot) => { const p = slotPages(slot)[0]; return p ? draft.sources.get(p.source) : null; };

async function addPicture(file) {
    if (!file || !page() || page().kind === "slot") return;
    if (!/^image\//.test(file.type)) return say("Choose a photo or picture.", true);
    try {
        const image = await createImageBitmap(file);
        // Kept as PNG (signatures and stamps are often see-through), at a
        // sensible size; photos as JPEG.
        const most = Math.min(1, 1600 / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.width * most));
        canvas.height = Math.max(1, Math.round(image.height * most));
        canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
        const type = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
        const blob = await new Promise((done) => canvas.toBlob(done, type, 0.88));
        const id = uid();
        draft.pictures.set(id, { bytes: new Uint8Array(await blob.arrayBuffer()), type, url: URL.createObjectURL(blob), image: canvas });
        const { w, h } = await look(page());
        const width = Math.min(180, w * 0.6, (h * 0.6 * canvas.width) / canvas.height);
        const height = (width * canvas.height) / canvas.width;
        const mark = { id: uid(), type: "picture", picture: id, x: (w - width) / 2, y: (h - height) / 2, w: width, h: height };
        change(() => { page().marks.push(mark); picked = mark.id; tool = ""; });
    } catch {
        say("That picture couldn't be opened. Try a JPEG or PNG.", true);
    }
}

// ---------------------------------------------------------- what to check

// ------------------------------------------------------- making the PDF

const hex = (color) => {
    const n = parseInt(color.slice(1), 16);
    return lib.PDFLib.rgb((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};

// The same as `look()` does on screen, for a page in the PDF. The page is
// changed in place (not drawn onto a new one), so its links keep working.
function putOnA4(sheet) {
    const { pushGraphicsState, popGraphicsState, concatTransformationMatrix, rectangle, clip, endPath } = lib.PDFLib;
    const box = sheet.getCropBox();
    const side = sheet.getRotation().angle % 180;
    const { w, h, fit, x, y } = side ? onA4(box.height, box.width, 90) : onA4(box.width, box.height);
    const { context } = sheet.doc;
    const stream = (...steps) => context.register(context.contentStream(steps));
    sheet.node.normalize();
    sheet.node.wrapContentStreams(
        stream(pushGraphicsState(), concatTransformationMatrix(fit, 0, 0, fit, 0, 0), rectangle(box.x, box.y, box.width, box.height), clip(), endPath()),
        stream(popGraphicsState()),
    );
    sheet.scaleAnnotations(fit, fit);
    const a4 = [box.x * fit - x, box.y * fit - y, w, h];
    for (const set of ["setMediaBox", "setCropBox", "setBleedBox", "setTrimBox", "setArtBox"]) sheet[set](...a4);
}

async function makePdf(d = draft) {
    await load();
    const { PDFDocument, degrees, rgb } = lib.PDFLib;
    const out = await PDFDocument.create();
    out.registerFontkit(lib.fontkit);
    const pages = d.pages.filter((p) => p.kind !== "slot");
    const fonts = {};
    // The whole font (about 200 KB each): trimmed to the letters used
    // (`subset: true`), pdf-lib can lose letters. It also can't read every
    // font (Google's Arimo lost most letters), so check a real PDF if this one
    // is ever changed.
    const font = async (bold) => (fonts[bold ? "bold" : "regular"] ||= await out.embedFont(bold ? lib.bold : lib.regular));
    const pictures = new Map();
    // Each PDF's pages are copied together, so what they share is stored once.
    const copies = new Map();
    for (const source of new Set(pages.filter((p) => p.kind !== "cover").map((p) => sourceOf(p, d)))) {
        const from = await PDFDocument.load(source.bytes, { updateMetadata: false });
        const own = pages.filter((p) => p.kind !== "cover" && sourceOf(p, d) === source);
        (await out.copyPages(from, own.map((p) => p.index))).forEach((copy, n) => copies.set(own[n].id, copy));
    }
    for (const p of pages) {
        const sheet = p.kind === "cover" ? out.addPage([A4.w, A4.h]) : out.addPage(copies.get(p.id));
        const turn = (((sheet.getRotation().angle + p.turn) % 360) + 360) % 360;
        if (p.kind !== "cover") putOnA4(sheet);
        if (p.turn) sheet.setRotation(degrees(turn));
        if (p.kind === "cover") {
            sheet.drawImage(await out.embedPng(lib.head), { x: HEAD.x, y: A4.h - HEAD.y - HEAD.h, width: HEAD.w, height: HEAD.h });
            for (const item of letter(d.details).items) {
                for (const [n, line] of item.lines.entries()) {
                    if (!line) continue;
                    sheet.drawText(line, { x: item.x + (n ? 0 : item.indent || 0), y: item.y - n * item.lead, size: item.size, font: await font(item.bold), color: rgb(0, 0, 0) });
                }
            }
        }
        if (!p.marks.length) continue;
        // Marks are placed on the page as shown; the PDF wants them on the
        // page before it's turned.
        const box = sheet.getCropBox();
        const at = (x, y) => ({
            0: [box.x + x, box.y + box.height - y],
            90: [box.x + y, box.y + x],
            180: [box.x + box.width - x, box.y + y],
            270: [box.x + box.width - y, box.y + box.height - x],
        })[turn];
        for (const m of p.marks) {
            if (m.type === "cover") {
                const [x1, y1] = at(m.x, m.y);
                const [x2, y2] = at(m.x + m.w, m.y + m.h);
                sheet.drawRectangle({ x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1), color: hex(m.color) });
            } else if (m.type === "picture") {
                const picture = d.pictures.get(m.picture);
                if (!picture) continue;
                if (!pictures.has(m.picture)) pictures.set(m.picture, await (picture.type === "image/jpeg" ? out.embedJpg(picture.bytes) : out.embedPng(picture.bytes)));
                const [x, y] = at(m.x, m.y + m.h);
                sheet.drawImage(pictures.get(m.picture), { x, y, width: m.w, height: m.h, rotate: degrees(turn) });
            } else {
                for (const [n, line] of m.text.split("\n").entries()) {
                    if (!line) continue;
                    const [x, y] = at(m.x, m.y + m.size * (0.95 + n * 1.2));
                    sheet.drawText(line, { x, y, size: m.size, font: await font(m.bold), color: hex(m.color), rotate: degrees(turn) });
                }
            }
        }
    }
    out.setTitle(fileName(d).replace(/\.pdf$/, ""));
    out.setAuthor("HPH Technical Solutions Inc");
    out.setCreator("HPH Renewable");
    out.setProducer("HPH Renewable");
    return out.save();
}

// The owner's format: "HPHR-[year]-[QuickBooks no.] [client's last name]
// Residences, [kWp] [system type]", e.g. "HPHR-2026-0123 Dela Cruz Residences,
// 2.6kWp Micro Inverter Grid Tie.pdf". Only the last name can be typed over
// (details.last); it's otherwise the letter's. What's still blank is left out.
const forFile = (text) => text.replace(/[\\/:*?"<>|#%]+/g, " ").replace(/\s+/g, " ").trim();
const lastName = (of = draft) => tidyName(of.details.residence).replace(/\s*\bresidences?\s*$/i, "").trim();
function fileParts(of = draft) {
    const d = of.details;
    const system = [d.kwp.trim() && `${d.kwp.trim()}kWp`, d.setup && SETUPS[d.setup][2]].filter(Boolean).join(" ");
    return { before: forFile(d.number), name: forFile(d.last || lastName(of)), after: forFile(system) };
}
function fileName(d = draft) {
    const { before, name, after } = fileParts(d);
    const start = [before, name && `${name} Residences`].filter(Boolean).join(" ");
    return `${[start, after].filter(Boolean).join(", ") || "Quotation"}.pdf`;
}

function sure() {
    finishEditing();
    if (!draft.pages.some((p) => p.kind !== "slot")) {
        say("There are no pages to save yet.", true);
        return false;
    }
    const missing = draft.pages.filter((p) => p.kind === "slot").map((p) => SLOTS[p.slot].name);
    return !missing.length || confirm(`The ${list(missing)} ${missing.length === 1 ? "isn't" : "aren't"} added yet. Continue without ${missing.length === 1 ? "it" : "them"}?`);
}

async function finish(work, waiting) {
    if (busy || !sure()) return;
    busy = true;
    drawActions();
    say(waiting);
    try {
        await work(await makePdf());
    } catch (err) {
        console.error("Admin: making the quotation failed", err);
        say(err.userMessage || "Couldn't make the PDF. Check your connection and try again.", true);
    } finally {
        busy = false;
        if (ui && draft) drawActions();
    }
}

const download = () => finish(async (bytes) => {
    const name = fileName();
    downloadFile(new File([bytes], name, { type: "application/pdf" }));
    draft.changed = false;
    say(`Downloaded ${name} (${sizeOf(bytes)}).`);
}, "Making the PDF…");

function downloadFile(file) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

const sizeOf = (bytes) => `${(bytes.length / 1024 / 1024).toFixed(1)} MB`;

// Save to client: into that visit's Quotations, and a copy in OneDrive's
// Quotation folder for anyone who can add files there. What's already saved
// and unchanged is remembered, so trying again after one of the two failed
// only does the one that's missing.
const FOLDERS = ["Quotation", "Quotations"];
function saveToClient() {
    if (busy) return;
    if (!draft.client) {
        say("Choose the client first, at the top.", true);
        ui.client.focus();
        return;
    }
    finishEditing();
    const mine = draft;
    const { id, name } = draft.client;
    const state = () => JSON.stringify([id, mine.pages, mine.details]);
    const now = state();
    const toDrive = ctx.canDrive();
    let inClient = draft.inClient === now;
    let inDrive = !toDrive || draft.inDrive === now;
    if (inClient && inDrive) {
        if (!confirm("This quotation is already saved and hasn't changed. Save another copy?")) return;
        inClient = false;
        inDrive = !toDrive;
    }
    finish(async (bytes) => {
        const file = new File([bytes], fileName(mine), { type: "application/pdf" });
        const kept = { client: inClient, drive: inDrive };
        try {
            if (await saveCopies({ id, name }, file, kept, say) && state() === now) mine.changed = false;
        } finally {
            if (kept.client) mine.inClient = now;
            if (toDrive && kept.drive) mine.inDrive = now;
        }
    }, `Saving to ${name}…`);
}

// Saves what isn't saved yet and ticks it off in `kept`; `tell` shows how it's
// going. False if the PDF is too big.
async function saveCopies({ id, name }, file, kept, tell) {
    if (!kept.client && file.size > 10 * 1024 * 1024) {
        tell(`The PDF is ${sizeOf({ length: file.size })}. Ocular Visits takes up to 10 MB, so delete some pages, or download it instead.`, true);
        return false;
    }
    if (!kept.client) {
        await ctx.saveQuote(id, file);
        kept.client = true;
    }
    if (kept.drive) {
        tell(`Saved to ${name}'s quotations in Ocular Visits.`);
        return true;
    }
    try {
        const done = await ctx.saveDrive(file, FOLDERS, (share) => tell(`Saving to OneDrive… ${Math.round(share * 100)}%`));
        kept.drive = true;
        tell(`Saved to ${name}'s quotations, and to OneDrive in ${done.folder}.`);
    } catch (err) {
        err.userMessage = `Saved to ${name}'s quotations, but not to OneDrive. ${err.message} Press Save to client to try OneDrive again.`;
        throw err;
    }
    return true;
}

// ------------------------------------------------------------ the screen

const icon = (name) => {
    const span = ctx.el("span", "material-symbols-rounded", name);
    span.setAttribute("aria-hidden", "true");
    return span;
};

function iconButton(name, label, onClick, className = "") {
    const button = ctx.el("button", `qt-tool ${className}`.trim());
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(icon(name));
    button.addEventListener("click", onClick);
    return button;
}

function filePicker(accept, multiple, onPick) {
    const input = ctx.el("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;
    input.addEventListener("change", () => {
        const files = [...input.files];
        input.value = "";
        onPick(files);
    });
    ctx.pane.append(input);
    return input;
}

function say(text, error = false) {
    if (!ui) return;
    ui.message.textContent = text;
    ui.message.classList.toggle("qt-error", error);
    ui.message.hidden = !text;
}

function build() {
    const { el, pane } = ctx;
    pane.replaceChildren();
    ui = {};

    // Left: the client, the two PDFs, the pages, and what to do with it.
    const side = el("div", "qt-side");
    const top = el("div", "qt-top");
    top.append(el("h1", "qt-title", "Quotation Template"), iconButton("restart_alt", "Start a new quotation", startOver, "qt-new"));

    ui.clientBox = el("div", "qt-client");
    ui.client = el("input", "qt-input");
    Object.assign(ui.client, { type: "text", placeholder: "Client, from Ocular Visits", autocomplete: "off", spellcheck: false });
    ui.client.setAttribute("aria-label", "Client, from Ocular Visits");
    if (draft && draft.client) ui.client.value = draft.client.name;
    ui.clientList = el("div", "qt-client-list");
    ui.clientList.hidden = true;
    ui.clientBox.append(ui.client, ui.clientList);
    ui.client.addEventListener("input", () => { draft.client = null; drawClients(); drawActions(); });
    ui.client.addEventListener("focus", drawClients);
    ui.client.addEventListener("blur", () => setTimeout(() => { ui.clientList.hidden = true; }, 150));
    ui.client.addEventListener("keydown", (e) => {
        if (e.key === "Escape") ui.clientList.hidden = true;
        if (e.key === "Enter" && !ui.clientList.hidden) { e.preventDefault(); ui.clientList.querySelector("button")?.click(); }
        if (e.key === "ArrowDown") { e.preventDefault(); ui.clientList.querySelector("button")?.focus(); }
    });

    ui.slots = el("div", "qt-slots");
    ui.slotInput = filePicker("application/pdf,.pdf", false, (files) => addPdfs(files, ui.slotFor));
    ui.pageInput = filePicker("application/pdf,.pdf", true, (files) => addPdfs(files));
    ui.pictureInput = filePicker("image/*", false, (files) => addPicture(files[0]));

    ui.thumbs = el("ol", "qt-thumbs");
    ui.thumbs.setAttribute("aria-label", "Pages");
    setupReorder();

    ui.foot = el("div", "qt-foot");
    ui.message = el("p", "qt-message");
    ui.message.setAttribute("role", "status");
    ui.message.hidden = true;
    ui.save = el("button", "admin-action");
    ui.save.type = "button";
    ui.save.append(icon("person_add"), el("span", "", "Save to client"));
    ui.save.addEventListener("click", saveToClient);
    ui.download = el("button", "admin-action admin-action-primary");
    ui.download.type = "button";
    ui.download.append(icon("download"), el("span", "", "Download PDF"));
    ui.download.addEventListener("click", download);
    const actions = el("div", "qt-actions");
    actions.append(ui.download, ui.save);
    // The file's name: made from the letter, with only the last name to type over.
    ui.file = el("div", "qt-file");
    ui.fileName = el("input", "qt-file-name");
    Object.assign(ui.fileName, { type: "text", autocomplete: "off", spellcheck: false, placeholder: "Last name", title: "Change the last name" });
    ui.fileName.setAttribute("aria-label", "Client's last name in the file's name");
    ui.fileBefore = el("span");
    ui.fileAfter = el("span");
    ui.file.append(ui.fileBefore, ui.fileName, ui.fileAfter);
    let before = "";
    ui.fileName.addEventListener("focus", () => { before = snapshot(); });
    ui.fileName.addEventListener("input", () => {
        const typed = ui.fileName.value;
        draft.details.last = typed.trim() === lastName() ? "" : typed.trim();
        draft.changed = true;
        sizeFileName();
    });
    ui.fileName.addEventListener("keydown", (e) => { if (e.key === "Enter") ui.fileName.blur(); });
    ui.fileName.addEventListener("change", () => {
        if (before && before !== snapshot()) { draft.undo.push(before); draft.redo = []; }
        drawBar();
    });
    ui.fileName.addEventListener("blur", drawFileName);
    ui.foot.append(ui.message, ui.file, actions);
    side.append(top, ui.clientBox, ui.slots, ui.thumbs, ui.foot);

    // Right: the tools over the page being looked at.
    const main = el("div", "qt-main");
    const bar = el("div", "qt-bar");
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Page tools");
    ui.where = el("span", "qt-where");
    ui.prev = iconButton("keyboard_arrow_up", "Previous page", () => goTo(draft.at - 1));
    ui.next = iconButton("keyboard_arrow_down", "Next page", () => goTo(draft.at + 1));
    ui.edit = iconButton("edit_note", "Change text on this page", () => setTool("edit"));
    ui.text = iconButton("title", "Add text", () => setTool("text"));
    ui.cover = iconButton("ink_eraser", "Cover something up", () => setTool("cover"));
    ui.picture = iconButton("add_photo_alternate", "Add a picture or signature", () => ui.pictureInput.click());
    ui.turn = iconButton("rotate_right", "Turn this page", turnPage);
    ui.up = iconButton("move_up", "Move this page earlier", () => movePage(draft.at, draft.at - 1));
    ui.down = iconButton("move_down", "Move this page later", () => movePage(draft.at, draft.at + 1));
    ui.insert = iconButton("note_add", "Add another PDF after this page", () => ui.pageInput.click());
    ui.remove = iconButton("delete", "Delete this page", () => deletePage(draft.at));
    ui.undo = iconButton("undo", "Undo", () => step("undo", "redo"));
    ui.redo = iconButton("redo", "Redo", () => step("redo", "undo"));
    const group = (...items) => { const box = el("span", "qt-group"); box.append(...items); return box; };
    bar.append(
        group(ui.prev, ui.where, ui.next),
        group(ui.edit, ui.text, ui.cover, ui.picture),
        group(ui.up, ui.down, ui.turn, ui.insert, ui.remove),
        group(ui.undo, ui.redo),
    );
    ui.stage = el("div", "qt-stage");
    ui.sheet = el("div", "qt-sheet");
    ui.form = el("div", "qt-form");
    ui.keep = el("div", "qt-keep");
    ui.stage.append(ui.sheet, ui.form);
    // Computers: a small box on the right to zoom with, besides pinching.
    ui.zoom = el("div", "qt-zoom");
    ui.zoomIn = iconButton("add", "Zoom in", () => setZoom(zoom * 1.25));
    ui.zoomOut = iconButton("remove", "Zoom out", () => setZoom(zoom / 1.25));
    ui.zoomReset = el("button", "qt-zoom-reset");
    ui.zoomReset.type = "button";
    ui.zoomReset.title = "Back to 100%";
    ui.zoomReset.addEventListener("click", () => setZoom(1));
    ui.zoom.append(ui.zoomIn, ui.zoomReset, ui.zoomOut);
    setupPinch();
    main.append(bar, ui.keep, ui.stage, ui.zoom);
    pane.append(side, main);

    // Clicking beside the page lets go of the chosen text or cover-up.
    ui.stage.addEventListener("pointerdown", (e) => {
        if (e.target === ui.stage) { finishEditing(); picked = ""; drawMarksLayer(); }
    });
    new ResizeObserver(() => { if (shown && lib) fitSoon(); }).observe(ui.stage);
}

// Zooms the page, keeping the spot at `x`, `y` (or the middle) where it is.
// The page stretches at once and is drawn sharp when the zooming stops.
const ZOOM = { least: 0.5, most: 4 };
let zoomTimer = 0;
function setZoom(to, x, y) {
    if (!ui || !draft || !ui.size) return;
    let next = Math.max(ZOOM.least, Math.min(ZOOM.most, to));
    if (Math.abs(next - 1) < 0.02) next = 1;
    if (next === zoom) return;
    if (editing) finishEditing();
    const view = ui.stage.getBoundingClientRect();
    const [cx, cy] = [x ?? view.left + view.width / 2, y ?? view.top + view.height / 2];
    const before = ui.sheet.getBoundingClientRect();
    const [px, py] = [(cx - before.left) / ui.scale, (cy - before.top) / ui.scale];
    zoom = next;
    fitSheet();
    const after = ui.sheet.getBoundingClientRect();
    ui.stage.scrollLeft += after.left + px * ui.scale - cx;
    ui.stage.scrollTop += after.top + py * ui.scale - cy;
    const lines = ui.sheet.querySelector(".qt-lines");
    if (lines) lines.replaceChildren();
    if (page() && page().kind === "cover" && !page().turn) drawLetterLayer(true);
    drawMarksLayer();
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => { if (shown && draft) drawPage(); }, 180);
}

// Sizes the page for the window and the zoom.
function fitSheet() {
    const { w, h } = ui.size;
    const style = getComputedStyle(ui.stage);
    const room = ui.stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    // As wide as there's room for, up to a comfortable reading size. On computers
    // 100% is 0.6375 of that (85% of the earlier 0.75), at the owner's request.
    ui.scale = Math.max(0.3, Math.min(room / w, 880 / Math.min(w, h * 1.1))) * (phone.matches ? 1 : 0.6375 * zoom);
    ui.sheet.style.width = `${w * ui.scale}px`;
    ui.sheet.style.height = `${h * ui.scale}px`;
    ui.zoomReset.textContent = `${Math.round(zoom * 100)}%`;
    ui.zoomReset.setAttribute("aria-label", `Zoom ${Math.round(zoom * 100)}%. Back to 100%`);
    ui.zoomIn.disabled = zoom >= ZOOM.most;
    ui.zoomOut.disabled = zoom <= ZOOM.least;
}

// Pinching on a trackpad (or Ctrl and the mouse wheel). Chrome, Edge and
// Firefox send it as a wheel event with Ctrl, Safari as gesture events.
function setupPinch() {
    ui.stage.addEventListener("wheel", (e) => {
        if (!e.ctrlKey || phone.matches) return;
        e.preventDefault();
        const by = Math.max(-40, Math.min(40, e.deltaY * (e.deltaMode ? 16 : 1)));
        setZoom(zoom * Math.exp(-by * 0.01), e.clientX, e.clientY);
    }, { passive: false });
    let from = 1;
    ui.stage.addEventListener("gesturestart", (e) => { if (!phone.matches) { e.preventDefault(); from = zoom; } });
    ui.stage.addEventListener("gesturechange", (e) => {
        if (phone.matches) return;
        e.preventDefault();
        setZoom(from * e.scale, e.clientX, e.clientY);
    });
}

let fitTimer = 0;
let fitWidth = 0;
function fitSoon() {
    if (Math.abs(ui.stage.clientWidth - fitWidth) < 2) return;
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => { if (shown) drawPage(); }, 120);
}

function drawAll({ thumbs = true } = {}) {
    if (!ui || !draft || !lib) return;
    drawSlots();
    if (thumbs) drawThumbs(); else markThumb();
    drawPage();
    drawBar();
    drawActions();
}

function drawBar() {
    const p = page();
    const many = draft.pages.length;
    ui.where.textContent = many ? `${draft.at + 1} of ${many}` : "No pages";
    const real = Boolean(p) && p.kind !== "slot";
    ui.prev.disabled = draft.at <= 0;
    ui.next.disabled = draft.at >= many - 1;
    ui.up.disabled = !p || draft.at <= 0;
    ui.down.disabled = !p || draft.at >= many - 1;
    ui.remove.disabled = !p;
    for (const button of [ui.text, ui.cover, ui.picture, ui.turn]) button.disabled = !real;
    ui.edit.disabled = !real || p.kind === "cover";
    ui.undo.disabled = !draft.undo.length;
    ui.redo.disabled = !draft.redo.length;
    for (const [name, button] of [["text", ui.text], ["cover", ui.cover], ["edit", ui.edit]]) {
        button.classList.toggle("on", tool === name);
        button.setAttribute("aria-pressed", String(tool === name));
    }
    drawKeep();
}

// The box is as wide as what's in it, so the name reads as one line of text.
function sizeFileName() {
    const box = ui.fileName;
    box.style.width = "0";
    box.style.width = `${Math.max(box.scrollWidth, box.value ? 0 : 60) + 4}px`;
}

function drawFileName() {
    if (!ui || !draft) return;
    const { before, name, after } = fileParts();
    ui.fileBefore.textContent = before ? `${before} ` : "";
    ui.fileAfter.textContent = ` Residences${after ? `, ${after}` : ""}.pdf`;
    if (document.activeElement !== ui.fileName) ui.fileName.value = name;
    sizeFileName();
}

function drawActions() {
    drawFileName();
    ui.download.disabled = busy;
    ui.save.hidden = !ctx.canSave();
    ui.save.disabled = busy;
    ui.clientBox.hidden = !ctx.clients().length;
}

function drawSlots() {
    ui.slots.replaceChildren(...Object.entries(SLOTS).map(([slot, { name, short }]) => {
        const source = slotSource(slot);
        const row = ctx.el("div", "qt-slot");
        const main = ctx.el("button", "qt-slot-main");
        main.type = "button";
        const pick = () => { ui.slotFor = slot; ui.slotInput.click(); };
        const text = ctx.el("span", "qt-slot-text");
        text.append(ctx.el("span", "qt-slot-name", name), ctx.el("span", "qt-slot-note", source ? `${source.name} · ${plural(slotPages(slot).length, "page")}` : "Add PDF"));
        main.append(icon(source ? "check_circle" : "upload_file"), text);
        main.classList.toggle("qt-added", Boolean(source));
        main.title = source ? `Go to the ${short} pages` : `Add the ${name} PDF`;
        main.addEventListener("click", () => (source ? goTo(draft.pages.findIndex((p) => p.slot === slot)) : pick()));
        row.append(main);
        if (source) row.append(iconButton("sync", `Replace the ${short} PDF`, pick));
        return row;
    }));
}

// A client with several installs is listed once for each: "Maria Santos ·
// Install 2". The letter itself only gets the name.
const clientName = (v) => [v.name, v.install].filter(Boolean).join(" · ");

function drawClients() {
    const text = ui.client.value.trim().toLowerCase();
    const all = ctx.clients();
    const found = all.filter((v) => !text || `${clientName(v)} ${v.address || ""}`.toLowerCase().includes(text)).slice(0, 8);
    ui.clientList.replaceChildren(...found.map((v) => {
        const row = ctx.el("button", "qt-client-item");
        row.type = "button";
        row.append(ctx.el("span", "", clientName(v) || "No name"), ctx.el("span", "qt-client-note", v.address || ""));
        row.addEventListener("pointerdown", (e) => e.preventDefault());
        row.addEventListener("click", () => pickClient(v));
        return row;
    }));
    ui.clientList.hidden = !found.length;
}

const clientParts = (v) => ({ attention: tidyName(v.name || ""), residence: residence(v.name || ""), address: v.address || "" });

function pickClient(v) {
    remember();
    draft.client = { id: v.id, name: clientName(v) || "this client" };
    ui.client.value = clientName(v);
    ui.clientList.hidden = true;
    const added = fill(clientParts(v));
    drawAll();
    say(added.length ? `Filled in the ${list(added)}.` : "");
}

async function saveSettings(values, done) {
    try {
        await ctx.saveSettings(values);
        saved = values;
        say(done);
    } catch (err) {
        console.error("Admin: saving the quotation settings failed", err);
        say(err.code === "permission-denied" ? "Permission denied. Publish the latest /firestore.rules first." : "Couldn't save. Check your connection and try again.", true);
    }
    drawAll();
}

// Owners: keep the usual terms for every new quotation.
function drawKeep() {
    ui.keep.replaceChildren();
    const p = page();
    if (!ctx.owner() || !saved || !p || p.kind !== "cover") return;
    const differ = SAVED.filter((key) => (draft.details[key] || "").trim() !== (saved[key] ?? DEFAULTS[key] ?? "").trim());
    if (!differ.length) return;
    const button = ctx.el("button", "qt-link", "Use for every new quotation");
    button.type = "button";
    button.addEventListener("click", () => {
        button.disabled = true;
        saveSettings(Object.fromEntries(SAVED.map((key) => [key, textOf(draft.details, key).trim()])), "Saved. Every new quotation starts with these.");
    });
    ui.keep.append(ctx.el("span", "", `Changed the ${list(differ.map((key) => FIELDS[key].label.toLowerCase()))}.`), button);
}

// ------------------------------------------------------ page thumbnails

function drawThumbs() {
    ui.thumbs.replaceChildren(...draft.pages.map((p, n) => {
        const item = ctx.el("li", "qt-thumb");
        item.dataset.id = p.id;
        item.draggable = true;
        const button = ctx.el("button", "qt-thumb-open");
        button.type = "button";
        const frame = ctx.el("span", "qt-thumb-page");
        if (p.kind === "slot") {
            frame.classList.add("qt-thumb-empty");
            frame.append(icon("upload_file"));
        } else {
            const canvas = ctx.el("canvas");
            frame.append(canvas);
            paintThumb(canvas, p);
        }
        const names = ctx.el("span", "qt-thumb-names");
        names.append(ctx.el("span", "qt-thumb-name", p.label));
        const box = ctx.el("span", "qt-thumb-box");
        box.append(frame, ctx.el("span", "qt-thumb-number", String(n + 1)));
        button.append(box, names);
        button.addEventListener("click", () => goTo(draft.pages.findIndex((one) => one.id === p.id)));
        const remove = iconButton("delete", `Delete page ${n + 1}, ${p.label}`, () => deletePage(draft.pages.findIndex((one) => one.id === p.id)), "qt-thumb-delete");
        item.append(button, remove);
        return item;
    }));
    markThumb();
}

function markThumb() {
    [...ui.thumbs.children].forEach((item, n) => {
        const on = n === draft.at;
        if (on && !item.classList.contains("on") && item.scrollIntoView) {
            requestAnimationFrame(() => {
                const list = ui.thumbs;
                const [a, b] = [item.getBoundingClientRect(), list.getBoundingClientRect()];
                if (a.top < b.top || a.bottom > b.bottom) list.scrollTop += a.top - b.top - 40;
                if (a.left < b.left || a.right > b.right) list.scrollLeft += a.left - b.left - 40;
            });
        }
        item.classList.toggle("on", on);
        item.querySelector("button").setAttribute("aria-current", String(on));
    });
}

// Pages wait their turn, so a long proposal doesn't draw all at once.
let thumbLine = Promise.resolve();
function paintThumb(canvas, p) {
    // The same page unchanged: its last picture is reused.
    const key = JSON.stringify([p.kind, p.source, p.index, p.turn, p.marks, p.kind === "cover" ? draft.details : 0]);
    const last = thumbs.get(p.id);
    // (Setting a canvas's size empties it, so never copy one onto itself.)
    if (last && last.canvas !== canvas) {
        canvas.width = last.canvas.width;
        canvas.height = last.canvas.height;
        canvas.getContext("2d").drawImage(last.canvas, 0, 0);
        if (last.key === key) last.canvas = canvas;
    }
    if (last && last.key === key) return;
    const mine = draft;
    thumbLine = thumbLine.then(async () => {
        if (draft !== mine || !canvas.isConnected) return;
        try {
            await paint(canvas, p, 0.32 * Math.min(2, devicePixelRatio || 1));
            thumbs.set(p.id, { key, canvas });
        } catch (err) {
            console.warn("Admin: a page preview failed", err);
        }
    });
}
const thumbs = new Map();

function setupReorder() {
    let dragging = "";
    const over = (e) => [...ui.thumbs.children].filter((item) => item.dataset.id !== dragging).find((item) => {
        const box = item.getBoundingClientRect();
        return phone.matches ? e.clientX < box.left + box.width / 2 : e.clientY < box.top + box.height / 2;
    });
    const clear = () => ui.thumbs.querySelectorAll(".qt-before, .qt-after").forEach((item) => item.classList.remove("qt-before", "qt-after"));
    ui.thumbs.addEventListener("dragstart", (e) => {
        const item = e.target.closest(".qt-thumb");
        if (!item) return;
        dragging = item.dataset.id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", dragging);
        item.classList.add("qt-dragged");
    });
    ui.thumbs.addEventListener("dragover", (e) => {
        if (!dragging) return;
        e.preventDefault();
        clear();
        const before = over(e);
        if (before) before.classList.add("qt-before");
        else [...ui.thumbs.children].filter((item) => item.dataset.id !== dragging).at(-1)?.classList.add("qt-after");
    });
    ui.thumbs.addEventListener("drop", (e) => {
        if (!dragging) return;
        e.preventDefault();
        const before = over(e);
        const from = draft.pages.findIndex((p) => p.id === dragging);
        let to = before ? draft.pages.findIndex((p) => p.id === before.dataset.id) : draft.pages.length;
        if (to > from) to--;
        dragging = "";
        clear();
        movePage(from, to);
    });
    ui.thumbs.addEventListener("dragend", () => {
        dragging = "";
        clear();
        ui.thumbs.querySelector(".qt-dragged")?.classList.remove("qt-dragged");
    });
}

function movePage(from, to) {
    if (from < 0 || to < 0 || to >= draft.pages.length || from === to) return;
    finishEditing();
    change(() => {
        draft.pages.splice(to, 0, ...draft.pages.splice(from, 1));
        draft.at = to;
    });
}

function deletePage(at) {
    if (!draft.pages[at]) return;
    finishEditing();
    const { label } = draft.pages[at];
    change(() => {
        draft.pages.splice(at, 1);
        if (at < draft.at || draft.at >= draft.pages.length) draft.at = Math.max(0, draft.at - 1);
        picked = "";
    });
    say(`Deleted page ${at + 1}, ${label}. Undo brings it back.`);
}

// Turns the page a quarter to the right. Cover-ups and pictures' boxes turn
// with it; added text stays upright, near where it was.
async function turnPage() {
    finishEditing();
    const p = page();
    const { h } = await look(p);
    if (p !== page()) return;
    change(() => {
        p.turn = (p.turn + 90) % 360;
        for (const m of p.marks) {
            const box = boxOf(m);
            const middle = { x: h - (box.y + box.h / 2), y: box.x + box.w / 2 };
            if (m.type === "cover") [m.w, m.h] = [box.h, box.w];
            const now = boxOf(m);
            m.x = middle.x - now.w / 2;
            m.y = middle.y - now.h / 2;
        }
    });
}

// ----------------------------------------------------- the page itself

const boxOf = (m) => (m.type === "text"
    ? { x: m.x, y: m.y, w: Math.max(8, ...m.text.split("\n").map((line) => widthOf(line, m.size, m.bold))), h: m.size * 1.2 * m.text.split("\n").length }
    : { x: m.x, y: m.y, w: m.w, h: m.h });

async function drawPage() {
    const run = ++drawRun;
    const p = page();
    fitWidth = ui.stage.clientWidth;
    if (!p) {
        ui.size = null;
        ui.sheet.className = "qt-sheet qt-none";
        ui.sheet.removeAttribute("style");
        ui.sheet.replaceChildren(ctx.el("p", "", "No pages left. Undo, or start a new quotation."));
        ui.form.replaceChildren();
        return;
    }
    const { w, h } = await look(p);
    if (run !== drawRun) return;
    ui.size = { w, h };
    ui.sheet.className = "qt-sheet";
    fitSheet();
    const { scale } = ui;
    if (p.kind === "slot") {
        drawSlotPage(p);
        ui.form.replaceChildren();
        return;
    }
    const same = ui.sheet.dataset.page === p.id && ui.sheet.querySelector(".qt-canvas");
    const canvas = same || ctx.el("canvas", "qt-canvas");
    if (!same) {
        ui.sheet.dataset.page = p.id;
        ui.sheet.replaceChildren(canvas, ctx.el("div", "qt-letter"), ctx.el("div", "qt-lines"), ctx.el("div", "qt-marks"));
        setupSheet();
    }
    const upright = p.kind === "cover" && !p.turn;
    drawLetterLayer(upright);
    drawMarksLayer();
    drawForm(p);
    try {
        // At most about 20 million pixels, however far it's zoomed in.
        await paint(canvas, p, Math.min(scale * Math.min(2.5, devicePixelRatio || 1), Math.sqrt(2e7 / (w * h))), { marks: false, text: !upright });
    } catch (err) {
        if (run === drawRun) { console.error("Admin: drawing a page failed", err); say("This page couldn't be drawn.", true); }
    }
    if (run === drawRun && tool === "edit") drawTextLines(p);
}

function drawSlotPage(p) {
    const { name } = SLOTS[p.slot];
    delete ui.sheet.dataset.page;
    ui.sheet.classList.add("qt-empty");
    const button = ctx.el("button", "admin-action admin-action-primary");
    button.type = "button";
    button.append(icon("upload_file"), ctx.el("span", "", "Add PDF"));
    button.addEventListener("click", () => { ui.slotFor = p.slot; ui.slotInput.click(); });
    ui.sheet.replaceChildren(ctx.el("h2", "", name), ctx.el("p", "", p.slot === "quickbooks"
        ? "Save the estimate as a PDF in QuickBooks, then drop it here. The number, name and address are filled in on the letter if they're blank."
        : "Download the proposal as a PDF from OpenSolar, then drop it here. Delete any page you don't need."), button);
}

// The cover letter, typed straight onto the page (computers and tablets;
// phones get drawForm() under it). Each part shows its lines exactly as the PDF
// has them, and turns into a text box while it's being changed.
function drawLetterLayer(on) {
    const layer = ui.sheet.querySelector(".qt-letter");
    if (!layer) return;
    layer.hidden = !on;
    if (!on) return;
    if (layer.contains(document.activeElement) && document.activeElement.matches("textarea")) { placeLetter(layer); return; }
    layer.replaceChildren();
    for (const item of letter(draft.details, true).items) {
        const fixed = !item.key || FIELDS[item.key].fixed;
        const part = ctx.el("div", fixed ? "qt-part qt-fixed" : "qt-part");
        if (fixed) {
            if (item.key) part.dataset.fixed = item.key;
            part.append(ctx.el("span", "qt-part-text"));
        } else if (item.key === "setup") {
            // The list lies unseen over its words.
            part.dataset.key = item.key;
            part.classList.add("qt-part-setup");
            const list = setupList("qt-part-list");
            list.addEventListener("change", () => {
                change(() => { draft.details.setup = list.value; });
            });
            part.append(ctx.el("span", "qt-part-text"), list);
        } else {
            part.dataset.key = item.key;
            const button = ctx.el("button", "qt-part-text");
            button.type = "button";
            button.setAttribute("aria-label", `${FIELDS[item.key].label}: ${draft.details[item.key] || "blank"}`);
            button.addEventListener("click", () => editPart(part, item.key));
            part.append(button);
        }
        layer.append(part);
    }
    placeLetter(layer);
}

function placeLetter(layer) {
    const s = ui.scale;
    const { items } = letter(draft.details, true);
    [...layer.children].forEach((part, n) => {
        const item = items[n];
        Object.assign(part.style, {
            left: `${item.x * s}px`,
            // The font's letters sit 0.905 of the size under the top of its box.
            top: `${(A4.h - item.y - (item.lead - item.size * 1.117) / 2 - item.size * 0.905) * s}px`,
            width: item.width ? `${item.width * s}px` : "",
            fontSize: `${item.size * s}px`,
            lineHeight: `${item.lead * s}px`,
            fontWeight: item.bold ? 600 : 400,
        });
        const text = part.querySelector(".qt-part-text");
        if (text) {
            const blank = item.key && !textOf(draft.details, item.key).trim();
            part.classList.toggle("qt-blank", Boolean(blank));
            text.replaceChildren(...(blank ? [FIELDS[item.key].hint] : item.lines).map((line, i) => {
                const span = ctx.el("span", "", line || " ");
                if (!i && item.indent) span.style.paddingLeft = `${item.indent * s}px`;
                return span;
            }));
        }
        const box = part.querySelector("textarea");
        if (box) {
            box.style.height = `${Math.max(1, item.lines.length) * item.lead * s}px`;
            box.style.textIndent = item.indent ? `${item.indent * s}px` : "";
        }
    });
}

function editPart(part, key) {
    if (key === "setup") { finishEditing(); part.querySelector("select").focus(); return; }
    if (part.querySelector("textarea")) return;
    finishEditing();
    tool = "";
    picked = "";
    const before = snapshot();
    const box = ctx.el("textarea", "qt-part-box");
    box.value = draft.details[key];
    box.placeholder = FIELDS[key].hint;
    box.rows = 1;
    box.setAttribute("aria-label", FIELDS[key].label);
    const undoText = draft.details[key];
    part.append(box);
    part.classList.add("qt-editing");
    placeLetter(part.parentElement);
    box.focus();
    box.select();
    box.addEventListener("input", () => {
        if (!FIELDS[key].lines && box.value.includes("\n")) box.value = box.value.replace(/\s*\n\s*/g, " ");
        draft.details[key] = box.value;
        placeLetter(part.parentElement);
    });
    box.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { draft.details[key] = box.value = undoText; box.blur(); }
        if (e.key === "Enter" && !FIELDS[key].lines) { e.preventDefault(); box.blur(); }
        if (e.key === "Tab") {
            // On to the next part, in the order they're read.
            e.preventDefault();
            const keys = [...part.parentElement.querySelectorAll("[data-key]")].map((one) => one.dataset.key);
            const next = keys[keys.indexOf(key) + (e.shiftKey ? -1 : 1)];
            box.blur();
            const there = next && ui.sheet.querySelector(`.qt-part[data-key="${next}"]`);
            if (there) editPart(there, next);
        }
        e.stopPropagation();
    });
    box.addEventListener("blur", () => {
        draft.details[key] = tidyPart(key, box.value);
        box.remove();
        part.classList.remove("qt-editing");
        if (draft.details[key] !== undoText) {
            draft.undo.push(before);
            draft.redo = [];
            draft.changed = true;
        }
        drawLetterLayer(true);
        drawBar();
        drawActions();
        redrawThumb();
    });
}

function redrawThumb() {
    const canvas = ui.thumbs.children[draft.at]?.querySelector("canvas");
    if (canvas) paintThumb(canvas, page());
}

// Phones: the letter's parts as a form under the page, which is too small to
// type on there.
function drawForm(p) {
    if (p.kind !== "cover") { ui.form.replaceChildren(); return; }
    if (ui.form.contains(document.activeElement)) return;
    ui.form.replaceChildren(...Object.entries(FIELDS).filter(([, field]) => !field.fixed).map(([key, { label, hint, lines }]) => {
        const row = ctx.el("label", "qt-form-row");
        if (key === "setup") {
            const list = setupList("qt-input");
            list.addEventListener("change", () => change(() => { draft.details.setup = list.value; }));
            row.append(ctx.el("span", "", label), list);
            return row;
        }
        const box = ctx.el(lines ? "textarea" : "input", "qt-input");
        box.value = draft.details[key];
        box.placeholder = key === "kwp" ? "2.6" : hint || "";
        if (lines) box.rows = key === "body" ? 5 : 2;
        let before = "";
        box.addEventListener("focus", () => { before = snapshot(); });
        box.addEventListener("input", () => {
            draft.details[key] = tidyPart(key, box.value);
            draft.changed = true;
            if (!p.turn) drawLetterLayer(true);
        });
        box.addEventListener("change", () => {
            draft.details[key] = box.value = tidyPart(key, box.value);
            if (before) { draft.undo.push(before); draft.redo = []; }
            drawBar();
            drawActions();
            redrawThumb();
        });
        row.append(ctx.el("span", "", label), box);
        return row;
    }));
}

// --------------------------------------------- text, cover-ups, pictures

function setTool(name) {
    finishEditing();
    tool = tool === name ? "" : name;
    picked = "";
    drawBar();
    drawMarksLayer();
    const lines = ui.sheet.querySelector(".qt-lines");
    if (lines) lines.replaceChildren();
    if (tool === "edit") drawTextLines(page());
}

// A page's own text, line by line, to click on.
async function drawTextLines(p) {
    const layer = ui.sheet.querySelector(".qt-lines");
    if (!layer || p.kind === "cover") return;
    const { proxy, view: viewport, fit } = await look(p);
    const { items } = await proxy.getTextContent();
    if (p !== page() || tool !== "edit") return;
    const view = viewport(1);
    const parts = [];
    for (const item of items) {
        if (!item.str || !item.str.trim()) continue;
        const [a, b, , , x, y] = lib.pdfjs.Util.transform(view.transform, item.transform);
        const size = Math.hypot(a, b);
        // Only text that reads left to right as shown.
        if (a <= 0 || Math.abs(b) > a * 0.05 || size < 3) continue;
        let bold = false;
        try { bold = /bold|black|semi/i.test(proxy.commonObjs.get(item.fontName).name || ""); } catch { /* regular */ }
        parts.push({ x, y, w: item.width * fit, size, bold, text: item.str });
    }
    parts.sort((one, two) => one.y - two.y || one.x - two.x);
    const lines = [];
    for (const part of parts) {
        const last = lines.find((line) => Math.abs(line.y - part.y) < 1 && Math.abs(line.size - part.size) < 1 && part.x >= line.x && part.x - (line.x + line.w) < line.size * 0.6);
        if (last) {
            const gap = part.x - (last.x + last.w);
            last.text += `${gap > last.size * 0.12 && !/\s$/.test(last.text) ? " " : ""}${part.text}`;
            last.w = part.x + part.w - last.x;
        } else {
            lines.push({ ...part });
        }
    }
    if (!lines.length) say("This page's text can't be changed. Cover it up and add text instead.", true);
    layer.replaceChildren(...lines.map((line) => {
        const button = ctx.el("button", "qt-line");
        button.type = "button";
        const box = { x: line.x - 1, y: line.y - line.size * 0.95, w: line.w + 2, h: line.size * 1.25 };
        Object.assign(button.style, { left: `${box.x * ui.scale}px`, top: `${box.y * ui.scale}px`, width: `${box.w * ui.scale}px`, height: `${box.h * ui.scale}px` });
        const readable = !/[\u0000-\u001f\u007f-\u009f\ue000-\uf8ff\ufffd]/.test(line.text);
        button.setAttribute("aria-label", `Change ${readable ? line.text : "this text"}`);
        button.addEventListener("click", () => {
            const { back, ink } = colours(box);
            const text = { id: uid(), type: "text", x: line.x, y: line.y - line.size * 0.95, size: Math.round(line.size * 10) / 10, bold: line.bold, color: ink, text: readable ? line.text : "" };
            remember();
            page().marks.push({ id: uid(), type: "cover", ...box, color: back }, text);
            tool = "";
            layer.replaceChildren();
            startText(text.id, true);
            drawBar();
        });
        return button;
    }));
    drawBar();
}

// The colour behind a spot on the page, and of the writing on it.
function colours(box) {
    const canvas = ui.sheet.querySelector(".qt-canvas");
    const plain = { back: "#ffffff", ink: "#000000" };
    try {
        const k = canvas.width / parseFloat(ui.sheet.style.width) * ui.scale;
        const [x, y, w, h] = [box.x, box.y, box.w, box.h].map((n) => Math.round(n * k));
        const { data } = canvas.getContext("2d").getImageData(Math.max(0, x), Math.max(0, y), Math.max(1, w), Math.max(1, h));
        const count = new Map();
        for (let i = 0; i < data.length; i += 4) {
            const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
            count.set(key, (count.get(key) || 0) + 1);
        }
        const [[back]] = [...count].sort((a, b) => b[1] - a[1]);
        const far = (key) => Math.abs((key >> 16) - (back >> 16)) + Math.abs(((key >> 8) & 255) - ((back >> 8) & 255)) + Math.abs((key & 255) - (back & 255));
        const ink = [...count.keys()].reduce((best, key) => (far(key) > far(best) ? key : best), back);
        const code = (key) => `#${key.toString(16).padStart(6, "0")}`;
        return { back: code(back), ink: far(ink) > 120 ? code(ink) : plain.ink };
    } catch {
        return plain;
    }
}

let editing = null;  // the text box being typed in
function finishEditing() {
    if (editing) editing.blur();
    const active = document.activeElement;
    if (ui && active && ui.sheet.contains(active) && active.matches("textarea")) active.blur();
}

const markOf = (id) => page().marks.find((m) => m.id === id);

function drawMarksLayer() {
    const layer = ui.sheet.querySelector(".qt-marks");
    const p = page();
    if (!layer || !p) return;
    layer.className = `qt-marks${tool === "text" ? " qt-placing" : tool === "cover" ? " qt-covering" : tool === "edit" ? " qt-under" : ""}`;
    const s = ui.scale;
    layer.replaceChildren(...p.marks.map((m) => {
        const box = boxOf(m);
        const node = ctx.el("div", `qt-mark qt-mark-${m.type}${m.id === picked ? " on" : ""}`);
        node.dataset.id = m.id;
        node.tabIndex = 0;
        node.setAttribute("role", "button");
        node.setAttribute("aria-label", m.type === "text" ? `Text: ${m.text}` : m.type === "cover" ? "Cover-up" : "Picture");
        Object.assign(node.style, { left: `${box.x * s}px`, top: `${box.y * s}px`, width: `${box.w * s}px`, height: `${box.h * s}px` });
        if (m.type === "text") {
            Object.assign(node.style, { fontSize: `${m.size * s}px`, lineHeight: `${m.size * 1.2 * s}px`, fontWeight: m.bold ? 600 : 400, color: m.color });
            node.append(...m.text.split("\n").map((line) => ctx.el("span", "", line || " ")));
        } else if (m.type === "cover") {
            node.style.backgroundColor = m.color;
        } else {
            const picture = ctx.el("img");
            picture.src = draft.pictures.get(m.picture)?.url || "";
            picture.alt = "";
            picture.draggable = false;
            node.append(picture);
        }
        if (m.id === picked && m.type !== "text") node.append(ctx.el("span", "qt-corner"));
        return node;
    }));
    const m = picked && markOf(picked);
    if (m) layer.append(markTools(m));
}

function markTools(m) {
    const box = boxOf(m);
    const bar = ctx.el("div", "qt-mark-tools");
    const redraw = (work) => { remember(); work(); drawMarksLayer(); redrawThumb(); drawBar(); };
    if (m.type === "text") {
        const size = ctx.el("span", "qt-size", String(Math.round(m.size)));
        bar.append(
            iconButton("edit", "Change the text", () => startText(m.id)),
            iconButton("text_decrease", "Smaller", () => redraw(() => { m.size = Math.max(5, Math.round(m.size) - 1); })),
            size,
            iconButton("text_increase", "Bigger", () => redraw(() => { m.size = Math.min(96, Math.round(m.size) + 1); })),
            iconButton("format_bold", "Bold", () => redraw(() => { m.bold = !m.bold; }), m.bold ? "on" : ""),
        );
    }
    bar.append(iconButton("delete", "Remove", removeMark));
    const above = box.y * ui.scale > 48;
    bar.style.top = `${above ? box.y * ui.scale - 44 : (box.y + box.h) * ui.scale + 8}px`;
    bar.style.left = `${Math.max(0, Math.min(box.x * ui.scale, parseFloat(ui.sheet.style.width) - (m.type === "text" ? 196 : 40)))}px`;
    return bar;
}

function removeMark() {
    if (!picked || !page()) return;
    remember();
    page().marks = page().marks.filter((m) => m.id !== picked);
    picked = "";
    drawMarksLayer();
    redrawThumb();
    drawBar();
}

// Types in a text mark. `fresh`: just placed, so its undo step is already kept.
function startText(id, fresh = false) {
    finishEditing();
    const m = markOf(id);
    if (!m) return;
    if (!fresh) remember();
    picked = id;
    drawMarksLayer();
    const node = ui.sheet.querySelector(`.qt-mark[data-id="${id}"]`);
    const box = ctx.el("textarea", "qt-mark-box");
    box.value = m.text;
    box.setAttribute("aria-label", "Text");
    node.replaceChildren(box);
    node.classList.add("qt-typing");
    const fit = () => {
        const now = boxOf(m);
        node.style.width = `${(now.w + m.size) * ui.scale}px`;
        node.style.height = `${now.h * ui.scale}px`;
    };
    fit();
    editing = box;
    box.focus();
    box.select();
    box.addEventListener("input", () => { m.text = box.value; fit(); });
    box.addEventListener("pointerdown", (e) => e.stopPropagation());
    box.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") box.blur(); });
    box.addEventListener("blur", () => {
        if (editing !== box) return;
        editing = null;
        m.text = box.value.replace(/\s+$/, "");
        if (!m.text) { page().marks = page().marks.filter((one) => one !== m); picked = ""; }
        drawMarksLayer();
        redrawThumb();
        drawBar();
    });
}

function setupSheet() {
    const layer = ui.sheet.querySelector(".qt-marks");
    const spot = (e) => {
        const box = ui.sheet.getBoundingClientRect();
        return { x: (e.clientX - box.left) / ui.scale, y: (e.clientY - box.top) / ui.scale };
    };
    ui.sheet.onpointerdown = (e) => {
        if (e.button || e.target.closest(".qt-mark-tools, textarea, .qt-line")) return;
        const start = spot(e);
        if (tool === "text") {
            e.preventDefault();
            finishEditing();
            const m = { id: uid(), type: "text", x: start.x, y: start.y - 7, size: 11, bold: false, color: "#000000", text: "" };
            remember();
            page().marks.push(m);
            tool = "";
            startText(m.id, true);
            drawBar();
            return;
        }
        if (tool === "cover") {
            e.preventDefault();
            const ghost = ctx.el("div", "qt-ghost");
            layer.append(ghost);
            const box = (now) => ({ x: Math.min(start.x, now.x), y: Math.min(start.y, now.y), w: Math.abs(now.x - start.x), h: Math.abs(now.y - start.y) });
            drag(e, (move) => {
                const b = box(spot(move));
                Object.assign(ghost.style, { left: `${b.x * ui.scale}px`, top: `${b.y * ui.scale}px`, width: `${b.w * ui.scale}px`, height: `${b.h * ui.scale}px` });
            }, (up) => {
                ghost.remove();
                const b = up && box(spot(up));
                if (!b || b.w < 3 || b.h < 3) return;
                const m = { id: uid(), type: "cover", ...b, color: colours(b).back };
                remember();
                page().marks.push(m);
                tool = "";
                picked = m.id;
                drawMarksLayer();
                redrawThumb();
                drawBar();
            });
            return;
        }
        const node = e.target.closest(".qt-mark");
        if (!node) {
            if (picked) { finishEditing(); picked = ""; drawMarksLayer(); }
            return;
        }
        const m = markOf(node.dataset.id);
        if (!m) return;
        e.preventDefault();
        finishEditing();
        const again = picked === m.id;
        const corner = Boolean(e.target.closest(".qt-corner"));
        const from = { ...m };
        const before = snapshot();
        let moved = false;
        picked = m.id;
        drawMarksLayer();
        drag(e, (move) => {
            const now = spot(move);
            const [dx, dy] = [now.x - start.x, now.y - start.y];
            if (!moved && Math.hypot(dx, dy) * ui.scale < 4) return;
            moved = true;
            if (corner) {
                m.w = Math.max(6, from.w + dx);
                m.h = m.type === "picture" ? m.w * from.h / from.w : Math.max(4, from.h + dy);
            } else {
                m.x = from.x + dx;
                m.y = from.y + dy;
            }
            drawMarksLayer();
        }, () => {
            if (moved) {
                draft.undo.push(before);
                draft.redo = [];
                draft.changed = true;
                redrawThumb();
                drawBar();
            } else if (again && m.type === "text") {
                startText(m.id);
            }
        });
    };
    layer.addEventListener("focusin", (e) => {
        const node = e.target.closest(".qt-mark");
        if (node && e.target === node && node.matches(":focus-visible") && picked !== node.dataset.id) {
            picked = node.dataset.id;
            drawMarksLayer();
            ui.sheet.querySelector(`.qt-mark[data-id="${picked}"]`)?.focus();
        }
    });
}

function drag(start, onMove, onEnd) {
    const stop = new AbortController();
    const mine = (e) => e.pointerId === start.pointerId;
    window.addEventListener("pointermove", (e) => { if (mine(e)) onMove(e); }, { signal: stop.signal });
    window.addEventListener("pointerup", (e) => { if (mine(e)) { stop.abort(); onEnd(e); } }, { signal: stop.signal });
    window.addEventListener("pointercancel", (e) => { if (mine(e)) { stop.abort(); onEnd(null); } }, { signal: stop.signal });
}

function keys(e) {
    if (!shown || !draft || !lib || document.querySelector("dialog[open]")) return;
    if (e.target.matches("input, textarea, select")) return;
    const command = e.metaKey || e.ctrlKey;
    const m = picked && page() && markOf(picked);
    if (command && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) step("redo", "undo"); else step("undo", "redo");
    } else if (command || e.altKey) {
        return;
    } else if (e.key === "Escape" && (tool || picked)) {
        if (tool) setTool(tool);
        picked = "";
        drawMarksLayer();
    } else if (m && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        removeMark();
    } else if (m && e.key === "Enter" && m.type === "text" && e.target.closest(".qt-mark")) {
        e.preventDefault();
        startText(m.id);
    } else if (m && e.key.startsWith("Arrow")) {
        e.preventDefault();
        if (!e.repeat) remember();
        const by = e.shiftKey ? 10 : 1;
        m.x += { ArrowLeft: -by, ArrowRight: by }[e.key] || 0;
        m.y += { ArrowUp: -by, ArrowDown: by }[e.key] || 0;
        drawMarksLayer();
        redrawThumb();
    } else if (!m && ["ArrowUp", "ArrowLeft", "PageUp", "ArrowDown", "ArrowRight", "PageDown"].includes(e.key)) {
        e.preventDefault();
        // Else the thumbnail or button clicked last gets the browser's focus outline.
        document.activeElement?.blur();
        goTo(draft.at + (["ArrowUp", "ArrowLeft", "PageUp"].includes(e.key) ? -1 : 1));
    }
}

function startOver() {
    if (busy) return;
    if (draft && draft.changed && !confirm("Start a new quotation? The one you're working on hasn't been downloaded or saved, and will be lost.")) return;
    drop();
    zoom = 1;
    draft = newDraft();
    draftOwner = ctx.email();
    ui.client.value = "";
    say("");
    drawAll();
}

// Lets go of a draft's files and pictures.
function drop() {
    if (!draft) return;
    for (const { doc } of draft.sources.values()) doc.loadingTask.destroy().catch(() => {});
    for (const { url } of draft.pictures.values()) URL.revokeObjectURL(url);
    thumbs.clear();
    editing = null;
    picked = "";
    tool = "";
    draft = null;
}

// --------------------------------------------------- Tandem's quotations

// Tandem fills in a quotation from the chat (make_quotation in
// functions/quotation.js) and his reply carries it as `spec`: { id, date,
// visitId, quickbooks, opensolar (attachment ids), setup, letter }. It's put
// together here, apart from the page's own quotation, and shown as a card.
const CARDS = 6;             // kept in memory; older ones are made again when shown
const cards = new Map();     // spec.id -> the card
let cardsBusy = 0;

const fail = (text) => Object.assign(new Error(text), { userMessage: text });

// The spec as a quotation, like the page's `draft`. What Tandem gave wins, then
// the PDFs, then the client. `getFile(id)`: an attachment's address.
async function compose(spec, getFile) {
    const email = ctx.email();
    const [, settings] = await Promise.all([load(), saved || ctx.loadSettings().catch(() => null),
        // Not for ever: without the lists it can still be downloaded.
        Promise.race([ctx.listsReady(), new Promise((done) => setTimeout(done, 20000))])]);
    if (ctx.email() !== email) throw fail("Sign in again to see this quotation.");
    saved = saved || settings;
    const d = newDraft();
    if (spec.date) d.details.date = spec.date;
    if (SETUPS[spec.setup]) d.details.setup = spec.setup;
    for (const [key, value] of Object.entries(spec.letter || {})) {
        if (FIELDS[key] && !FIELDS[key].fixed && typeof value === "string") d.details[key] = tidyPart(key, value);
    }
    d.details.number = longNumber(d.details.number);
    try {
        for (const [slot, { name, short }] of Object.entries(SLOTS)) {
            if (!spec[slot]) continue;
            let blob;
            try {
                blob = await (await fetch(await getFile(spec[slot]))).blob();
            } catch (err) {
                console.error("Admin: a quotation's attachment didn't load", err);
                throw fail(`The ${name} PDF couldn't be opened. If it was removed, attach it again and ask Tandem to make the quotation again.`);
            }
            const source = await readFile(new File([blob], `${short}.pdf`, { type: "application/pdf" })).catch((err) => { throw fail(err.message); });
            placePdf(d, source, slot, slot === "opensolar" ? await blankPages(source.doc) : new Set());
            fillFrom(source.read, d);
        }
    } catch (err) {
        letGo(d);
        throw err;
    }
    const v = spec.visitId && ctx.clients().find((one) => one.id === spec.visitId);
    if (v) {
        d.client = { id: v.id, name: clientName(v) || "this client" };
        fill(clientParts(v), d);
    }
    d.at = 0;
    return d;
}

const letGo = (d) => { for (const { doc } of d.sources.values()) doc.loadingTask.destroy().catch(() => {}); };

export function quotationCard(spec, getFile) {
    const known = cards.get(spec.id);
    if (known) return known;
    const { el } = ctx;
    const card = el("div", "qt-card");
    const sheet = el("button", "qt-card-sheet");
    sheet.type = "button";
    sheet.setAttribute("aria-label", "Open the quotation");
    const canvas = document.createElement("canvas");
    sheet.append(canvas);
    const main = el("div", "qt-card-main");
    const name = el("div", "qt-card-name", "Quotation");
    const note = el("div", "qt-card-note");
    note.setAttribute("role", "status");
    const button = (text, onClick, className = "") => {
        const b = el("button", `admin-action${className}`, text);
        b.type = "button";
        b.addEventListener("click", onClick);
        return b;
    };
    const acts = el("div", "qt-card-actions");
    main.append(name, note, acts);
    card.append(sheet, main);

    let file = null;     // the finished PDF
    let client = null;
    let working = false;
    let edit, save, get;
    const kept = { client: false, drive: true };
    const tell = (text, error = false) => { note.textContent = text; note.classList.toggle("qt-error", error); };
    const draw = () => { for (const b of [sheet, get, save, edit]) b.disabled = working || !file; };
    const run = async (work, waiting, otherwise) => {
        if (working) return;
        working = true;
        cardsBusy += 1;
        tell(waiting);
        draw();
        try {
            await work();
        } catch (err) {
            console.error("Admin: Tandem's quotation failed", err);
            tell(err.userMessage || otherwise, true);
        } finally {
            working = false;
            cardsBusy -= 1;
            draw();
        }
    };

    const open = () => {
        const url = URL.createObjectURL(file);
        window.open(url, "_blank");
        setTimeout(() => URL.revokeObjectURL(url), 10 * 60000);
    };
    const saveCard = () => {
        if (kept.client && kept.drive && !confirm("This quotation is already saved. Save another copy?")) return;
        if (kept.client && kept.drive) Object.assign(kept, { client: false, drive: !ctx.canDrive() });
        else if (!kept.client) {
            // Also saved before a reload, or from the page.
            const v = ctx.clients().find((one) => one.id === client.id);
            if (((v && v.quotes) || []).some((q) => q.name === file.name)
                && !confirm(`${client.name} already has a quotation named “${file.name}”. Save another copy?`)) return;
        }
        run(() => saveCopies(client, file, kept, tell), `Saving to ${client.name}…`, "Couldn't save the quotation. Check your connection and try again.");
    };
    // Opens it on the Quotation Template page, to change anything.
    const editCard = () => {
        if (busy) { tell("The Quotation Template is still saving. Try again in a moment.", true); return; }
        if (draft && draftOwner === ctx.email() && draft.changed
            && !confirm("Open this in the Quotation Template? The quotation you're working on there hasn't been downloaded or saved, and will be lost.")) return;
        const before = note.textContent;
        run(async () => {
            const d = await compose(spec, getFile);
            drop();
            zoom = 1;
            d.changed = true;
            draft = d;
            draftOwner = ctx.email();
            if (ui) ui.client.value = d.client ? d.client.name : "";
            tell(before);
            ctx.open();
        }, "Opening…", "Couldn't open the quotation. Check your connection and try again.");
    };
    get = button("Download", () => downloadFile(file), " admin-action-primary");
    save = button("Save to client", saveCard);
    edit = button("Edit", editCard);
    save.hidden = !spec.visitId || !ctx.canSave();
    acts.append(get, save, edit);
    sheet.addEventListener("click", open);

    const make = () => run(async () => {
        acts.querySelector(".qt-card-retry")?.remove();
        try {
            const d = await compose(spec, getFile);
            try {
                const bytes = await makePdf(d);
                await paint(canvas, d.pages[0], 0.5, {}, d);
                client = d.client;
                kept.drive = !ctx.canDrive();
                save.hidden = !client || !ctx.canSave();
                name.textContent = fileName(d);
                const left = d.pages.filter((p) => p.kind === "slot").map((p) => SLOTS[p.slot].name);
                const blank = ["number", "attention", "address", "kwp"].filter((key) => !d.details[key].trim()).map((key) => FIELDS[key].label.replace(/ \(.*/, "").toLowerCase());
                tell([
                    `${plural(d.pages.length - left.length, "page")} · ${sizeOf(bytes)}`,
                    left.length && `No ${left.join(" or ")}.`,
                    blank.length && `Still blank: ${list(blank)}.`,
                    spec.visitId && !client && "The client wasn't found in Ocular Visits, so it can't be saved there.",
                ].filter(Boolean).join(" "));
                file = new File([bytes], fileName(d), { type: "application/pdf" });
            } finally {
                letGo(d);
            }
        } catch (err) {
            acts.append(button("Try again", make, " qt-card-retry"));
            throw err;
        }
    }, "Making the PDF…", "Couldn't make the PDF. Check your connection and try again.");
    draw();
    tell("Making the PDF…");
    // Made once it's on screen, so opening a long chat doesn't make them all.
    const seen = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        make();
    });
    seen.observe(card);

    cards.set(spec.id, card);
    if (cards.size > CARDS) cards.delete(cards.keys().next().value);
    return card;
}

// ---------------------------------------------------------- for admin.js

// `clients()`: Ocular Visits entries to pick from; `canSave()`: may add
// quotations there; `saveQuote(id, file)`; `canDrive()`/`saveDrive()`: OneDrive; `loadSettings()`/`saveSettings()`:
// settings/quotation; `open()`: shows this page; `listsReady()`: a promise for
// when the clients have loaded.
export function initQuotation(options) {
    ctx = options;
    const { pane } = ctx;
    window.addEventListener("keydown", keys);
    const files = (e) => shown && e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    pane.addEventListener("dragover", (e) => {
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();   // admin.js refuses drops everywhere else
        e.dataTransfer.dropEffect = "copy";
        pane.classList.add("qt-dropping");
    });
    pane.addEventListener("dragleave", (e) => { if (!pane.contains(e.relatedTarget)) pane.classList.remove("qt-dropping"); });
    pane.addEventListener("drop", (e) => {
        pane.classList.remove("qt-dropping");
        if (!files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const dropped = [...e.dataTransfer.files];
        const pdfs = dropped.filter(isPdf);
        const p = page();
        if (!pdfs.length && dropped.length === 1 && /^image\//.test(dropped[0].type)) addPicture(dropped[0]);
        else if (!pdfs.length) say("Drop a PDF here.", true);
        // On an empty place's own page, one PDF goes right there.
        else addPdfs(pdfs, pdfs.length === 1 && p && p.kind === "slot" && e.target.closest(".qt-sheet") ? p.slot : "");
    });
}

export async function showQuotation() {
    shown = true;
    const email = ctx.email();
    if (draft && draftOwner !== email) drop();
    if (!ui) build();
    if (draft && lib) { drawAll(); return; }
    ctx.pane.classList.add("qt-loading");
    say("Opening the template…");
    try {
        const [, settings] = await Promise.all([load(), saved ? saved : ctx.loadSettings().catch((err) => {
            console.warn("Admin: couldn't load the quotation settings (publish the latest /firestore.rules)", err);
            return null;
        })]);
        if (ctx.email() !== email) return;
        saved = settings;
        if (!draft) { draft = newDraft(); draftOwner = email; }
        say(settings ? "" : "The saved terms couldn't be loaded, so the standard ones are shown.", !settings);
        ctx.pane.classList.remove("qt-loading");
        drawAll();
    } catch (err) {
        console.error("Admin: the quotation template didn't load", err);
        say("Couldn't open the template. Check your connection, then open this page again.", true);
    }
}

export function hideQuotation() {
    if (shown && ui && draft) finishEditing();
    shown = false;
}

// Signed out: the page is emptied. The draft stays in memory, so the same
// person can carry on after an automatic sign-out; anyone else never sees it.
export function resetQuotation() {
    hideQuotation();
    saved = null;
    cards.clear();
    if (ctx) { ctx.pane.replaceChildren(); ui = null; }
}

export const quotationUnsaved = () => cardsBusy > 0 || Boolean(draft && (draft.changed || busy) && draftOwner === ctx.email());
