/* ===== Calendar changes by the connector =====
   functions/mcp.js, only with the stock key (the "can change" link): adds, changes and
   deletes events on the team's shared calendar (calendarEvents), like the Calendar page.

   Like the stock and stage tools, the connector keeps nothing between requests:
   - previewCalendar() saves nothing and returns each change: the event as it is now (for
     changes and deletes) and as it would be after, plus any problems.
   - changeCalendar() saves, given each existing event's `before` version from the preview
     (refused if any event changed since) and a request id (a retry saves once; the same id
     for a different change is refused). All of them or none, in one transaction.

   Events are written with exactly the fields isValidCalendarEvent() in /firestore.rules
   expects, so the Calendar page shows and edits them as usual: createdBy / updatedBy
   "Tandem connector", viaTangee true (the page tags them "Tandem"). The field checks are
   eventFields() from planner.js, shared with in-house Tandem's add_event / update_event.
   The request record is kept in connectorRequests/{id}, function-only (no rule).
*/
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { eventFields } = require("./planner");

const CONNECTOR = "Tandem connector";
const MAX_EVENT_CHANGES = 20;
const FIELDS = ["title", "kind", "date", "endDate", "start", "end", "location", "notes", "visitId"];

const db = () => admin.firestore();
const events = () => db().collection("calendarEvents");
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");

// An event's version: when it was last saved. Changes and deletes must give the one
// the preview showed, so an edit made meanwhile on the admin page is never overwritten.
const versionOf = (d) => {
    const t = d.updatedAt || d.createdAt;
    return t && typeof t.toMillis === "function" ? String(t.toMillis()) : "0";
};
const pick = (e) => Object.fromEntries(FIELDS.map((k) => [k, e[k] || ""]));
const label = (e) => `${e.title} (${e.date}${e.start ? " " + e.start : ""})`;

// Checks each change and works out the event after it. Saves nothing.
async function plan(raw) {
    if (!Array.isArray(raw) || !raw.length) return { error: "There was nothing to change." };
    if (raw.length > MAX_EVENT_CHANGES) return { error: `That's ${raw.length} changes; up to ${MAX_EVENT_CHANGES} at a time.` };
    const rows = [], problems = [], seen = new Set();
    for (const [i, c] of raw.entries()) {
        const action = c && c.action;
        const id = String((c && c.id) || "").trim();
        const where = action === "add" ? `New event ${i + 1}` : `Event ${id || "(no id)"}`;
        if (!["add", "update", "delete"].includes(action)) { problems.push(`${where}: action must be add, update or delete`); continue; }
        let saved = null, ref = null;
        if (action !== "add") {
            if (!id || id.includes("/")) { problems.push(`${where}: give the event's id from list_calendar_events`); continue; }
            if (seen.has(id)) { problems.push(`${where}: listed twice`); continue; }
            seen.add(id);
            const doc = await events().doc(id).get();
            if (!doc.exists) { problems.push(`${where}: no such event`); continue; }
            saved = doc.data(); ref = doc.ref;
        }
        const row = { action, id: id || null, ref, given: c.before, before: saved ? pick(saved) : null, version: saved ? versionOf(saved) : null, after: null };
        if (action !== "delete") {
            const fields = Object.fromEntries(FIELDS.filter((k) => c.event && k in c.event).map((k) => [k, c.event[k]]));
            if (action === "update" && !Object.keys(fields).length) { problems.push(`${label(saved)}: nothing to change`); rows.push(row); continue; }
            try { row.after = pick(eventFields(fields, saved ? pick(saved) : null)); }
            catch (err) { problems.push(`${saved ? label(saved) : where}: ${err.message}`); }
            if (row.after && row.before && FIELDS.every((k) => row.after[k] === row.before[k])) problems.push(`${label(saved)}: already like that`);
        }
        rows.push(row);
    }
    return { rows, problems };
}

