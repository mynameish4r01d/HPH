// OpenSolar -> Ocular Visits, every 10 minutes: new OpenSolar clients are added,
// and the ones already linked (openSolarIds) follow OpenSolar's stage and
// contact details. Nothing is ever sent back to OpenSolar.
//
// Stages: an entry moves only when OpenSolar's stage CHANGED since it was last
// recorded (openSolarStage), forward or back, so a stage set by hand stays until
// OpenSolar's next change. Several projects for one client: the furthest one
// counts. If OpenSolar didn't return all of them, it can only move forward.
//
// Contact details: a blank is filled in, and a value is replaced only when
// OpenSolar's changed since it was last recorded (openSolarLast).
//
// New clients (planImport): same grouping and scoring as the CSV import in
// admin.js. Clearly new -> added. Clearly one existing unlinked entry -> linked.
// Anything in between goes to the admin page's Alerts page, where a person chooses.
// A client can have further installs (visitInstalls, "Add install" on the admin
// page), each following its own projects. A new project for a client already
// linked isn't added by itself: the Alerts page asks whether it's another design
// or a new install (`ticket` on the review item).
// Projects marked Lost or Other aren't added. An entry deleted on the admin page
// isn't added again (`seen` in syncState/opensolar).
//
// The secret OPENSOLAR_TOKEN holds { token, orgId }; `node
// functions/opensolar-setup.js` creates it. It's never in the repo.
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

// false = preview: logs what would change and writes nothing.
const LIVE = true;

const OPENSOLAR_TOKEN = defineSecret("OPENSOLAR_TOKEN");
const API = "https://api.opensolar.com";
// One-time choices by the owner for the first live run (2026-12-04): projects not
// to add, and an entry's stage when it's first linked.
const SKIP_PROJECTS = ["11148208", "11148954", "11444483"];
const FIRST_STAGE = { "8NdAbGo1ZrPtkDcBr6d0": "quoted" };
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_DETAILS = 250; // single-project reads per run
const DETAIL_GAP_MS = 650; // OpenSolar allows 100 a minute

// Ocular Visits stages, in order (TABS.visits.pipeline in admin.js).
const STAGES = ["new", "contacted", "scheduled", "visited", "quoted", "installing", "installed"];
const rank = (key) => STAGES.indexOf(key);

// By stage name (like OPENSOLAR_STAGES in admin.js), else by the milestone
// OpenSolar gives every stage: 0 presale, 1 lock pricing, 2 sold, 3 installed.
// Milestone 4 ("others") has no match and is ignored.
const BY_TITLE = { new: "visited", designing: "visited", selling: "quoted", installing: "installing", installed: "installed" };
const BY_MILESTONE = { 0: "visited", 1: "quoted", 2: "installing", 3: "installed" };
const norm = (text) => String(text || "").trim().toLowerCase();
const stageFor = (title, milestone) => BY_TITLE[norm(title)] || BY_MILESTONE[milestone] || null;

