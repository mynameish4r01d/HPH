// Tandem and the admin page's OneDrive page (onedrive.js): the same files, through
// the same checks. Everything stays inside the app's one folder, and each person's
// own level on that page (Accounts) decides what he can do for them:
//   View           find, list and read files
//   Edit           also add folders, save chat attachments and copy; move and delete
//                  only files that person added
//   Edit + delete  move and delete anything (owners too)
//
// Moving and deleting never happen straight away: like deleting in planner.js,
// tangee.js stops his turn (prepareDrive), the pop-up asks "Delete …?" or "Move …?",
// and only a plain yes in the next message does it (resolveDrive), after checking
// access and the files again. Copying, new folders and uploads take nothing away and
// never replace a file, so he does those when asked.
const admin = require("firebase-admin");
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");
const { drive } = require("./onedrive");

const BUCKET = "hphrenewable-7c146.firebasestorage.app";
const MAX_SHOWN = 200;                  // items given to Claude from one folder
const MAX_AT_ONCE = 20;                 // files moved, copied or deleted in one go
const MAX_READ = 12 * 1024 * 1024;      // all files read in one reply (shared with quotes.js)
const MAX_SAVE = 50 * 1024 * 1024;      // largest chat attachment saved to OneDrive
const PENDING_MS = 60 * 60 * 1000;      // a question expires after an hour
const ROOT = "OneDrive";                // what the first folder is called on the page

// 0 view, 1 edit, 2 edit + delete, -1 no access (as `level` in onedrive.js).
const LEVELS = ["view", "edit", "delete"];
const driveLevel = (person) => (person.owner ? 2 : LEVELS.indexOf((person.levels || {}).onedrive));
const whoIs = (person) => ({ email: person.email, name: person.name || "", level: driveLevel(person), owner: person.owner === true });

const cut = (name) => (name.length > 80 ? `${name.slice(0, 79)}…` : name);
const pathText = (path) => [ROOT, ...path.slice(1).map((f) => f.name)].join(" › ");
const idsFrom = (raw) => [...new Set((Array.isArray(raw) ? raw : []).filter((x) => typeof x === "string"))];

function reason(err) {
  const shown = drive.shownError(err);
  if (shown.status === 500) console.error("Tandem OneDrive:", err.message);
  return shown.message;
}
// One tool's work, connected and with nothing remembered from before.
async function withDrive(work) {
  try {
    await drive.ready();
    return await work();
  } catch (err) {
    return `That didn't work: ${reason(err)}`;
  }
}

const itemOut = (f) => ({
  id: f.id, name: f.name, type: f.type === "other" ? "shortcut or notebook (only opens in OneDrive)" : f.type,
  ...(f.type === "file" ? { bytes: f.size } : {}), ...(f.count === null ? {} : { itemsInside: f.count }),
  modified: f.modified, uploadedBy: f.by,
  ...(f.where ? { folder: pathText(f.where), folderId: f.where[f.where.length - 1].id } : {}),
});

async function readOne(id, state) {
  const left = MAX_READ - (state.readBytes || 0);
  const file = await drive.read(id, left);
  if (file.tooBig) return [{ type: "text", text: `"${file.name}" wasn't read: too much for one reply. If it's the only file, it's over 12 MB; say to open it on the OneDrive page.` }];
  state.readBytes = (state.readBytes || 0) + file.data.length;
  const label = `File "${file.name}" (id ${id})`;
  if (file.type === "application/pdf") return [{ type: "text", text: `${label}:` }, { type: "document", title: file.name.slice(0, 200), source: { type: "base64", media_type: "application/pdf", data: file.data.toString("base64") } }];
  if (file.type === "image/jpeg") return [{ type: "text", text: `${label}:` }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: file.data.toString("base64") } }];
  return [{ type: "text", text: `${label}:\n${file.data.toString("utf8").slice(0, 60000)}` }];
}

const DRIVE_CONFIRM = ["onedrive_move", "onedrive_delete"];
const FOLDER_ID = { type: "string", description: "The folder's id from onedrive_list or onedrive_search. Leave it out for the first folder." };
const IDS = { type: "array", items: { type: "string" }, description: `Ids from onedrive_list or onedrive_search, up to ${MAX_AT_ONCE}.` };

