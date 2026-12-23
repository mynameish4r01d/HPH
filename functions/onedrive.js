/* ===== OneDrive page (Firebase Cloud Functions, 2nd gen) =====
   The server behind the admin page's OneDrive page. An owner connects one
   personal OneDrive once ("Connect OneDrive"); after that the server signs in to
   Microsoft Graph as that account, so staff never sign in to Microsoft. It only
   ever works inside the app's own folder there (Apps/<app name>) and its
   subfolders.

   How it's locked to that folder:
     - Microsoft: the only file permission asked for is Files.ReadWrite.AppFolder,
       which covers just that folder, never the rest of the OneDrive. finishConnect()
       refuses a sign-in that carries anything broader.
     - Here: an id from the browser is only used after insideFolder() has followed
       its parents up to the app's folder.

   Who may use it: owners, and accounts with the OneDrive page in Accounts
   (staffRoles/{email}.access.onedrive): View lists and downloads, Edit also
   uploads, adds folders and copies. Only owners connect. Edit deletes and moves only
   files that account uploaded here; Edit + delete deletes and moves any file or folder.
   Deleted ones go to the OneDrive's recycle bin. Nothing here replaces a file.

   Settings (the app is registered in Entra for "Personal accounts only", with
   REDIRECT_URI below as its Web redirect address):
     functions/.env (ignored by git; not a password):  ONEDRIVE_CLIENT_ID
     Secret Manager:  firebase functions:secrets:set ONEDRIVE_CLIENT_SECRET
   Deploy:            firebase deploy --only functions:onedrive

   Firestore, used only by this function (no rule in firestore.rules, so browsers
   can't read or write them; keep it that way):
     onedriveAuth/account        the connected account and its refresh token, which
                                 works like a password (with the client secret)
     onedriveAuth/{state}        a sign-in that's under way (10 minutes, used once)
     onedriveUploads/{item id}   who uploaded a file here (OneDrive itself only
                                 knows the connected account)
     onedriveSessions/{id}       a large upload in progress, with Microsoft's
                                 upload address, which works like a password
*/
const { onRequest } = require("firebase-functions/v2/https");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const admin = require("firebase-admin");

const GRAPH = "https://graph.microsoft.com/v1.0";
const SIMPLE_MAX = 4 * 1024 * 1024;      // up to this size: one request; larger: an upload session
const CHUNK = 24 * 320 * 1024;           // 7.5 MB; Microsoft needs a multiple of 320 KiB
const MAX_SIZE = 2 * 1024 * 1024 * 1024; // 2 GB a file. Keep these three in step with admin/onedrive.js
const PAGE = 200;
const MAX_ITEMS = 2000;                  // most items listed in one folder
const MAX_DEPTH = 40;
const SEARCH_FOLDERS = 600;              // a search looks in at most this many folders,
const SEARCH_ITEMS = 20000;              // this many items
const SEARCH_MS = 45 * 1000;             // and this long
const SEARCH_AT_ONCE = 6;
const SEARCH_CACHE_MS = 60 * 1000;
const MAX_FOUND = 200;
const VIEW_MAX = 100 * 1024 * 1024;      // largest file shown on the page (videos and photos don't come through here)
const TEXT_MAX = 5 * 1024 * 1024;
const FOLDER_CACHE_MS = 60 * 1000;
const COPY_MS = 60 * 1000;               // how long to wait for OneDrive to finish a copy
const SESSION_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

// Keep in step with OWNER_EMAILS in admin.js and isOwner() in firestore.rules.
const OWNER_EMAILS = ["harold.t.hermosa@gmail.com", "jeff.hermosa@hphtechsolutions.com", "lerin.hermosa@hphtechsolutions.com"];
const LEVELS = ["view", "edit", "delete"];
const ALLOWED_ORIGINS = [
  "https://hphtechsolutions.com",
  "https://www.hphtechsolutions.com",
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,   // testing on this computer
];

// An error whose message is safe to show on the page.
class Shown extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const notInside = () => new Shown(404, "That file or folder isn't there any more. Refresh the list.");

const settings = () => ({
  client: (process.env.ONEDRIVE_CLIENT_ID || "").trim(),
  secret: (process.env.ONEDRIVE_CLIENT_SECRET || "").trim(),
});
const ITEM_ID = /^[A-Za-z0-9!_.-]{4,200}$/;

// ------------------------------------------------------------ the connected account

const LOGIN = "https://login.microsoftonline.com/consumers/oauth2/v2.0";   // personal accounts
const SCOPES = "openid email offline_access Files.ReadWrite.AppFolder";
// This function's own address, exactly as registered in Entra.
const REDIRECT_URI = "https://us-central1-hphrenewable-7c146.cloudfunctions.net/onedrive";
const ADMIN_PAGE = "https://hphtechsolutions.com/HPH%20RENEWABLE/admin/";
const STATE_MS = 10 * 60 * 1000;

const authDoc = (id) => admin.firestore().doc(`onedriveAuth/${id}`);
const notConnected = (message) => Object.assign(new Shown(409, message), { connect: true });