const out = (r) => ({
    action: r.action, ...(r.id ? { id: r.id } : {}),
    ...(r.before ? { before: r.before, version: r.version } : {}),
    ...(r.after ? { after: r.after } : {}),
});

async function previewCalendar(input) {
    const p = await plan(input.changes);
    if (p.error) return { canSave: false, changes: [], problems: [p.error] };
    return { canSave: !p.problems.length, changes: p.rows.map(out), problems: p.problems };
}

async function changeCalendar(input) {
    const raw = input.changes || [];
    const key = sha(String(input.requestId)).slice(0, 40);
    const reqRef = db().collection("connectorRequests").doc(`event-${key}`);
    const asked = sha(JSON.stringify(raw.map((c) => [c.action, String(c.id || "").trim(), c.event || null, c.before ?? null])));
    const earlier = (snap) => {
        const r = snap.data();
        if (r.asked !== asked) return { saved: false, reason: "request_id_used", message: "This request id was already used for a different change, so nothing was saved. Use a new request id." };
        return { saved: true, alreadySaved: true, message: "This request was already saved. It wasn't saved again.", changes: r.changes };
    };
    const no = (reason, message, details) => ({ saved: false, reason, message: `${message} Nothing was saved.`, details });

    const first = await reqRef.get();
    if (first.exists) return earlier(first);

    const p = await plan(raw);
    if (p.error) return no("problem", p.error, []);
    const missing = p.rows.filter((r) => r.action !== "add" && !r.given).map((r) => `${r.before ? label(r.before) : r.id}: the before version from the preview is missing`);
    if (missing.length) return no("before_missing", "Every change or delete needs the event's version from the preview, as before.", missing);
    const off = (rows, current) => rows.flatMap((r, i) => {
        if (r.action === "add") return [];
        const now = current ? current[i] : r.version;
        if (now === null) return [`${label(r.before)} was deleted`];
        return String(r.given) === now ? [] : [`${label(r.before)} was changed since the preview`];
    });
    const moved = off(p.rows);
    if (moved.length) return no("events_changed", "An event changed since the preview. Preview again and ask again.", moved);
    if (p.problems.length) return no("problem", "Some changes can't be made.", p.problems);

    // New events get ids from the request id, so a retry can't add them twice.
    p.rows.forEach((r, i) => { if (r.action === "add") { r.ref = events().doc(`connector-${key.slice(0, 24)}-${i}`); r.id = r.ref.id; } });
    const changes = p.rows.map((r) => ({ action: r.action, id: r.id, ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}) }));
    const now = admin.firestore.FieldValue.serverTimestamp();
    const result = await db().runTransaction(async (tx) => {
        const [req, ...docs] = await tx.getAll(reqRef, ...p.rows.map((r) => r.ref));
        if (req.exists) return { again: req };
        const current = docs.map((d) => (d.exists ? versionOf(d.data()) : null));
        const late = off(p.rows, current);
        if (late.length) return { late };
        if (p.rows.some((r, i) => r.action === "add" && docs[i].exists)) return { late: ["An event with this request's id already exists"] };
        for (const r of p.rows) {
            if (r.action === "add") tx.create(r.ref, { ...r.after, viaTangee: true, createdAt: now, createdBy: CONNECTOR, updatedAt: now, updatedBy: CONNECTOR });
            else if (r.action === "update") tx.update(r.ref, { ...r.after, updatedAt: now, updatedBy: CONNECTOR });
            else tx.delete(r.ref);
        }
        tx.create(reqRef, { kind: "event", asked, changes, at: now, by: CONNECTOR });
        return {};
    });
    if (result.again) return earlier(result.again);
    if (result.late) return no("events_changed", "An event changed since the preview. Preview again and ask again.", result.late);
    return { saved: true, alreadySaved: false, changes };
}

module.exports = { previewCalendar, changeCalendar, versionOf, MAX_EVENT_CHANGES, EVENT_FIELDS: FIELDS };
