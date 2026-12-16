/* ===== Inventory changes by Tandem and the connector =====
   Shared by both: planChanges() checks a list of changes against the current counts and
   saveChanges() writes them, all or none, in one transaction.

   In-house Tandem (functions/tangee.js): change_stock lets Tandem use, add or set stock, and add
   new items, from a message or a photo of a receipt.

   It never saves straight away: tangee.js stops his turn there (prepareStock), the
   person sees every change as "before → after" and is asked Yes / No, and only a plain
   yes in their next message saves (resolveStock). A "yes, but…" saves nothing.
   - All of it or none: one transaction writes every item with its history record, like
     changeStock() / saveItem() in admin/admin.js.
   - If a count changed since the question was asked, nothing is saved and he asks again.
   - Answering twice can't save twice: the records' ids come from the question's id.
   - A receipt number that's already in the history is pointed out before they answer.

   The connector (functions/mcp.js, only with the stock key) keeps nothing between
   requests, so it has no question to wait on. previewStock() saves nothing and returns
   each before → after; the app asks its user, then changeStock() saves, given those
   before counts (refused if any has moved) and a request id (a retry saves once).

   The Admin SDK bypasses the rules, so access (Edit on Inventory) and the limits are
   checked here. Keep the item and history fields in step with isValidInventoryItem /
   isValidInventoryLog in /firestore.rules, and CATEGORIES / UNITS with admin.js. History
   records written here also have viaTangee: true, or viaConnector: true and
   connectorRequest, and, from a receipt, receiptKey.
*/
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");

const STOCK_TOOL = "change_stock";
const CATEGORIES = ["Cables & Wiring", "Connectors", "Major Equipment", "Mounting & Racking", "Grounding Hardware"];
const UNITS = ["pcs", "mtrs"];
const MAX_QTY = 1000000;
const MAX_CHANGES = 40;                // in one question
const PENDING_MS = 60 * 60 * 1000;     // the question expires after an hour

const db = () => admin.firestore();
const LEVEL = { view: 1, edit: 2, delete: 3 };
const inventoryLevel = (person) => (person.owner ? 3 : LEVEL[(person.levels || {}).inventory] || 0);
const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const qtyOf = (d) => (Number.isInteger(d.qty) ? d.qty : 0);
const count = (n) => n.toLocaleString("en-US");
const nameKey = (s) => text(s, 100).toLowerCase();
const receiptKeyOf = (number) => text(number, 60).toUpperCase().replace(/[^A-Z0-9]/g, "");

// What an action does to a count: the new count, or { error }.
function apply(action, before, amount, unit) {
  const next = action === "use" ? before - amount : action === "restock" ? before + amount : amount;
  if (next < 0) return { error: `only ${count(before)} ${unit} left, so ${count(amount)} can't be used` };
  if (next > MAX_QTY) return { error: "that's more than the limit" };
  if (next === before) return { error: `the count is already ${count(before)} ${unit}` };
  return { next };
}

// Earlier stock changes from a receipt with this number.
async function receiptUsed(key) {
  if (key.length < 3) return null;
  const snap = await db().collection("inventoryLog").where("receiptKey", "==", key).limit(50).get();
  if (snap.empty) return null;
  const last = snap.docs.map((d) => d.data()).sort((a, b) => (b.at ? b.at.toMillis() : 0) - (a.at ? a.at.toMillis() : 0))[0];
  const when = last.at ? last.at.toDate().toLocaleDateString("en-PH", { timeZone: "Asia/Manila", month: "long", day: "numeric", year: "numeric" }) : "an earlier date";
  return `${when} by ${last.by}`;
}