// { id, refreshToken, folder, account }, read for every request so a newly
// connected account is used by every server at once.
let conn = null;
let token = { id: "", value: "", until: 0 };
async function loadConnection() {
  const snap = await authDoc("account").get();
  const next = snap.exists ? snap.data() : null;
  if (!next || !conn || next.id !== conn.id || next.folder !== conn.folder) folders.clear();
  conn = next;
  if (!conn) throw notConnected("OneDrive isn't connected yet. An owner can connect it on this page.");
}

// Microsoft's token endpoint, for a new sign-in or to renew one.
async function askToken(params) {
  const s = settings();
  if (!s.client || !s.secret) throw new Shown(503, "OneDrive isn't set up yet: the app's ID or secret is missing.");
  const res = await fetch(`${LOGIN}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: s.client, client_secret: s.secret, scope: SCOPES, ...params }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.access_token) return body;
  // The description says why (e.g. AADSTS7000222: the secret has expired) and holds no secret.
  console.error("OneDrive: Microsoft sign-in failed", res.status, body.error, String(body.error_description || "").split("\n")[0]);
  if (body.error === "invalid_grant") throw notConnected("OneDrive's connection has ended. An owner needs to connect it again.");
  if (body.error === "invalid_client" || body.error === "unauthorized_client") throw new Shown(502, "Microsoft didn't accept the app. Its secret may have expired; an owner needs to renew it.");
  throw new Shown(502, "Couldn't sign in to Microsoft just now. Please try again.");
}

const expiry = (body) => Date.now() + Math.max(60, (body.expires_in || 3600) - 300) * 1000;

async function graphToken(fresh = false) {
  if (!fresh && token.value && token.id === conn.id && Date.now() < token.until) return token.value;
  // Calls made together share one renewal, so an older refresh token can't be saved last.
  if (!renewing || renewing.id !== conn.id) {
    const mine = { id: conn.id, done: renew(conn) };
    renewing = mine;
    mine.done.catch(() => {}).finally(() => { if (renewing === mine) renewing = null; });
  }
  return renewing.done;
}

let renewing = null;
async function renew({ id, refreshToken }) {
  const body = await askToken({ grant_type: "refresh_token", refresh_token: refreshToken });
  token = { id, value: body.access_token, until: expiry(body) };
  // Microsoft gives a newer refresh token each time. Kept only while the same
  // connection stands, so it can't undo an owner connecting another account.
  if (body.refresh_token && body.refresh_token !== refreshToken) {
    await admin.firestore().runTransaction(async (t) => {
      const snap = await t.get(authDoc("account"));
      if (snap.exists && snap.get("id") === id) t.update(authDoc("account"), { refreshToken: body.refresh_token });
    }).catch((err) => console.error("OneDrive: couldn't save the renewed sign-in", String(err)));
  }
  return token.value;
}

// Step 1, from the page: the Microsoft address an owner signs in at.
async function connect(who, returnTo) {
  if (!who.owner) throw new Shown(403, "Only owners can connect OneDrive.");
  if (!settings().client || !settings().secret) throw new Shown(503, "OneDrive isn't set up yet: the app's ID or secret is missing.");
  const state = crypto.randomBytes(24).toString("hex");
  const verifier = crypto.randomBytes(48).toString("base64url");
  await authDoc(state).set({ email: who.email, verifier, returnTo: safeReturn(returnTo), until: Date.now() + STATE_MS });
  const url = new URL(`${LOGIN}/authorize`);
  for (const [k, v] of Object.entries({
    client_id: settings().client, response_type: "code", response_mode: "query", redirect_uri: REDIRECT_URI, scope: SCOPES, state,
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", prompt: "select_account",
  })) url.searchParams.set(k, v);
  return { url: url.toString() };
}

// Only back to an admin page on one of our own sites.
function safeReturn(raw) {
  try {
    const url = new URL(raw);
    const known = ALLOWED_ORIGINS.some((o) => (typeof o === "string" ? o === url.origin : o.test(url.origin)));
    if (known && url.pathname.endsWith("/admin/")) return url.origin + url.pathname;
  } catch { /* the usual one */ }
  return ADMIN_PAGE;
}

// Step 2: Microsoft sends the owner's browser here, and it goes on to the admin page.
async function finishConnect(req, res) {
  let returnTo = ADMIN_PAGE;
  let result = "failed";
  try {
    const state = String(req.query.state || "");
    const started = /^[0-9a-f]{48}$/.test(state) ? await admin.firestore().runTransaction(async (t) => {
      const snap = await t.get(authDoc(state));
      if (snap.exists) t.delete(snap.ref);   // each one works once
      return snap.exists ? snap.data() : null;
    }) : null;
    if (started) returnTo = started.returnTo;
    if (!started || started.until < Date.now()) result = "expired";
    else if (req.query.error === "access_denied") result = "cancelled";
    else if (typeof req.query.code === "string") {
      const body = await askToken({ grant_type: "authorization_code", code: req.query.code, redirect_uri: REDIRECT_URI, code_verifier: started.verifier });
      const files = String(body.scope || "").split(" ").map((x) => x.split("/").pop()).filter((x) => /^(files|sites)\./i.test(x));
      if (files.length !== 1 || files[0].toLowerCase() !== "files.readwrite.appfolder" || !body.refresh_token) {
        console.error("OneDrive: unexpected permissions, not connected", files.join(" "));
        result = "permission";
      } else {
        const folder = await appFolder(body.access_token);
        let account = "";
        try { account = JSON.parse(Buffer.from(body.id_token.split(".")[1], "base64url")).email || ""; } catch { /* just not shown */ }
        await authDoc("account").set({
          id: crypto.randomBytes(12).toString("hex"), refreshToken: body.refresh_token, folder, account,
          connectedBy: started.email, connectedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        result = "connected";
      }
    }
  } catch (err) {
    console.error("OneDrive: couldn't connect", err.message);
  }
  res.set("Referrer-Policy", "no-referrer");
  return res.redirect(303, `${returnTo}?onedrive=${result}`);
}

// The app's own folder; Microsoft makes it the first time it's asked for.
async function appFolder(accessToken) {
  const res = await fetch(`${GRAPH}/me/drive/special/approot`, { headers: { Authorization: `Bearer ${accessToken}` } });
  const item = await res.json().catch(() => ({}));
  if (!res.ok || !item.id) throw new Error(`Graph approot ${res.status} ${(item.error && item.error.code) || ""}`);
  return item.id;
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// One Graph call, in the connected account's OneDrive. A full address is only
// taken for Graph's own "next page" links.
async function graph(path, { method = "GET", json, body, headers = {}, raw = false } = {}) {
  const url = path.startsWith("/") ? `${GRAPH}/me/drive${path}` : path;
  if (!url.startsWith(`${GRAPH}/`)) throw new Error("Not a Graph address");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { ...headers, ...(json ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${await graphToken()}` },
      body: json ? JSON.stringify(json) : body,
    });
    if (res.ok && raw) return res;
    if (res.ok) return res.status === 204 ? {} : res.json();
    if (res.status === 401 && attempt === 0) { await graphToken(true); continue; }
    // 429 was refused before anything happened, so repeating it is safe.
    if ((res.status === 429 || (res.status === 503 && method === "GET")) && attempt < 3) {
      await wait(Math.min(10, Number(res.headers.get("Retry-After")) || 2) * 1000);
      continue;
    }
    const problem = (await res.json().catch(() => ({}))).error || {};
    const err = new Error(`Graph ${method} ${res.status} ${problem.code || ""}: ${problem.message || ""}`);
    err.graph = res.status;
    throw err;
  }
}

