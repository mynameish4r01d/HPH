// One-time setup for the OpenSolar sync (opensolar.js). Run it in a terminal:
//
//   node functions/opensolar-setup.js
//
// It checks your OpenSolar key (or signs you in to get one), stops it expiring,
// shows how your OpenSolar stages match Ocular Visits, and saves the key in
// Firebase as the secret OPENSOLAR_TOKEN. Nothing is written to a file.
const readline = require("node:readline");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { api, listAll, loadStages } = require("./opensolar").internals;

const API = "https://api.opensolar.com";
const LABELS = { visited: "Visited", quoted: "Quote sent", installing: "Installing", installed: "Installed" };

function ask(question, hidden = false) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
        rl.question(question, (answer) => {
            rl.close();
            if (hidden) process.stdout.write("\n");
            resolve(answer.trim());
        });
        if (hidden) rl._writeToOutput = () => {}; // don't show what's typed
    });
}

async function send(method, url, body, token) {
    const res = await fetch(`${API}${url}`, {
        method,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`OpenSolar answered ${res.status}`);
    return res.json();
}

async function main() {
    console.log("\nOpenSolar sync setup. What you type for the key and password stays hidden.\n");
    let token = await ask("Paste your OpenSolar API key, or just press Enter to sign in instead: ", true);
    let session;
    if (token) {
        session = await api("/api/fetch_token/", token);
    } else {
        const username = await ask("OpenSolar email: ");
        const password = await ask("OpenSolar password: ", true);
        const code = await ask("Two-factor code (press Enter if you don't use one): ");
        session = await send("POST", "/api-token-auth/", { username, password, ...(code ? { token: code } : {}) });
    }
    token = session.token || token;
    console.log("Signed in to OpenSolar.");

    // A "machine user" key doesn't expire after 7 days.
    const text = JSON.stringify(session);
    const user = session.user || {};
    const userId = user.id || session.user_id || (text.match(/\/auth\/users\/(\d+)\//) || [])[1]
        || await ask("Your OpenSolar user ID: ");
    try {
        await send("PATCH", `/auth/users/${userId}/`, { is_machine_user: true }, token);
        console.log("The key no longer expires.");
    } catch (err) {
        console.log(`WARNING: couldn't stop the key expiring (${err.message}). It may stop working after 7 days.`);
    }

    const orgs = [...new Set([...text.matchAll(/\/api\/orgs\/(\d+)\/|"org_id":\s*"?(\d+)/g)].map((m) => m[1] || m[2]))];
    const orgId = orgs.length === 1 ? orgs[0]
        : await ask(`Your OpenSolar organisation ID${orgs.length ? ` (one of ${orgs.join(", ")})` : ""}: `);
    if (!/^\d+$/.test(orgId)) throw new Error("The organisation ID should be a number.");

    const stages = await loadStages(orgId, token);
    const projects = await listAll(`/api/orgs/${orgId}/projects/`, token);
    console.log(`\nOrganisation ${orgId}: ${projects.length} projects, ${projects.filter((p) => p.workflow && p.workflow.active_stage_id).length} with a stage.`);
    console.log("\nOpenSolar stage -> Ocular Visits stage");
    for (const s of stages.byId.values()) console.log(`  ${s.workflow ? `${s.workflow}: ` : ""}${s.title} -> ${LABELS[s.key] || "(ignored)"}`);

    console.log("\nSaving the key in Firebase…");
    const saved = spawnSync("firebase", ["functions:secrets:set", "OPENSOLAR_TOKEN", "--data-file", "-"], {
        cwd: path.join(__dirname, ".."),
        input: JSON.stringify({ token, orgId }),
        stdio: ["pipe", "inherit", "inherit"],
    });
    if (saved.status !== 0) throw new Error("Firebase didn't save the key. Run `firebase login`, then run this again.");
    console.log("\nDone. Copy the stage list above and send it to Claude (it has no passwords or keys in it).\n");
}

main().catch((err) => {
    console.error(`\nSetup stopped: ${err.message}`);
    if (/ 40[13]/.test(err.message)) console.error("Check the key or password, and that API Access is on in OpenSolar (Control > Wallet).");
    process.exit(1);
});
