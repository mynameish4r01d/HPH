// Tandem and shared links (OneDrive, SharePoint, Google Drive), and filing
// quotation PDFs on Ocular Visits entries.
//
// - open_link: what a pasted link holds (a folder's files, or one file, read).
// - read_shared_files: reads files from a folder he opened (PDFs, photos, text).
// - file_quotations: adds quotation PDFs to Ocular Visits entries' Quotations.
//   Like deleting in planner.js, it never acts straight away: tangee.js stops his
//   turn (prepareQuotes), asks "Add … to …'s quotations?" in the pop-up, and only a
//   yes in the next message files them (resolveQuotes), after checking again.
//
// Only links set to "Anyone with the link" work: nobody signs in to Microsoft or
// Google. Personal OneDrive links use Microsoft's anonymous "badger" token, the
// way OneDrive's own web viewer opens a shared link. It isn't a documented API,
// so it may need changing if Microsoft changes it.
//
// Filing is the only change Tandem can make to an Ocular Visits entry: he writes
// only `quotes`, `quotesUpdatedAt` and `quotesUpdatedBy` (the same fields the admin
// page's Quotations section saves, isValidQuoteChange() in /firestore.rules), and
// only for accounts with Edit on Ocular Visits. The Admin SDK skips the rules, so
// that's checked here. Files go to visitRequests/<id>/quote-<time>-<n>-<name>.pdf.
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { findJob } = require("./further-installs");
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");

const BUCKET = "hphrenewable-7c146.firebasestorage.app";
const MAX_FILE = 10 * 1024 * 1024;          // as the visit requests' Storage rule
const MAX_QUOTES = 20;                       // per Ocular Visits entry; keep in step with admin.js and the rule
const MAX_READ = 12 * 1024 * 1024;           // all files read in one reply
const MAX_LISTED = 200;
const PENDING_MS = 60 * 60 * 1000;           // a "Add …?" question expires after an hour
const TIMEOUT = 20000;

const db = () => admin.firestore();
const LEVEL = { view: 1, edit: 2, delete: 3 };
function visitsLevel(person) {
  return person.owner ? 3 : LEVEL[(person.levels || {}).visits] || 0;
}

// ---- Links ----
const OD_API = "https://api.onedrive.com/v1.0";
const OD_PERSONAL = "https://my.microsoftpersonalcontent.com/_api/v2.0";
const APIS = { od1: OD_API, od2: OD_PERSONAL };

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ""; }
}
const isGoogle = (h) => /(^|\.)(drive|docs)\.google\.com$/.test(h) || h === "drive.usercontent.google.com";
const isOneDrive = (h) => h === "1drv.ms" || /(^|\.)onedrive\.live\.com$/.test(h) || h === "my.microsoftpersonalcontent.com";
const isSharePoint = (h) => /^[a-z0-9-]+(-my)?\.sharepoint\.com$/.test(h);

async function get(url, options = {}) {
  return fetch(url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT), ...options });
}
async function getJson(url, headers = {}) {
  const r = await get(url, { headers: { Accept: "application/json", ...headers } });
  if (!r.ok) return null;
  return r.json().catch(() => null);
}
// A body, at most MAX_FILE bytes.
async function readBody(r) {
  const length = Number(r.headers.get("content-length") || 0);
  if (length > MAX_FILE) throw new Error("too big");
  const chunks = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += chunk.length;
    if (size > MAX_FILE) throw new Error("too big");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function fileNameFrom(r, fallback) {
  const cd = r.headers.get("content-disposition") || "";
  const star = cd.match(/filename\*=(?:UTF-8'')?([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, "")); } catch (e) { /* plain below */ } }
  const plain = cd.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1].trim() : fallback;
}
const decodeHtml = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#39;|&#x27;/g, "'").replace(/&#(\d+);/g, (a, n) => String.fromCodePoint(Number(n))).trim();

// The type from the name when a server doesn't say (or says octet-stream).
const TYPES = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", txt: "text/plain", csv: "text/csv" };
function typeOf(name, given) {
  const ext = (String(name || "").match(/\.([a-z0-9]+)$/i) || [])[1];
  if (given && !/octet-stream|binary/i.test(given)) return given.split(";")[0].trim().toLowerCase();
  return TYPES[(ext || "").toLowerCase()] || given || "";
}