function shownError(err) {
  if (err instanceof Shown) return err;
  if (err.graph === 404) return notInside();
  if (err.graph === 403 || err.graph === 401) return new Shown(502, "OneDrive refused the app. An owner may need to connect it again.");
  if (err.graph === 423) return new Shown(409, "That file is locked in OneDrive. Try again in a moment.");
  if (err.graph === 429 || err.graph === 503) return new Shown(503, "OneDrive is busy. Try again in a minute.");
  if (err.graph === 507) return new Shown(507, "The OneDrive is full.");
  return new Shown(500, "Something went wrong with OneDrive. Please try again.");
}

// ------------------------------------------------------------ the one folder

const folders = new Map();   // id -> { at, item }: folders looked up in the last minute
async function folderItem(id) {
  const kept = folders.get(id);
  if (kept && Date.now() - kept.at < FOLDER_CACHE_MS) return kept.item;
  const item = await graph(`/items/${encodeURIComponent(id)}?$select=id,name,folder,webUrl,parentReference,remoteItem,package`);
  if (item.folder) {
    if (folders.size > 500) folders.clear();
    folders.set(id, { at: Date.now(), item });
  }
  return item;
}

// Follows an item's parents up to the app's folder. Returns the folders on the
// way, from that folder down to the item itself; throws if it never gets there.
async function insideFolder(id) {
  const root = conn.folder;
  if (typeof id !== "string" || !ITEM_ID.test(id)) throw notInside();
  const path = [];
  let at = id;
  for (let i = 0; i < MAX_DEPTH; i++) {
    let item;
    try {
      item = await folderItem(at);
    } catch (err) {
      // Above or beside its folder the app has no access at all.
      if (at !== root && (err.graph === 403 || err.graph === 404 || err.graph === 400)) throw notInside();
      throw err;
    }
    path.unshift(item);
    if (at === root) return path;
    at = item.parentReference && item.parentReference.id;
    if (!at) break;
  }
  throw notInside();
}

async function uploadFolder(id) {
  const path = await insideFolder(id || conn.folder);
  if (!path[path.length - 1].folder) throw notInside();
  return path[path.length - 1].id;
}

const person = (who) => (who && who.user && (who.user.displayName || who.user.email)) || "";

async function childrenOf(id) {
  const found = [];
  let next = `/items/${encodeURIComponent(id)}/children?$top=${PAGE}&$select=id,name,size,folder,file,package,remoteItem,webUrl,createdBy,lastModifiedDateTime`;
  while (next && found.length < MAX_ITEMS) {
    const page = await graph(next);
    found.push(...(page.value || []));
    next = page["@odata.nextLink"];
  }
  return { found: found.slice(0, MAX_ITEMS), more: Boolean(next) || found.length > MAX_ITEMS };
}

