// OneDrive for the Tandem connector (mcp.js), only with the stock key: what in-house
// Tandem can do there (onedrive-tools.js), through the same checks and the same one folder.
//
// The connector doesn't know who's asking, so it works like an account with Edit + delete,
// and files it adds are recorded as the "Tandem connector"'s.
//
// Moving and deleting take two calls. preview() changes nothing in OneDrive and keeps what
// would happen under an id; change() takes only that id, so what's done is exactly what was
// previewed, once, within an hour. Asking the person in between is up to the app: the server
// can't see that. The previews are in connectorRequests/drive-…, function-only (no rule;
// keep it that way).
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { drive } = require("./onedrive");
const { driveTools, prepareDrive, carryOut, withDrive, reason, idsFrom } = require("./onedrive-tools");

const CONNECTOR = { email: "tandem-connector", name: "Tandem connector", levels: { onedrive: "delete" } };
const WHO = { email: CONNECTOR.email, name: CONNECTOR.name, level: 2 };
const PREVIEW_MS = 60 * 60 * 1000;
const MAX_READ = 12 * 1024 * 1024;       // all files read in one call
const MAX_TEXT = 60000;                  // characters given from one file
const MAX_SAVE = 7 * 1024 * 1024;        // a file sent in one call

const requests = () => admin.firestore().collection("connectorRequests");

// The tools Tandem has that work the same here: list, search, new folder, copy.
async function run(name, input) {
  return driveTools(CONNECTOR, { changed: new Set() }).find((t) => t.name === name).run(input);
}

// PDFs as their text: apps on the other end can't all open a file inside an answer.
async function pdfText(data) {
  const { extractText } = await import("unpdf");
  const { text, totalPages } = await extractText(new Uint8Array(data), { mergePages: false });
  return { pages: totalPages, text: text.map((t, i) => (t.trim() ? `[Page ${i + 1}]\n${t.trim()}` : "")).filter(Boolean).join("\n\n") };
}

async function read(ids) {
  const text = (t) => ({ type: "text", text: t });
  let left = MAX_READ;
  const got = await withDrive(async () => {
    const blocks = [];
    for (const id of idsFrom(ids).slice(0, 5)) {
      try {
        const file = await drive.read(id, left);
        const label = `File "${file.name}" (id ${id})`;
        if (file.tooBig) { blocks.push(text(`${label} wasn't read: over 12 MB with the others. Open it on the OneDrive page.`)); continue; }
        left -= file.data.length;
        if (file.type === "image/jpeg") { blocks.push(text(`${label}:`), { type: "image", data: file.data.toString("base64"), mimeType: "image/jpeg" }); continue; }
        let body, note = "";
        if (file.type === "application/pdf") {
          const pdf = await pdfText(file.data).catch((err) => { console.error("Connector OneDrive: PDF text", err.message); return null; });
          if (!pdf || !pdf.text) { blocks.push(text(`${label} has no text to read (probably a scan). Open it on the OneDrive page, or ask Tandem on the admin page.`)); continue; }
          body = pdf.text;
          note = `, ${pdf.pages} page${pdf.pages === 1 ? "" : "s"}, text only`;
        } else body = file.data.toString("utf8");
        blocks.push(text(`${label}${note}${body.length > MAX_TEXT ? ", only the first part" : ""}:\n${body.slice(0, MAX_TEXT)}`));
      } catch (err) {
        blocks.push(text(`File ${id} couldn't be read: ${reason(err)}`));
      }
    }
    return blocks;
  });
  return typeof got === "string" ? [text(got)] : got;
}

async function save({ name, folderId, text, base64 }) {
  if ((text === undefined) === (base64 === undefined)) return { saved: false, message: "Give either text or base64." };
  if (base64 !== undefined && !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(base64)) return { saved: false, message: "That isn't base64." };
  const body = text !== undefined ? Buffer.from(text, "utf8") : Buffer.from(base64, "base64");
  if (!body.length) return { saved: false, message: "That file is empty." };
  if (body.length > MAX_SAVE) return { saved: false, message: "Over 7 MB. Upload it on the OneDrive page." };
  const got = await withDrive(async () => ({ saved: true, file: await drive.save(WHO, { folder: folderId || "", name, body }) }));
  return typeof got === "string" ? { saved: false, message: got } : got;
}

async function preview({ action, ids, toFolderId }) {
  const got = await prepareDrive(CONNECTOR, `onedrive_${action}`, { ids, toFolderId });
  if (got.error) return { canSave: false, message: got.error };
  const previewId = crypto.randomUUID();
  await requests().doc(`drive-${previewId}`).set({ kind: "onedrive", pending: got.pending, at: admin.firestore.FieldValue.serverTimestamp(), by: CONNECTOR.name });
  return { canSave: true, previewId, showThePerson: got.text };
}

async function change({ previewId }) {
  const ref = requests().doc(`drive-${previewId}`);
  // Taken before anything happens, so a repeated call can't do it twice.
  const was = await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { stop: { saved: false, reason: "no_preview", message: "There's no preview with that id, so nothing was changed. Preview it first." } };
    const d = snap.data();
    if (d.result) return { stop: { ...d.result, alreadySaved: true } };
    if (d.started) return { stop: { saved: false, reason: "already_started", message: "This change was already started and may be finished. List the folder to see how it stands." } };
    if (Date.now() - d.pending.at > PREVIEW_MS) return { stop: { saved: false, reason: "expired", message: "That preview is over an hour old, so nothing was changed. Preview it and ask again." } };
    tx.update(ref, { started: true });
    return { pending: d.pending };
  });
  if (was.stop) return was.stop;
  const { done, failed } = await carryOut(CONNECTOR, was.pending);
  const result = {
    saved: done.length > 0, action: was.pending.action, done,
    ...(was.pending.action === "move" ? { to: was.pending.toText } : done.length ? { note: "In OneDrive's recycle bin, where it can be restored for a while." } : {}),
    notDone: failed,
  };
  await ref.update({ result });
  return result;
}

module.exports = { run, read, save, preview, change };
