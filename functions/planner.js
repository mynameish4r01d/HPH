/* ===== Tangee's to-do list and calendar tools =====
   Used by functions/tangee.js. Unlike the connector's tools (mcp.js), these write.

   - To-do list: personal. todos/{email}/items/{id}
       { title, notes, due ("YYYY-MM-DD" or ""), time ("HH:MM" or ""), done, doneAt,
         viaTangee, createdAt, updatedAt }
     Tangee only ever touches the signed-in person's own list.
   - Calendar: shared by the team. calendarEvents/{id}
       { title, kind, date, endDate, start, end, location, notes, visitId, viaTangee,
         createdAt, createdBy, updatedAt, updatedBy }
     Needs the Calendar page (Settings → Accounts): View lists, Edit adds and changes
     any event and deletes the ones they added, Edit + delete deletes any.
   Keep the fields and limits in step with isValidTodo / isValidCalendarEvent in
   /firestore.rules and the "to-do" and "calendar" sections of admin/admin.js.

   Deleting always needs the person's yes. delete_todos / delete_events never delete:
   tangee.js stops Tangee's turn there (prepareDelete) and asks "Delete …?" in the
   pop-up. Only when the person's next message says yes does resolvePending() delete,
   so Tangee can't delete anything on his own.
*/
const admin = require("firebase-admin");
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");

const KINDS = ["visit", "install", "meeting", "delivery", "other"];
const KIND_NAMES = { visit: "Site visit", install: "Installation", meeting: "Meeting", delivery: "Delivery", other: "Other" };
const DELETE_TOOLS = ["delete_todos", "delete_events"];
const MAX_ADD = 20;
const PENDING_MS = 60 * 60 * 1000;   // a "Delete …?" question can be answered for an hour

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const db = () => admin.firestore();
const now = () => admin.firestore.FieldValue.serverTimestamp();
const todos = (email) => db().collection("todos").doc(email).collection("items");
const events = () => db().collection("calendarEvents");

function isDate(v) {
  if (!DATE.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === v;
}
function text(v, max) {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}
function notes(v) {
  return typeof v === "string" ? v.trim().slice(0, 2000) : "";
}
function manilaToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
}
function addDays(date, n) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const fail = (message) => { throw Object.assign(new Error(message), { tool: true }); };
const json = (v) => JSON.stringify(v);

// The person's level on the Calendar page: 0 off, 1 view, 2 edit, 3 edit + delete.
const calendarLevel = (person) => (person.owner ? 3 : ["view", "edit", "delete"].indexOf(person.levels.calendar) + 1);

function todoOut(d) {
  const t = d.data();
  return { id: d.id, title: t.title, notes: t.notes || "", due: t.due || "", time: t.time || "", done: !!t.done };
}
function eventOut(d) {
  const e = d.data();
  return {
    id: d.id, title: e.title, kind: KIND_NAMES[e.kind] || "Other", date: e.date,
    ...(e.endDate && e.endDate !== e.date ? { endDate: e.endDate } : {}),
    time: e.start ? `${e.start}${e.end ? "–" + e.end : ""}` : "all day",
    ...(e.location ? { location: e.location } : {}), ...(e.notes ? { notes: e.notes } : {}),
    ...(e.visitId ? { visitId: e.visitId } : {}), addedBy: e.createdBy,
  };
}

// The fields of a to-do from Tangee's input (only those given, for updates).
function todoFields(input, partial) {
  const out = {};
  if (!partial || "title" in input) {
    out.title = text(input.title, 200);
    if (!out.title) fail("A to-do needs a title.");
  }
  if ("notes" in input) out.notes = notes(input.notes);
  if ("due" in input) {
    out.due = input.due ? String(input.due) : "";
    if (out.due && !isDate(out.due)) fail("due must be a date like 2026-12-31, or empty.");
  }
  if ("time" in input) {
    out.time = input.time ? String(input.time) : "";
    if (out.time && !TIME.test(out.time)) fail("time must be 24-hour HH:MM, or empty.");
  }
  return out;
}