async function list(who, folderId) {
  const id = folderId || conn.folder;
  if (typeof id !== "string" || !ITEM_ID.test(id)) throw notInside();
  // Asked together to save time; nothing is returned unless insideFolder() agrees.
  const [path, { found, more }] = await Promise.all([insideFolder(id), childrenOf(id)]);
  if (!path[path.length - 1].folder) throw notInside();
  return {
    path: path.map((f) => ({ id: f.id, name: f.name })),
    webUrl: path[path.length - 1].webUrl || "",
    more,
    items: await forPage(who, found),
  };
}

// What the page needs to know about each item.
async function forPage(who, found) {
  // OneDrive names the connected account for everything added or copied here, so
  // look for our own record of the staff member.
  const ours = found.filter((f) => f.file);
  const by = new Map();
  const mine = new Set();
  if (ours.length) {
    const db = admin.firestore();
    const docs = await db.getAll(...ours.map((f) => db.doc(`onedriveUploads/${f.id}`)));
    for (const d of docs) {
      if (!d.exists) continue;
      by.set(d.id, d.get("name") || d.get("email"));
      if (d.get("email") === who.email) mine.add(d.id);
    }
  }
  return found.map((f) => ({
    id: f.id,
    name: f.name,
    // "other": a OneNote notebook, or a shortcut to a folder kept elsewhere,
    // which only opens in OneDrive.
    type: f.remoteItem || f.package ? "other" : f.folder ? "folder" : "file",
    size: f.folder ? null : f.size || 0,
    count: f.folder ? f.folder.childCount ?? null : null,
    modified: f.lastModifiedDateTime || "",
    by: by.get(f.id) || person(f.createdBy),
    mine: mine.has(f.id),   // uploaded here by whoever is asking
    webUrl: f.webUrl || "",
  }));
}

// ------------------------------------------------------------ search

// Everything in the app's folder and its subfolders, read folder by folder from
// that folder down, so nothing outside it can turn up. Microsoft's own search
// isn't used: it covers the whole OneDrive and can miss new files for a while.
let tree = null;   // { key, at, promise }: kept a minute, so typing on doesn't read it all again
const forgetTree = () => { tree = null; };

function wholeTree() {
  const key = `${conn.id} ${conn.folder}`;
  if (tree && tree.key === key && Date.now() - tree.at < SEARCH_CACHE_MS) return tree.promise;
  const mine = { key, at: Date.now(), promise: readTree() };
  mine.promise.catch(() => { if (tree === mine) tree = null; });
  tree = mine;
  return mine.promise;
}

async function readTree() {
  const until = Date.now() + SEARCH_MS;
  const root = await folderItem(conn.folder);
  const all = [];
  let partial = false;
  let looked = 0;
  let level = [{ id: root.id, where: [{ id: root.id, name: root.name }] }];
  while (level.length) {
    const deeper = [];
    const queue = [...level];
    const reader = async () => {
      for (let at = queue.shift(); at; at = queue.shift()) {
        if (++looked > SEARCH_FOLDERS || all.length >= SEARCH_ITEMS || Date.now() > until || at.where.length > MAX_DEPTH) { partial = true; return; }
        let got;
        try {
          got = await childrenOf(at.id);
        } catch (err) {
          if (err.graph === 404 && at.id !== root.id) continue;   // deleted meanwhile
          throw err;
        }
        if (got.more) partial = true;
        for (const item of got.found) {
          all.push({ item, where: at.where });
          if (item.folder && !item.remoteItem) deeper.push({ id: item.id, where: [...at.where, { id: item.id, name: item.name }] });
        }
      }
    };
    await Promise.all(Array.from({ length: SEARCH_AT_ONCE }, reader));
    level = partial && (looked > SEARCH_FOLDERS || all.length >= SEARCH_ITEMS || Date.now() > until) ? [] : deeper;
  }
  return { all, partial };
}

