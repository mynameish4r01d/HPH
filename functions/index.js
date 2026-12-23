// Emails the admins whenever a visitor submits one of the public forms:
// Schedule a Visit (`visitRequests`), Join the Waitlist and Reserve a Power
// Pack (both `waitlist`) and the Event Sign-up page (`eventContacts`).
//
// Triggered by a new document. Only entries from the public forms notify: the
// forms never set `source`, while entries added by staff ("admin"), copied from
// installs/waitlist/OpenSolar all do, so those are skipped.
//
// Sends through Resend (https://resend.com) with one secret, set with
// `firebase functions:secrets:set RESEND_API_KEY` (never in the repo).
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");

// Who gets the alert, until the owners choose in the admin page's Settings →
// Email alerts (Firestore settings/emailAlerts, read by recipients() below).
// Keep in step with DEFAULT_ALERT_EMAILS in HPH RENEWABLE/admin/admin.js.
// hphtechsolutions.com is verified in Resend (Tokyo region,
// DNS at GoDaddy), so FROM must stay an address on that domain; it doesn't need
// to be a real mailbox, since replies go to the visitor via reply_to.
// Each owner gets their own email, so one address Resend refuses can't block
// the others.
const ADMIN_EMAILS = ["harold.t.hermosa@gmail.com", "jeff.hermosa@gmail.com", "lerin.hermosa@gmail.com"];
const FROM = "HPH Alerts <alerts@hphtechsolutions.com>";

// Must match the region of your Firestore database (us-central1 here).
const REGION = "us-central1";

const LOGO_URL = "https://hphtechsolutions.com/HPH%20RENEWABLE/global-elements/element3.png";
const ADMIN_URL = "https://hphtechsolutions.com/hphrenewable/admin/";

// Google Maps directions for the Address link, like directionsUrl() in the
// admin page (admin/admin.js): to the roof pin if there is one, else the place
// picked from Google's suggestions, else the typed address. On phones it
// opens the Maps app.
function directionsUrl(d) {
    const url = new URL("https://www.google.com/maps/dir/");
    url.searchParams.set("api", "1");
    const pin = d.roofPin;
    const place = d.addressPlace;
    if (pin && Number.isFinite(pin.lat) && Number.isFinite(pin.lng)) {
        url.searchParams.set("destination", `${pin.lat},${pin.lng}`);
    } else if (place && Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
        url.searchParams.set("destination", `${place.lat},${place.lng}`);
        if (place.id) url.searchParams.set("destination_place_id", String(place.id));
    } else if (oneLine(d.address)) {
        url.searchParams.set("destination", oneLine(d.address));
    } else {
        return "";
    }
    return url.toString();
}

const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").trim();

const peso = (n) => `₱${Math.round(n).toLocaleString("en-US")}`;
const validEmail = (v) => /^\S+@\S+$/.test(v || "");

// Contact rows every form has: name, mobile (tap to call) and email.
const contactRows = (d) => [
    ["Name", oneLine(d.name)],
    ["Mobile", oneLine(d.phone), `tel:${oneLine(d.phone).replace(/[^\d+]/g, "")}`],
    ["Email", oneLine(d.email), validEmail(d.email) ? `mailto:${oneLine(d.email)}` : ""],
];