async function api(path, token) {
    const res = await fetch(`${API}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw Object.assign(new Error(`OpenSolar ${res.status} for ${path.split("?")[0]}`), { status: res.status });
    return res.json();
}

// Every page of a list. The docs don't say how the last page is marked, so it
// stops at an empty page, a 404, or one with nothing new.
async function listAll(path, token) {
    const found = new Map();
    for (let page = 1; page <= MAX_PAGES; page++) {
        let body;
        try {
            body = await api(`${path}?fieldset=list&ordering=id&limit=${PAGE_SIZE}&page=${page}`, token);
        } catch (err) {
            if (page > 1 && err.status === 404) break;
            throw err;
        }
        const items = Array.isArray(body) ? body : body.results || [];
        const before = found.size;
        for (const item of items) found.set(String(item.id), item);
        if (found.size === before) break;
    }
    return [...found.values()];
}

// The organisation's own stages: by stage id, and by name.
async function loadStages(orgId, token) {
    const list = await listAll(`/api/orgs/${orgId}/workflows/`, token);
    const byId = new Map();
    const byTitle = new Map(Object.entries(BY_TITLE));
    for (const workflow of list) {
        // Some list responses leave the stages out; the workflow itself has them.
        const full = Array.isArray(workflow.workflow_stages) ? workflow : await api(`/api/orgs/${orgId}/workflows/${workflow.id}/`, token);
        for (const s of full.workflow_stages || []) {
            const key = stageFor(s.title, s.milestone);
            byId.set(String(s.id), { title: String(s.title || ""), key, workflow: full.title || "" });
            if (key && !byTitle.has(norm(s.title))) byTitle.set(norm(s.title), key);
        }
    }
    return { byId, byTitle };
}

// ---- mirrors the OpenSolar import in admin.js --------------------------------
const FIELDS = ["name", "phone", "email", "address"];
const nameKey = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const digitsKey = (text) => String(text || "").replace(/\D/g, "").slice(-10);
const sameText = (field, a, b) => (field === "email" ? norm(a) === norm(b) : nameKey(a) === nameKey(b));

function cleanName(first, family) {
    let name = String(first || "").replace(/^\s*(mr|ms|mrs|miss|engr|dr|atty|arch)\s*\.?\s+/i, "").replace(/\s+/g, " ").trim();
    const last = String(family || "").trim();
    if (last.length > 1 && !name.toLowerCase().endsWith(last.toLowerCase())) name = `${name} ${last}`.trim();
    return name;
}
function cleanPhone(text) {
    let digits = String(text || "").replace(/\D/g, "");
    if (digits.startsWith("63")) digits = digits.slice(2);
    if (digits.length === 10 && digits.startsWith("9")) digits = `0${digits}`;
    return digits.length >= 7 ? digits : "";
}
const cleanEmail = (text) => (/@os\.code$/i.test(text || "") ? "" : String(text || "").trim());

const TITLES = new Set(["mr", "ms", "mrs", "miss", "engr", "dr", "atty", "arch", "jr", "sr", "fr", "father", "rev", "reverend"]);
const FILLER = new Set(["st", "street", "ave", "avenue", "rd", "road", "blvd", "dr", "drive", "ext", "extension",
    "city", "brgy", "barangay", "village", "subd", "subdivision", "lot", "blk", "block", "phase", "the", "of", "metro", "manila"]);
const words = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/);
const nameWords = (text) => words(text).filter((t) => t.length > 1 && !TITLES.has(t));
const addressWords = (text) => words(text).filter((t) => t && !FILLER.has(t));
function overlap(a, b) {
    const A = new Set(a);
    const B = new Set(b);
    return { shared: [...A].filter((t) => B.has(t)).length, smaller: Math.min(A.size, B.size), larger: Math.max(A.size, B.size) };
}
// Same scores as clientScore() in admin.js.
function clientScore(last, visit) {
    let score = 0;
    const phone = digitsKey(last.phone);
    if (phone.length >= 7 && digitsKey(visit.phone) === phone) score += 3;
    const n = overlap(nameWords(last.name), nameWords(visit.name));
    if (n.smaller && n.shared === n.smaller && (n.smaller >= 2 || n.larger === 1)) score += 3;
    else if (n.shared >= 2 || (n.shared === 1 && n.smaller >= 2)) score += 1.5;
    const a = overlap(addressWords(last.address), addressWords(visit.address));
    if (a.smaller >= 2 && a.shared / a.smaller >= 0.6) score += 2;
    else if (a.shared >= 2) score += 1;
    return score;
}

// A project as the import needs it, from the list or the project itself.
function readProject(p) {
    const contact = (Array.isArray(p.contacts_data) && p.contacts_data[0]) || {};
    return {
        installed: Boolean(p.project_installed),
        residential: p.is_residential !== false,
        name: String(p.business_name || "").trim() || cleanName(contact.first_name, contact.family_name),
        phone: cleanPhone(contact.phone),
        email: cleanEmail(contact.email),
        address: String(p.address || "").trim(),
    };
}

// What OpenSolar says about a client: from the most advanced project, blanks
// filled from the others.
function clientDetails(list) {
    const sorted = [...list].sort((a, b) => Number(a.id) - Number(b.id));
    const best = sorted.reduce((x, p) => (rank(p.stage && p.stage.key) > rank(x.stage && x.stage.key) ? p : x), sorted[0]);
    const from = (f) => best[f] || (sorted.find((p) => p[f]) || {})[f] || "";
    return {
        last: { name: from("name").slice(0, 100), phone: from("phone").slice(0, 30), email: from("email").slice(0, 200), address: from("address").slice(0, 300) },
        stage: best.stage,
    };
}

// Projects grouped per client and address; one with no name joins the
// address's only named client.
function groupProjects(projects) {
    const groups = new Map();
    const names = new Map();
    for (const p of projects) {
        const address = nameKey(p.address) || `#${p.id}`;
        if (!names.has(address)) names.set(address, new Set());
        if (nameKey(p.name)) names.get(address).add(nameKey(p.name));
    }
    for (const p of projects) {
        const address = nameKey(p.address) || `#${p.id}`;
        const at = [...names.get(address)];
        const key = `${address}|${nameKey(p.name) || (at.length === 1 ? at[0] : "")}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
    }
    return [...groups.values()].map((g) => g.sort((a, b) => Number(a.id) - Number(b.id)))
        .sort((a, b) => Number(a[0].id) - Number(b[0].id));
}

// What to do with projects not on the admin page yet. `entries` are
// { id, visit, ids }; linking adds to an entry's ids (and marks it `first` when
// it had none). A further install also has `ticket`, its client's entry.
function planImport(projects, entries, seen) {
    const owner = new Map();
    for (const e of entries) for (const id of e.ids) owner.set(id, e);
    const pool = entries.filter((e) => !e.ticket);
    const several = new Set(entries.map((e) => e.ticket).filter(Boolean));
    const ask = (fresh, last, stage, extra) => review.push({
        ids: fresh.map((p) => p.id).slice(0, 50), name: (last.name || last.address).slice(0, 100), phone: last.phone, email: last.email, address: last.address,
        last, residential: fresh.every((p) => p.residential), stage: stage.key, openSolarStage: stage.title.slice(0, 30), ...extra,
    });
    const add = [];
    const link = [];
    const review = [];
    for (const group of groupProjects(projects)) {
        const fresh = group.filter((p) => p.stage && !owner.has(p.id) && !seen.has(p.id));
        if (!fresh.length) continue;
        const ids = fresh.map((p) => p.id);
        const existing = group.map((p) => owner.get(p.id)).find(Boolean);
        const { last, stage } = clientDetails(fresh);
        if (existing) {
            const ticket = existing.ticket || existing.id;
            if (last.name || last.address) ask(fresh, last, stage, { like: [ticket], ticket });
            continue;
        }
        if (group.some((p) => seen.has(p.id))) continue; // deleted on the admin page
        const scored = pool.map((e) => ({ e, score: clientScore(last, e.visit) })).filter((c) => c.score >= 2).sort((a, b) => b.score - a.score);
        const strong = scored.filter((c) => c.score >= 3);
        if (strong.length === 1 && strong[0].score >= 4 && !strong[0].e.ids.length
            // Their install is finished, or there are several: it may be a new one.
            && strong[0].e.visit.stage !== "installed" && !several.has(strong[0].e.id)) {
            const { e } = strong[0];
            e.ids = ids.slice(0, 50);
            e.first = true;
            link.push({ entry: e.id, name: e.visit.name || "", openSolarName: last.name, projects: ids, why: "same client" });
        } else if (scored.length || !(last.name || last.address)) {
            // For the Alerts page; nothing to go on without a name or address.
            if (last.name || last.address) {
                ask(fresh, last, stage, { like: scored.slice(0, 5).map((c) => c.e.id) });
            }
        } else {
            const visit = { ...last, name: (last.name || last.address).slice(0, 100) };
            add.push({ id: `opensolar-${ids[0]}`, ids: ids.slice(0, 50), visit, last, stage, residential: fresh.every((p) => p.residential) });
            pool.push({ id: `opensolar-${ids[0]}`, visit, ids }); // so a second one like it is reviewed
        }
    }
    return { add, link, review };
}

// Contact details to update on an entry, and what to record.
function detailChanges(visit, last, first) {
    const old = visit.openSolarLast && typeof visit.openSolarLast === "object" ? visit.openSolarLast : null;
    const update = {};
    const record = {};
    for (const f of FIELDS) {
        record[f] = last[f] || (old && old[f]) || "";
        if (!last[f] || sameText(f, last[f], visit[f])) continue;
        if (!visit[f] || (!first && old && typeof old[f] === "string" && !sameText(f, last[f], old[f]))) update[f] = last[f];
    }
    const recorded = Boolean(old) && FIELDS.every((f) => (old[f] || "") === record[f]);
    return { update, record: recorded ? null : record };
}

// { title, key } for a project, or null when its stage has no match here.
function projectStage(project, installed, stages) {
    if (installed) return { title: "Installed", key: "installed" };
    const id = project.workflow && project.workflow.active_stage_id;
    const stage = stages.byId.get(String(id));
    return stage && stage.key ? stage : null;
}

// What to do with one entry: null (nothing) or { title, from, to }, where `to`
// is null when only OpenSolar's stage name needs recording.
function decide(visit, projects, complete, stages, first) {
    const known = projects.filter(Boolean);
    if (!known.length) return null;
    const now = known.reduce((best, s) => (rank(s.key) > rank(best.key) ? s : best));
    if (first) { // just linked: OpenSolar only moves it forward, and its "New"
        // doesn't move it at all (some projects are made before the visit)
        const at = STAGES.includes(visit.stage) ? visit.stage : visit.status === "done" ? "visited" : "new";
        return { title: now.title.slice(0, 30), from: at, to: norm(now.title) !== "new" && rank(now.key) > rank(at) ? now.key : null };
    }
    if (norm(now.title) === norm(visit.openSolarStage)) return null;
    const before = stages.byTitle.get(norm(visit.openSolarStage));
    // Part of the client's projects missing: never move back on half the facts.
    if (before && !complete && rank(now.key) < rank(before)) return null;
    const from = STAGES.includes(visit.stage) ? visit.stage : visit.status === "done" ? "visited" : "new";
    const changed = before && before !== now.key && from !== now.key;
    return { title: now.title.slice(0, 30), from, to: changed ? now.key : null };
}

async function runSync({ db, token, orgId, live, gap = DETAIL_GAP_MS }) {
    const stages = await loadStages(orgId, token);
    const listed = await listAll(`/api/orgs/${orgId}/projects/`, token);
    const [snap, further] = await Promise.all([db.collection("visitRequests").get(), db.collection("visitInstalls").get()]);

    // The project list may leave out the "installed" tick or the contact. Then
    // the project itself is read, only when it changed since the last read.
    const stateRef = db.doc("syncState/opensolar");
    const state = (await stateRef.get()).data() || {};
    const saved = state.projects || {};
    const cache = {};
    const projects = new Map();
    let reads = 0;
    let waiting = 0;
    for (const p of listed) {
        const id = String(p.id);
        let info;
        if ("project_installed" in p && "contacts_data" in p) {
            info = readProject(p);
        } else {
            const modified = String(p.modified_date || "");
            if (saved[id] && modified && saved[id].modified === modified) {
                cache[id] = saved[id];
            } else if (reads >= MAX_DETAILS) {
                waiting++;
                continue;
            } else {
                if (reads++) await new Promise((r) => setTimeout(r, gap));
                cache[id] = { modified, info: readProject(await api(`/api/orgs/${orgId}/projects/${id}/`, token)) };
            }
            info = cache[id].info;
        }
        projects.set(id, { ...info, id, stage: projectStage(p, info.installed, stages) });
    }

    const tickets = new Map(snap.docs.map((doc) => [doc.id, doc]));
    const entries = [...snap.docs, ...further.docs.filter((doc) => tickets.has(doc.get("visitId")))].map((doc) => ({
        ticket: doc.ref.parent.id === "visitInstalls" ? doc.get("visitId") : "",
        id: doc.id, doc, visit: doc.data(), ids: Array.isArray(doc.get("openSolarIds")) ? doc.get("openSolarIds").map(String) : [],
    }));
    const linked = entries.filter((e) => e.ids.length).length;
    const seen = new Set([...(state.seen || []), ...SKIP_PROJECTS]);
    for (const e of entries) e.had = e.ids.length;
    // Only with every project read, or clients would be grouped wrongly.
    const plan = waiting ? { add: [], link: [], review: [] } : planImport([...projects.values()], entries, seen);

    const now = admin.firestore.FieldValue.serverTimestamp();
    const changes = [];
    const details = [];
    for (const { id, doc, visit, ids, had, first, ticket } of entries) {
        const found = ids.map((x) => projects.get(x)).filter(Boolean);
        if (!found.length) continue;
        const complete = found.length === ids.length;
        const update = {};
        if (ids.length !== had) update.openSolarIds = ids;
        const result = decide(visit, found.map((p) => p.stage), complete, stages, first);
        if (result && first && FIRST_STAGE[id]) result.to = FIRST_STAGE[id];
        if (result) {
            update.openSolarStage = result.title;
            if (result.to) {
                Object.assign(update, { stage: result.to, stageUpdatedAt: now, stageUpdatedBy: "OpenSolar" });
                changes.push({ id, name: (ticket ? tickets.get(ticket).get("name") : visit.name) || "", from: result.from, to: result.to, openSolar: `${visit.openSolarStage || "-"} -> ${result.title}` });
            }
        }
        // A further install has no contact details of its own; its address is set by hand.
        if (complete && !ticket) {
            const d = detailChanges(visit, clientDetails(found).last, first);
            for (const f of Object.keys(d.update)) details.push({ id, name: visit.name || "", field: f, from: visit[f] || "", to: d.update[f] });
            Object.assign(update, d.update);
            if (d.record) update.openSolarLast = d.record;
            // The exact spot picked for the old address no longer applies.
            if (d.update.address && visit.addressPlace) update.addressPlace = admin.firestore.FieldValue.delete();
        }
        if (!live || !Object.keys(update).length) continue;
        try {
            // Skipped if someone edited the entry meanwhile; the next run gets it.
            await doc.ref.update({ ...update, openSolarSyncedAt: now }, { lastUpdateTime: doc.updateTime });
        } catch (err) {
            logger.warn("OpenSolar sync: entry not updated", { id, error: String(err) });
        }
    }

    if (live) {
        for (const item of plan.add) {
            try {
                // Same fields as the CSV import (isValidOpenSolarVisit). create()
                // fails if it's already there.
                await db.doc(`visitRequests/${item.id}`).create({
                    ...item.visit,
                    propertyType: item.residential ? "Residential" : "Commercial",
                    product: "Not sure yet", monthlyBill: "", preferredDate: "", preferredTime: "Any time", message: "",
                    attachments: [], consent: false, sourcePage: "", status: "new", createdAt: now,
                    stage: item.stage.key, stageUpdatedAt: now, stageUpdatedBy: "OpenSolar",
                    source: "opensolar", openSolarIds: item.ids, openSolarStage: item.stage.title.slice(0, 30),
                    openSolarSyncedAt: now, openSolarLast: item.last,
                });
                for (const id of item.ids) seen.add(id);
            } catch (err) {
                logger.warn("OpenSolar sync: client not added", { id: item.id, error: String(err) });
            }
        }
        for (const e of entries) for (const id of e.ids) seen.add(id);
    }
    // The admin page's Alerts page asks about these.
    if (!waiting) {
        const reviewRef = db.doc("syncState/opensolarReview");
        const old = (await reviewRef.get()).data();
        const key = (items) => JSON.stringify((items || []).map((g) => [g.ids, g.name, g.phone, g.email, g.address, g.openSolarStage, g.like, g.ticket || ""]));
        if (live && (!old || key(old.items) !== key(plan.review))) await reviewRef.set({ items: plan.review, updatedAt: now });
    }
    if (reads || seen.size !== (state.seen || []).length) await stateRef.set({ projects: cache, seen: [...seen] });
    return {
        live, projects: listed.length, linked, waiting, reads, changes, details, link: plan.link, review: plan.review,
        add: plan.add.map((a) => ({ name: a.visit.name, stage: a.stage.key, projects: a.ids })),
    };
}

exports.syncOpenSolar = onSchedule(
    { schedule: "every 10 minutes", region: "us-central1", secrets: [OPENSOLAR_TOKEN], timeoutSeconds: 300, maxInstances: 1 },
    async () => {
        if (!admin.apps.length) admin.initializeApp();
        const { token, orgId } = JSON.parse(OPENSOLAR_TOKEN.value());
        const result = await runSync({ db: admin.firestore(), token, orgId, live: LIVE });
        if (!LIVE) return logger.info("OpenSolar sync (preview, nothing saved)", result);
        // Counts only, so client names don't pile up in the logs.
        logger.info("OpenSolar sync", Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.length : v])));
    }
);

// For opensolar-setup.js and tests.
exports.internals = { api, listAll, loadStages, runSync };