// Checks a list of changes against the counts as they are now. Saves nothing. Returns
// the changes that can be made (each with before and after, one per item) and what's
// wrong with the rest, or { error } when there's nothing to check.
async function planChanges(input) {
  const raw = input && Array.isArray(input.changes) ? input.changes : [];
  if (!raw.length) return { error: "There was nothing to change." };
  if (raw.length > MAX_CHANGES) return { error: `That's ${raw.length} changes. I can do up to ${MAX_CHANGES} at a time, so please split it up.` };

  const all = (await db().collection("inventory").get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const byId = new Map(all.map((d) => [d.id, d]));
  const receipt = (input && input.receipt) || {};
  const receiptNo = text(receipt.number, 60);
  const receiptKey = receiptKeyOf(receiptNo);
  const receiptNote = [receiptNo && `Receipt ${receiptNo}`, text(receipt.supplier, 80), text(receipt.date, 30)].filter(Boolean).join(", ");

  const problems = [];
  const lines = new Map();   // one line per item
  for (const c of raw) {
    const fresh = c && c.newItem && !c.itemId ? c.newItem : null;
    const item = fresh ? null : byId.get(String((c && c.itemId) || ""));
    const name = fresh ? text(fresh.name, 100) : item ? text(item.name, 100) : "";
    if (!name) { problems.push("one item wasn't found in the inventory"); continue; }
    const amount = c.amount;
    const action = fresh ? "create" : c.action;
    if (!["use", "restock", "count", "create"].includes(action)) { problems.push(`${name}: it wasn't clear whether to add or subtract`); continue; }
    const zeroOk = action === "count" || action === "create";
    if (!Number.isInteger(amount) || amount < (zeroOk ? 0 : 1) || amount > MAX_QTY) { problems.push(`${name}: the amount has to be a whole number`); continue; }
    let category = "", unit = item ? item.unit || "pcs" : "";
    if (fresh) {
      const same = all.find((d) => nameKey(d.name) === nameKey(name));
      if (same) { problems.push(`${name}: it's already in the inventory, so it can't be added as a new item`); continue; }
      category = CATEGORIES.find((k) => nameKey(k) === nameKey(fresh.category)) || "";
      unit = UNITS.includes(fresh.unit) ? fresh.unit : "";
      if (!category || !unit) { problems.push(`${name}: a new item needs a category and a unit (pcs or mtrs)`); continue; }
    }
    const job = text(c.job, 150);
    const note = [text(c.note, 120), receiptNote].filter(Boolean).join(" · ").slice(0, 300);
    const key = fresh ? "new:" + nameKey(name) : item.id;
    const had = lines.get(key);
    // The same item on two receipt lines is one change; mixed instructions aren't guessed at.
    if (had) {
      if (had.action === action && had.job === job && action !== "count") { had.amount += amount; had.note = had.note || note; }
      else had.clash = true;
      continue;
    }
    lines.set(key, { action, id: item ? item.id : "", name, category, unit, amount, job, note, before: item ? qtyOf(item) : 0 });
  }

  const changes = [];
  for (const l of lines.values()) {
    if (l.clash) { problems.push(`${l.name}: it was listed more than once with different instructions`); continue; }
    if (l.action === "create") {
      if (l.amount > MAX_QTY) { problems.push(`${l.name}: that's more than the limit`); continue; }
      changes.push({ ...l, after: l.amount });
      continue;
    }
    const r = apply(l.action, l.before, l.amount, l.unit);
    if (r.error) problems.push(`${l.name}: ${r.error}`);
    else changes.push({ ...l, after: r.next });
  }
  return { changes, problems, byId, receiptNo, receiptNote, receiptKey, used: await receiptUsed(receiptKey) };
}

async function prepareStock(person, input) {
  if (inventoryLevel(person) < 2) return { error: "Your account can't change the inventory. An owner can give you Edit on Inventory in Settings → Accounts." };
  const plan = await planChanges(input);
  if (plan.error) return plan;
  const { changes, problems, receiptNo, receiptNote, receiptKey, used } = plan;
  if (!changes.length) return { error: `Nothing was changed. ${problems.join("; ")}.` };

  const shown = (c) => (c.action === "create"
    ? `${c.name}: new item, ${count(c.after)} ${c.unit} (${c.category})`
    : `${c.name}: ${count(c.before)} → ${count(c.after)} ${c.unit} (${c.action === "count" ? "count set" : `${c.after > c.before ? "+" : "−"}${count(Math.abs(c.after - c.before))}`}${c.job ? `, for ${c.job.slice(0, 60)}` : ""})`);
  const one = changes.length === 1;
  const question = one ? `Save this stock change? ${shown(changes[0])}` : `Save these ${changes.length} stock changes?`;
  return {
    ask: [{ question, multi: false, options: [{ label: "Yes, save", detail: used ? "Receipt already used once" : "" }, { label: "No, don't", detail: "" }] }],
    text: [
      one ? "" : changes.map((c) => `- ${shown(c)}`).join("\n"),
      receiptNote ? `From: ${receiptNote}.` : "",
      used ? `**Check first:** stock was already changed from a receipt numbered ${receiptNo}, on ${used}. Saving again could count it twice.` : "",
      problems.length ? `**Left out:** ${problems.join("; ")}.` : "",
      question,
    ].filter(Boolean).join("\n\n"),
    pending: { kind: "stock", id: crypto.randomBytes(10).toString("hex"), changes, receiptKey, question, at: Date.now() },
  };
}

// Only a plain yes. "Yes, but make it 5" isn't one: nothing is saved and he asks again.
const YES = /^(yes|y|yep|yup|yeah|sure|ok|okay|correct|confirm(ed)?|go ahead|do it|save|opo|oo|sige)\b/i;
const FILLER = /\b(yes|y|yep|yup|yeah|sure|ok|okay|correct|confirm(ed)?|go ahead|do it|save|opo|oo|sige|po|it|that|them|this|all|please|thanks|thank you|tangee)\b/gi;
function saidYes(content, question) {
  let answer = String(content || "").trim();
  if (question && answer.startsWith(question + "\n")) answer = answer.slice(question.length + 1).trim();
  return YES.test(answer) && !answer.replace(FILLER, "").replace(/[\s.,!👍]+/gu, "");
}

// Writes every change with its history record, all or none, in one transaction. `id`
// starts the new records' ids, so the same one can't be saved twice. `mark` is added to
// the history records. Returns moved: null when this id was already saved, [] when it
// saved, or why not (a count isn't what the change was checked against); and low: the
// items now at or below their restock level.
async function saveChanges({ id, changes, by, receiptKey, mark }) {
  const inventory = db().collection("inventory");
  const logs = db().collection("inventoryLog");
  const now = admin.firestore.FieldValue.serverTimestamp();
  const rows = changes.map((c, i) => ({
    c,
    ref: c.action === "create" ? inventory.doc(`${id}-${i}`) : inventory.doc(c.id),
    log: logs.doc(`${id}-${i}`),
  }));
  const low = [];
  const moved = await db().runTransaction(async (tx) => {
    low.length = 0;
    const [first, ...items] = await tx.getAll(rows[0].log, ...rows.map((r) => r.ref));
    if (first.exists) return null;   // already saved (e.g. the reply was lost and it was sent again)
    const off = rows.flatMap(({ c }, i) => {
      if (c.action === "create") return [];
      if (!items[i].exists) return [`${c.name} was deleted`];
      const q = qtyOf(items[i].data());
      return q === c.before ? [] : [`${c.name} is now ${count(q)} (it was ${count(c.before)})`];
    });
    if (off.length) return off;
    rows.forEach(({ c, ref, log }, i) => {
      const stamp = { qty: c.after, lastLogId: log.id, updatedAt: now, updatedBy: by };
      if (c.action === "create") {
        tx.create(ref, { name: c.name, category: c.category, unit: c.unit, lowAt: 0, note: "", photos: [], createdAt: now, createdBy: by, ...stamp });
      } else {
        tx.update(ref, stamp);
        const at = items[i].get("lowAt") || 0;
        if (c.after < c.before && c.after <= at) low.push(c.after ? `${c.name} (${count(c.after)} ${c.unit} left)` : `${c.name} (none left)`);
      }
      tx.create(log, {
        itemId: ref.id, itemName: c.action === "create" ? c.name : items[i].get("name"), reason: c.action,
        change: c.after - c.before, qtyBefore: c.before, qtyAfter: c.after,
        job: c.job, note: c.note, at: now, by, ...mark,
        ...(receiptKey ? { receiptKey } : {}),
      });
    });
    return [];
  });
  return { moved, low };
}

// Saves on a yes, and returns a note for Tandem saying what happened.
async function resolveStock(person, pending, content, state) {
  if (!pending || !pending.id || !Array.isArray(pending.changes)) return null;
  const list = JSON.stringify(pending.changes.map((c) => ({
    ...(c.action === "create" ? { newItem: { name: c.name, category: c.category, unit: c.unit } } : { itemId: c.id, name: c.name, action: c.action }),
    amount: c.amount, ...(c.job ? { job: c.job } : {}), ...(c.note ? { note: c.note } : {}),
  })));
  if (!saidYes(content, pending.question)) {
    return `Before this message you asked: "${pending.question}". The staff member did not give a plain yes, so nothing was saved. If they said no, leave it. If this message corrects something, call change_stock again with the whole corrected list, so they can confirm it. The list was: ${list}`;
  }
  if (Date.now() - (pending.at || 0) > PENDING_MS) return `The staff member said yes to "${pending.question}", but that was asked over an hour ago, so nothing was saved. If they still want it, call change_stock again. The list was: ${list}`;
  if (inventoryLevel(person) < 2) return `The staff member said yes to "${pending.question}", but their account can no longer change the inventory, so nothing was saved.`;

  const { moved, low } = await saveChanges({ id: `tangee-${pending.id}`, changes: pending.changes, by: person.email, receiptKey: pending.receiptKey, mark: { viaTangee: true } });
  if (moved && moved.length) {
    return `The staff member said yes to "${pending.question}", but the stock changed in the meantime, so nothing was saved: ${moved.join("; ")}. Tell them, and call change_stock again with the same list so they can confirm the new counts. The list was: ${list}`;
  }
  state.changed.add("inventory");
  return `The staff member said yes to "${pending.question}", and it's saved${moved ? "" : " (it had already been saved; it wasn't done twice)"}: `
    + pending.changes.map((c) => (c.action === "create" ? `${c.name} added with ${count(c.after)} ${c.unit}` : `${c.name} ${count(c.before)} → ${count(c.after)} ${c.unit}`)).join("; ")
    + `.${low.length ? ` Now at or below their restock level: ${low.join("; ")}. Mention it.` : ""} Confirm it briefly. Don't call change_stock again for this.`;
}

function stockTools(person) {
  if (inventoryLevel(person) < 2) return [];
  return [betaTool({
    name: STOCK_TOOL,
    description: "Change stock in the inventory: use (subtract), restock (add) or count (set the exact count after a physical count), or add a new item. Nothing is saved straight away: the staff member sees each before → after and is asked Yes / No, and only a yes saves. Call it on its own, with every change in one call, after looking up the items with list_inventory.",
    inputSchema: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          description: `Up to ${MAX_CHANGES}. Each has an itemId and an action, or a newItem.`,
          items: {
            type: "object",
            properties: {
              itemId: { type: "string", description: "The item's id from list_inventory." },
              action: { type: "string", enum: ["use", "restock", "count"] },
              newItem: {
                type: "object",
                description: "Instead of itemId and action: an item the inventory doesn't have yet.",
                properties: { name: { type: "string" }, category: { type: "string", enum: CATEGORIES }, unit: { type: "string", enum: UNITS } },
                required: ["name", "category", "unit"],
              },
              amount: { type: "integer", description: "How many, in the item's own unit: to subtract, to add, or the exact count. For a new item, its starting count." },
              job: { type: "string", description: "The client or job it was used for, if they said." },
              note: { type: "string", description: "Optional short note." },
            },
            required: ["amount"],
          },
        },
        receipt: {
          type: "object",
          description: "When the changes come from a receipt, invoice or delivery receipt: what's printed on it.",
          properties: { number: { type: "string" }, supplier: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD" } },
        },
      },
      required: ["changes"],
    },
    run: () => "Not saved yet: the staff member is being asked first.",   // tangee.js stops the turn before this runs
  })];
}