// An event from Tangee's input, merged over the saved one for updates.
function eventFields(input, saved) {
  const e = { ...(saved || {}) };
  if (!saved || "title" in input) e.title = text(input.title, 200);
  if (!e.title) fail("An event needs a title.");
  if (!saved || "kind" in input) e.kind = KINDS.includes(input.kind) ? input.kind : "other";
  if (!saved || "date" in input) e.date = String(input.date || "");
  if (!isDate(e.date)) fail("date must be a date like 2026-12-31.");
  if (input.endDate) e.endDate = String(input.endDate);
  else if (!saved || "endDate" in input) e.endDate = e.date;
  else if ("date" in input && isDate(saved.date) && isDate(saved.endDate)) {
    // Moved without a new end: it keeps its length.
    e.endDate = addDays(e.date, Math.round((Date.parse(saved.endDate) - Date.parse(saved.date)) / 864e5));
  }
  if (!e.endDate) e.endDate = e.date;
  if (!isDate(e.endDate) || e.endDate < e.date) fail("endDate must be on or after date.");
  if (!saved || "start" in input) e.start = input.start ? String(input.start) : "";
  if (!saved || "end" in input) e.end = input.end ? String(input.end) : "";
  if (e.start && !TIME.test(e.start)) fail("start must be 24-hour HH:MM, or empty for all day.");
  if (e.end && (!TIME.test(e.end) || !e.start)) fail("end must be 24-hour HH:MM, and needs a start.");
  if (e.end && e.endDate === e.date && e.end <= e.start) fail("end must be after start.");
  if (!saved || "location" in input) e.location = text(input.location, 300);
  if (!saved || "notes" in input) e.notes = notes(input.notes);
  if (!saved || "visitId" in input) e.visitId = text(input.visitId, 200);
  return e;
}

const TODO_PROPS = {
  title: { type: "string", description: "What to do, short." },
  notes: { type: "string", description: "Optional details." },
  due: { type: "string", description: "Optional due date, YYYY-MM-DD (Manila). Empty for none." },
  time: { type: "string", description: "Optional time, 24-hour HH:MM. Only with a due date." },
};
const EVENT_PROPS = {
  title: { type: "string", description: "Short name, e.g. \"Site visit: Maria Santos\"." },
  kind: { type: "string", enum: KINDS, description: "visit (ocular site visit), install, meeting, delivery or other." },
  date: { type: "string", description: "Start date, YYYY-MM-DD (Manila)." },
  endDate: { type: "string", description: "Optional last day for events over several days, YYYY-MM-DD." },
  start: { type: "string", description: "Start time, 24-hour HH:MM. Empty for all day." },
  end: { type: "string", description: "Optional end time, 24-hour HH:MM." },
  location: { type: "string", description: "Optional address or place." },
  notes: { type: "string", description: "Optional details." },
  visitId: { type: "string", description: "Optional: the Ocular Visits record id this is for." },
};

