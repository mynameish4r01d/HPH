/* ===== Pipeline stage changes by the connector =====
   functions/mcp.js, only with the stock key (the "can change" link): moves Ocular Visits and
   Waitlist entries between pipeline stages, like the stage stepper on the admin page.

   Like the stock tools, the connector keeps nothing between requests:
   - previewStages() saves nothing and returns each entry's stage now → the new stage.
   - changeStages() saves, given the stage each entry was at in the preview (`before`;
     refused if any has moved since) and a request id (a retry saves once; the same id for a
     different change is refused). All of them or none, in one transaction.

   It writes only what the admin page's stage change writes (stage, stageUpdatedAt,
   stageUpdatedBy, see isValidStageChange() in /firestore.rules), with stageUpdatedBy
   "Tandem connector", so the entry looks and edits as if it was moved on the admin page.
   The Admin SDK bypasses the rules, so the stage lists are checked here. The request record
   is kept in connectorRequests/{id}, function-only (no rule; keep it that way).
   Stages come from mcp.js (PIPELINES / stageOf), which mirrors admin.js.
*/
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { findJob } = require("./further-installs");

const CONNECTOR = "Tandem connector";
const MAX_STAGE_CHANGES = 20;
const COLLECTIONS = { visit: "visitRequests", waitlist: "waitlist" };
const TABS = { visit: "visits", waitlist: "waitlist" };

const db = () => admin.firestore();
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");

function makeStages({ PIPELINES, stageOf, stageLabel }) {
  const keys = (type) => PIPELINES[TABS[type]].stages.map(([k]) => k);
  // A stage given as its key or its label ("Quote sent"), case ignored.
  const stageKey = (type, v) => {
    const s = String(v || "").trim().toLowerCase();
    const hit = PIPELINES[TABS[type]].stages.find(([k, label]) => k === s || label.toLowerCase() === s);
    return hit ? hit[0] : null;
  };
  const label = (type, k) => stageLabel(TABS[type], k);

  // Finds each entry and checks the change. Saves nothing.
  async function plan(raw) {
    if (!Array.isArray(raw) || !raw.length) return { error: "There was nothing to change." };
    if (raw.length > MAX_STAGE_CHANGES) return { error: `That's ${raw.length} changes; up to ${MAX_STAGE_CHANGES} at a time.` };
    const seen = new Set();
    const rows = [], problems = [];
    for (const c of raw) {
      const type = c.type;
      const id = String(c.id || "").trim();
      const where = `${type} ${id}`;
      if (!COLLECTIONS[type]) { problems.push(`${where}: type must be visit or waitlist`); continue; }
      if (!id || id.includes("/")) { problems.push(`${where}: give the entry's full id from a list tool or get_record`); continue; }
      const to = stageKey(type, c.stage);
      if (!to) { problems.push(`${where}: "${c.stage}" isn't a stage. Stages: ${keys(type).map((k) => label(type, k)).join(", ")}`); continue; }
      if (seen.has(`${type}/${id}`)) { problems.push(`${where}: listed twice`); continue; }
      seen.add(`${type}/${id}`);
      // A visit id may also be one of the client's further installs (visitInstalls).
      const job = type === "visit" ? await findJob(db(), id) : null;
      const doc = type === "visit" ? null : await db().collection(COLLECTIONS[type]).doc(id).get();
      if (!job && !(doc && doc.exists)) { problems.push(`${where}: no such entry (give the full id, not the ticket number)`); continue; }
      const d = job ? { ...job.data, name: job.name } : doc.data();
      const from = stageOf(TABS[type], d);
      const row = { type, id, name: d.name || "", before: from, after: to, beforeLabel: label(type, from), afterLabel: label(type, to), ref: job ? job.ref : doc.ref, given: c.before };
      if (from === to) problems.push(`${d.name || where} is already at ${label(type, to)}`);
      rows.push(row);
    }
    return { rows, problems };
  }

  const out = (r) => ({ type: r.type, id: r.id, name: r.name, before: r.before, after: r.after, from: r.beforeLabel, to: r.afterLabel });

  async function previewStages(input) {
    const p = await plan(input.changes);
    if (p.error) return { canSave: false, changes: [], problems: [p.error] };
    return { canSave: !p.problems.length, changes: p.rows.map(out), problems: p.problems };
  }

  async function changeStages(input) {
    const raw = input.changes || [];
    const reqRef = db().collection("connectorRequests").doc(`stage-${sha(String(input.requestId)).slice(0, 40)}`);
    const asked = sha(JSON.stringify(raw.map((c) => [c.type, String(c.id || "").trim(), String(c.stage || "").trim().toLowerCase(), c.before ?? null])));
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
    const missing = p.rows.filter((r) => !r.given).map((r) => `${r.name || r.id}: the before stage from the preview is missing`);
    if (missing.length) return no("before_missing", "Every change needs the entry's before stage from the preview.", missing);
    const off = (rows, current) => rows.flatMap((r, i) => {
      const was = stageKey(r.type, r.given);
      const now = current ? current[i] : r.before;
      if (now === null) return [`${r.name || r.id} was deleted`];
      return was === now ? [] : [`${r.name || r.id} is now at ${label(r.type, now)} (the preview said ${r.given})`];
    });
    const moved = off(p.rows);
    if (moved.length) return no("stages_changed", "A stage changed since the preview. Preview again and ask again.", moved);
    if (p.problems.length) return no("problem", "Some changes can't be made.", p.problems);

    const changes = p.rows.map(out);
    const now = admin.firestore.FieldValue.serverTimestamp();
    const result = await db().runTransaction(async (tx) => {
      const [req, ...docs] = await tx.getAll(reqRef, ...p.rows.map((r) => r.ref));
      if (req.exists) return { again: req };
      const current = docs.map((d, i) => (d.exists ? stageOf(TABS[p.rows[i].type], d.data()) : null));
      const late = off(p.rows, current);
      if (late.length) return { late };
      p.rows.forEach((r) => tx.update(r.ref, { stage: r.after, stageUpdatedAt: now, stageUpdatedBy: CONNECTOR }));
      tx.create(reqRef, { kind: "stage", asked, changes, at: now, by: CONNECTOR });
      return {};
    });
    if (result.again) return earlier(result.again);
    if (result.late) return no("stages_changed", "A stage changed since the preview. Preview again and ask again.", result.late);
    return { saved: true, alreadySaved: false, changes };
  }

  return { previewStages, changeStages };
}

module.exports = { makeStages, MAX_STAGE_CHANGES };
