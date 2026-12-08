/* ===== Tangee ↔ Todoist (one person's Todoist) =====
   Gives Tangee tools to read and change one person's Todoist through Todoist's API v1
   (https://developer.todoist.com/api/v1/), with that person's personal API token.

   - Only TODOIST_EMAIL gets these tools: the token opens one Todoist account, so
     nobody else signed in to the admin page can see or change it through Tangee.
   - The token is the secret TODOIST_TOKEN (Secret Manager, never in the repo):
       Todoist → Settings → Integrations → Developer → copy the API token, then
       firebase functions:secrets:set TODOIST_TOKEN
       firebase deploy --only functions:tangee
   - Tangee can list, add, change, complete and reopen tasks. He can't delete them.
   - Separate from the admin page's own To-do list (planner.js); the tools are named
     todoist_* so he can tell them apart.
*/
const { betaTool } = require("@anthropic-ai/sdk/helpers/beta/json-schema");

const API = "https://api.todoist.com/api/v1";
const TODOIST_EMAIL = "harold.t.hermosa@gmail.com";
const MAX_SHOWN = 100;
const TASK_ID = /^[A-Za-z0-9_-]{1,40}$/;
// Todoist's API counts priority the other way round from its app: 4 is the app's p1 (urgent).
const PRIORITY = { p1: 4, p2: 3, p3: 2, p4: 1 };
const P_NAME = { 4: "p1", 3: "p2", 2: "p3", 1: "p4" };

const toolError = (message) => Object.assign(new Error(message), { tool: true });
const clip = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");