// ---- Google Drive ----
function googleRef(url) {
  const u = new URL(url);
  const folder = u.pathname.match(/\/folders\/([\w-]{10,})/);
  if (folder) return `gf:${folder[1]}`;
  const doc = u.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([\w-]{10,})/);
  if (doc) return `gdoc:${doc[1]}:${doc[2]}`;
  const file = u.pathname.match(/\/file\/d\/([\w-]{10,})/);
  if (file) return `gd:${file[1]}`;
  const id = u.searchParams.get("id");
  if (id && /^[\w-]{10,}$/.test(id)) return u.pathname.includes("folder") ? `gf:${id}` : `gd:${id}`;
  return null;
}
// A public folder's files, from Google's embeddable folder view (no API key needed).
async function googleFolder(id) {
  const r = await get(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}`);
  const html = r.ok ? await r.text() : "";
  if (!html.includes("flip-entry")) {
    if (r.ok && /flip-entries|folder-view/i.test(html)) return { kind: "folder", name: "Google Drive folder", items: [] };
    throw new Error("not public");
  }
  const title = decodeHtml((html.match(/<title>([^<]*)<\/title>/i) || [])[1] || "Google Drive folder");
  const items = [];
  const entry = /<div class="flip-entry" id="entry-([\w-]+)"[\s\S]*?<a href="([^"]+)"[\s\S]*?<div class="flip-entry-title">([\s\S]*?)<\/div>/g;
  for (const m of html.matchAll(entry)) {
    const href = decodeHtml(m[2]);
    const name = decodeHtml(m[3].replace(/<[^>]+>/g, ""));
    let ref = null;
    try { ref = googleRef(href); } catch (e) { /* skip */ }
    if (!ref) ref = `gd:${m[1]}`;
    const kind = ref.startsWith("gf:") ? "folder" : ref.startsWith("gdoc:") ? "Google " + ref.split(":")[1].replace(/s$/, "") : typeOf(name) || "file";
    items.push({ name, ref, type: kind });
  }
  return { kind: "folder", name: title, items };
}
async function googleFile(ref) {
  const [, a, b] = ref.split(":");
  let url;
  if (ref.startsWith("gdoc:")) {
    if (!["document", "spreadsheets", "presentation"].includes(a) || !/^[\w-]{10,}$/.test(b)) throw new Error("bad ref");
    url = a === "presentation" ? `https://docs.google.com/presentation/d/${b}/export/pdf` : `https://docs.google.com/${a}/d/${b}/export?format=pdf`;
  } else {
    if (!/^[\w-]{10,}$/.test(a)) throw new Error("bad ref");
    url = `https://drive.usercontent.google.com/download?id=${a}&export=download&confirm=t`;
  }
  const r = await get(url);
  const given = r.headers.get("content-type") || "";
  // A sign-in page or a "Can't download file" page instead of the file.
  if (!r.ok || /text\/html/i.test(given)) {
    const page = r.ok ? await r.text().catch(() => "") : "";
    throw new Error(/permission to download|only the owner and editors can download/i.test(page) ? "no download" : "not public");
  }
  const name = fileNameFrom(r, ref.startsWith("gdoc:") ? "Google document.pdf" : "File");
  return { name, type: typeOf(name, given), data: await readBody(r) };
}