function driveTools(person, state) {
  const level = driveLevel(person);
  if (level < 0) return [];
  const who = whoIs(person);
  const tools = [
    betaTool({
      name: "onedrive_list",
      description: "What's in a folder of the team's OneDrive (the admin page's OneDrive page): its path, and each file and folder with its id. Start with no folderId for the first folder.",
      inputSchema: { type: "object", properties: { folderId: FOLDER_ID } },
      run: ({ folderId }) => withDrive(async () => {
        const got = await drive.list(who, folderId || "");
        return JSON.stringify({ path: pathText(got.path), total: got.items.length, ...(got.more ? { note: "Over 2,000 items; only some were read." } : {}), items: got.items.slice(0, MAX_SHOWN).map(itemOut) });
      }),
    }),
    betaTool({
      name: "onedrive_search",
      description: "Find files and folders by name in every folder of the team's OneDrive. All the words must be in the name; it doesn't look inside files. Gives each one's id and folder.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      run: ({ text }) => withDrive(async () => {
        const got = await drive.search(who, text);
        return JSON.stringify({ total: got.total, ...(got.partial ? { note: "Too many files to look through them all, so some may be missing." } : {}), items: got.items.slice(0, 50).map(itemOut) });
      }),
    }),
    betaTool({
      name: "onedrive_read",
      description: "Read files in the team's OneDrive by id (up to 5 at a time, 12 MB in all per reply): PDFs, Word, Excel and PowerPoint files, photos and text. Not video, sound or zip files.",
      inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
      run: ({ ids }) => withDrive(async () => {
        const blocks = [];
        for (const id of idsFrom(ids).slice(0, 5)) {
          try {
            blocks.push(...await readOne(id, state));
          } catch (err) {
            blocks.push({ type: "text", text: `File ${id} couldn't be read: ${reason(err)}` });
          }
        }
        return blocks.length ? blocks : "No ids given.";
      }),
    }),
  ];
  if (level < 1) return tools;
  const changed = () => state.changed.add("onedrive");
  tools.push(
    betaTool({
      name: "onedrive_new_folder",
      description: "Make a new folder in the team's OneDrive. Only when they ask for one.",
      inputSchema: { type: "object", properties: { name: { type: "string" }, parentId: FOLDER_ID }, required: ["name"] },
      run: ({ name, parentId }) => withDrive(async () => {
        const made = await drive.newFolder({ folder: parentId || "", name });
        changed();
        return JSON.stringify({ made });
      }),
    }),
    betaTool({
      name: "onedrive_save_attachments",
      description: "Save files attached in this chat to a folder of the team's OneDrive, by their attachment ids. Only when they ask. A name that's taken gets a number; nothing is replaced.",
      inputSchema: {
        type: "object",
        properties: {
          files: { type: "array", items: { type: "object", properties: { attachmentId: { type: "string" }, name: { type: "string", description: "The file's name with its ending, e.g. \"Quotation - Maria Santos.pdf\"." } }, required: ["attachmentId", "name"] } },
          folderId: FOLDER_ID,
        },
        required: ["files"],
      },
      run: ({ files, folderId }) => withDrive(async () => {
        const saved = [];
        const failed = [];
        for (const f of (Array.isArray(files) ? files : []).slice(0, MAX_AT_ONCE)) {
          const name = String((f && f.name) || "File");
          try {
            if (!/^[a-f0-9]{32}$/.test((f && f.attachmentId) || "")) { failed.push(`${name}: that isn't an attachment from this chat`); continue; }
            // Only this person's own attachments: the path has their signed-in email.
            const stored = admin.storage().bucket(BUCKET).file(`tangeeFiles/${person.email}/${f.attachmentId}`);
            const meta = await stored.getMetadata().then(([m]) => m).catch((err) => { if (err.code === 404) return null; throw err; });
            if (!meta) { failed.push(`${name}: the attachment is no longer here`); continue; }
            if (Number(meta.size) > MAX_SAVE) { failed.push(`${name}: over 50 MB; upload it on the OneDrive page`); continue; }
            const [data] = await stored.download();
            saved.push((await drive.save(who, { folder: folderId || "", name, body: data })).name);
          } catch (err) {
            failed.push(`${name}: ${reason(err)}`);
          }
        }
        if (saved.length) changed();
        return JSON.stringify({ saved, failed });
      }),
    }),
    betaTool({
      name: "onedrive_copy",
      description: "Copy files or folders to another folder of the team's OneDrive. Only when they ask. The originals stay, and a name that's taken gets a number.",
      inputSchema: { type: "object", properties: { ids: IDS, toFolderId: FOLDER_ID }, required: ["ids"] },
      run: ({ ids, toFolderId }) => withDrive(async () => {
        const copied = [];
        const failed = [];
        const all = idsFrom(ids);
        for (const id of all.slice(0, MAX_AT_ONCE)) {
          try {
            const got = await drive.copy(who, { id, to: toFolderId || "" });
            copied.push(got.name + (got.pending ? " (large: OneDrive is still finishing it)" : ""));
          } catch (err) {
            failed.push(`${id}: ${reason(err)}`);
          }
        }
        if (copied.length) changed();
        return JSON.stringify({ copied, failed, ...(all.length > MAX_AT_ONCE ? { note: `Only the first ${MAX_AT_ONCE} were copied.` } : {}) });
      }),
    }),
    // tangee.js stops his turn before these two run.
    betaTool({
      name: "onedrive_move",
      description: "Move files or folders to another folder of the team's OneDrive. Doesn't move straight away: the staff member is asked Yes / No first, and only a yes moves them. Only when they ask, on its own, with everything in one call.",
      inputSchema: { type: "object", properties: { ids: IDS, toFolderId: FOLDER_ID }, required: ["ids"] },
      run: () => "Not moved yet: the staff member is being asked first.",
    }),
    betaTool({
      name: "onedrive_delete",
      description: "Delete files or folders from the team's OneDrive (to its recycle bin). Doesn't delete straight away: the staff member is asked Yes / No first, and only a yes deletes them. Only when they ask, on its own, with everything in one call.",
      inputSchema: { type: "object", properties: { ids: IDS }, required: ["ids"] },
      run: () => "Not deleted yet: the staff member is being asked first.",
    }),
  );
  return tools;
}