function todoistTools(person, token) {
  const key = (token || "").trim();
  if (!person || person.email !== TODOIST_EMAIL || !key) return [];

  async function call(method, path, body) {
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 || r.status === 403) throw toolError("Todoist refused the API token. It may have been reset in Todoist; set TODOIST_TOKEN again and redeploy.");
    if (r.status === 404) throw toolError("Todoist couldn't find that task. Look it up again with todoist_list_tasks.");
    if (r.status === 429) throw toolError("Todoist is getting too many requests. Try again in a minute.");
    if (r.status === 400) throw toolError("Todoist didn't accept that (check the filter or the date wording).");
    if (!r.ok) throw new Error(`Todoist answered ${r.status}`);
    return r.status === 204 ? null : r.json();
  }

  // Reads every page of a list endpoint (results + next_cursor), up to `max` items.
  async function all(path, max) {
    const out = [];
    let cursor = null;
    do {
      const sep = path.includes("?") ? "&" : "?";
      const d = await call("GET", `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      out.push(...((d && d.results) || []));
      cursor = d && d.next_cursor;
    } while (cursor && out.length < max);
    return out.slice(0, max);
  }

  let projects = null;
  const projectList = async () => (projects = projects || await all("/projects", 500));
  async function projectNames() {
    return new Map((await projectList()).map((p) => [p.id, p.name]));
  }
  // A project by name: exact (any case) first, else the only one containing it.
  async function projectId(name) {
    const want = clip(name, 120).toLowerCase();
    if (!want) return undefined;
    const list = await projectList();
    const exact = list.filter((p) => (p.name || "").toLowerCase() === want);
    const near = exact.length ? exact : list.filter((p) => (p.name || "").toLowerCase().includes(want));
    if (near.length === 1) return near[0].id;
    throw toolError(`No single Todoist project matches "${name}". Projects: ${list.map((p) => p.name).join(", ")}.`);
  }

  const taskOut = (t, names) => ({
    id: t.id,
    task: t.content,
    notes: t.description || undefined,
    due: t.due ? `${t.due.string || t.due.date}${t.due.is_recurring ? " (repeats)" : ""}` : undefined,
    dueDate: t.due ? t.due.date : undefined,
    priority: P_NAME[t.priority] || "p4",
    project: names.get(t.project_id) || undefined,
    labels: t.labels && t.labels.length ? t.labels : undefined,
  });
  const byDue = (a, b) => (a.dueDate || "9999").localeCompare(b.dueDate || "9999");
  const checkId = (id) => {
    const v = clip(String(id || ""), 40);
    if (!TASK_ID.test(v)) throw toolError("That isn't a Todoist task id. Look it up with todoist_list_tasks first.");
    return v;
  };
  // The fields add and update share, from the tool's input.
  async function fields(input) {
    const body = {};
    if (input.content !== undefined) body.content = clip(input.content, 500);
    if (input.description !== undefined) body.description = clip(input.description, 4000);
    if (input.due_string !== undefined) body.due_string = clip(input.due_string, 120) || "no date";
    if (input.priority !== undefined) {
      if (!PRIORITY[input.priority]) throw toolError("Priority is p1 (urgent), p2, p3 or p4 (normal).");
      body.priority = PRIORITY[input.priority];
    }
    if (Array.isArray(input.labels)) body.labels = input.labels.map((l) => clip(l, 60)).filter(Boolean).slice(0, 20);
    return body;
  }

  const tool = (def, run) => betaTool({
    ...def,
    run: async (input) => {
      try {
        return await run(input || {});
      } catch (e) {
        if (e.tool) return "Not done: " + e.message;
        console.error("Todoist tool failed", def.name, e.message);
        return "Not done: Todoist couldn't be reached just now.";
      }
    },
  });

  const taskFields = {
    description: { type: "string", description: "Notes under the task." },
    due_string: { type: "string", description: "When, in Todoist's own words: \"tomorrow 3pm\", \"every Monday\", \"Dec 12\". \"no date\" removes the date." },
    priority: { type: "string", enum: ["p1", "p2", "p3", "p4"], description: "As in the Todoist app: p1 urgent … p4 normal." },
    labels: { type: "array", items: { type: "string" }, description: "Label names (replaces the task's labels when updating)." },
  };

  return [
    tool({
      name: "todoist_list_tasks",
      description: "Open tasks in the staff member's own Todoist (not the admin page's To-do list). Uses Todoist's filter language. Returns ids for todoist_update_task / todoist_complete_task.",
      inputSchema: {
        type: "object",
        properties: {
          filter: { type: "string", description: "A Todoist filter, e.g. \"today | overdue\" (the default), \"7 days\", \"#Work\", \"p1\", \"search: Santos\", \"no date\". Use \"all\" for every open task." },
        },
      },
    }, async ({ filter }) => {
      const query = clip(filter, 1024) || "today | overdue";
      const tasks = query.toLowerCase() === "all"
        ? await all("/tasks", 500)
        : await all(`/tasks/filter?query=${encodeURIComponent(query)}`, 500);
      const names = await projectNames();
      const shown = tasks.map((t) => taskOut(t, names)).sort(byDue);
      return JSON.stringify({
        filter: query,
        count: shown.length,
        ...(shown.length > MAX_SHOWN ? { note: `Showing ${MAX_SHOWN} of ${shown.length}.` } : {}),
        tasks: shown.slice(0, MAX_SHOWN),
      });
    }),
    tool({
      name: "todoist_list_projects",
      description: "The project names in the staff member's own Todoist.",
      inputSchema: { type: "object", properties: {} },
    }, async () => JSON.stringify((await projectList()).map((p) => p.name))),
    tool({
      name: "todoist_add_task",
      description: "Add a task to the staff member's own Todoist. Without a project it goes to their Inbox.",
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string", description: "The task, short and clear." },
          project: { type: "string", description: "Optional project name." },
          ...taskFields,
        },
        required: ["content"],
      },
    }, async (input) => {
      const body = await fields(input);
      if (!body.content) throw toolError("The task needs some words.");
      const project = await projectId(input.project);
      if (project) body.project_id = project;
      const t = await call("POST", "/tasks", body);
      return JSON.stringify({ added: taskOut(t, await projectNames()) });
    }),
    tool({
      name: "todoist_update_task",
      description: "Change a task in the staff member's own Todoist: its words, notes, date, priority or labels. Look the id up with todoist_list_tasks first.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          content: { type: "string", description: "New wording." },
          ...taskFields,
        },
        required: ["id"],
      },
    }, async (input) => {
      const id = checkId(input.id);
      const body = await fields(input);
      if (!Object.keys(body).length) throw toolError("Nothing to change was given.");
      const t = await call("POST", `/tasks/${id}`, body);
      return JSON.stringify({ updated: taskOut(t, await projectNames()) });
    }),
    tool({
      name: "todoist_complete_task",
      description: "Tick off a task in the staff member's own Todoist. A repeating task moves on to its next date.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    }, async ({ id }) => {
      await call("POST", `/tasks/${checkId(id)}/close`);
      return "Completed.";
    }),
    tool({
      name: "todoist_reopen_task",
      description: "Un-tick a completed task in the staff member's own Todoist.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    }, async ({ id }) => {
      await call("POST", `/tasks/${checkId(id)}/reopen`);
      return "Reopened.";
    }),
  ];
}

module.exports = { todoistTools, TODOIST_EMAIL };