// ---- OneDrive (personal) ----
let badger = { token: "", until: 0 };
async function badgerHeaders() {
  if (Date.now() > badger.until) {
    const r = await get("https://api-badgerp.svc.ms/v1.0/token", {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", Accept: "application/json", AppId: "1141147648" },
      body: JSON.stringify({ appId: "5cbed6ac-a083-4e14-b191-b4ba07653de2" }),
    });
    const token = r.ok ? ((await r.json().catch(() => ({}))).token || "") : "";
    if (!token) throw new Error("no token");
    badger = { token, until: Date.now() + 25 * 60 * 1000 };
  }
  return { Authorization: `Badger ${badger.token}`, Prefer: "autoredeem" };
}
const shareId = (link) => "u!" + Buffer.from(link).toString("base64url");
// The links worth trying for one pasted link: itself, where a short link leads, and
// the share inside a browser address's ?redeem=.
async function oneDriveLinks(url) {
  const links = [url];
  try {
    const r = await get(url, { method: "GET", headers: { Accept: "text/html" } });
    if (r.url && r.url !== url) links.push(r.url);
    for (const u of [url, r.url]) {
      const redeem = u && new URL(u).searchParams.get("redeem");
      if (redeem) {
        const decoded = Buffer.from(redeem.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        if (/^https:\/\/(1drv\.ms|onedrive\.live\.com)\//.test(decoded)) links.push(decoded);
      }
    }
  } catch (e) { /* the link itself is still tried */ }
  return [...new Set(links)];
}
async function oneDriveShare(url) {
  for (const link of await oneDriveLinks(url)) {
    const sid = shareId(link);
    const tries = [
      ["od1", `${OD_API}/shares/${sid}/root?$expand=children`, false],
      ["od1", `${OD_API}/shares/${sid}/root?$expand=children`, true],
      ["od2", `${OD_PERSONAL}/shares/${sid}/driveitem?$expand=children`, true],
    ];
    for (const [api, address, withToken] of tries) {
      const headers = withToken ? await badgerHeaders().catch(() => null) : {};
      if (!headers) continue;
      const item = await getJson(address, headers).catch(() => null);
      if (item && (item.file || item.folder)) return { api, sid, item, token: withToken };
    }
  }
  throw new Error("not public");
}
const odHeaders = async (token) => (token ? badgerHeaders() : {});
function odRef(api, item, sid, token) {
  const drive = (item.parentReference && item.parentReference.driveId) || "";
  return [api, token ? "t" : "n", drive, item.id, sid].join("|");
}
function parseOdRef(ref) {
  const [api, t, drive, id, sid] = ref.slice(3).split("|");
  if (!APIS[api] || !/^[\w!.-]+$/.test(id || "") || (drive && !/^[\w!.-]+$/.test(drive)) || !/^u![\w-]+$/.test(sid || "")) throw new Error("bad ref");
  return { base: APIS[api], api, token: t === "t", drive, id, sid };
}
function odListing(api, items, sid, token) {
  return items.slice(0, MAX_LISTED).map((c) => ({
    name: c.name,
    ref: "od:" + odRef(api, c, sid, token),
    type: c.folder ? "folder" : typeOf(c.name, c.file && c.file.mimeType),
    size: c.size,
    modified: c.lastModifiedDateTime,
  }));
}
async function odChildren(r) {
  const headers = await odHeaders(r.token);
  const paths = [
    ...(r.drive ? [`${r.base}/drives/${encodeURIComponent(r.drive)}/items/${encodeURIComponent(r.id)}/children`] : []),
    `${r.base}/shares/${r.sid}/items/${encodeURIComponent(r.id)}/children`,
  ];
  for (const first of paths) {
    let next = first;
    const all = [];
    while (next && all.length < MAX_LISTED) {
      const page = await getJson(next, headers).catch(() => null);
      if (!page || !Array.isArray(page.value)) break;
      all.push(...page.value);
      next = page["@odata.nextLink"] && page["@odata.nextLink"].startsWith(r.base) ? page["@odata.nextLink"] : null;
    }
    if (all.length || next === null) return all;
  }
  return [];
}
async function odItem(r) {
  const headers = await odHeaders(r.token);
  const paths = [
    ...(r.drive ? [`${r.base}/drives/${encodeURIComponent(r.drive)}/items/${encodeURIComponent(r.id)}`] : []),
    `${r.base}/shares/${r.sid}/items/${encodeURIComponent(r.id)}`,
  ];
  for (const p of paths) {
    const item = await getJson(p, headers).catch(() => null);
    if (item && item.id) return item;
  }
  throw new Error("not found");
}
async function odDownload(item, r) {
  const direct = item["@content.downloadUrl"] || item["@microsoft.graph.downloadUrl"];
  const res = direct ? await get(direct) : await get(`${r.base}/shares/${r.sid}/items/${encodeURIComponent(item.id)}/content`, { headers: await odHeaders(r.token) });
  if (!res.ok) throw new Error("download failed");
  return { name: item.name, type: typeOf(item.name, (item.file && item.file.mimeType) || res.headers.get("content-type")), data: await readBody(res) };
}

// ---- SharePoint / OneDrive for Business: single files only ----
async function sharePointFile(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !isSharePoint(u.hostname)) throw new Error("bad ref");
  u.searchParams.set("download", "1");
  const r = await get(u.toString());
  const given = r.headers.get("content-type") || "";
  if (!r.ok || /text\/html/i.test(given)) throw new Error("not public");
  const name = fileNameFrom(r, "File");
  return { name, type: typeOf(name, given), data: await readBody(r) };
}

// ---- Opening and fetching, whatever the source ----
// What a link or a ref from a listing holds: { kind: "folder", name, items } or
// { kind: "file", name, type, data, ref }.
async function open(target) {
  const t = String(target || "").trim();
  if (/^g(f|d|doc):/.test(t)) {
    if (t.startsWith("gf:")) return googleFolder(t.slice(3));
    return { kind: "file", ref: t, ...(await googleFile(t)) };
  }
  if (t.startsWith("od:")) {
    const r = parseOdRef(t);
    const item = await odItem(r);
    if (item.folder) return { kind: "folder", name: item.name, items: odListing(r.api, await odChildren({ ...r, id: item.id }), r.sid, r.token) };
    return { kind: "file", ref: t, ...(await odDownload(item, r)) };
  }
  if (t.startsWith("sp:")) return { kind: "file", ref: t, ...(await sharePointFile(t.slice(3))) };
  if (!/^https:\/\//i.test(t)) throw new Error("bad link");
  const host = hostOf(t);
  if (isGoogle(host)) {
    const ref = googleRef(t);
    if (!ref) throw new Error("bad link");
    return open(ref);
  }
  if (isOneDrive(host)) {
    const s = await oneDriveShare(t);
    const base = APIS[s.api];
    if (s.item.folder) {
      let children = Array.isArray(s.item.children) ? s.item.children : [];
      if (s.item["children@odata.nextLink"] || (!children.length && s.item.folder.childCount)) {
        children = await odChildren({ base, api: s.api, token: s.token, drive: (s.item.parentReference || {}).driveId || "", id: s.item.id, sid: s.sid });
      }
      return { kind: "folder", name: s.item.name, items: odListing(s.api, children, s.sid, s.token) };
    }
    const ref = "od:" + odRef(s.api, s.item, s.sid, s.token);
    return { kind: "file", ref, ...(await odDownload(s.item, { base, sid: s.sid, token: s.token })) };
  }
  if (isSharePoint(host)) {
    if (/\/:f:\//.test(t)) throw new Error("business folder");
    return open("sp:" + t);
  }
  throw new Error("unsupported");
}

function whyNot(e) {
  const m = e && e.message;
  if (m === "not public") return "It couldn't be opened without signing in. Ask for it to be shared as \"Anyone with the link can view\".";
  if (m === "no download") return "Its owner has turned off downloading for people with the link. Ask them to allow it, or to send the file itself.";
  if (m === "too big") return "It's over 10 MB, too big to open here.";
  if (m === "business folder") return "Work (SharePoint / OneDrive for Business) folders can't be listed without signing in. Ask for a link to each file instead, shared as \"Anyone with the link\".";
  if (m === "unsupported") return "Only OneDrive, SharePoint and Google Drive links can be opened this way. For other pages, use web_fetch.";
  if (m === "bad link" || m === "bad ref") return "That isn't a link or reference this tool understands. Use the ref exactly as a listing gave it.";
  if (m === "not found") return "That file is no longer in the shared folder.";
  return "It couldn't be opened just now (the service didn't answer). Try again later.";
}

const READABLE_IMAGES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
// A downloaded file as blocks Claude can read, or a note saying why not.
function asBlocks(file) {
  const label = `File "${file.name}" (ref ${file.ref}, ${file.type || "unknown type"}, ${Math.max(1, Math.round(file.data.length / 1024))} KB)`;
  if (file.type === "application/pdf" || file.data.subarray(0, 5).toString() === "%PDF-") {
    return [{ type: "text", text: label + ":" }, { type: "document", title: file.name.slice(0, 200), source: { type: "base64", media_type: "application/pdf", data: file.data.toString("base64") } }];
  }
  if (READABLE_IMAGES.includes(file.type)) {
    return [{ type: "text", text: label + ":" }, { type: "image", source: { type: "base64", media_type: file.type, data: file.data.toString("base64") } }];
  }
  if (/^text\//.test(file.type)) return [{ type: "text", text: `${label}:\n${file.data.toString("utf8").slice(0, 60000)}` }];
  return [{ type: "text", text: `${label}: this kind of file can't be read here (only PDFs, photos and text).` }];
}
function listingText(folder) {
  if (!folder.items.length) return `Folder "${folder.name}" is empty (or only has files that aren't shared).`;
  const lines = folder.items.map((i) => `- ${i.name} | ${i.type || "file"}${i.size ? ` | ${Math.max(1, Math.round(i.size / 1024))} KB` : ""}${i.modified ? ` | modified ${i.modified.slice(0, 10)}` : ""} | ref ${i.ref}`);
  return `Folder "${folder.name}", ${folder.items.length} item${folder.items.length === 1 ? "" : "s"}${folder.items.length >= MAX_LISTED ? " (only the first " + MAX_LISTED + " shown)" : ""}:\n${lines.join("\n")}\n\nTo read files, pass their refs to read_shared_files. To open a subfolder, pass its ref to open_link.`;
}

// ---- Filing ----
function safeName(name) {
  const base = String(name || "Quotation").replace(/\.pdf$/i, "").replace(/[^\w .()-]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "Quotation";
  return `${base}.pdf`;
}
const attachment = (email, id) => admin.storage().bucket(BUCKET).file(`tangeeFiles/${email}/${id}`);

// A source Tandem gave (a ref from a listing, a shared link, or a chat attachment's
// id), checked and kept so it can be fetched after the person says yes.
function cleanSource(item) {
  if (item.attachmentId) {
    if (!/^[a-f0-9]{32}$/.test(item.attachmentId)) return null;
    return { attachment: item.attachmentId };
  }
  const ref = String(item.ref || "").trim();
  if (/^gd:[\w-]{10,}$/.test(ref) || /^gdoc:(document|spreadsheets|presentation):[\w-]{10,}$/.test(ref)) return { ref };
  if (ref.startsWith("od:")) { try { parseOdRef(ref); return { ref }; } catch (e) { return null; } }
  const link = ref.startsWith("sp:") ? ref.slice(3) : ref;
  const host = /^https:\/\//.test(link) ? hostOf(link) : "";
  if (host && (isGoogle(host) || isOneDrive(host) || isSharePoint(host))) return { ref };
  return null;
}
async function fetchSource(src, email) {
  if (src.attachment) {
    const [[meta], [data]] = await Promise.all([attachment(email, src.attachment).getMetadata(), attachment(email, src.attachment).download()]);
    return { data, type: meta.contentType };
  }
  const file = await open(src.ref);
  if (file.kind !== "file") throw new Error("folder");
  return file;
}

async function prepareQuotes(person, input) {
  if (visitsLevel(person) < 2) return { error: "Your account can't change Ocular Visits entries, so I can't add quotations. An owner can give you Edit on Ocular Visits in Settings → Accounts." };
  const raw = (input && Array.isArray(input.items) ? input.items : []).slice(0, 10);
  if (!raw.length) return { error: "There was nothing to add." };
  const items = [];
  const problems = [];
  for (const it of raw) {
    const visitId = String((it && it.visitId) || "").trim();
    const src = it && cleanSource(it);
    const name = safeName(it && it.name);
    if (!/^[\w-]{1,200}$/.test(visitId) || !src) { problems.push(`${name}: the file or client wasn't clear`); continue; }
    const visit = await findJob(db(), visitId);
    if (!visit) { problems.push(`${name}: that Ocular Visits entry wasn't found`); continue; }
    const quotes = Array.isArray(visit.data.quotes) ? visit.data.quotes : [];
    const client = visit.name;
    items.push({ visitId, client, ticket: visit.ticketId.slice(0, 6).toUpperCase(), name, src, already: quotes.some((q) => q && q.name === name) });
  }
  if (!items.length) return { error: `I couldn't get those quotations ready: ${problems.join("; ")}.` };
  const one = items.length === 1;
  const question = one
    ? `Add “${items[0].name}” to ${items[0].client}'s quotations?`
    : `Add these ${items.length} quotations to their clients' Ocular Visits entries?`;
  const list = one ? "" : items.map((i) => `- ${i.name} → ${i.client} (#${i.ticket})${i.already ? " (already has a file with this name)" : ""}`).join("\n");
  const notes = [
    one && items[0].already ? `${items[0].client} already has a quotation called “${items[0].name}”; this would add a second copy.` : "",
    problems.length ? `Left out: ${problems.join("; ")}.` : "",
  ].filter(Boolean).join("\n\n");
  return {
    ask: [{ question, multi: false, options: [{ label: "Yes, add", detail: one ? `#${items[0].ticket}` : `${items.length} quotations` }, { label: "No, don't", detail: "" }] }],
    text: [list, notes, question].filter(Boolean).join("\n\n"),
    pending: { kind: "quotes", items: items.map(({ visitId, client, name, src }) => ({ visitId, client, name, src })), question, at: Date.now() },
  };
}

function saidYes(content, question) {
  let answer = String(content || "").trim();
  if (question && answer.startsWith(question + "\n")) answer = answer.slice(question.length + 1).trim();
  if (/\b(no|not|don'?t|keep|cancel|stop|wait)\b/i.test(answer)) return false;
  return /^(yes|y|yep|yeah|sure|ok|okay|go ahead|confirm(ed)?|add( (it|them))?|file( (it|them))?|do it|upload( (it|them))?)\b/i.test(answer);
}

// One quotation onto one entry: upload, then add it to `quotes` (a transaction, so
// quotes added meanwhile aren't lost). The file is removed again if that fails.
async function fileOne(person, item, n) {
  const file = await fetchSource(item.src, person.email);
  if (!file.data || file.data.subarray(0, 5).toString() !== "%PDF-") throw new Error("not a pdf");
  if (file.data.length > MAX_FILE) throw new Error("too big");
  // The entry, or one of the client's further installs (its files go in the entry's folder).
  const job = await findJob(db(), item.visitId);
  if (!job) throw new Error("gone");
  const path = `visitRequests/${job.ticketId}/quote-${Date.now()}-${n}-${item.name.replace(/\s+/g, "_")}`;
  const stored = admin.storage().bucket(BUCKET).file(path);
  // A download token, so the admin page can open it (getDownloadURL).
  await stored.save(file.data, { contentType: "application/pdf", resumable: false, metadata: { metadata: { firebaseStorageDownloadTokens: crypto.randomUUID() } } });
  const ref = job.ref;
  try {
    await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) throw new Error("gone");
      const quotes = Array.isArray(doc.get("quotes")) ? doc.get("quotes") : [];
      if (quotes.length >= MAX_QUOTES) throw new Error("full");
      tx.update(ref, {
        quotes: [...quotes, { path, name: item.name, addedAt: admin.firestore.Timestamp.now(), addedBy: person.email, viaTangee: true }],
        quotesUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        quotesUpdatedBy: person.email,
      });
    });
  } catch (e) {
    await stored.delete({ ignoreNotFound: true }).catch(() => {});
    throw e;
  }
}

async function resolveQuotes(person, pending, content, state) {
  if (!pending || !Array.isArray(pending.items) || Date.now() - (pending.at || 0) > PENDING_MS) return null;
  if (!saidYes(content, pending.question)) {
    return `Before this message you asked: "${pending.question}". The staff member did not say yes, so no quotations were added. Don't add any unless they ask again.`;
  }
  if (visitsLevel(person) < 2) return `The staff member said yes to "${pending.question}", but their account can no longer change Ocular Visits entries, so nothing was added.`;
  const done = [];
  const failed = [];
  let n = 0;
  for (const item of pending.items) {
    try {
      await fileOne(person, item, ++n);
      done.push(`${item.name} → ${item.client}`);
    } catch (e) {
      const why = e.message === "not a pdf" ? "it isn't a PDF"
        : e.message === "too big" ? "it's over 10 MB"
        : e.message === "full" ? `that entry already has ${MAX_QUOTES} quotations`
        : e.message === "gone" ? "the Ocular Visits entry was deleted"
        : e.message === "folder" ? "it's a folder, not a file"
        : e.message === "not public" ? "the link is no longer shared"
        : e.message === "no download" ? "its owner turned off downloading"
        : "it couldn't be downloaded";
      console.error("Filing a quotation", item.visitId, e.message);
      failed.push(`${item.name} → ${item.client} (${why})`);
    }
  }
  if (done.length) state.changed.add("visits");
  return `The staff member said yes to "${pending.question}".`
    + (done.length ? ` Added to the Quotations section of their Ocular Visits entries: ${done.join("; ")}.` : "")
    + (failed.length ? ` Not added: ${failed.join("; ")}.` : "")
    + " Confirm it briefly. Don't move anyone's stage: you can't, and the staff member does that on the admin page.";
}

// ---- The tools ----
const FILE_TOOL = "file_quotations";

function linkTools(person, state) {
  state.readBytes = state.readBytes || 0;
  const tools = [
    betaTool({
      name: "open_link",
      description: "Open a OneDrive, SharePoint or Google Drive link the staff member pasted (shared as \"Anyone with the link\"), or a folder's ref from an earlier listing. A folder gives its files, each with a ref; a single file is read (PDFs, photos, text) along with its ref.",
      inputSchema: {
        type: "object",
        properties: { link: { type: "string", description: "The shared link exactly as pasted, or a folder ref from a listing." } },
        required: ["link"],
      },
      run: async ({ link }) => {
        try {
          const got = await open(link);
          if (got.kind === "folder") return listingText(got);
          if (state.readBytes + got.data.length > MAX_READ) return `File "${got.name}" (ref ${got.ref}) is there, but it's too much to read in this reply. Ask about it in the next message.`;
          state.readBytes += got.data.length;
          return asBlocks(got);
        } catch (e) {
          if (!["not public", "no download", "unsupported", "business folder", "too big", "bad link"].includes(e.message)) console.error("open_link", e.message);
          return `That link couldn't be opened. ${whyNot(e)}`;
        }
      },
    }),
    betaTool({
      name: "read_shared_files",
      description: "Read files from a shared folder opened with open_link, by their refs (up to 5 at a time, 12 MB in all per reply). PDFs and photos are shown to you; text files as text.",
      inputSchema: {
        type: "object",
        properties: { refs: { type: "array", items: { type: "string" }, description: "Refs exactly as the listing gave them." } },
        required: ["refs"],
      },
      run: async ({ refs }) => {
        const wanted = (Array.isArray(refs) ? refs : []).slice(0, 5);
        if (!wanted.length) return "No refs given.";
        const blocks = [];
        for (const ref of wanted) {
          try {
            if (!/^(gd|gdoc|od|sp):/.test(String(ref))) throw new Error("bad ref");
            const got = await open(ref);
            if (got.kind === "folder") { blocks.push({ type: "text", text: `${ref} is a folder; open it with open_link.` }); continue; }
            if (state.readBytes + got.data.length > MAX_READ) { blocks.push({ type: "text", text: `"${got.name}" (ref ${ref}) wasn't read: too much for one reply. Read it in the next message.` }); continue; }
            state.readBytes += got.data.length;
            blocks.push(...asBlocks(got));
          } catch (e) {
            blocks.push({ type: "text", text: `Ref ${ref} couldn't be read. ${whyNot(e)}` });
          }
        }
        return blocks;
      },
    }),
  ];
  // Filing needs Edit on Ocular Visits.
  if (visitsLevel(person) >= 2) {
    tools.push(betaTool({
      name: FILE_TOOL,
      description: "Add quotation PDFs to Ocular Visits entries' Quotations section. Doesn't add anything straight away: the staff member is asked Yes / No first, and only a yes adds them. Use it only when they ask to file, upload, attach or add quotations to clients, after reading each file and finding its client with list_visit_requests. Call it on its own, with every quotation in one call (up to 10).",
      inputSchema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                visitId: { type: "string", description: "The Ocular Visits entry's full id (\"id\" from list_visit_requests), which is Install 1. For a client with furtherInstalls, use that install's installId when the quotation is for Install 2 or later." },
                ref: { type: "string", description: "The file's ref from open_link / a listing, or the shared link of a single file." },
                attachmentId: { type: "string", description: "Instead of ref: the file id of a PDF attached in this chat." },
                name: { type: "string", description: "The file's name, e.g. \"Quotation - Maria Santos.pdf\"." },
              },
              required: ["visitId", "name"],
            },
          },
        },
        required: ["items"],
      },
      run: () => "Not added yet: the staff member is being asked first.",   // tangee.js stops the turn before this runs
    }));
  }
  return tools;
}

module.exports = { linkTools, prepareQuotes, resolveQuotes, FILE_TOOL, MAX_QUOTES };
