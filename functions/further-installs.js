// A client's further installs (Install 2, 3…), added on the admin page with "Add install".
// Firestore visitInstalls/{id}: visitId (their Ocular Visits entry, which is Install 1), stage,
// address, roofPin, attachments, quotes, openSolarIds and openSolarStage. Numbered by when they
// were added, like jobsOf() in admin.js. Each function gets the Firestore instance.

const added = (d) => (d.createdAt && typeof d.createdAt.toMillis === "function" ? d.createdAt.toMillis() : 0);

// { <visitId>: [{ id, installNo, ...fields }] } from a list of installs.
function byTicket(installs) {
  const map = new Map();
  for (const i of [...installs].sort((a, b) => added(a) - added(b))) {
    if (!map.has(i.visitId)) map.set(i.visitId, []);
    const list = map.get(i.visitId);
    list.push({ ...i, installNo: list.length + 2 });
  }
  return map;
}

async function onTicket(db, visitId) {
  const snap = await db.collection("visitInstalls").where("visitId", "==", visitId).get();
  return byTicket(snap.docs.map((d) => ({ id: d.id, ...d.data() }))).get(visitId) || [];
}

// The Ocular Visits entry or further install with this id: { ref, data, ticketId, name }, or
// null. `name` says which install when the client has several: "Maria Santos (Install 2)".
async function findJob(db, id) {
  const visit = await db.collection("visitRequests").doc(id).get();
  if (visit.exists) {
    const several = (await onTicket(db, id)).length > 0;
    return { ref: visit.ref, data: visit.data(), ticketId: id, name: `${visit.get("name") || "(no name)"}${several ? " (Install 1)" : ""}` };
  }
  const doc = await db.collection("visitInstalls").doc(id).get();
  if (!doc.exists) return null;
  const ticketId = doc.get("visitId");
  const ticket = await db.collection("visitRequests").doc(ticketId).get();
  if (!ticket.exists) return null;
  const mine = (await onTicket(db, ticketId)).find((i) => i.id === id);
  return { ref: doc.ref, data: doc.data(), ticketId, name: `${ticket.get("name") || "(no name)"} (Install ${mine ? mine.installNo : 2})` };
}

module.exports = { byTicket, onTicket, findJob };