const NO_EDIT = "Your account can't change files in OneDrive. An owner can give you Edit on OneDrive in Settings → Accounts.";
const things = (n) => `${n} item${n === 1 ? "" : "s"}`;
const insideText = (f) => (f.folder && f.count !== 0 ? (f.count ? ` and the ${things(f.count)} in it` : " and everything in it") : "");

// He called onedrive_move / onedrive_delete: what to ask, and what to keep until the answer.
async function prepareDrive(person, toolName, input) {
  const action = toolName === "onedrive_delete" ? "delete" : "move";
  if (driveLevel(person) < 1) return { error: NO_EDIT };
  const ids = idsFrom(input && input.ids);
  if (!ids.length) return { error: `There was nothing to ${action}.` };
  if (ids.length > MAX_AT_ONCE) return { error: `That's ${ids.length} items. I can ${action} up to ${MAX_AT_ONCE} at a time, so please pick fewer, or ${action === "delete" ? "delete" : "move"} their folder instead.` };
  const who = whoIs(person);
  let to = null;
  const items = [];
  const problems = [];
  try {
    await drive.ready();
    if (action === "move") to = await drive.look((input && input.toFolderId) || "");
    for (const id of ids) {
      try {
        const f = await drive.look(id);
        if (f.path.slice(0, -1).some((p) => ids.includes(p.id))) continue;   // goes with its folder
        await (action === "move" ? drive.mayMove(who, id, to.id) : drive.mayDelete(who, id));
        items.push({ id, name: f.name, folder: f.folder, count: f.count, parent: f.parent, where: pathText(f.path.slice(0, -1)) });
      } catch (err) {
        problems.push(reason(err));
      }
    }
  } catch (err) {
    return { error: `I couldn't get that ready: ${reason(err)}` };
  }
  if (!items.length) return { error: `I couldn't ${action} ${ids.length === 1 ? "it" : "those"}: ${[...new Set(problems)].join(" ")}` };
  const one = items.length === 1;
  const toText = to ? pathText(to.path) : "";
  const dest = to ? (to.path.length > 1 ? to.name : ROOT) : "";
  const what = one ? `“${cut(items[0].name)}”${action === "delete" ? insideText(items[0]) : ""}` : `these ${items.length} items`;
  const question = action === "delete" ? `Delete ${what} from OneDrive?` : `Move ${what} to “${cut(dest)}”?`;
  const text = [
    items.map((f) => `- ${f.name}${insideText(f)} (in ${f.where})`).join("\n"),
    action === "move" ? `To: ${toText}` : "It goes to OneDrive's recycle bin, where it can be restored for a while.",
    problems.length ? `**Left out (${problems.length}):** ${[...new Set(problems)].join(" ")}` : "",
    question,
  ].filter(Boolean).join("\n\n");
  return {
    ask: [{ question, multi: false, options: action === "delete"
      ? [{ label: "Yes, delete", detail: one ? "" : things(items.length) }, { label: "No, keep", detail: "" }]
      : [{ label: "Yes, move", detail: one ? "" : things(items.length) }, { label: "No, don't", detail: "" }] }],
    text,
    pending: { kind: "onedrive", action, items: items.map(({ id, name, folder, count, parent }) => ({ id, name, folder, count, parent })), to: to ? to.id : "", toText, question, at: Date.now() },
  };
}