// The email itself, as plain text and HTML. `rows` are [label, value, optional
// link]; `kind` is the grey line above the name ("New site visit request").
// Styled like the website: white page, Inter, near-black text, hairline borders, 4px corners.
function renderEmail({ kind, ticket, name, rows, message, footer, link }) {
    const text = [
        ...rows.filter(([, v]) => v).map(([k, v, l]) => `${k}: ${v}${l && /^https/.test(l) ? ` (${l})` : ""}`),
        ...(message ? ["", `Message: ${message}`] : []),
        "",
        `Open in the admin page: ${link}`,
        `Ticket: #${ticket}`,
    ].join("\n");

    const FONT = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
    const rowHtml = rows
        .filter(([, v]) => v)
        .map(([k, v, l]) => {
            const val = l && l !== "tel:" ? `<a href="${esc(l)}" style="color:#1A1A1A;text-decoration:underline;text-decoration-color:#C7C7CC;">${esc(v)}</a>` : esc(v);
            return `<tr><td style="padding:12px 16px 12px 0;border-top:1px solid #E5E5E7;color:#7D8187;font-size:12px;width:120px;vertical-align:top;">${esc(k)}</td>` +
                `<td style="padding:12px 0;border-top:1px solid #E5E5E7;color:#1A1A1A;font-size:15px;line-height:1.45;vertical-align:top;word-break:break-word;overflow-wrap:anywhere;">${val}</td></tr>`;
        })
        .join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;font-family:${FONT};color:#1A1A1A;">
<tr><td align="center" style="padding-bottom:64px;"><img src="${LOGO_URL}" width="260" alt="HPH Renewable" style="display:block;margin:0 auto;border:0;height:auto;width:260px;max-width:100%;"></td></tr>
<tr><td style="font-size:12px;font-weight:500;color:#7D8187;">${esc(kind)} &middot; #${esc(ticket)}</td></tr>
<tr><td style="padding:6px 0 28px;font-size:34px;font-weight:600;line-height:1.15;letter-spacing:-0.02em;color:#1A1A1A;">${esc(name) || "Unknown"}</td></tr>
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #E5E5E7;">${rowHtml}</table></td></tr>
${message ? `<tr><td style="padding-top:28px;"><div style="border:1px solid #E5E5E7;border-radius:4px;padding:14px 16px;font-size:15px;line-height:1.55;color:#1A1A1A;white-space:pre-wrap;"><div style="font-size:12px;color:#7D8187;margin-bottom:6px;">Message</div>${esc(message)}</div></td></tr>` : ""}
<tr><td align="center" style="padding-top:40px;font-size:12px;line-height:1.5;color:#7D8187;text-align:center;">${esc(footer)}<br><a href="${esc(link)}" style="color:#7D8187;">Open it on the admin page</a>.</td></tr>
</table>
</td></tr></table></body></html>`;
    return { text, html };
}

// Who gets this kind of alert ("visits", "waitlist" or "events"): the list
// saved in Settings → Email alerts, or ADMIN_EMAILS until one is saved (or if
// it can't be read). A saved empty list means nobody.
async function recipients(kind) {
    try {
        if (!admin.apps.length) admin.initializeApp();
        const snap = await admin.firestore().doc("settings/emailAlerts").get();
        const list = snap.exists ? snap.get(kind) : null;
        if (Array.isArray(list)) {
            return [...new Set(list.map((e) => String(e).trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
        }
    } catch (err) {
        logger.error("Couldn't read the email alert settings; using ADMIN_EMAILS", { error: String(err) });
    }
    return ADMIN_EMAILS;
}

// One email per person, so one address Resend refuses can't block the others.
// Failures are logged, never rethrown: the entry is saved either way, and a
// retry would just send duplicates.
async function sendAlert({ kind, id, what, subject, replyTo, text, html }) {
    const list = await recipients(kind);
    if (!list.length) logger.info(`${what} alert: nobody is set to get it`, { id });
    for (const to of list) {
        try {
            const res = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: { Authorization: `Bearer ${RESEND_API_KEY.value().trim()}`, "Content-Type": "application/json" },
                body: JSON.stringify({ from: FROM, to: [to], reply_to: replyTo, subject: subject.slice(0, 150), text, html }),
            });
            if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
            logger.info(`${what} alert sent`, { id, to });
        } catch (err) {
            logger.error(`${what} alert failed`, { id, to, error: String(err) });
        }
    }
}

const ticketOf = (id) => id.slice(0, 6).toUpperCase();
// The record on the admin page ("Links to a record" in CLAUDE.md); the short
// address passes the #… on through sign-in.
const recordUrl = (page, id) => `${ADMIN_URL}#${page}/${encodeURIComponent(id)}`;

// ------------------------------------------------------------ Schedule a Visit

exports.notifyNewVisit = onDocumentCreated(
    { document: "visitRequests/{id}", region: REGION, secrets: [RESEND_API_KEY] },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const d = snap.data();
        if (d.source) return; // not from the public form
        const id = event.params.id;

        const rows = [
            ...contactRows(d),
            ["Property", oneLine(d.propertyType)],
            ["Address", oneLine(d.address), directionsUrl(d)],
            ["Interested in", oneLine(d.product)],
            ["Monthly bill", oneLine(d.monthlyBill)],
            ["Usage pattern", oneLine(d.usagePattern) || "Not sure"],
            ["Preferred time", oneLine(d.preferredTime)],
        ];
        if (Array.isArray(d.aircons)) {
            rows.push(["Aircons", d.aircons.length ? `${d.aircons.length} (${d.aircons.map(oneLine).join(", ")})` : "None"]);
        }
        if (d.roofPin && typeof d.roofPin.lat === "number" && typeof d.roofPin.lng === "number") {
            rows.push([
                "Roof pin",
                d.roofPin.adjusted ? "Pinned by the client" : "Address only, not adjusted by the client",
                `https://www.google.com/maps?q=${d.roofPin.lat},${d.roofPin.lng}`,
            ]);
        }
        const files = (Array.isArray(d.attachments) ? d.attachments.length : 0) + (Array.isArray(d.roofPhotos) ? d.roofPhotos.length : 0);
        if (files) rows.push(["Attached files", `${files} (view on the admin page)`]);
        if (d.referralCode) rows.push(["Referral code", oneLine(d.referralCode)]);

        const { text, html } = renderEmail({
            kind: "New site visit request", ticket: ticketOf(id), name: oneLine(d.name), rows,
            message: d.message ? String(d.message).trim() : "",
            footer: "Sent automatically when someone submits the Schedule a Visit form.",
            link: recordUrl("visits", id),
        });
        await sendAlert({
            kind: "visits", id, what: "Visit", subject: `New site visit request: ${oneLine(d.name) || "Unknown"}`,
            replyTo: validEmail(d.email) ? d.email : undefined, text, html,
        });
    }
);