// The tools for this person. `state.changed` collects what was changed ("todo", "calendar").
function plannerTools(person, state) {
  const { email } = person;
  const level = calendarLevel(person);
  const tool = (def, run) => betaTool({
    ...def,
    run: async (input) => {
      try { return await run(input || {}); } catch (e) {
        if (e.tool) return "Not done: " + e.message;
        console.error("Planner tool failed", def.name, e);
        return "Not done: something went wrong saving it.";
      }
    },
  });

  const list = [
    tool({
      name: "list_todos",
      description: "The staff member's own to-do list (it's personal: only they see it). Returns ids for update_todo / delete_todos.",
      inputSchema: {
        type: "object",
        properties: {
          show: { type: "string", enum: ["open", "done", "all"], description: "Default open." },
          search: { type: "string", description: "Optional words to look for in the title or notes." },
        },
      },
    }, async ({ show = "open", search }) => {
      const snap = await todos(email).limit(500).get();
      const words = text(search, 100).toLowerCase();
      const items = snap.docs.map(todoOut)
        .filter((t) => show === "all" || (show === "done" ? t.done : !t.done))
        .filter((t) => !words || `${t.title} ${t.notes}`.toLowerCase().includes(words))
        .sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (a.time || "99").localeCompare(b.time || "99"));
      return json({ today: manilaToday(), count: items.length, todos: items.slice(0, 100) });
    }),
    tool({
      name: "add_todos",
      description: "Add one or more items to the staff member's own to-do list.",
      inputSchema: {
        type: "object",
        properties: { items: { type: "array", description: `1 to ${MAX_ADD} to-dos.`, items: { type: "object", properties: TODO_PROPS, required: ["title"] } } },
        required: ["items"],
      },
    }, async ({ items }) => {
      if (!Array.isArray(items) || !items.length) fail("Give at least one to-do.");
      if (items.length > MAX_ADD) fail(`At most ${MAX_ADD} at a time.`);
      const rows = items.map((i) => ({ title: "", notes: "", due: "", time: "", ...todoFields(i || {}, false) }));
      const batch = db().batch();
      const added = rows.map((row) => {
        const ref = todos(email).doc();
        batch.set(ref, { ...row, time: row.due ? row.time : "", done: false, doneAt: null, viaTangee: true, createdAt: now(), updatedAt: now() });
        return { id: ref.id, title: row.title, due: row.due };
      });
      await batch.commit();
      state.changed.add("todo");
      return json({ added });
    }),
    tool({
      name: "update_todo",
      description: "Change one of the staff member's to-dos: its title, notes, due date or time, or mark it done / not done.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, ...TODO_PROPS, done: { type: "boolean" } },
        required: ["id"],
      },
    }, async (input) => {
      const ref = todos(email).doc(text(input.id, 100) || "-");
      const snap = await ref.get();
      if (!snap.exists) fail("That to-do isn't on their list. Use list_todos for the ids.");
      const change = todoFields(input, true);
      if (typeof input.done === "boolean") {
        change.done = input.done;
        change.doneAt = input.done ? now() : null;
      }
      const due = "due" in change ? change.due : snap.get("due");
      if (!due) change.time = "";
      await ref.update({ ...change, updatedAt: now() });
      state.changed.add("todo");
      return json({ updated: todoOut(await ref.get()) });
    }),
    tool({
      name: "delete_todos",
      description: "Ask to delete items from the staff member's to-do list. This doesn't delete yet: it ends your turn and shows them a Yes / No question, and the items are only deleted if they say yes. Call it on its own, after list_todos.",
      inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "Up to 50 ids." } }, required: ["ids"] },
    }, async () => "Waiting for the staff member to confirm."),
  ];

  if (level >= 1) {
    list.push(tool({
      name: "list_events",
      description: "Events on the team's shared calendar between two dates (inclusive). Returns ids for update_event / delete_events.",
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "string", description: "YYYY-MM-DD. Default today (Manila)." },
          to: { type: "string", description: "YYYY-MM-DD. Default 30 days after from. At most a year after from." },
          search: { type: "string", description: "Optional words to look for in the title, location or notes." },
        },
      },
    }, async ({ from, to, search }) => {
      from = isDate(from) ? from : manilaToday();
      to = isDate(to) && to >= from ? to : addDays(from, 30);
      if (to > addDays(from, 366)) to = addDays(from, 366);
      const snap = await events().where("endDate", ">=", from).limit(1000).get();
      const words = text(search, 100).toLowerCase();
      const items = snap.docs.filter((d) => d.get("date") <= to)
        .map(eventOut)
        .filter((e) => !words || `${e.title} ${e.location || ""} ${e.notes || ""}`.toLowerCase().includes(words))
        .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
      return json({ today: manilaToday(), from, to, count: items.length, events: items.slice(0, 150) });
    }));
  }
  if (level >= 2) {
    list.push(
      tool({
        name: "add_event",
        description: "Add an event to the team's shared calendar (everyone with the Calendar page sees it). Check list_events first for clashes when a time is given.",
        inputSchema: { type: "object", properties: EVENT_PROPS, required: ["title", "date"] },
      }, async (input) => {
        const e = eventFields(input, null);
        const ref = events().doc();
        await ref.set({ ...e, viaTangee: true, createdAt: now(), createdBy: email, updatedAt: now(), updatedBy: email });
        state.changed.add("calendar");
        return json({ added: eventOut(await ref.get()) });
      }),
      tool({
        name: "update_event",
        description: "Change or move an event on the shared calendar. Only the fields given change.",
        inputSchema: { type: "object", properties: { id: { type: "string" }, ...EVENT_PROPS }, required: ["id"] },
      }, async (input) => {
        const ref = events().doc(text(input.id, 100) || "-");
        const snap = await ref.get();
        if (!snap.exists) fail("That event isn't on the calendar. Use list_events for the ids.");
        const saved = snap.data();
        const keep = ["title", "kind", "date", "endDate", "start", "end", "location", "notes", "visitId"];
        const e = eventFields(input, Object.fromEntries(keep.map((k) => [k, saved[k] || ""])));
        await ref.update({ ...e, updatedAt: now(), updatedBy: email });
        state.changed.add("calendar");
        return json({ updated: eventOut(await ref.get()) });
      }),
      tool({
        name: "delete_events",
        description: "Ask to delete events from the shared calendar. This doesn't delete yet: it ends your turn and shows the staff member a Yes / No question, and the events are only deleted if they say yes. Call it on its own, after list_events.",
        inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "Up to 50 ids." } }, required: ["ids"] },
      }, async () => "Waiting for the staff member to confirm."),
    );
  }
  return list;
}