// Only a plain yes. "Yes, but not the PDF" isn't one: nothing happens and he asks again.
const YES = /^(yes|y|yep|yup|yeah|sure|ok|okay|correct|confirm(ed)?|go ahead|do it|delete|move|opo|oo|sige)\b/i;
const FILLER = /\b(yes|y|yep|yup|yeah|sure|ok|okay|correct|confirm(ed)?|go ahead|do it|delete|move|opo|oo|sige|po|it|that|them|this|all|please|thanks|thank you|tandem)\b/gi;
function saidYes(content, question) {
  let answer = String(content || "").trim();
  if (question && answer.startsWith(question + "\n")) answer = answer.slice(question.length + 1).trim();
  return YES.test(answer) && !answer.replace(FILLER, "").replace(/[\s.,!👍]+/gu, "");
}

// Does what was agreed to. Also for the connector (onedrive-connector.js).
async function carryOut(person, { action, items, to }) {
  const who = whoIs(person);
  const done = [];
  const failed = [];
  try {
    await drive.ready();
  } catch (err) {
    return { done, failed: items.map((item) => `${item.name} (${reason(err)})`) };
  }
  for (const item of items) {
    try {
      // They said yes to this file, in this place; not to what it has become since.
      const now = await drive.look(item.id);
      if (now.name !== item.name || now.parent !== item.parent || (action === "delete" && now.folder && now.count !== item.count)) {
        failed.push(`${item.name} (it was changed in OneDrive since you asked; ask again)`);
        continue;
      }
      if (action === "delete") await drive.remove(who, item.id);
      else await drive.move(who, { id: item.id, to });
      done.push(item.name);
    } catch (err) {
      failed.push(`${item.name} (${reason(err)})`);
    }
  }
  return { done, failed };
}

async function resolveDrive(person, pending, content, state) {
  if (!pending || !Array.isArray(pending.items) || !["move", "delete"].includes(pending.action) || Date.now() - (pending.at || 0) > PENDING_MS) return null;
  const { action, question } = pending;
  const past = action === "delete" ? "deleted" : "moved";
  if (!saidYes(content, question)) {
    return `Before this message you asked: "${question}". The staff member did not give a plain yes, so nothing was ${past}. If they want it changed, call the tool again so they're asked again.`;
  }
  if (driveLevel(person) < 1) return `The staff member said yes to "${question}", but their account can no longer change OneDrive, so nothing was ${past}.`;
  const { done, failed } = await carryOut(person, pending);
  if (done.length) state.changed.add("onedrive");
  return `The staff member said yes to "${question}".`
    + (done.length ? ` ${action === "delete" ? "Deleted, now in OneDrive's recycle bin" : `Moved to ${pending.toText}`}: ${done.join("; ")}.` : "")
    + (failed.length ? ` Not ${past}: ${failed.join("; ")}.` : "")
    + " Confirm it briefly.";
}

module.exports = { driveTools, prepareDrive, resolveDrive, driveLevel, DRIVE_CONFIRM, carryOut, withDrive, reason, idsFrom };