// ---- The connector (mcp.js) ----
const CONNECTOR = "Tandem connector";   // who history says made the change

const outRow = (c) => ({
  ...(c.action === "create" ? { newItem: { name: c.name, category: c.category, unit: c.unit } } : { itemId: c.id, action: c.action }),
  name: c.name, unit: c.unit, amount: c.amount, before: c.before, after: c.after,
  ...(c.job ? { job: c.job } : {}),
});

// What the changes would do. Saves nothing.
async function previewStock(input) {
  const plan = await planChanges(input);
  if (plan.error) return { canSave: false, changes: [], problems: [plan.error] };
  return {
    canSave: !plan.problems.length,
    changes: plan.changes.map(outRow),
    problems: plan.problems,
    ...(plan.used ? { warning: `Stock was already changed from a receipt numbered ${plan.receiptNo}, on ${plan.used}. Saving again could count it twice.` } : {}),
  };
}

const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");

// Saves previewed changes: all of them, or none. Existing items need the before count
// the preview showed.
async function changeStock(input) {
  const raw = input.changes || [];
  const id = `connector-${sha(String(input.requestId)).slice(0, 32)}`;
  // What was asked, so a request id can't be reused for something else.
  const asked = sha(JSON.stringify([raw.map((c) => {
    const f = !c.itemId && c.newItem;
    return [c.itemId || "", f ? [f.name, f.category, f.unit] : null, f ? "" : c.action || "", c.amount, f ? 0 : c.before ?? null, c.job || "", c.note || ""];
  }), receiptKeyOf((input.receipt || {}).number)]));
  const logs = db().collection("inventoryLog");

  // The result of this request id if it was saved before, else null.
  const earlier = async () => {
    const found = (await db().getAll(...Array.from({ length: MAX_CHANGES }, (_, i) => logs.doc(`${id}-${i}`)))).filter((d) => d.exists).map((d) => d.data());
    if (!found.length) return null;
    if (found[0].connectorRequest !== asked) return { saved: false, reason: "request_id_used", message: "This request id was already used for a different change, so nothing was saved. Use a new request id." };
    return {
      saved: true, alreadySaved: true, message: "This request was already saved. It wasn't saved again.",
      changes: found.map((l) => ({ itemId: l.itemId, name: l.itemName, action: l.reason, before: l.qtyBefore, after: l.qtyAfter })),
    };
  };
  const done = await earlier();
  if (done) return done;

  const no = (reason, message, details) => ({ saved: false, reason, message: `${message} Nothing was saved.`, details });
  const countsMoved = (details) => no("counts_changed", "The stock changed since the preview. Preview again and ask again.", details);
  const plan = await planChanges(input);
  if (plan.error) return no("problem", plan.error, []);
  const missing = [], moved = [];
  for (const c of raw) {
    const item = c.itemId && plan.byId.get(c.itemId);
    if (!item) continue;   // a new item, or not found (already in problems)
    if (!Number.isInteger(c.before)) missing.push(`${item.name}: the before count from the preview is missing`);
    else if (c.before !== qtyOf(item)) moved.push(`${item.name} is now ${count(qtyOf(item))} (the preview said ${count(c.before)})`);
  }
  if (missing.length) return no("before_missing", "Every change to an existing item needs its before count from the preview.", missing);
  if (moved.length) return countsMoved(moved);
  if (plan.problems.length) return no("problem", "Some changes can't be made.", plan.problems);

  const { changes } = plan;
  const saved = await saveChanges({ id, changes, by: CONNECTOR, receiptKey: plan.receiptKey, mark: { viaConnector: true, connectorRequest: asked } });
  if (saved.moved === null) return earlier();   // the same request arrived twice at once
  if (saved.moved.length) return countsMoved(saved.moved);
  return {
    saved: true, alreadySaved: false,
    changes: changes.map((c, i) => ({ itemId: c.action === "create" ? `${id}-${i}` : c.id, name: c.name, action: c.action, unit: c.unit, before: c.before, after: c.after })),
    ...(saved.low.length ? { atOrBelowRestockLevel: saved.low } : {}),
  };
}

module.exports = {
  previewStock, changeStock, STOCK_LIMITS: { CATEGORIES, UNITS, MAX_QTY, MAX_CHANGES },
  stockTools, prepareStock, resolveStock, STOCK_TOOL };
