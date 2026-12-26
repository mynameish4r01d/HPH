// Tandem making a client quotation (make_quotation), wired into tangee.js.
//
// He only fills it in here: which client, the QuickBooks and OpenSolar PDFs attached in the
// chat, and the cover letter's parts. The PDF itself is made by the admin page, from the
// Quotation Template (HPH RENEWABLE/admin/quotation.js), so there's one template. The tool
// checks everything and leaves a ```quotation block (JSON) for the end of his reply, which
// the chat shows as a card: Open, Download, Save to client, Edit. Nothing is saved until
// the person presses Save to client (Ocular Visits, and OneDrive's Quotation folder).
//
// Keep in step with quotation.js: SETUPS' keys and the letter's parts (LETTER).
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");
const { findJob } = require("./further-installs");

const SETUPS = ["grid", "ac", "allinone"];
// The letter's parts he can fill in, and how long each can be.
const LETTER = {
  number: 40, residence: 120, address: 300, attention: 120, role: 60, kwp: 12, greeting: 120,
  body: 700, prices: 120, validity: 60, tax: 60, payment: 250, completion: 120,
};
const FILE_ID = /^[a-f0-9]{32}$/;
const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BLOCK = /\s*```quotation[ \t]*\n[\s\S]*?(?:\n?```|$)/g;

// `file(id)`: the person's own stored attachment. `state.quotation` gets the block.
function quotationTools(person, state, file) {
  if (!person.owner && !person.pages.includes("quotation")) return [];
  const text = (description) => ({ type: "string", description });
  return [betaTool({
    name: "make_quotation",
    description: "Make a client's quotation PDF from HPH's Quotation Template: cover letter, company pages, the QuickBooks quotation, terms, wiring diagram and the OpenSolar proposal. Shows the finished PDF as a card under your reply. Saves nothing. To change a quotation you made, call it again with everything, not only what changed.",
    inputSchema: {
      type: "object",
      properties: {
        visitId: text("The client's Ocular Visits entry id, or a further install's installId. Needed for Save to client."),
        quickbooksId: text("The attachment id of the QuickBooks quotation PDF."),
        opensolarId: text("The attachment id of the OpenSolar proposal PDF."),
        setup: { type: "string", enum: SETUPS, description: "grid = micro inverter grid tie, ac = micro inverter + AC coupled unit, allinone = all-in-one inverter battery solution." },
        kwp: text("System size in kWp, the number only, e.g. 2.6. Left out, it's read from the OpenSolar PDF."),
        number: text("Quotation number, e.g. HPHR-2026-0182. Left out, it's read from the QuickBooks PDF."),
        attention: text("The client's full name. Left out, it comes from the QuickBooks PDF, else the visit."),
        residence: text("The client or project line, e.g. Dela Cruz Residence. Left out, it's made from the name."),
        address: text("Left out, it comes from the QuickBooks PDF, else the visit."),
        role: text("Only if they ask to change it. Normally Owner."),
        greeting: text("Only if they ask to change it."),
        body: text("The opening paragraph. Only if they ask to change it."),
        prices: text("Only if they ask to change it."),
        validity: text("Tender validity. Only if they ask to change it."),
        tax: text("Only if they ask to change it."),
        payment: text("Terms of payment. Only if they ask to change it."),
        completion: text("Only if they ask to change it."),
      },
      required: ["setup"],
    },
    run: async (input) => {
      state.quotation = null;
      const problems = [];
      if (!SETUPS.includes(input.setup)) problems.push("The setup must be grid, ac or allinone.");
      const files = {};
      for (const [slot, id, name] of [["quickbooks", input.quickbooksId, "QuickBooks"], ["opensolar", input.opensolarId, "OpenSolar"]]) {
        if (!id) continue;
        const meta = FILE_ID.test(id) ? await file(id).getMetadata().then(([m]) => m).catch((e) => { if (e.code === 404) return null; throw e; }) : null;
        if (!meta) problems.push(`There's no attachment with the ${name} id given. Use the attachment id shown with the file, or ask them to attach it again.`);
        else if (meta.contentType !== "application/pdf") problems.push(`The ${name} file isn't a PDF.`);
        else files[slot] = id;
      }
      if (files.quickbooks && files.quickbooks === files.opensolar) problems.push("The QuickBooks and OpenSolar PDFs are the same file.");
      let client = null;
      if (input.visitId) {
        if (!person.owner && !person.pages.includes("visits")) problems.push("This account can't open Ocular Visits, so leave visitId out. They can still download the quotation.");
        else {
          client = DOC_ID.test(input.visitId) ? await findJob(admin.firestore(), input.visitId) : null;
          if (!client) problems.push("There's no Ocular Visits entry with that id. Look the client up again.");
        }
      }
      if (problems.length) return `Not made. ${problems.join(" ")}`;
      const letter = {};
      for (const [key, max] of Object.entries(LETTER)) {
        const value = typeof input[key] === "string" ? input[key].replace(/`/g, "'").trim().slice(0, max) : "";
        if (value) letter[key] = value;
      }
      state.quotation = {
        id: crypto.randomBytes(6).toString("hex"),
        date: new Date().toLocaleDateString("en-US", { timeZone: "Asia/Manila", month: "long", day: "2-digit", year: "numeric" }),
        ...(client ? { visitId: input.visitId } : {}), ...files, setup: input.setup, letter,
      };
      return `Ready${client ? ` for ${client.name}` : ""}. The PDF is shown as a card under your reply. Nothing is saved yet: ${client ? "Save to client on the card does that" : "no client is linked, so it can only be downloaded"}.`
        + (files.quickbooks ? "" : " It has no QuickBooks quotation.") + (files.opensolar ? "" : " It has no OpenSolar proposal.");
    },
  })];
}

// The reply with the card's block at the end (before the web sources, if any). A block he
// typed himself is dropped: only the tool's has been checked. `max`: the longest a saved message can be.
function withQuotation(reply, state, max = 8000) {
  const said = reply.replace(BLOCK, "").trim();
  if (!state.quotation) return said;
  const block = "```quotation\n" + JSON.stringify(state.quotation) + "\n```";
  const at = said.indexOf("\n\n**Sources:**\n");
  const main = (at < 0 ? said : said.slice(0, at)).slice(0, max - block.length - 2);
  const out = [main || "Here's the quotation.", block].join("\n\n");
  const sources = at < 0 ? "" : said.slice(at);
  return out.length + sources.length <= max ? out + sources : out;
}
const withoutQuotation = (text) => text.replace(BLOCK, "");

module.exports = { quotationTools, withQuotation, withoutQuotation };