// What the person may delete of what Tangee asked for: { kind, ids, labels }, or { error }.
async function deletable(person, kind, rawIds) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map((id) => text(id, 100)).filter(Boolean))].slice(0, 50);
  if (!ids.length) return { error: "no ids" };
  if (kind === "todo") {
    const snaps = await Promise.all(ids.map((id) => todos(person.email).doc(id).get()));
    const found = snaps.filter((s) => s.exists);
    return found.length ? { kind, ids: found.map((s) => s.id), labels: found.map((s) => s.get("title") + (s.get("due") ? ` (due ${s.get("due")})` : "")) } : { error: "not found" };
  }
  const level = calendarLevel(person);
  const snaps = await Promise.all(ids.map((id) => events().doc(id).get()));
  const found = snaps.filter((s) => s.exists);
  if (!found.length) return { error: "not found" };
  const allowed = found.filter((s) => level >= 3 || (level >= 2 && s.get("createdBy") === person.email));
  if (!allowed.length) return { error: "not allowed" };
  return { kind, ids: allowed.map((s) => s.id), labels: allowed.map((s) => `${s.get("title")} (${s.get("date")}${s.get("start") ? " " + s.get("start") : ""})`), skipped: found.length - allowed.length };
}

// Tangee called delete_todos / delete_events: what to ask, and what to keep until the answer.
async function prepareDelete(person, toolName, input) {
  const kind = toolName === "delete_todos" ? "todo" : "event";
  if (kind === "event" && calendarLevel(person) < 2) return { error: "Their account can't change the calendar." };
  const d = await deletable(person, kind, input && input.ids);
  if (d.error === "not found") return { error: `I couldn't find ${kind === "todo" ? "those to-dos" : "those events"} any more, so there's nothing to delete.` };
  if (d.error === "not allowed") return { error: "Those events were added by someone else, and your account can only delete events you added. An owner can give you Edit + delete on the Calendar page in Settings → Accounts." };
  if (d.error) return { error: "There was nothing to delete." };
  const where = kind === "todo" ? "your to-do list" : "the team calendar";
  const one = d.ids.length === 1;
  const question = one ? `Delete “${d.labels[0]}” from ${where}?` : `Delete these ${d.ids.length} ${kind === "todo" ? "to-dos" : "events"} from ${where}?`;
  const list = one ? "" : d.labels.map((l) => `- ${l}`).join("\n");
  const skipped = d.skipped ? `\n\n${d.skipped} other event${d.skipped === 1 ? " was" : "s were"} added by someone else, and your account can only delete your own.` : "";
  return {
    ask: [{ question, multi: false, options: [{ label: "Yes, delete", detail: one ? "" : `${d.ids.length} ${kind === "todo" ? "to-dos" : "events"}` }, { label: "No, keep", detail: "" }] }],
    text: [list, skipped.trim(), question].filter(Boolean).join("\n\n"),
    pending: { kind, ids: d.ids, labels: d.labels, question, at: Date.now() },
  };
}

// Only a clear yes deletes; "Skipped", "no", anything unclear keeps them.
function saidYes(content, question) {
  let answer = String(content || "").trim();
  if (question && answer.startsWith(question + "\n")) answer = answer.slice(question.length + 1).trim();
  if (/\b(no|not|don'?t|keep|cancel|stop|wait)\b/i.test(answer)) return false;
  return /^(yes|y|yep|yeah|sure|ok|okay|go ahead|confirm(ed)?|delete( (it|them))?|do it)\b/i.test(answer);
}

// The person answered (or ignored) a "Delete …?" question. Deletes on a yes, and
// returns a note for Tangee saying what happened.
async function resolvePending(person, pending, content, state) {
  if (!pending || !Array.isArray(pending.ids) || Date.now() - (pending.at || 0) > PENDING_MS) return null;
  const what = pending.kind === "todo" ? "to-do" : "calendar event";
  if (!saidYes(content, pending.question)) {
    return `Before this message you asked: "${pending.question}". The staff member did not say yes, so nothing was deleted. Don't delete anything unless they ask again.`;
  }
  const d = await deletable(person, pending.kind, pending.ids);   // checked again: things may have changed
  if (d.error) return `The staff member said yes to "${pending.question}", but nothing could be deleted (${d.error === "not found" ? "already gone" : "not allowed"}).`;
  const batch = db().batch();
  for (const id of d.ids) batch.delete(pending.kind === "todo" ? todos(person.email).doc(id) : events().doc(id));
  await batch.commit();
  state.changed.add(pending.kind === "todo" ? "todo" : "calendar");
  return `The staff member said yes to "${pending.question}", and these were deleted (${d.ids.length} ${what}${d.ids.length === 1 ? "" : "s"}): ${d.labels.join("; ")}. Confirm it briefly.`;
}

module.exports = { plannerTools, prepareDelete, resolvePending, DELETE_TOOLS, calendarLevel };