// ------------------------------------- Join the Waitlist / Reserve a Power Pack

exports.notifyNewWaitlist = onDocumentCreated(
    { document: "waitlist/{id}", region: REGION, secrets: [RESEND_API_KEY] },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const d = snap.data();
        if (d.source) return; // added on the admin page
        const id = event.params.id;
        const powerPack = d.system === "Power Pack";

        // "1 × MSU4000 Elite, 2 × B4000 Elite"
        const order = Object.entries(d.quantities && typeof d.quantities === "object" ? d.quantities : {})
            .filter(([, n]) => Number(n) > 0)
            .map(([product, n]) => `${n} × ${oneLine(product)}`)
            .join(", ");
        const files = Array.isArray(d.attachments) ? d.attachments.length : 0;
        const rows = [
            ...contactRows(d),
            ["Address", oneLine(d.address), directionsUrl(d)],
            ["System", powerPack ? "" : oneLine(d.system)],
            ["Order", order],
            ["Estimate", Number(d.estimatedTotal) > 0 ? `${peso(d.estimatedTotal)} (starting prices, not a quote)` : ""],
            ["Attached files", files ? `${files} (view on the admin page)` : ""],
            ["Referral code", oneLine(d.referralCode)],
        ];

        const heading = powerPack ? "New Power Pack reservation" : "New waitlist sign-up";
        const { text, html } = renderEmail({
            kind: heading, ticket: ticketOf(id), name: oneLine(d.name), rows,
            message: d.message ? String(d.message).trim() : "",
            footer: powerPack
                ? "Sent automatically when someone submits the Reserve a Power Pack form."
                : "Sent automatically when someone submits the Join the Waitlist form.",
            link: recordUrl("waitlist", id),
        });
        await sendAlert({
            kind: "waitlist", id, what: "Waitlist", subject: `${heading}: ${oneLine(d.name) || "Unknown"}`,
            replyTo: validEmail(d.email) ? d.email : undefined, text, html,
        });
    }
);

// ------------------------------------------------------------ Event Sign-up

exports.notifyNewEventContact = onDocumentCreated(
    { document: "eventContacts/{id}", region: REGION, secrets: [RESEND_API_KEY] },
    async (event) => {
        const snap = event.data;
        if (!snap) return;
        const d = snap.data();
        if (d.source) return;
        const id = event.params.id;

        const rows = [...contactRows(d), ["Event", oneLine(d.event)]];
        const { text, html } = renderEmail({
            kind: "New event sign-up", ticket: ticketOf(id), name: oneLine(d.name), rows, message: "",
            footer: "Sent automatically when someone signs up on the Event Sign-up page.",
            link: recordUrl("events", id),
        });
        await sendAlert({
            kind: "events", id, what: "Event contact",
            subject: `New event sign-up: ${oneLine(d.name) || "Unknown"}${oneLine(d.event) ? ` (${oneLine(d.event)})` : ""}`,
            replyTo: validEmail(d.email) ? d.email : undefined, text, html,
        });
    }
);

// Tandem connector (remote MCP server) over the admin data: one key reads, the other can
// also change inventory stock; see mcp.js.
exports.claudeMcp = require("./mcp").claudeMcp;

// OpenSolar stage changes -> Ocular Visits stages, every 10 minutes; see opensolar.js.
exports.syncOpenSolar = require("./opensolar").syncOpenSolar;

// Tandem — AI chat assistant on the HPH Renewable site
exports.tangee = require("./tangee").tangee;

// The admin page's OneDrive page: the app's folder in one connected account, through Microsoft Graph; see onedrive.js.
exports.onedrive = require("./onedrive").onedrive;