const plain = (text) => String(text || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Files and folders whose name has every word typed, newest first.
async function search(who, text) {
  const words = plain(typeof text === "string" ? text.slice(0, 100) : "").split(/\s+/).filter(Boolean);
  if (!words.length) throw new Shown(400, "Type a name to search for.");
  const { all, partial } = await wholeTree();
  const found = all.filter(({ item }) => { const name = plain(item.name); return words.every((w) => name.includes(w)); })
    .sort((a, b) => String(b.item.lastModifiedDateTime || "").localeCompare(String(a.item.lastModifiedDateTime || "")));
  const first = found.slice(0, MAX_FOUND);
  const items = await forPage(who, first.map((f) => f.item));
  return { items: items.map((item, i) => ({ ...item, where: first[i].where })), total: found.length, partial };
}

// The first folder. If it was deleted in OneDrive, Microsoft makes a new one.
async function listOrRenew(who, folderId) {
  try {
    return await list(who, folderId);
  } catch (err) {
    if (folderId || err.graph !== 404) throw err;
    const folder = await appFolder(await graphToken());
    if (folder === conn.folder) throw err;
    const { id } = conn;
    await admin.firestore().runTransaction(async (t) => {
      const snap = await t.get(authDoc("account"));
      if (snap.exists && snap.get("id") === id) t.update(authDoc("account"), { folder });
    });
    await loadConnection();
    return list(who, "");
  }
}

// A download address that needs no sign-in and stops working by itself (about an hour).
async function link(id) {
  const path = await insideFolder(id);
  if (path[path.length - 1].folder) throw notInside();
  const item = await graph(`/items/${encodeURIComponent(id)}`);
  const url = item["@microsoft.graph.downloadUrl"];
  if (!url) throw new Shown(409, "This one can't be downloaded. Open it in OneDrive instead.");
  return { url, name: item.name };
}

// A file to show on the page itself, sent through here because Microsoft's download
// addresses only save files: PDFs and text as they are, Office files turned into a
// PDF by OneDrive, and photos browsers can't show (HEIC, TIFF) as a JPEG. The type
// sent is always one of these, never the file's own.
const VIEWS = [
  [/\.pdf$/i, "pdf", "application/pdf"],
  [/\.(docx?|xlsx?|xlsm|pptx?|ppsx?|odt|ods|odp|rtf)$/i, "office", "application/pdf"],
  [/\.(heic|heif|tiff?)$/i, "photo", "image/jpeg"],
  [/\.(txt|csv|md|log|json)$/i, "text", "text/plain; charset=utf-8"],
];
const cantShow = () => new Shown(415, "This file can't be shown here. Download it to open it.");

// `photos`: every photo as a JPEG, not just those browsers can't show (for Tandem).
async function openView(id, { most = VIEW_MAX, photos = false } = {}) {
  const path = await insideFolder(id);
  if (path[path.length - 1].folder) throw notInside();
  const at = `/items/${encodeURIComponent(id)}`;
  const item = await graph(at);
  const photo = photos && /\.(jpe?g|png|webp|gif|bmp)$/i.test(item.name) ? [0, "photo", "image/jpeg"] : [];
  const [, kind, type] = VIEWS.find(([test]) => test.test(item.name)) || photo;
  if (!kind || item.remoteItem || item.package) throw cantShow();
  if (item.size > (kind === "text" ? Math.min(most, TEXT_MAX) : kind === "photo" ? VIEW_MAX : most)) throw new Shown(413, "This file is too large to show here. Download it to open it.");
  let got;
  if (kind === "office") {
    try {
      got = await graph(`${at}/content?format=pdf`, { raw: true });
    } catch (err) {
      if ([400, 406, 415, 422, 500, 501].includes(err.graph)) { console.warn("OneDrive: couldn't make a PDF", err.message); throw cantShow(); }
      throw err;
    }
  } else {
    let url = item["@microsoft.graph.downloadUrl"];
    if (kind === "photo") {
      const sizes = await graph(`${at}/thumbnails?$select=${photos ? "c1600x1600" : "c2400x2400"}`);
      const size = (sizes.value && sizes.value[0]) || {};
      url = (size.c1600x1600 || size.c2400x2400 || {}).url;
    }
    if (!url) throw cantShow();
    got = await fetch(url);
    if (!got.ok) throw new Error(`OneDrive file ${got.status}`);
  }
  return { name: item.name, type, got };
}

async function view(id, res) {
  const { type, got } = await openView(id);
  res.set("Content-Type", type);
  res.set("X-Content-Type-Options", "nosniff");
  await pipeline(Readable.fromWeb(got.body), res);
}

// ------------------------------------------------------------ uploads

// OneDrive refuses these characters and names, so they're swapped rather than
// failing the upload.
function cleanName(raw) {
  const name = String(raw || "").normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "").replace(/["*:<>?/\\|]/g, "-").replace(/_vti_/gi, "-vti-")
    .replace(/^~\$/, "").trim().replace(/\.+$/, "").trim();
  if (!name) throw new Shown(400, "That name can't be used. Try another.");
  if (/^(con|prn|aux|nul|com\d|lpt\d|desktop\.ini|\.lock)(\.|$)/i.test(name)) return `file-${name}`;
  if (name.length <= 180) return name;
  const ext = (name.match(/\.[^.]{1,12}$/) || [""])[0];
  return name.slice(0, 180 - ext.length) + ext;
}

const uploadsDoc = (id) => admin.firestore().doc(`onedriveUploads/${id}`);
const sessionDoc = (id) => admin.firestore().doc(`onedriveSessions/${id}`);

// The file is already saved in OneDrive by now, so a failure here only loses the name.
async function recordUpload(who, item) {
  forgetTree();
  try {
    await uploadsDoc(item.id).set({ email: who.email, name: who.name, file: item.name, at: admin.firestore.FieldValue.serverTimestamp() });
  } catch (err) {
    console.error("OneDrive: couldn't record who uploaded", item.id, String(err));
  }
  return { id: item.id, name: item.name };
}

async function putSmall(who, { folder, name, body }) {
  if (body.length > SIMPLE_MAX) throw new Shown(413, "That file is too large to send in one piece.");
  const parent = await uploadFolder(folder);
  const item = await graph(
    `/items/${encodeURIComponent(parent)}:/${encodeURIComponent(cleanName(name))}:/content?@microsoft.graph.conflictBehavior=rename`,
    { method: "PUT", body, headers: { "Content-Type": "application/octet-stream" } },
  );
  return { done: await recordUpload(who, item) };
}

async function newFolder({ folder, name }) {
  const parent = await uploadFolder(folder);
  try {
    const item = await graph(`/items/${encodeURIComponent(parent)}/children`, {
      method: "POST", json: { name: cleanName(name), folder: {}, "@microsoft.graph.conflictBehavior": "fail" },
    });
    forgetTree();
    return { id: item.id, name: item.name };
  } catch (err) {
    if (err.graph === 409) throw new Shown(409, "There's already something with that name in this folder.");
    throw err;
  }
}

// Deleting, and moving out of a folder: Edit only for files that account uploaded here.
async function mayTakeAway(who, item, verb) {
  if (who.level >= 2) return;
  const added = item.folder ? null : await uploadsDoc(item.id).get();
  if (!added || !added.exists || added.get("email") !== who.email) {
    throw new Shown(403, `Your account can only ${verb} files it uploaded here.`);
  }
}

// The item to copy or move and the folder it goes to, both checked to be inside
// the app's folder.
async function fromTo(id, to) {
  const [from, dest] = await Promise.all([insideFolder(id), insideFolder(to || conn.folder)]);
  const item = from[from.length - 1];
  const target = dest[dest.length - 1];
  if (item.id === conn.folder || item.remoteItem || item.package || !target.folder || target.remoteItem) throw notInside();
  if (dest.some((f) => f.id === item.id)) throw new Shown(409, "A folder can't go inside itself.");
  return { item, target };
}

async function nameTaken(parent, name) {
  try {
    await graph(`/items/${encodeURIComponent(parent)}:/${encodeURIComponent(name)}?$select=id`);
    return true;
  } catch (err) {
    if (err.graph === 404) return false;
    throw err;
  }
}

const taken = () => new Shown(409, "There's already something with that name in that folder.");
async function mayMove(who, id, to) {
  const { item, target } = await fromTo(id, to);
  await mayTakeAway(who, item, "move");
  if (item.parentReference && item.parentReference.id === target.id) throw new Shown(409, "It's already in that folder.");
  if (await nameTaken(target.id, item.name)) throw taken();
  return { item, target };
}

async function move(who, { id, to }) {
  const { item, target } = await mayMove(who, id, to);
  try {
    await graph(`/items/${encodeURIComponent(item.id)}`, {
      method: "PATCH", json: { parentReference: { id: target.id }, "@microsoft.graph.conflictBehavior": "fail" },
    });
  } catch (err) {
    if (err.graph === 409) throw taken();
    throw err;
  }
  console.log("OneDrive: moved", JSON.stringify({ id: item.id, name: item.name, to: target.id, by: who.email }));
  folders.clear();
  forgetTree();
  return { ok: true };
}

// "Quote.pdf", or "Quote (1).pdf" and so on when that's taken. Worked out here
// because personal OneDrives can't be asked to rename a copy.
async function freeName(parent, item) {
  const ext = item.folder ? "" : (item.name.match(/.(\.[^.]{1,12})$/) || ["", ""])[1];
  const base = item.name.slice(0, item.name.length - ext.length);
  for (let n = 0; n < 50; n++) {
    const name = n ? `${base} (${n})${ext}` : item.name;
    if (!(await nameTaken(parent, name))) return name;
  }
  throw new Shown(409, "There are already many copies of this in that folder.");
}

// OneDrive copies in the background and gives an address that says how it's going.
async function copy(who, { id, to }) {
  const { item, target } = await fromTo(id, to);
  const name = await freeName(target.id, item);
  const drive = target.parentReference && target.parentReference.driveId;
  const started = await graph(`/items/${encodeURIComponent(item.id)}/copy`, {
    method: "POST", raw: true, json: { name, parentReference: { id: target.id, ...(drive ? { driveId: drive } : {}) } },
  });
  forgetTree();
  const address = started.headers.get("Location") || "";
  const until = Date.now() + COPY_MS;
  for (let pause = 400; /^https:\/\//.test(address) && Date.now() < until; pause = Math.min(3000, pause * 1.5)) {
    await wait(pause);
    // The address carries its own permission: no Authorization header.
    const res = await fetch(address, { redirect: "manual" }).catch(() => null);
    if (!res || res.status === 429 || res.status >= 500) continue;
    const state = res.status === 303 ? { status: "completed" } : await res.json().catch(() => ({}));
    if (state.status === "completed") {
      forgetTree();
      // The copy counts as this person's file, like an upload.
      if (!item.folder && ITEM_ID.test(state.resourceId || "")) await recordUpload(who, { id: state.resourceId, name });
      return { name };
    }
    if (/^(failed|deleteFailed|cancelled)$/i.test(state.status || "") || res.status >= 400) {
      console.error("OneDrive: copy failed", res.status, state.status, (state.error && state.error.code) || "");
      throw new Shown(502, "OneDrive couldn't copy it. Please try again.");
    }
  }
  return { name, pending: true };   // a large one: OneDrive carries on by itself
}

// To the OneDrive's recycle bin, a folder with everything in it.
async function mayDelete(who, id) {
  const path = await insideFolder(id);
  const item = path[path.length - 1];
  if (item.id === conn.folder) throw notInside();   // the app's own folder
  await mayTakeAway(who, item, "delete");
  return item;
}

async function remove(who, id) {
  const item = await mayDelete(who, id);
  await graph(`/items/${encodeURIComponent(item.id)}`, { method: "DELETE" });
  // OneDrive only knows the connected account, so this is the record of who did it.
  console.log("OneDrive: deleted", JSON.stringify({ id: item.id, name: item.name, by: who.email }));
  folders.clear();
  forgetTree();
  await uploadsDoc(item.id).delete().catch(() => {});
  return { ok: true };
}

async function startLarge(who, { folder, name, size }) {
  if (!Number.isInteger(size) || size <= 0) throw new Shown(400, "That file is empty.");
  if (size > MAX_SIZE) throw new Shown(413, "Files can be up to 2 GB here. Add larger ones in OneDrive.");
  const parent = await uploadFolder(folder);
  const made = await graph(`/items/${encodeURIComponent(parent)}:/${encodeURIComponent(cleanName(name))}:/createUploadSession`, {
    method: "POST", json: { item: { "@microsoft.graph.conflictBehavior": "rename" } },
  });
  const id = crypto.randomBytes(18).toString("hex");
  await sessionDoc(id).set({ email: who.email, uploadUrl: made.uploadUrl, size, createdAt: admin.firestore.Timestamp.now() });
  clearOldSessions().catch((err) => console.warn("OneDrive: couldn't clear old uploads", String(err)));
  return { session: id };
}

// Abandoned and finished uploads' records (Microsoft drops unfinished ones itself).
async function clearOldSessions() {
  const before = admin.firestore.Timestamp.fromMillis(Date.now() - SESSION_KEEP_MS);
  const old = await admin.firestore().collection("onedriveSessions").where("createdAt", "<", before).limit(20).get();
  await Promise.all(old.docs.map((d) => d.ref.delete()));
}

async function ownSession(who, id) {
  const snap = typeof id === "string" && /^[0-9a-f]{36}$/.test(id) ? await sessionDoc(id).get() : null;
  if (!snap || !snap.exists || snap.get("email") !== who.email) throw new Shown(404, "That upload has ended. Please upload the file again.");
  return { ref: snap.ref, ...snap.data() };
}

const startOf = (ranges) => Number(String((ranges || [])[0] || "").split("-")[0]) || 0;

// Where Microsoft wants the upload to go on from.
async function nextByte(s) {
  const res = await fetch(s.uploadUrl);
  if (!res.ok) throw new Shown(404, "That upload has ended. Check the list, and upload the file again if it isn't there.");
  return startOf((await res.json()).nextExpectedRanges);
}

async function putChunk(who, { session, offset, body }) {
  const s = await ownSession(who, session);
  if (s.done) return { done: s.done };   // its last reply was lost on the way
  if (!Number.isInteger(offset) || offset < 0 || offset >= s.size || offset % CHUNK || body.length !== Math.min(CHUNK, s.size - offset)) {
    throw new Shown(400, "That part of the file didn't arrive whole.");
  }
  // The address already carries its own permission: no Authorization header.
  const res = await fetch(s.uploadUrl, {
    method: "PUT",
    headers: { "Content-Range": `bytes ${offset}-${offset + body.length - 1}/${s.size}`, "Content-Type": "application/octet-stream" },
    body,
  });
  if (res.status === 202) return { next: startOf((await res.json()).nextExpectedRanges) };
  if (res.status === 200 || res.status === 201) {
    const done = await recordUpload(who, await res.json());
    await s.ref.update({ done, uploadUrl: admin.firestore.FieldValue.delete() });
    return { done };
  }
  if (res.status === 416) return { next: await nextByte(s) };   // it already has this part
  if (res.status === 404) throw new Shown(404, "That upload has ended. Check the list, and upload the file again if it isn't there.");
  console.error("OneDrive: upload part refused", res.status);
  if (res.status === 507) throw new Shown(507, "The OneDrive is full.");
  throw new Shown(503, "OneDrive didn't take that part.");
}

async function cancel(who, session) {
  const s = await ownSession(who, session);
  if (s.uploadUrl) await fetch(s.uploadUrl, { method: "DELETE" }).catch(() => {});
  await s.ref.delete();
  return { ok: true };
}

// ------------------------------------------------------------ who's asking

// The signed-in staff member and their level on the OneDrive page (0 view,
// 1 edit, 2 edit + delete), or null. Like can("onedrive") in admin.js.
async function staff(req) {
  const m = (req.get("Authorization") || "").match(/^Bearer (.+)$/);
  if (!m) return null;
  let t;
  try {
    t = await admin.auth().verifyIdToken(m[1]);
  } catch {
    return null;
  }
  const email = (t.email || "").toLowerCase();
  if (!email) return null;
  if (OWNER_EMAILS.includes(email)) return { email, name: t.name || "", level: 2, owner: true };
  const snap = await admin.firestore().doc(`staffRoles/${email}`).get();
  const level = snap.exists ? LEVELS.indexOf((snap.get("access") || {}).onedrive) : -1;
  return { email, name: (snap.exists && snap.get("name")) || t.name || "", level };
}

// POST, with the Firebase ID token. JSON: { action, … }:
//   "connect" { returnTo }            -> { url }             (owners)
//   "list"   { folder? }              -> { path, items, more, webUrl, account (owners) }
//   "search" { text }                 -> { items (each with `where`, its folders), total, partial }
//   "link"   { id }                   -> { url, name }
//   "view"   { id }                   -> the file itself, to show on the page (view())
//   "folder" { folder?, name }        -> { id, name }         (Edit; a new folder inside `folder`)
//   "delete" { id }                   -> { ok }               (Edit: own uploads; Edit + delete: any)
//   "copy"   { id, to }               -> { name, pending? }   (Edit; into the folder `to`, "" = the first one)
//   "move"   { id, to }               -> { ok }               (Edit: own uploads; Edit + delete: any)
//   "start"  { folder?, name, size }  -> { session }          (Edit)
//   "cancel" { session }              -> { ok }               (Edit)
// The file itself is the body (application/octet-stream), the rest in the address (Edit):
//   ?action=put&folder=&name=         -> { done: { id, name } }
//   ?action=chunk&session=&offset=    -> { next } or { done }
// Errors are { error }, with connect: true when an owner needs to connect OneDrive.
// GET is only Microsoft sending an owner back after signing in (finishConnect()).
async function handle(req, res) {
  res.set("Cache-Control", "no-store");
  if (!admin.apps.length) admin.initializeApp();
  if (req.method === "GET" && req.query.state) return finishConnect(req, res);
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  try {
    const who = await staff(req);
    if (!who) return res.status(401).json({ error: "Please sign in again." });
    if (who.level < 0) return res.status(403).json({ error: "Your account doesn't have the OneDrive page. An owner can turn it on in Settings → Accounts." });

    const raw = req.is("application/octet-stream");
    const ask = raw ? req.query : req.body || {};
    const action = ask.action;
    if (!raw && action === "connect") return res.json(await connect(who, ask.returnTo));
    await loadConnection();
    if (!raw && action === "list") {
      const got = await listOrRenew(who, ask.folder);
      return res.json(who.owner ? { ...got, account: conn.account } : got);
    }
    if (!raw && action === "search") return res.json(await search(who, ask.text));
    if (!raw && action === "link") return res.json(await link(ask.id));
    if (!raw && action === "view") return await view(ask.id, res);

    if (who.level < 1) return res.status(403).json({ error: "Your account can view files here but not add to them." });
    if (!raw && action === "folder") return res.json(await newFolder(ask));
    if (!raw && action === "delete") return res.json(await remove(who, ask.id));
    if (!raw && action === "copy") return res.json(await copy(who, ask));
    if (!raw && action === "move") return res.json(await move(who, ask));
    if (!raw && action === "start") return res.json(await startLarge(who, ask));
    if (!raw && action === "cancel") return res.json(await cancel(who, ask.session));
    const body = req.rawBody || Buffer.alloc(0);
    if (raw && action === "put") return res.json(await putSmall(who, { folder: ask.folder, name: ask.name, body }));
    if (raw && action === "chunk") return res.json(await putChunk(who, { session: ask.session, offset: Number(ask.offset), body }));
    return res.status(400).json({ error: "Unknown request" });
  } catch (err) {
    if (!(err instanceof Shown)) console.error("OneDrive:", err.message);
    if (res.headersSent) return res.destroy();   // part of a file was already sent
    const shown = shownError(err);
    return res.status(shown.status).json({ error: shown.message, ...(shown.connect ? { connect: true } : {}) });
  }
}

exports.onedrive = onRequest(
  // The secret by name, not defineSecret(): until it's set, only deploying this
  // function fails, not the others.
  { secrets: ["ONEDRIVE_CLIENT_SECRET"], region: "us-central1", invoker: "public", maxInstances: 5, concurrency: 20, memory: "512MiB", timeoutSeconds: 120, cors: ALLOWED_ORIGINS },
  handle,
);
// For Tandem (onedrive-tools.js): the same actions and checks. ready() comes first.
exports.drive = {
  shownError, search, newFolder, copy, move, remove, mayMove, mayDelete, list: listOrRenew,
  // Connected, with nothing remembered: the OneDrive page runs in another function.
  async ready() { await loadConnection(); folders.clear(); forgetTree(); },
  // An item as it is now, with its folders from the first one down.
  async look(id) {
    const path = await insideFolder(id || conn.folder);
    const item = path[path.length - 1];
    return {
      id: item.id, name: item.name, folder: Boolean(item.folder), count: item.folder ? item.folder.childCount ?? null : null,
      parent: (item.parentReference && item.parentReference.id) || "", path: path.map((f) => ({ id: f.id, name: f.name })),
    };
  },
  // A file's content, at most `most` bytes: PDF, JPEG or text.
  async read(id, most) {
    const { name, type, got } = await openView(id, { photos: true });
    const parts = [];
    let size = 0;
    for await (const part of got.body) {
      size += part.length;
      if (size > most) return { name, tooBig: true };
      parts.push(part);
    }
    return { name, type, data: Buffer.concat(parts) };
  },
  // A whole file at once, in parts when it's large.
  async save(who, { folder, name, body }) {
    if (body.length <= SIMPLE_MAX) return (await putSmall(who, { folder, name, body })).done;
    const { session } = await startLarge(who, { folder, name, size: body.length });
    for (let offset = 0; offset < body.length;) {
      const got = await putChunk(who, { session, offset, body: body.subarray(offset, offset + CHUNK) });
      if (got.done) return got.done;
      if (!(got.next > offset)) break;
      offset = got.next;
    }
    throw new Shown(503, "OneDrive didn't take the whole file. Please try again.");
  },
};
exports.internals = { handle, CHUNK };   // for tests
