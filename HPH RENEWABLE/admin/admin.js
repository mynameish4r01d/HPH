// Admin overview of ocular site visit ("Schedule a Visit") requests (Firestore: visitRequests),
// "Join the Waitlist" sign-ups (Firestore: waitlist) and feedback
// (Firestore: feedback).
//
// Sign-in uses Firebase Authentication: email + password, or "Sign in with
// Google". Passwords are never stored in this repo — password accounts are
// created in the Firebase console → Authentication → Users → Add user; Google
// needs no account setup.
//
// Who gets in, and with which role:
//   - Owners (OWNER_EMAILS below, isOwner() in /firestore.rules and
//     /storage.rules; keep the three in step) are always admins.
//   - Everyone else is a user with a level per page (View, Edit, or Edit +
//     delete) in Firestore staffRoles/{email}, set by the owners in the
//     Accounts section (`access`, can()). See the "accounts" section below.
//   - The original Team Workspace and installer emails (LEGACY_ACCESS) keep
//     their old access until they're given an entry.
// Users have no overview; each page they can edit may start on its own pane
// (userHome(): "Add installation", "New checklist", "Stock on
// hand", "Add to wishlist"). Owner-only: the overview, Accounts, OpenSolar
// import and completing wishlist items.
// The rules are what actually protect the data; the page only decides what
// it displays.

import { firebaseConfig } from "../firebase-config.js";
import { CHECKLISTS, CHECKLIST_TABS, CHECKLIST_VERSION, SYSTEMS } from "./checklist-templates.js";
import { findReferrer } from "../referral-codes.js";
import { tidyName, tidyAddress } from "../text-format.js";
import { GOOGLE_MAPS_API_KEY } from "../maps-config.js";
import { initPlanner, showTodo, showCalendar, showCalendarEvent, loadTodos, resetPlanner } from "./planner.js";
import { initOneDrive, setupOneDriveDrop, showOneDrive, resetOneDrive, oneDriveBusy, oneDriveUploads, oneDriveReturned, saveToOneDrive } from "./onedrive.js";
import { initQuotation, showQuotation, hideQuotation, resetQuotation, quotationUnsaved } from "./quotation.js";

const FIREBASE_VERSION = "12.3.0";
// Owners: permanent admins, fixed in code so nobody can be locked out. Keep
// in step with isOwner() in /firestore.rules and /storage.rules. Everyone
// else's role is set in the Accounts section (Firestore staffRoles/{email}).
const OWNER_EMAILS = [
    "harold.t.hermosa@gmail.com",
    "jeff.hermosa@hphtechsolutions.com",
    "lerin.hermosa@hphtechsolutions.com",
];
// Every other account is a user with a level per page, chosen by an owner in
// the Accounts section: "view", "edit" or "delete" (edit + delete); a page
// that isn't listed is off. Keep the page keys in step with can() in
// /firestore.rules and /storage.rules.
const ACCESS_PAGES = [
    ["visits", "Ocular Visits"], ["waitlist", "Waitlist"], ["feedback", "Feedback"], ["nda", "NDA"],
    ["events", "Event Contacts"], ["installs", "Installs"], ["checklists", "Checklists"], ["inventory", "Inventory"], ["wishlist", "Wishlist"],
    ["calendar", "Calendar"], ["onedrive", "OneDrive"], ["quotation", "Quotation Template"],
];
const ACCESS_LEVELS = ["view", "edit", "delete"];
const LEVEL_LABELS = { off: "Off", view: "View", edit: "Edit", delete: "Edit + delete" };
// The original Team Workspace and installer accounts keep this access until
// they're given an entry in the Accounts section (the rules do the same).
const LEGACY_ACCESS = {
    "inquiries@hphtechsolutions.com": { visits: "edit", waitlist: "edit", installs: "edit", inventory: "edit", wishlist: "edit", calendar: "edit" },
    "hphrenewable@gmail.com": { checklists: "edit", inventory: "edit", calendar: "edit" },
};
// Accounts set up before the one Checklists page had Inspection and
// Commissioning instead: they get the higher of the two (the rules do the same).
function withChecklists(pages) {
    if (!pages || ACCESS_LEVELS.includes(pages.checklists)) return pages;
    const old = Math.max(...["inspection", "installation"].map((key) => ACCESS_LEVELS.indexOf(pages[key])));
    return old >= 0 ? { ...pages, checklists: ACCESS_LEVELS[old] } : pages;
}
const MAX_ROWS = 500;

// Serial number formats (same as portfolio-counters.js and the rules'
// isValidSerial): MX2250 micro inverters "Y" + 15, solar panels a capital letter + 18 (older ones start with Z, newer batches with other letters such as J).
const INVERTER_SN = /^Y[0-9A-Z]{15}$/;
const PANEL_SN = /^[A-Z][0-9A-Z]{18}$/;
// Panel serials aren't held to that shape when a new batch is added (a new
// panel model can have a different length): any 8-30 letters and digits are
// accepted. Only
// serials in the usual shape (PANEL_SN) get a `serials` document, so they're
// the ones kept unique across installs, like the battery serials (BATTERY_SN).
const PANEL_SN_ANY = /^[A-Z0-9]{8,30}$/;

// Stale alert: an open visit request or waitlist sign-up (not marked done /
// contacted) older than this many hours gets an amber "No contact" tag, and
// past STALE_HOURS a red "Stale" tag.
const STALE_WARN_HOURS = 48;
const STALE_HOURS = 72;

// Waitlist product filter, in this order.
const WAITLIST_PRODUCTS = ["MSU4000 Elite", "MAU5000 Elite", "B4000 Elite", "B5000 Elite", "SigenStor Neo", "Sigen Battery 7.5 kWh", "Power Pack", "Power Pack DIY Kit"];
// No longer carried (TSUN stopped the MAU5000 Elite): their chips show only
// while a sign-up still lists them (2026-12-21, at the owner's request).
const RETIRED_PRODUCTS = new Set(["MAU5000 Elite", "B5000 Elite"]);

const status = document.querySelector(".admin-status");

const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
let appSdk, authSdk, firestore;
try {
    [appSdk, authSdk, firestore] = await Promise.all([
        import(`${base}/firebase-app.js`),
        import(`${base}/firebase-auth.js`),
        import(`${base}/firebase-firestore.js`),
    ]);
} catch (err) {
    status.textContent = "Couldn't load the admin tools. Check your connection and reload the page.";
    throw err;
}

const app = appSdk.initializeApp(firebaseConfig);
const auth = authSdk.getAuth(app);
// Tandem (the AI assistant) sends this token so its server knows the user is staff.
window.tangeeIdToken = () => auth.currentUser ? auth.currentUser.getIdToken() : null;
// Owners see Tandem's API costs on his Settings page (the server checks too).
window.tangeeIsOwner = () => role === "admin";
// Tells Tandem who is signed in, so the next person on a shared computer starts
// with a clean chat (Tandem.setUser), whenever tangee.js has loaded.
function tangeeUser(email) {
    if (window.Tandem) window.Tandem.setUser(email);
    else document.addEventListener("tangee:ready", () => window.Tandem.setUser(email), { once: true });
}
const db = firestore.getFirestore(app);

// Signed out when the browser tab is closed.
await authSdk.setPersistence(auth, authSdk.browserSessionPersistence);

// Signed out after this long away from the page (see "auto sign-out" near
// the end). Coming back more than that after leaving it signed in signs out
// before anything shows.
const AWAY_SIGNOUT_MS = 15 * 60 * 1000;
const LEFT_AT_KEY = "hph-admin-left-at";
let leftAt = 0;
let awayTimer = 0;
let pickingFile = false;
let signedOutAway = false;
let awayOnArrival = false;

// A link to one record (…/admin/#visits/<id>, see "links to a record"), opened
// once signed in and loaded. firstLoad is that sign-in's loadSubmissions().
const LINK_KEY = "hph-admin-link";
let pendingLink = linkOnArrival();
let firstLoad = null;
// The last record a link opened ({ tab, id }): reloading the lists keeps it.
let linkedEntry = null;

function forgetLeaving() {
    leftAt = 0;
    clearTimeout(awayTimer);
    try { sessionStorage.removeItem(LEFT_AT_KEY); } catch { /* nothing kept */ }
}

try {
    const left = Number(sessionStorage.getItem(LEFT_AT_KEY));
    sessionStorage.removeItem(LEFT_AT_KEY);
    if (left && Date.now() - left >= AWAY_SIGNOUT_MS) {
        await auth.authStateReady();
        if (auth.currentUser) {
            await authSdk.signOut(auth);
            awayOnArrival = true;
        }
    }
} catch (err) {
    console.warn("Admin: couldn't check time away", err);
}

const loginSection = document.querySelector(".admin-login");
const loginForm = document.querySelector(".admin-login-form");
const loginError = loginForm.querySelector(".admin-error");
const loginButton = loginForm.querySelector(".admin-button");
const dashboard = document.querySelector(".admin-dashboard");
const account = document.querySelector(".admin-account");
const loadError = document.querySelector(".admin-load-error");
const search = document.querySelector(".admin-search");
const statusFilter = document.querySelector(".admin-status-filter");
const refreshButton = document.querySelector(".admin-refresh");
const referrals = document.querySelector(".admin-referrals");
const sourceFilter = document.querySelector(".admin-source-filter");
const productFilter = document.querySelector(".admin-product-filter");
const listCount = document.querySelector(".admin-list-count");
const exportButton = document.querySelector(".admin-export");
const mainArea = document.querySelector(".admin-main");
const overview = document.querySelector(".admin-overview");
const detailPane = document.querySelector(".admin-detail-pane");
const installActions = document.querySelector(".admin-install-actions");
const checklistActions = document.querySelector(".admin-checklist-actions");
const addEntryActions = document.querySelector(".admin-add-entry-actions");

// Desktop layout (sidebar + detail pane); matches the 750px mobile breakpoint
// in styles.css. Phones open entries in place instead.
const desktop = window.matchMedia("(min-width: 751px)");

const emptyData = () => ({ visits: [], waitlist: [], feedback: [], installs: [], nda: [], events: [], checklists: [], inventory: [], wishlist: [], accounts: [], visitInstalls: [] });
let data = emptyData();
// "admin" (an owner: everything) or "user" (the pages in `access`); null
// signed out.
let role = null;
// A user's level per page, e.g. { visits: "edit", nda: "view" }.
let access = {};
let currentEmail = "";
let activeTab = "visits";
// Each page keeps its own search (2026-12-21, at the owner's request): the
// one search box shows the open page's text, and switching pages saves it
// and brings back the other page's (blank the first time; see selectTab()).
let tabSearches = {};
// Likewise each page's open entry (desktop pane): switching pages closes the
// one showing and reopens the new page's own, if it had one.
let tabOpenIds = {};
// And a form left open on a page (e.g. a half-filled Add sign-up) is parked,
// fields and all, and put back when that page is opened again (2026-12-21,
// at the owner's request, for copying details across from another page).
let parkedForms = {};
let activeProduct = "all";
// The entry shown in the detail pane (desktop), as { tab, id }.
let selected = null;
// True while the install form (add / edit) is in the detail pane.
let formOpen = false;
// True when the saved accounts (staffRoles) couldn't be read, e.g. before
// the rules that allow it are published.
let accountsUnavailable = false;


// ---------------------------------------------------------------- helpers

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
}

function toDate(timestamp) {
    return timestamp && typeof timestamp.toDate === "function" ? timestamp.toDate() : null;
}

function formatDate(date) {
    if (!date) return "—";
    return date.toLocaleString(undefined, {
        year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    });
}

// Whose referral a code is: "Mike P. Medina (HPH-MPM01)", or the code with
// "Unknown code" if it isn't on the sales team list (../referral-codes.js),
// e.g. from before codes were checked.
function referrerLabel(code) {
    const person = findReferrer(code);
    return person ? `${person.name} (${person.code})` : `${code} (Unknown code)`;
}

function isOwnerEmail(email) {
    return Boolean(email) && OWNER_EMAILS.includes(email.toLowerCase());
}

// Whether the signed-in account may use `page` at `level` ("view", "edit" or
// "delete"). Owners may do everything.
function can(page, level = "view") {
    if (role === "admin") return true;
    const have = ACCESS_LEVELS.indexOf(access[page]);
    return have >= 0 && have >= ACCESS_LEVELS.indexOf(level);
}

// The pages a user can see at all.
const visiblePages = (map = access) => ACCESS_PAGES.map(([key]) => key).filter((key) => ACCESS_LEVELS.includes(map[key]));

function show(section) {
    status.hidden = section !== status;
    loginSection.hidden = section !== loginSection;
    dashboard.hidden = section !== dashboard;
}


// ------------------------------------------------------------------- auth

// Needs attention's close button (see renderAttention()): memory only.
let attentionClosed = false;

authSdk.onAuthStateChanged(auth, async (user) => {
    if (!user) {
        account.hidden = true;
        data = emptyData();
        tangeeRecordsReady = false;
        linkedEntry = null;
        role = null;
        access = {};
        currentEmail = "";
        delete document.body.dataset.role;
        delete document.body.dataset.view;
        tangeeUser(null);
        resetPlanner();
        resetOneDrive();
        resetQuotation();
        tabSearches = {};
        tabOpenIds = {};
        briefPref = null;
        parkedForms = {};
        search.value = "";
        forgetMcpLink();
        attentionClosed = false;
        brief = null;
        setMenu(false);
        closeEntry();
        show(loginSection);
        if (signedOutAway || awayOnArrival) {
            signedOutAway = awayOnArrival = false;
            forgetLeaving();
        }
        return;
    }

    const who = await accessFor(user.email);
    role = who ? who.role : null;
    access = who ? who.access : {};
    if (!role) {
        const email = user.email;
        await authSdk.signOut(auth);
        showLoginError(email ? `${email} doesn't have admin access.` : "This account doesn't have admin access.");
        return;
    }

    loginError.hidden = true;
    currentEmail = user.email.toLowerCase();
    tangeeUser(currentEmail);
    // Users: CSS hides the overview; applyAccess() hides the pages they can't see.
    document.body.dataset.role = role;
    applyAccess();
    account.querySelector(".admin-account-email").textContent = user.email;
    account.hidden = false;
    buildMenu();
    show(dashboard);
    if (role === "user") {
        openUserHome();
    } else {
        selectTab(activeTab);
        // Admins start on the overview (desktop: the list column hides).
        setView("overview");
        // Back from connecting OneDrive at Microsoft.
        if (oneDriveReturned()) showOneDrivePage();
    }
    firstLoad = loadSubmissions();
    loadTodos();
    openLink();
});

// What the account may use: owners are admins ({ role: "admin" }); anyone
// else is a user with the pages in their staffRoles entry (Accounts
// section), or for the original Team Workspace and installer emails, their
// built-in access. null: no access.
async function accessFor(email) {
    if (!email) return null;
    if (isOwnerEmail(email)) return { role: "admin", access: {} };
    let pages = LEGACY_ACCESS[email.toLowerCase()] || null;
    try {
        const snap = await firestore.getDoc(firestore.doc(db, "staffRoles", email.toLowerCase()));
        if (snap.exists()) pages = withChecklists(snap.data().access || {});
    } catch (err) {
        // e.g. the rules with staffRoles aren't published yet.
        console.warn("Admin: couldn't read this account's access", err);
    }
    return pages && visiblePages(pages).length ? { role: "user", access: pages } : null;
}

// Shows only the pages this account can use, and hides a navigation group
// with none left.
function applyAccess() {
    for (const tab of document.querySelectorAll(".admin-nav .admin-tab")) {
        // Accounts isn't in the navigation: owners open it from Settings.
        tab.hidden = tab.dataset.tab === "accounts" || !can(tab.dataset.tab);
    }
    for (const group of document.querySelectorAll(".admin-nav-group")) {
        group.hidden = ![...group.querySelectorAll(".admin-tab")].some((tab) => !tab.hidden);
    }
    // The shared Calendar is a page in Accounts; the To-do list is everyone's own.
    document.querySelector(".admin-nav-calendar").hidden = !can("calendar");
    // Off for everyone but the owners until it's turned on in Accounts.
    navOneDrive.hidden = !can("onedrive");
}

// A user's first page: their first list, or the Calendar, OneDrive or Quotation Template if that's all they have.
function openUserHome() {
    const first = visiblePages().find((key) => !["calendar", "onedrive", "quotation"].includes(key));
    if (first) selectTab(first);
    else if (can("calendar")) showPlanner("calendar");
    else if (can("onedrive")) showOneDrivePage();
    else showQuotationPage();
}

function showLoginError(message) {
    loginError.textContent = message;
    loginError.hidden = false;
}

loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.hidden = true;

    const email = loginForm.email.value.trim();
    const password = loginForm.password.value;
    if (!email || !password) {
        showLoginError("Enter your email and password.");
        return;
    }
    loginButton.disabled = true;
    loginButton.textContent = "Signing in…";
    try {
        await authSdk.signInWithEmailAndPassword(auth, email, password);
        loginForm.reset();
    } catch (err) {
        console.error("Admin: sign-in failed", err);
        showLoginError(signInErrorMessage(err.code));
    } finally {
        loginButton.disabled = false;
        loginButton.textContent = "Sign in";
    }
});

// "Forgot your password?": Firebase emails a link to choose a new one. The
// reply is the same whether or not the email has an account, so the page
// doesn't reveal who has one. Google accounts have no password to reset.
const loginNotice = loginForm.querySelector(".admin-notice");
const forgotButton = loginForm.querySelector(".admin-forgot");
forgotButton.addEventListener("click", async () => {
    loginError.hidden = true;
    loginNotice.hidden = true;
    const email = loginForm.email.value.trim();
    if (!email) {
        showLoginError("Type your email above first, then tap “Forgot your password?”.");
        loginForm.email.focus();
        return;
    }
    forgotButton.disabled = true;
    try {
        await authSdk.sendPasswordResetEmail(auth, email);
        loginNotice.textContent = "If that email has an account, we've sent a link to choose a new password. Check your inbox and spam folder. (If you sign in with Google, use the Google button instead.)";
        loginNotice.hidden = false;
    } catch (err) {
        console.error("Admin: password reset failed", err);
        if (err.code === "auth/invalid-email") showLoginError("That doesn't look like an email address.");
        else if (err.code === "auth/too-many-requests") showLoginError("Too many attempts. Please wait a few minutes and try again.");
        else if (err.code === "auth/network-request-failed") showLoginError("Couldn't reach the server. Check your connection and try again.");
        else showLoginError("We couldn't send the email. Please try again in a moment.");
    } finally {
        forgotButton.disabled = false;
    }
});

// "Sign in with Google": a pop-up, or a full-page redirect if the browser
// blocks pop-ups. Access is then checked in onAuthStateChanged above.
const googleButton = loginSection.querySelector(".admin-google");
const googleProvider = new authSdk.GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

googleButton.addEventListener("click", async () => {
    loginError.hidden = true;
    googleButton.disabled = true;
    try {
        await authSdk.signInWithPopup(auth, googleProvider);
    } catch (err) {
        if (err.code === "auth/popup-blocked") {
            keepLinkForRedirect();
            await authSdk.signInWithRedirect(auth, googleProvider);
            return;
        }
        if (err.code !== "auth/popup-closed-by-user" && err.code !== "auth/cancelled-popup-request") {
            console.error("Admin: Google sign-in failed", err);
            showLoginError(signInErrorMessage(err.code));
        }
    } finally {
        googleButton.disabled = false;
    }
});

// Errors from a redirect sign-in arrive here.
authSdk.getRedirectResult(auth).catch((err) => {
    console.error("Admin: Google sign-in failed", err);
    showLoginError(signInErrorMessage(err.code));
});

function signInErrorMessage(code) {
    switch (code) {
        case "auth/invalid-credential":
        case "auth/invalid-login-credentials":
        case "auth/wrong-password":
        case "auth/user-not-found":
        case "auth/invalid-email":
            return "Incorrect email or password.";
        case "auth/too-many-requests":
            return "Too many attempts. Please wait a few minutes and try again.";
        case "auth/user-disabled":
            return "This account has been disabled.";
        case "auth/network-request-failed":
            return "Couldn't reach the server. Check your connection and try again.";
        // Setup problems in the Firebase console (Authentication section).
        case "auth/configuration-not-found":
            return "Sign-in isn't set up yet: open Firebase console → Authentication and click Get started.";
        case "auth/operation-not-allowed":
            return "This sign-in method is turned off: enable it (Email/Password or Google) in Firebase console → Authentication → Sign-in method.";
        case "auth/unauthorized-domain":
            return "This website isn't allowed to use Google sign-in yet: add its domain in Firebase console → Authentication → Settings → Authorized domains.";
        case "auth/account-exists-with-different-credential":
            return "This email already has a password account. Sign in with your email and password instead.";
        default:
            return `Sign-in failed (${code || "unknown error"}).`;
    }
}

account.querySelector(".admin-signout").addEventListener("click", () => authSdk.signOut(auth));

// ---- phone menu: the signed-in account's tabs and sign out
const menu = document.querySelector(".admin-menu");
const menuTabs = menu.querySelector(".admin-menu-tabs");
const burger = account.querySelector(".admin-burger");
const MENU_TABS = {
    admin: [["visits", "Ocular Visits"], ["waitlist", "Waitlist"], ["feedback", "Feedback"], ["installs", "Installs"],
            ["checklists", "Checklists"], ["inventory", "Inventory"], ["wishlist", "Wishlist"], ["nda", "NDA"],
            ["events", "Event Contacts"], ["quotation", "Quotation Template"], ["accounts", "Accounts"]],
};
// The phone menu's folding groups, like the desktop navigation's. Pages not
// listed here (Accounts) stand on their own.
const MENU_GROUPS = [
    { key: "clients", label: "Clients", pages: ["visits", "waitlist", "feedback", "nda", "events", "quotation"] },
    { key: "operations", label: "Operations", pages: ["installs", "checklists", "inventory", "wishlist"] },
];
const menuPages = () => menuTabs.querySelectorAll(".admin-menu-tab[data-tab]");

function setMenuGroup(group, open) {
    group.classList.toggle("open", open);
    group.querySelector(".admin-menu-group-btn").setAttribute("aria-expanded", String(open));
}

function setMenu(open) {
    if (open) {
        // Counts as the tab bar shows them, once the lists have loaded.
        for (const button of menuPages()) {
            const count = document.querySelector(`.admin-tab-count[data-count="${button.dataset.tab}"]`);
            button.querySelector(".admin-menu-count").textContent = count ? count.textContent : "";
        }
        // Only the group with the current page starts open.
        for (const group of menuTabs.querySelectorAll(".admin-menu-group")) {
            setMenuGroup(group, Boolean(group.querySelector(".admin-menu-tab.active")));
        }
    }
    menu.classList.toggle("open", open);
    burger.classList.toggle("active", open);
    burger.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    burger.setAttribute("aria-expanded", String(open));
    document.body.classList.toggle("admin-menu-open", open);
}

// ---- desktop navigation column (.admin-nav)
// body[data-view] is "overview" (admins: the overview fills the right; the
// list column hides), "settings" (the profile's Settings page, laid out like
// the overview) or "list" (a tab's list, with the open entry on the right,
// or "Select an entry" when nothing is open).
const navOverview = document.querySelector(".admin-nav-overview");
const navOneDrive = document.querySelector(".admin-nav-onedrive");
const oneDrivePane = document.querySelector(".admin-onedrive");
const navQuotation = document.querySelector('.admin-nav [data-tab="quotation"]');
const quotationPane = document.querySelector(".admin-quotation");
const navProfile = document.querySelector(".admin-nav-profile");
const settingsPane = document.querySelector(".admin-settings");
const listTitle = document.querySelector(".admin-list-title");

function setView(view) {
    document.body.dataset.view = view;
    navOverview.classList.toggle("active", view === "overview");
    navOverview.setAttribute("aria-current", String(view === "overview"));
    settingsPane.hidden = view !== "settings";
    alertsPane.hidden = view !== "alerts";
    navAlerts.classList.toggle("active", view === "alerts");
    navAlerts.setAttribute("aria-current", String(view === "alerts"));
    tangeePane.hidden = view !== "tangee";
    navTangee.classList.toggle("active", view === "tangee");
    navTangee.setAttribute("aria-current", String(view === "tangee"));
    for (const page of ["todo", "calendar"]) {
        plannerPanes[page].hidden = view !== page;
        plannerNav[page].classList.toggle("active", view === page);
        plannerNav[page].setAttribute("aria-current", String(view === page));
    }
    oneDrivePane.hidden = view !== "onedrive";
    navOneDrive.classList.toggle("active", view === "onedrive");
    navOneDrive.setAttribute("aria-current", String(view === "onedrive"));
    quotationPane.hidden = view !== "quotation";
    navQuotation.classList.toggle("active", view === "quotation");
    navQuotation.setAttribute("aria-selected", String(view === "quotation"));
    if (view !== "quotation") hideQuotation();
    markProfile();
    markMenuTab();
    if (view === "overview" && role === "admin") {
        // Close any open entry and show the overview.
        selected = null;
        formOpen = false;
        itemFormOpen = false;
        detailPane.hidden = true;
        detailPane.querySelector(".admin-detail-body").replaceChildren();
        detailPane.querySelector(".admin-detail-title").replaceChildren();
        overview.hidden = false;
        markSelected();
        mainArea.scrollTop = 0;
    }
}

navOverview.addEventListener("click", () => setView("overview"));

// The navigation's groups (Clients, Operations) fold; which ones are folded is
// remembered per browser. Opening a page unfolds its group (selectTab()).
const NAV_FOLDED_KEY = "hph-admin-nav-folded";
const navGroups = [...document.querySelectorAll(".admin-nav-group")].filter((g) => g.querySelector("button.admin-nav-heading"));

function setNavFolded(group, folded) {
    group.classList.toggle("folded", folded);
    group.querySelector(".admin-nav-heading").setAttribute("aria-expanded", String(!folded));
}

try {
    const folded = (localStorage.getItem(NAV_FOLDED_KEY) || "").split(",");
    for (const group of navGroups) setNavFolded(group, folded.includes(group.dataset.group));
} catch { /* all open */ }

for (const group of navGroups) {
    group.querySelector(".admin-nav-heading").addEventListener("click", () => {
        setNavFolded(group, !group.classList.contains("folded"));
        try {
            localStorage.setItem(NAV_FOLDED_KEY, navGroups.filter((g) => g.classList.contains("folded")).map((g) => g.dataset.group).join(","));
        } catch { /* not remembered */ }
    });
}

// Rearranging the navigation: hovering an item shows a grip on its right, to
// drag it by. Pages move within and between the groups; Overview, Alerts,
// Tandem and whole groups move among themselves. The order is remembered per
// browser (NAV_ORDER_KEY).
const NAV_ORDER_KEY = "hph-admin-nav-order";
const navScroll = document.querySelector(".admin-nav-scroll");
const navTop = () => [...navScroll.children].filter((item) => item.dataset.nav || navGroups.includes(item));
const navTopKey = (item) => item.dataset.nav || item.dataset.group;
const navPages = (group) => [...group.querySelectorAll(".admin-tab")];
const navShown = (item) => item.offsetHeight > 0;

function saveNavOrder() {
    const pages = Object.fromEntries(navGroups.map((g) => [g.dataset.group, navPages(g).map((t) => t.dataset.tab)]));
    try {
        localStorage.setItem(NAV_ORDER_KEY, JSON.stringify({ top: navTop().map(navTopKey), pages }));
    } catch { /* not remembered */ }
}

// Anything added to the page since the order was saved goes after the rest.
try {
    const saved = JSON.parse(localStorage.getItem(NAV_ORDER_KEY));
    if (saved) {
        const top = navTop();
        navScroll.prepend(...saved.top.map((key) => top.find((item) => navTopKey(item) === key)).filter(Boolean));
        const pages = navGroups.flatMap(navPages);
        for (const group of navGroups) {
            const keys = saved.pages[group.dataset.group] || [];
            group.querySelector(".admin-tabs").prepend(...keys.map((key) => pages.find((t) => t.dataset.tab === key)).filter(Boolean));
        }
    }
} catch { /* the usual order */ }

// Where an item sits, leaving out any slide it's in the middle of.
function navBox(item) {
    const box = item.getBoundingClientRect();
    const top = box.top - (parseFloat(getComputedStyle(item).translate.split(" ")[1]) || 0);
    return { top, middle: top + box.height / 2, bottom: top + box.height, height: box.height };
}

// Slides an item from where it was to its place. `done` also runs if another
// slide takes over.
const navSlides = new WeakMap();
function slideNavItem(item, from, done) {
    if (Math.abs(from) < 0.5 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
        if (done) done();
        return;
    }
    const slide = item.animate([{ translate: `0 ${from}px` }, { translate: "0 0" }], { duration: 220, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    navSlides.set(item, slide);
    if (done) slide.onfinish = slide.oncancel = done;
}

// Puts the dragged item (drawn at top..bottom) among its neighbours: it
// passes one once its leading edge is over that one's middle.
function placeNavItem(item, parent, siblings, top, bottom) {
    const others = siblings.filter((s) => s !== item && navShown(s));
    const next = others.find((s) => {
        let edge = (top + bottom) / 2;
        if (item.parentNode === parent) edge = s.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING ? top : bottom;
        return edge < navBox(s).middle;
    });
    if (next) {
        if (next.previousElementSibling !== item) next.before(item);
    } else if (others.length) {
        const last = others[others.length - 1];
        if (last.nextElementSibling !== item) last.after(item);
    } else if (item.parentNode !== parent) {
        parent.append(item);
    }
}

// The item follows the pointer (`top` is where it should be drawn) and the
// others slide out of its way.
function dragNavItem(item, top) {
    const area = navScroll.getBoundingClientRect();
    const { height } = navBox(item);
    top = Math.max(area.top, Math.min(top, area.bottom - height));
    const bottom = top + height;
    const others = [...navScroll.querySelectorAll("button")].filter((b) => !item.contains(b) && navShown(b));
    const before = others.map((b) => b.getBoundingClientRect().top);
    const place = [item.parentNode, item.nextElementSibling];

    if (item.matches(".admin-tab")) {
        let group = item.closest(".admin-nav-group");
        const middle = (top + bottom) / 2;
        const over = navGroups.find((g) => {
            const box = navBox(g);
            return navShown(g) && middle >= box.top && middle < box.bottom;
        });
        // A group keeps its last page, so it never ends up empty (and hidden).
        if (over && over !== group && navPages(group).filter(navShown).length > 1) {
            group = over;
            setNavFolded(group, false);
        }
        placeNavItem(item, group.querySelector(".admin-tabs"), navPages(group), top, bottom);
    } else {
        placeNavItem(item, navScroll, navTop(), top, bottom);
    }

    if (item.parentNode !== place[0] || item.nextElementSibling !== place[1]) {
        for (const b of others) navSlides.get(b)?.cancel();
        const after = others.map((b) => b.getBoundingClientRect().top);
        others.forEach((b, n) => slideNavItem(b, before[n] - after[n]));
    }
    item.style.translate = `0 ${top - navBox(item).top}px`;
}

let navDragged = null;
let navJustDragged = false;

for (const button of navScroll.querySelectorAll(".admin-nav-item, button.admin-nav-heading, .admin-nav-group:not([data-group='settings']) .admin-tab")) {
    const grip = el("span", "material-symbols-rounded admin-nav-grip", "drag_indicator");
    grip.setAttribute("aria-hidden", "true");
    button.append(grip);
    grip.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        const item = button.matches(".admin-nav-heading") ? button.parentElement : button;
        const startY = e.clientY;
        const listeners = new AbortController();
        let dragging = false;
        let grabbedAt = 0;
        const end = () => {
            listeners.abort();
            if (!dragging) return;
            // It settles into its place, staying on top until it's there.
            const from = parseFloat(item.style.translate.split(" ")[1]) || 0;
            item.style.translate = "";
            navDragged = null;
            slideNavItem(item, from, () => {
                if (navDragged !== item) item.classList.remove("dragging");
            });
            document.body.classList.remove("admin-nav-dragging");
            saveNavOrder();
            // Letting go over the item would also click it.
            navJustDragged = true;
            setTimeout(() => { navJustDragged = false; });
        };
        window.addEventListener("pointermove", (move) => {
            if (!dragging && Math.abs(move.clientY - startY) < 4) return;
            if (!dragging) {
                dragging = true;
                navDragged = item;
                navSlides.get(item)?.cancel();
                grabbedAt = startY - navBox(item).top;
                item.classList.add("dragging");
                document.body.classList.add("admin-nav-dragging");
            }
            dragNavItem(item, move.clientY - grabbedAt);
        }, { signal: listeners.signal });
        window.addEventListener("pointerup", end, { signal: listeners.signal });
        window.addEventListener("pointercancel", end, { signal: listeners.signal });
    });
}

window.addEventListener("click", (e) => {
    if (!navJustDragged) return;
    e.preventDefault();
    e.stopPropagation();
}, true);

// The profile stays highlighted on Settings and on Accounts (opened from it).
function markProfile() {
    const view = document.body.dataset.view;
    const active = view === "settings" || (view === "list" && activeTab === "accounts");
    navProfile.classList.toggle("active", active);
    navProfile.setAttribute("aria-current", String(active));
}

// Settings: the signed-in account (and sign out), plus Accounts for owners.
function showSettings() {
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView("settings");
    settingsHome.hidden = false;
    suppliersPage.hidden = true;
    settingsPane.querySelector(".admin-settings-alerts").hidden = true;
    settingsPane.querySelector('[data-settings="admin"]').hidden = role !== "admin";
    settingsPane.querySelector('[data-settings="inventory"]').hidden = !can("inventory");
    const count = document.querySelector('.admin-tab-count[data-count="accounts"]');
    settingsPane.querySelector('[data-settings-count="accounts"]').textContent = count ? count.textContent : "";
    updateSupplierCount();
    hideMcpLink();
    document.querySelectorAll(".admin-tab").forEach((t) => {
        t.classList.remove("active");
        t.setAttribute("aria-selected", "false");
    });
    markSelected();
    mainArea.scrollTop = 0;
}

navProfile.addEventListener("click", showSettings);

// ---- Settings → Tandem connector link (owners)
// One row: the link that reads the admin data and can also change stock
// (data-mcp-kind="stock"). The read-only link still works but isn't shown. The
// full link (functions/mcp.js, keys in Secret Manager) comes from Tandem's
// function (action "mcpLink", owners only) the first time it's shown or copied,
// and is kept in memory only until sign-out. Hidden again each time Settings opens.
const MCP_MASKED = "https://…/claudeMcp/••••••••••••";
const mcpRows = [...settingsPane.querySelectorAll(".admin-mcp")].map(setupMcpRow);

// Since 2026-12-21 (at the owner's request) the connector row lives in
// Tandem's Settings, below API costs (owners only), with a switch for
// Tandem's summary on the Overview: window.tangeeSettingsSections, called by
// tangee.js each time its Settings opens. The row (and its Show / Copy
// listeners) is taken out of the admin Settings and reused there, without its
// icon tile and name (the folding section's title says it).
const mcpRowEl = settingsPane.querySelector(".admin-mcp");
if (mcpRowEl) {
    mcpRowEl.remove();
    mcpRowEl.querySelector(".admin-settings-tile")?.remove();
    mcpRowEl.querySelector(".admin-settings-name")?.remove();
    mcpRowEl.className = "admin-mcp admin-mcp-tandem";
}
// The Overview summary switch is saved on the account (overviewBrief in
// Tandem's settings, the "brain" / "saveBrain" actions in functions/tangee.js),
// so it follows the person to every browser. Until it's loaded (once per
// sign-in), no summary is shown or fetched. briefPref: null = not loaded.
let briefPref = null;
let briefPrefLoading = null;
function briefOn() {
    return briefPref === true;
}
async function briefPrefCall(body) {
    const cfg = window.TANGEE_CONFIG;
    const token = cfg && cfg.endpoint && window.tangeeIdToken ? await window.tangeeIdToken() : null;
    if (!token) throw new Error("Signed out");
    const res = await fetch(cfg.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.settings) throw new Error(out.error || `HTTP ${res.status}`);
    return out.settings.overviewBrief !== false;
}
function loadBriefPref() {
    if (briefPref !== null || briefPrefLoading) return;
    const who = currentEmail;
    briefPrefLoading = briefPrefCall({ action: "brain" })
        .catch(() => true)   // couldn't ask: show it, as before
        .then((on) => {
            briefPrefLoading = null;
            if (currentEmail !== who) return;
            briefPref = on;
            renderBrief();
        });
}
window.tangeeSettingsSections = () => {
    const sections = [];
    if (role === "admin") {
        const row = el("label", "tg-voice-row");
        const text = el("span");
        text.append(el("span", "tg-voice-name", "Show on the Overview"), el("small", "", "Tandem's summary of the admin page under Needs attention. Saved on your account."));
        const box = el("input", "tg-switch");
        box.type = "checkbox";
        box.checked = briefPref !== false;
        box.addEventListener("change", async () => {
            const before = briefPref;
            briefPref = box.checked;
            renderBrief();
            box.disabled = true;
            try {
                briefPref = await briefPrefCall({ action: "saveBrain", settings: { overviewBrief: box.checked } });
            } catch {
                briefPref = before;   // not saved: put the switch back
            }
            box.checked = briefPref !== false;
            box.disabled = false;
            renderBrief();
        });
        row.append(text, box);
        sections.push({ title: "Overview summary", body: row, open: false });
    }
    // The connector first, right under API costs.
    if (mcpRowEl && window.tangeeIsOwner && window.tangeeIsOwner()) {
        hideMcpLink();
        sections.unshift({ title: "Tandem connector", body: mcpRowEl, open: false });
    }
    return sections;
};

function hideMcpLink() {
    mcpRows.forEach((row) => row.hide());
}

function forgetMcpLink() {
    mcpRows.forEach((row) => row.forget());
}

function setupMcpRow(row) {
    const kind = row.dataset.mcpKind;
    const linkText = row.querySelector(".admin-mcp-link");
    const showButton = row.querySelector(".admin-mcp-show");
    const copyButton = row.querySelector(".admin-mcp-copy");
    const error = row.querySelector(".admin-mcp-error");
    let link = null;
    let loading = null;
    let copyTimer;

    function hide() {
        linkText.textContent = MCP_MASKED;
        linkText.classList.remove("shown");
        showButton.querySelector(".material-symbols-rounded").textContent = "visibility";
        showButton.querySelector(".admin-mcp-label").textContent = "Show";
        error.textContent = "";
    }

    function forget() {
        link = null;
        loading = null;
        hide();
    }

    function load() {
        if (link) return Promise.resolve(link);
        if (loading) return loading;
        const signedIn = currentEmail;
        loading = (async () => {
            try {
                const cfg = window.TANGEE_CONFIG;
                const token = await window.tangeeIdToken();
                if (!cfg || !cfg.endpoint || !token) throw new Error("Not signed in");
                const res = await fetch(cfg.endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                    body: JSON.stringify({ action: "mcpLink", kind }),
                    cache: "no-store",
                });
                const out = await res.json().catch(() => ({}));
                if (!res.ok || !out.url) throw new Error(out.error || `HTTP ${res.status}`);
                // A Tandem function from before the second link ignores `kind` and
                // sends the read-only one: never show that as the stock link.
                if ((out.kind || "read") !== kind) throw new Error("The connector key isn't set");
                if (currentEmail !== signedIn) throw new Error("Signed out");
                link = out.url;
                return link;
            } finally {
                loading = null;
            }
        })();
        return loading;
    }

    function failed(err) {
        console.error("Admin: Tandem connector link", err);
        error.textContent = /owners/i.test(err.message) ? "Only owners can see the connector link."
            : /isn't set/i.test(err.message) ? `This link isn't set up yet (${kind === "stock" ? "MCP_STOCK_KEY" : "MCP_ACCESS_KEY"}).`
            : "Couldn't get the link just now. Try again.";
    }

    showButton.addEventListener("click", async () => {
        if (linkText.classList.contains("shown")) { hide(); return; }
        error.textContent = "";
        linkText.textContent = "Getting the link…";
        try {
            const url = await load();
            linkText.textContent = url;
            linkText.classList.add("shown");
            showButton.querySelector(".material-symbols-rounded").textContent = "visibility_off";
            showButton.querySelector(".admin-mcp-label").textContent = "Hide";
        } catch (err) {
            hide();
            failed(err);
        }
    });

    copyButton.addEventListener("click", async () => {
        error.textContent = "";
        try {
            if (link) {
                await copyText(link);
            } else if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
                // Safari only allows copying during the click, so hand it the
                // link as a promise instead of waiting for it first.
                const blob = load().then((url) => new Blob([url], { type: "text/plain" }));
                await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
            } else {
                await copyText(await load());
            }
        } catch (err) {
            failed(err);
            return;
        }
        copyButton.classList.add("copied");
        copyButton.querySelector(".material-symbols-rounded").textContent = "check";
        copyButton.querySelector(".admin-mcp-label").textContent = "Copied";
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
            copyButton.classList.remove("copied");
            copyButton.querySelector(".material-symbols-rounded").textContent = "content_copy";
            copyButton.querySelector(".admin-mcp-label").textContent = "Copy link";
        }, 1600);
    });

    return { hide, forget };
}
settingsPane.querySelector(".admin-settings-signout").addEventListener("click", () => authSdk.signOut(auth));

// ---- Settings → Suppliers
// Supplier profiles: Firestore suppliers/{id} with name, contactPerson,
// phone, email, address (office or warehouse), note, createdAt/By and
// updatedAt/By. An inventory item points at its supplier with supplierId
// ("" for none). Items saved with only a typed supplier name (supplier, from
// before profiles) show that name until they're linked to a profile.
// Pages inside Settings: the list, a supplier's profile (with its items) and
// the add / edit form (supplierView).
let suppliers = [];
const settingsHome = settingsPane.querySelector(".admin-settings-home");
const suppliersPage = settingsPane.querySelector(".admin-settings-suppliers");
let supplierView = { page: "list" };
let supplierSearch = "";

const supplierById = (id) => (id && suppliers.find((s) => s.id === id)) || null;
const itemsOfSupplier = (id) => data.inventory.filter((i) => i.supplierId === id)
    .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
const bySupplierName = (a, b) => (a.name || "").localeCompare(b.name || "");

// The name shown for an item's supplier.
function supplierLabel(item) {
    const profile = supplierById(item.supplierId);
    return profile ? profile.name : item.supplier || "";
}

const canDeleteSupplier = (s) => can("inventory", "delete")
    || (can("inventory", "edit") && (s.createdBy || "").toLowerCase() === currentEmail);

function updateSupplierCount() {
    settingsPane.querySelector('[data-settings-count="suppliers"]').textContent = suppliers.length ? String(suppliers.length) : "";
}

function showSuppliers(view = { page: "list" }) {
    if (view.page === "list" && supplierView.page === "list") supplierSearch = "";
    supplierView = view;
    settingsHome.hidden = true;
    settingsPane.querySelector(".admin-settings-alerts").hidden = true;
    suppliersPage.hidden = false;
    drawSuppliers();
    mainArea.scrollTop = 0;
}

function settingsBack(label, onClick) {
    const back = el("button", "admin-settings-back");
    back.type = "button";
    back.append(el("span", "material-symbols-rounded", "chevron_left"), label);
    back.addEventListener("click", onClick);
    return back;
}

function settingsTitle(text, ...buttons) {
    const head = el("div", "admin-heading");
    head.append(el("h1", "admin-title", text));
    if (buttons.length) {
        const tools = el("div", "admin-supplier-tools");
        tools.append(...buttons);
        head.append(tools);
    }
    return head;
}

function actionButton(icon, label, className = "") {
    const button = el("button", `admin-action ${className}`.trim());
    button.type = "button";
    button.append(el("span", "material-symbols-rounded", icon), label);
    return button;
}

function drawSuppliers() {
    if (supplierView.page === "profile" && !supplierById(supplierView.id)) supplierView = { page: "list" };
    if (supplierView.page === "profile") drawSupplierProfile(supplierById(supplierView.id));
    else if (supplierView.page === "form") drawSupplierForm(supplierById(supplierView.id));
    else drawSupplierList();
}

// ---- the list
function drawSupplierList() {
    const parts = [settingsBack("Settings", showSettings)];
    if (can("inventory", "edit")) {
        const add = actionButton("add", "Add supplier", "admin-action-primary");
        add.addEventListener("click", () => showSuppliers({ page: "form", id: null }));
        parts.push(settingsTitle("Suppliers", add));
    } else {
        parts.push(settingsTitle("Suppliers"));
    }
    parts.push(el("p", "admin-settings-intro", "Who you buy inventory from, with their contact details. Open a supplier to see or link its items."));
    const search = el("input", "admin-suppliers-search");
    search.type = "search";
    search.placeholder = "Search suppliers, contacts or items";
    search.setAttribute("aria-label", "Search suppliers");
    search.value = supplierSearch;
    const list = el("div", "admin-suppliers-list admin-settings-list");
    const fill = () => {
        const term = supplierSearch.trim().toLowerCase();
        const shown = [...suppliers].sort(bySupplierName).filter((s) => !term
            || [s.name, s.contactPerson, s.phone, s.email, s.address, ...itemsOfSupplier(s.id).map((i) => i.name)]
                .join(" ").toLowerCase().includes(term));
        if (!shown.length) {
            list.replaceChildren(el("p", "admin-empty", suppliers.length ? "No suppliers match."
                : can("inventory", "edit") ? "No suppliers yet. Add the first one." : "No suppliers yet."));
            return;
        }
        list.replaceChildren(...shown.map((s) => {
            const row = el("button", "admin-settings-row admin-supplier-card");
            row.type = "button";
            const text = el("span", "admin-settings-text");
            text.append(el("span", "admin-settings-name", s.name),
                el("span", "admin-settings-desc", [s.contactPerson, s.phone || s.email].filter(Boolean).join(" · ") || "No contact details yet"));
            const count = itemsOfSupplier(s.id).length;
            const tile = el("span", "admin-settings-tile");
            tile.append(el("span", "material-symbols-rounded", "storefront"));
            row.append(tile, text,
                el("span", "admin-settings-count", count ? plural(count, ["item", "items"]) : ""),
                el("span", "material-symbols-rounded admin-settings-chevron", "chevron_right"));
            row.addEventListener("click", () => showSuppliers({ page: "profile", id: s.id }));
            return row;
        }));
    };
    search.addEventListener("input", () => { supplierSearch = search.value; fill(); });
    fill();
    parts.push(search, list);
    suppliersPage.replaceChildren(...parts);
}

// ---- a supplier's profile
function drawSupplierProfile(s) {
    const error = el("p", "admin-error admin-supplier-error");
    error.setAttribute("role", "alert");
    const buttons = [];
    if (can("inventory", "edit")) {
        const edit = actionButton("edit", "Edit");
        edit.addEventListener("click", () => showSuppliers({ page: "form", id: s.id }));
        buttons.push(edit);
    }
    if (canDeleteSupplier(s)) {
        const remove = actionButton("delete", "Delete", "admin-action-danger");
        remove.addEventListener("click", async () => {
            const linked = itemsOfSupplier(s.id);
            if (!confirm(`Delete ${s.name}?${linked.length ? ` Its ${plural(linked.length, ["item", "items"])} will be left with no supplier.` : ""} This can't be undone.`)) return;
            remove.disabled = true;
            error.textContent = "";
            try {
                await deleteSupplier(s);
                showSuppliers({ page: "list" });
            } catch (err) {
                console.error("Admin: deleting the supplier failed", err);
                error.textContent = inventoryErrorMessage(err);
                remove.disabled = false;
            }
        });
        buttons.push(remove);
    }

    const card = el("section", "admin-supplier-profile");
    const details = el("dl", "admin-details");
    details.append(
        detailRow("Contact person", s.contactPerson),
        detailRow("Phone", s.phone, { href: s.phone ? `tel:${s.phone.replace(/[^\d+]/g, "")}` : "" }),
        detailRow("Email", s.email, { href: s.email ? `mailto:${s.email}` : "" }),
        detailRow("Office / warehouse address", s.address, { wide: true }),
    );
    if (s.note) details.append(detailRow("Note", s.note, { wide: true }));
    card.append(details);

    // Its items, with unlink (x) and "Link an item".
    const items = itemsOfSupplier(s.id);
    const itemList = el("div", "admin-supplier-items");
    if (!items.length) itemList.append(el("p", "admin-empty", "No items linked yet."));
    for (const item of items) {
        const row = el("div", "admin-supplier-row");
        const text = el("span", "admin-supplier-item");
        text.append(el("span", "admin-supplier-name", item.name), el("span", "admin-supplier-meta", [qtyText(item), item.category].filter(Boolean).join(" · ")));
        row.append(text);
        if (can("inventory", "edit")) {
            const unlink = el("button", "admin-supplier-unlink");
            unlink.type = "button";
            unlink.title = "Remove from this supplier";
            unlink.setAttribute("aria-label", `Remove ${item.name} from ${s.name}`);
            unlink.append(el("span", "material-symbols-rounded", "close"));
            unlink.addEventListener("click", () => linkItem(item, "", error, unlink));
            row.append(unlink);
        }
        itemList.append(row);
    }
    const parts = [
        settingsBack("Suppliers", () => showSuppliers({ page: "list" })),
        settingsTitle(s.name, ...buttons),
        error,
        card,
        el("div", "admin-settings-heading", `Items from this supplier${items.length ? ` (${items.length})` : ""}`),
        itemList,
    ];
    if (can("inventory", "edit")) {
        const others = data.inventory.filter((i) => i.supplierId !== s.id)
            .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        if (others.length) {
            const pick = el("select", "admin-select admin-supplier-link");
            pick.setAttribute("aria-label", `Link an item to ${s.name}`);
            const none = el("option", "", "Link an item…");
            none.value = "";
            pick.append(none);
            for (const item of others) {
                const current = supplierLabel(item);
                const option = el("option", "", current ? `${item.name} (now: ${current})` : item.name);
                option.value = item.id;
                pick.append(option);
            }
            pick.addEventListener("change", () => {
                const item = data.inventory.find((i) => i.id === pick.value);
                if (item) linkItem(item, s.id, error, pick);
            });
            parts.push(pick);
        }
    }
    suppliersPage.replaceChildren(...parts);
}

// Links an item to a supplier ("" unlinks it), then redraws the profile.
async function linkItem(item, supplierId, error, control) {
    control.disabled = true;
    error.textContent = "";
    try {
        await firestore.updateDoc(firestore.doc(db, "inventory", item.id), {
            supplierId,
            supplier: "",
            updatedAt: firestore.serverTimestamp(),
            updatedBy: currentEmail,
        });
        Object.assign(item, { supplierId, supplier: "", updatedAt: firestore.Timestamp.now(), updatedBy: currentEmail });
        drawSuppliers();
    } catch (err) {
        console.error("Admin: linking the item failed", err);
        error.textContent = inventoryErrorMessage(err);
        control.disabled = false;
    }
}

// Deletes the profile and leaves its items with no supplier, in one batch.
async function deleteSupplier(s) {
    const batch = firestore.writeBatch(db);
    const linked = itemsOfSupplier(s.id);
    for (const item of linked) {
        batch.update(firestore.doc(db, "inventory", item.id), {
            supplierId: "",
            updatedAt: firestore.serverTimestamp(),
            updatedBy: currentEmail,
        });
    }
    batch.delete(firestore.doc(db, "suppliers", s.id));
    await batch.commit();
    for (const item of linked) Object.assign(item, { supplierId: "", updatedAt: firestore.Timestamp.now(), updatedBy: currentEmail });
    suppliers = suppliers.filter((x) => x.id !== s.id);
    updateSupplierCount();
}

// ---- add / edit
function drawSupplierForm(s) {
    const form = el("form", "admin-install-form admin-supplier-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const field = (label, node, wide) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        wrap.append(el("span", "admin-label", label), node);
        grid.append(wrap);
        return node;
    };
    const text = (value, max, attrs = {}) => {
        const node = el("input");
        node.type = attrs.type || "text";
        node.value = value || "";
        node.maxLength = max;
        if (attrs.placeholder) node.placeholder = attrs.placeholder;
        if (attrs.autocomplete) node.autocomplete = attrs.autocomplete;
        if (attrs.inputMode) node.inputMode = attrs.inputMode;
        return node;
    };
    const area = (value, max, placeholder) => {
        const node = el("textarea");
        node.rows = 3;
        node.maxLength = max;
        node.value = value || "";
        node.placeholder = placeholder;
        return node;
    };
    const name = field("Supplier name *", text(s && s.name, 100, { placeholder: "e.g. Solar Parts Trading" }), true);
    const contact = field("Contact person", text(s && s.contactPerson, 100, { placeholder: "Who you talk to" }));
    const phone = field("Phone", text(s && s.phone, 40, { type: "tel", inputMode: "tel", placeholder: "e.g. 0917 123 4567" }));
    const email = field("Email", text(s && s.email, 200, { type: "email", placeholder: "e.g. sales@supplier.com" }), true);
    const address = field("Office / warehouse address", area(s && s.address, 300, "Where to pick up or send orders"), true);
    const note = field("Note", area(s && s.note, 500, "Payment terms, delivery days, account number… (optional)"), true);
    contact.addEventListener("blur", () => { contact.value = tidyName(contact.value); });

    // "Products from this supplier": every inventory item, by category, to
    // tick. Items already with another supplier say so, and ticking one
    // moves it here. Saved with the supplier in one batch.
    const ticked = new Set(s ? itemsOfSupplier(s.id).map((i) => i.id) : []);
    const productBox = el("div", "admin-field admin-install-wide admin-supplier-products");
    const productHead = el("span", "admin-label");
    const productSearch = el("input", "admin-suppliers-search");
    productSearch.type = "search";
    productSearch.placeholder = "Search products";
    productSearch.setAttribute("aria-label", "Search products");
    const productList = el("div", "admin-supplier-picks");
    const countTicked = () => { productHead.textContent = `Products from this supplier${ticked.size ? ` (${ticked.size} picked)` : ""}`; };
    const drawProducts = () => {
        const term = productSearch.value.trim().toLowerCase();
        const items = data.inventory
            .filter((i) => !term || `${i.name} ${i.category || ""}`.toLowerCase().includes(term))
            .sort((a, b) => categoryOrder(a.category || "") - categoryOrder(b.category || "")
                || (a.category || "").localeCompare(b.category || "")
                || (a.name || "").localeCompare(b.name || ""));
        if (!items.length) {
            productList.replaceChildren(el("p", "admin-empty", data.inventory.length ? "No products match." : "No inventory items yet. Add them on the Inventory tab."));
            return;
        }
        const rows = [];
        let group = null;
        for (const item of items) {
            if ((item.category || "") !== group) {
                group = item.category || "";
                rows.push(el("div", "admin-supplier-pick-group", group || "No category"));
            }
            const row = el("label", "admin-supplier-pick");
            const box = el("input");
            box.type = "checkbox";
            box.checked = ticked.has(item.id);
            box.addEventListener("change", () => {
                if (box.checked) ticked.add(item.id);
                else ticked.delete(item.id);
                countTicked();
            });
            const text = el("span", "admin-supplier-item");
            const other = item.supplierId !== (s && s.id) ? supplierLabel(item) : "";
            text.append(el("span", "admin-supplier-name", item.name),
                el("span", "admin-supplier-meta", [qtyText(item), other && `Now from ${other}`].filter(Boolean).join(" · ")));
            row.append(box, text);
            rows.push(row);
        }
        productList.replaceChildren(...rows);
    };
    productSearch.addEventListener("input", drawProducts);
    // Enter in the search box shouldn't submit the form.
    productSearch.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
    countTicked();
    drawProducts();
    productBox.append(productHead, productSearch, productList);
    grid.append(productBox);

    const error = el("p", "admin-error admin-install-error");
    error.setAttribute("role", "alert");
    const submit = el("button", "admin-action admin-action-primary");
    submit.type = "submit";
    submit.append(el("span", "material-symbols-rounded", "save"), s ? "Save changes" : "Add supplier");
    const cancel = el("button", "admin-action");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const back = () => showSuppliers(s ? { page: "profile", id: s.id } : { page: "list" });
    cancel.addEventListener("click", back);
    const actions = el("div", "admin-install-form-actions admin-inv-form-actions");
    actions.append(error, submit, cancel);
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const clean = (node) => node.value.trim().replace(/[ \t]+/g, " ");
        const values = {
            name: clean(name),
            contactPerson: tidyName(clean(contact)),
            phone: clean(phone),
            email: clean(email),
            address: clean(address),
            note: note.value.trim(),
        };
        if (!values.name) { error.textContent = "Enter the supplier's name."; name.focus(); return; }
        if (values.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email)) { error.textContent = "That email doesn't look right."; email.focus(); return; }
        if (suppliers.some((x) => x.id !== (s && s.id) && x.name.toLowerCase() === values.name.toLowerCase())) {
            error.textContent = `There's already a supplier called ${values.name}.`;
            name.focus();
            return;
        }
        submit.disabled = true;
        try {
            // The supplier and its products' links, in one batch.
            const ref = s ? firestore.doc(db, "suppliers", s.id) : firestore.doc(firestore.collection(db, "suppliers"));
            const id = ref.id;
            const batch = firestore.writeBatch(db);
            if (s) {
                batch.update(ref, { ...values, updatedAt: firestore.serverTimestamp(), updatedBy: currentEmail });
            } else {
                batch.set(ref, {
                    ...values,
                    createdAt: firestore.serverTimestamp(),
                    createdBy: currentEmail,
                    updatedAt: firestore.serverTimestamp(),
                    updatedBy: currentEmail,
                });
            }
            // Ticked items not yet here are linked; untick ones that were are unlinked.
            const relinked = data.inventory.filter((i) => ticked.has(i.id) !== (i.supplierId === id))
                .map((i) => ({ item: i, supplierId: ticked.has(i.id) ? id : "" }));
            for (const { item, supplierId } of relinked) {
                batch.update(firestore.doc(db, "inventory", item.id), {
                    supplierId,
                    supplier: "",
                    updatedAt: firestore.serverTimestamp(),
                    updatedBy: currentEmail,
                });
            }
            await batch.commit();
            const now = firestore.Timestamp.now();
            if (s) {
                Object.assign(s, values, { updatedAt: now, updatedBy: currentEmail });
            } else {
                suppliers.push({ id, ...values, createdAt: now, createdBy: currentEmail, updatedAt: now, updatedBy: currentEmail });
                updateSupplierCount();
            }
            for (const { item, supplierId } of relinked) Object.assign(item, { supplierId, supplier: "", updatedAt: now, updatedBy: currentEmail });
            showSuppliers({ page: "profile", id });
        } catch (err) {
            console.error("Admin: saving the supplier failed", err);
            error.textContent = inventoryErrorMessage(err);
            submit.disabled = false;
        }
    });

    suppliersPage.replaceChildren(
        settingsBack(s ? s.name : "Suppliers", back),
        settingsTitle(s ? "Edit supplier" : "Add supplier"),
        form,
    );
    name.focus();
}

settingsPane.querySelector(".admin-settings-open-suppliers").addEventListener("click", () => showSuppliers({ page: "list" }));

// ---- Settings → Email alerts (owners)
//
// Who gets an email for each new entry from the public forms: the functions
// notifyNewVisit, notifyNewWaitlist and notifyNewEventContact in
// functions/index.js read Firestore settings/emailAlerts, { visits, waitlist,
// events } (lists of emails) plus updatedAt/By. Until it's saved, every alert
// goes to the function's own ADMIN_EMAILS (DEFAULT_ALERT_EMAILS here; keep the
// two in step). The page lists every account with access, plus any address
// already getting alerts that isn't an account (e.g. a personal Gmail), so it
// isn't dropped unseen. Each tick saves at once. The rule is the
// settings/emailAlerts match in /firestore.rules (owners only).
const ALERT_KINDS = [
    ["visits", "Visits", "Schedule a Visit requests"],
    ["waitlist", "Waitlist", "Join the Waitlist sign-ups and Power Pack reservations"],
    ["events", "Events", "Event Sign-up page"],
];
const DEFAULT_ALERT_EMAILS = ["harold.t.hermosa@gmail.com", "jeff.hermosa@gmail.com", "lerin.hermosa@gmail.com"];
const MAX_ALERT_EMAILS = 30;
const alertsPage = settingsPane.querySelector(".admin-settings-alerts");
let alertLists = null;          // { visits: [...], waitlist: [...], events: [...] }
let alertsFromDefaults = false; // nothing saved yet: showing the function's defaults
let alertSaving = Promise.resolve();

async function showEmailAlerts() {
    settingsHome.hidden = true;
    suppliersPage.hidden = true;
    alertsPage.hidden = false;
    mainArea.scrollTop = 0;
    alertsPage.replaceChildren(settingsBack("Settings", showSettings), settingsTitle("Email alerts"),
        el("p", "admin-settings-intro", "Loading…"));
    try {
        const snap = await firestore.getDoc(firestore.doc(db, "settings", "emailAlerts"));
        const saved = snap.exists() ? snap.data() : null;
        alertsFromDefaults = !saved;
        alertLists = Object.fromEntries(ALERT_KINDS.map(([key]) => [key,
            saved && Array.isArray(saved[key]) ? saved[key].map((e) => String(e).toLowerCase()) : [...DEFAULT_ALERT_EMAILS]]));
    } catch (err) {
        alertsPage.replaceChildren(settingsBack("Settings", showSettings), settingsTitle("Email alerts"),
            el("p", "admin-settings-intro admin-mail-error", err && err.code === "permission-denied"
                ? "Couldn't load the email alerts: publish the latest Firestore rules first."
                : "Couldn't load the email alerts. Check your connection and try again."));
        return;
    }
    if (!alertsPage.hidden) drawEmailAlerts();
}

function drawEmailAlerts() {
    const intro = el("p", "admin-settings-intro",
        "Tick who gets an email when someone submits each public form. Entries added on this page never send one. Changes save straight away.");
    const status = el("p", "admin-mail-status");
    status.setAttribute("role", "status");
    if (alertsFromDefaults) status.textContent = "Not changed yet: the three owners' addresses get every alert.";

    // Accounts with access (owners first), then addresses that aren't accounts.
    const accounts = (data.accounts || []).filter(hasAccess);
    const known = new Set(accounts.map((a) => a.email.toLowerCase()));
    const others = [...new Set(ALERT_KINDS.flatMap(([key]) => alertLists[key]))].filter((e) => !known.has(e)).sort();
    const rows = [
        ...accounts.map((a) => ({ email: a.email.toLowerCase(), name: a.name || "", note: accountRoleLabel(a), access: a })),
        ...others.map((email) => ({ email, name: "", note: "Not an admin account" })),
    ];

    const table = el("div", "admin-mail-table");
    table.setAttribute("role", "table");
    table.setAttribute("aria-label", "Email alerts by account");
    const head = el("div", "admin-mail-row admin-mail-head");
    head.setAttribute("role", "row");
    head.append(el("span", "admin-mail-who", "Account"));
    for (const [, short, long] of ALERT_KINDS) {
        const th = el("span", "admin-mail-col", short);
        th.title = long;
        head.append(th);
    }
    table.append(head);

    const empties = el("p", "admin-mail-warning");
    const showEmpties = () => {
        const none = ALERT_KINDS.filter(([key]) => !alertLists[key].length).map(([, short]) => short);
        empties.textContent = none.length ? `Nobody gets ${none.join(" or ")} alerts.` : "";
    };

    for (const row of rows) {
        const line = el("div", "admin-mail-row");
        line.setAttribute("role", "row");
        const who = el("span", "admin-mail-who");
        who.append(el("span", "admin-mail-email", row.name ? `${row.name} · ${row.email}` : row.email),
            el("span", "admin-mail-note", row.note));
        line.append(who);
        for (const [key, short] of ALERT_KINDS) {
            const cell = el("label", "admin-mail-col");
            const box = el("input");
            box.type = "checkbox";
            box.checked = alertLists[key].includes(row.email);
            box.setAttribute("aria-label", `${short} alerts for ${row.email}`);
            // An account that can't open that page can still get its emails;
            // say so, since the email links to the entry.
            if (row.access && row.access.source !== "owner" && !ACCESS_LEVELS.includes(row.access.access[key])) {
                cell.title = "This account can't open this page, but can still get its emails";
                cell.classList.add("admin-mail-noaccess");
            }
            box.addEventListener("change", () => {
                const list = alertLists[key].filter((e) => e !== row.email);
                if (box.checked) list.push(row.email);
                if (list.length > MAX_ALERT_EMAILS) { box.checked = false; status.textContent = `At most ${MAX_ALERT_EMAILS} people per alert.`; return; }
                alertLists[key] = list;
                showEmpties();
                saveEmailAlerts(status);
            });
            cell.append(box);
            line.append(cell);
        }
        table.append(line);
    }
    showEmpties();
    alertsPage.replaceChildren(settingsBack("Settings", showSettings), settingsTitle("Email alerts"), intro, table, empties, status);
}

// Saves are chained, so quick ticks land in order; each saves every list.
function saveEmailAlerts(status) {
    status.textContent = "Saving…";
    const lists = JSON.parse(JSON.stringify(alertLists));
    alertSaving = alertSaving.then(async () => {
        try {
            await firestore.setDoc(firestore.doc(db, "settings", "emailAlerts"), {
                ...lists, updatedAt: firestore.serverTimestamp(), updatedBy: currentEmail,
            });
            alertsFromDefaults = false;
            status.textContent = "Saved. New emails go to the people ticked.";
        } catch (err) {
            status.textContent = err && err.code === "permission-denied"
                ? "Couldn't save: publish the latest Firestore rules first."
                : "Couldn't save. Check your connection and try again.";
        }
    });
}

settingsPane.querySelector(".admin-settings-open-alerts").addEventListener("click", showEmailAlerts);

// The account at the bottom of the navigation: initials, role and email.
function fillNavAccount() {
    const local = currentEmail.split("@")[0] || "";
    const parts = local.split(/[._-]+/).filter(Boolean);
    const initials = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : local.slice(0, 2);
    document.querySelector(".admin-nav-avatar").textContent = initials.toUpperCase();
    document.querySelector(".admin-nav-role").textContent = role === "admin" ? "Main admin" : "User";
    document.querySelector(".admin-nav-email").textContent = currentEmail;
    settingsPane.querySelector(".admin-settings-avatar").textContent = initials.toUpperCase();
    settingsPane.querySelector(".admin-settings-role").textContent = role === "admin" ? "Main admin" : "User";
    settingsPane.querySelector(".admin-settings-email").textContent = currentEmail;
    // Settings → Your access: every page for owners, else this account's pages and levels.
    settingsPane.querySelector(".admin-settings-access").textContent = role === "admin"
        ? "Every page, including Accounts and the overview"
        : accessSummary({ access });
}

document.querySelector(".admin-nav-signout").addEventListener("click", () => authSdk.signOut(auth));

// The tab's name as this account sees it (installer: Site Visit / Installation).
function tabLabel(key) {
    const found = (MENU_TABS[role] || MENU_TABS.admin).find(([k]) => k === key);
    return found ? found[1] : TABS[key].label;
}

function buildMenu() {
    fillNavAccount();
    // Names as tooltips, for the icon-only navigation on narrow screens.
    for (const tab of document.querySelectorAll(".admin-nav .admin-tab")) tab.title = tabLabel(tab.dataset.tab);
    navOverview.title = "Overview";
    navAlerts.title = "Alerts";
    navTangee.title = "Tandem";
    plannerNav.todo.title = "To-do";
    plannerNav.calendar.title = "Calendar";
    navOneDrive.title = "OneDrive";
    // Admins: Overview first, its own page (body[data-view="overview"]). Tandem and To-do are for everyone.
    const planner = [["todo", "To-do"], ...(can("calendar") ? [["calendar", "Calendar"]] : []), ...(can("onedrive") ? [["onedrive", "OneDrive"]] : [])];
    const tabs = role === "admin" ? [["overview", "Overview"], ["alerts", "Alerts"], ["tangee", "Tandem"], ...planner, ...MENU_TABS.admin] : [["tangee", "Tandem"], ...planner, ...MENU_TABS.admin.filter(([key]) => can(key))];
    // The phone menu's small heading names the workspace.
    menu.querySelector(".admin-menu-title").textContent = role === "admin" ? "Admin Overview" : "Workspace";
    menu.querySelector(".admin-menu-email").textContent = currentEmail;
    const pageButton = ([key, label]) => {
        const button = el("button", "admin-menu-tab");
        button.type = "button";
        button.dataset.tab = key;
        // The same icon as in the desktop navigation.
        const icon = document.querySelector(`.admin-nav :is([data-nav="${key}"], [data-tab="${key}"]) .admin-tab-icon`).cloneNode(true);
        icon.classList.add("admin-menu-icon");
        icon.setAttribute("aria-hidden", "true");
        button.append(icon, el("span", "admin-menu-label", label), el("span", "admin-menu-count"), el("span", "admin-menu-dot"));
        button.addEventListener("click", () => {
            setMenu(false);
            if (key === "overview") {
                setView("overview");
                window.scrollTo({ top: 0 });
            } else if (key === "alerts") {
                showAlerts();
            } else if (key === "tangee") {
                showTangee();
            } else if (key === "todo" || key === "calendar") {
                showPlanner(key);
            } else if (key === "onedrive") {
                showOneDrivePage();
            } else {
                document.querySelector(`.admin-tab[data-tab="${key}"]`).click();
            }
        });
        return button;
    };
    // Clients and Operations fold, as on desktop; a group with no pages for this account is left out.
    const groups = MENU_GROUPS.map(({ key, label, pages }) => {
        const own = pages.map((page) => tabs.find(([k]) => k === page)).filter(Boolean);
        if (!own.length) return null;
        const group = el("div", "admin-menu-group");
        const heading = el("button", "admin-menu-tab admin-menu-group-btn");
        heading.type = "button";
        const icon = document.querySelector(`.admin-nav-group[data-group="${key}"] .admin-nav-heading .admin-tab-icon`).cloneNode(true);
        icon.classList.add("admin-menu-icon");
        icon.setAttribute("aria-hidden", "true");
        const chevron = el("span", "material-symbols-rounded admin-menu-chevron", "expand_more");
        chevron.setAttribute("aria-hidden", "true");
        heading.append(icon, el("span", "admin-menu-label", label), chevron);
        heading.addEventListener("click", () => setMenuGroup(group, !group.classList.contains("open")));
        const list = el("div", "admin-menu-pages");
        list.append(...own.map(pageButton));
        group.append(heading, list);
        setMenuGroup(group, false);
        return group;
    }).filter(Boolean);
    const single = tabs.filter(([key]) => !MENU_GROUPS.some((g) => g.pages.includes(key)));
    const accounts = single.filter(([key]) => key === "accounts");
    menuTabs.replaceChildren(
        ...single.filter((tab) => !accounts.includes(tab)).map(pageButton),
        ...groups,
        ...accounts.map(pageButton),
    );
    markMenuTab();
}

function markMenuTab() {
    const view = document.body.dataset.view;
    const page = ["overview", "alerts", "tangee", "todo", "calendar", "onedrive", "quotation"].includes(view) ? view : activeTab;
    for (const button of menuPages()) {
        const active = button.dataset.tab === page;
        button.classList.toggle("active", active);
        button.setAttribute("aria-current", String(active));
    }
}

burger.addEventListener("click", () => setMenu(!menu.classList.contains("open")));

// The top bar's logo (phones): the Overview for admins, a user's first page,
// and nothing on the sign-in screen (it has "Back to HPH Renewable").
document.querySelector(".admin-bar .admin-logo").addEventListener("click", (e) => {
    e.preventDefault();
    if (!role) return;
    setMenu(false);
    if (role === "admin") setView("overview");
    else openUserHome();
    window.scrollTo({ top: 0 });
});
menu.querySelector(".admin-menu-signout").addEventListener("click", () => { setMenu(false); authSdk.signOut(auth); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && menu.classList.contains("open")) setMenu(false); });
// Leaving the phone layout (e.g. rotating) closes it.
window.matchMedia("(min-width: 751px)").addEventListener("change", (e) => { if (e.matches) setMenu(false); });


// ------------------------------------------------------------------- data

async function fetchCollection(name) {
    const q = firestore.query(
        firestore.collection(db, name),
        firestore.orderBy("createdAt", "desc"),
        firestore.limit(MAX_ROWS),
    );
    const snapshot = await firestore.getDocs(q);
    return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

// `quiet` (pull to refresh) keeps the current lists on screen while loading.
async function loadSubmissions(options) {
    // Phones: the entry open in the list stays open through a reload.
    const openIds = () => (desktop.matches ? [] : [...document.querySelectorAll(`[data-list="${activeTab}"] .admin-entry[open]`)].map((d) => d.dataset.id));
    const quiet = options?.quiet === true || openIds().length > 0;
    loadError.hidden = true;
    refreshButton.disabled = true;
    if (!quiet) {
        document.querySelectorAll(".admin-list").forEach((list) => {
            list.replaceChildren(el("p", "admin-empty", "Loading…"));
        });
    }

    try {
        accountsUnavailable = false;
        // Users load only their pages, plus the visit requests if they fill in
        // checklists (to pick a client; the Ocular Visits tab stays hidden).
        const tabs = role === "admin"
            ? ["visits", "waitlist", "feedback", "installs", "nda", "events", "checklists", "inventory", "wishlist", "accounts"]
            : ["visits", "waitlist", "feedback", "installs", "nda", "events", "checklists", "inventory", "wishlist"].filter((tab) => can(tab));
        if (role === "user" && !tabs.includes("visits") && can("checklists", "edit")) tabs.unshift("visits");
        // The wishlist, event contacts and accounts load on their own, so if
        // their rules aren't published yet the rest of the page still works (that
        // tab just stays empty, or for accounts shows only the owners and
        // built-in accounts).
        const [lists, supplierList, alerts, visitInstalls] = await Promise.all([
            Promise.all(tabs.map((tab) => tab === "wishlist" || tab === "accounts" || tab === "events"
                ? fetchCollection(TABS[tab].collection).catch((err) => {
                    console.warn(`Admin: couldn't load ${tab} (publish the latest /firestore.rules)`, err);
                    if (tab === "accounts") accountsUnavailable = true;
                    return [];
                })
                : fetchCollection(TABS[tab].collection))),
            // Supplier profiles (Settings → Suppliers), on their own like the
            // wishlist, so unpublished rules don't stop the rest of the page.
            can("inventory") ? fetchCollection("suppliers").catch((err) => {
                console.warn("Admin: couldn't load suppliers (publish the latest /firestore.rules)", err);
                return [];
            }) : [],
            loadAlerts(),
            // Clients' further installs, on their own too (see "more than one
            // install" below).
            tabs.includes("visits") ? fetchCollection("visitInstalls").catch((err) => {
                console.warn("Admin: couldn't load clients' further installs (publish the latest /firestore.rules)", err);
                return [];
            }) : [],
        ]);
        const fresh = emptyData();
        fresh.visitInstalls = visitInstalls;
        tabs.forEach((tab, i) => { fresh[tab] = lists[i]; });
        const open = selected ? selected.tab === linkedEntry?.tab && selected.id === linkedEntry.id
            : activeTab === linkedEntry?.tab && openIds().includes(linkedEntry.id);
        if (open && tabs.includes(linkedEntry.tab)) {
            await fetchLinkedEntry(fresh, linkedEntry.tab, linkedEntry.id).catch(() => false);
        }
        data = fresh;
        if (role === "admin") data.accounts = buildAccounts(data.accounts);
        suppliers = supplierList;
        alertInfo = alerts;
        tidyLoadedText();
        data.installs.sort(byInstallDate);
        data.inventory.sort(byStock);
        data.wishlist.sort(byWishStatus);
        const reopen = openIds();
        renderStats();
        renderList();
        for (const id of reopen) {
            const row = document.querySelector(`[data-list="${activeTab}"] .admin-entry[data-id="${CSS.escape(id)}"]`);
            if (row) row.open = true;
        }
        tangeeRecordsLoaded();
        updateSupplierCount();
        if (document.body.dataset.view === "settings" && !suppliersPage.hidden && supplierView.page !== "form") drawSuppliers();
        fillMissingCapacities();
        shrinkOldPhotos();
        syncInstallsToVisits().then(syncWaitlistToVisits).then(combineSureDuplicates);
        // Re-show the open entry with the fresh data (or close it if it's
        // gone), unless a form is open.
        if (selected && !formOpen) showEntry(selected.tab, selected.id);
        // Refresh "Stock on hand".
        else if (inventoryHomeShown()) showInventoryHome();
        else if (presetsShown() && !presetRun) drawPresets();
        else if (role === "user" && !formOpen && !selected) showUserHome();
    } catch (err) {
        console.error("Admin: loading submissions failed", err);
        loadError.textContent = err.code === "permission-denied"
            ? "Permission denied. Publish the latest /firestore.rules in the Firebase console, then refresh."
            : "Couldn't load submissions. Check your connection and try again.";
        loadError.hidden = false;
        document.querySelectorAll(".admin-list").forEach((list) => list.replaceChildren());
    } finally {
        refreshButton.disabled = false;
    }
}

refreshButton.addEventListener("click", loadSubmissions);

// ------------------------------------------------------- pull to refresh

// Ocular Visits list: pulling down past the top of the list reloads the lists
// (quietly, like the Refresh button but without the "Loading…" placeholder).
// - Phones: drag the page down from its top. The indicator sits under the
//   64px top bar.
// - Desktop: with the list column (.admin-list-scroll) at its top, keep
//   scrolling up with a trackpad or mouse wheel (or drag it down on a touch
//   screen). The indicator sits at the top of the list column.
// The indicator follows the pull and turns blue once letting go (or, for a
// wheel, pausing) would refresh, past PULL_TRIGGER; then it spins while the
// lists reload. Off while a form (phones), the menu or a dialog is open, and
// the page's own pull-to-refresh / bounce is held back while pulling.
const PULL_TRIGGER = 70;    // px of indicator travel that refreshes
const PULL_MAX = 110;
const WHEEL_PAUSE_MS = 250; // a wheel pull ends after this long without wheel events
const WHEEL_NEW_MS = 200;   // a wheel pull only starts after this long without wheel events,
                            // so scroll momentum reaching the top doesn't trigger one
const listScroll = document.querySelector(".admin-list-scroll");
const pullIndicator = el("div", "admin-pull");
pullIndicator.setAttribute("aria-hidden", "true");
pullIndicator.append(el("span", "material-symbols-rounded admin-pull-icon", "arrow_downward"));
document.body.append(pullIndicator);
const pullStatus = el("div", "admin-pull-status");
pullStatus.setAttribute("role", "status");
document.body.append(pullStatus);

let pullStart = null;       // { x, y } where the touch began, or null
let pullDistance = 0;
let pulling = false;
let pullRefreshing = false;
let wheelTimer = null;
let lastWheelAt = 0;

function canPull() {
    return document.body.dataset.view === "list"
        && activeTab === "visits"
        && (desktop.matches || (!formOpen && !sheetOpen()))
        && !document.body.classList.contains("admin-menu-open")
        && !document.querySelector("dialog[open]")
        && !refreshButton.disabled
        && !pullRefreshing;
}

function atTop() {
    return desktop.matches ? listScroll.scrollTop <= 0 : window.scrollY <= 0;
}

// Phones: under the top bar (CSS). Desktop: the top of the list column.
function placePull() {
    if (!desktop.matches) {
        pullIndicator.style.removeProperty("top");
        pullIndicator.style.removeProperty("left");
        return;
    }
    const box = listScroll.getBoundingClientRect();
    pullIndicator.style.top = `${box.top}px`;
    pullIndicator.style.left = `${box.left + box.width / 2}px`;
}

function drawPull(distance) {
    pullIndicator.style.setProperty("--pull", `${distance}px`);
    pullIndicator.style.setProperty("--pull-fade", String(Math.min(distance / 30, 1)));
    pullIndicator.style.setProperty("--pull-turn", `${Math.min(distance / PULL_TRIGGER, 1) * 180}deg`);
    pullIndicator.classList.toggle("ready", distance >= PULL_TRIGGER);
}

function startPull() {
    pulling = true;
    placePull();
    pullIndicator.classList.add("dragging", "shown");
}

function endPull() {
    pullStart = null;
    pulling = false;
    pullIndicator.classList.remove("dragging");
}

async function finishPull() {
    if (!pulling) { endPull(); return; }
    const refresh = pullDistance >= PULL_TRIGGER;
    endPull();
    pullDistance = 0;
    if (!refresh) {
        drawPull(0);
        pullIndicator.classList.remove("shown");
        return;
    }
    pullRefreshing = true;
    drawPull(PULL_TRIGGER);
    pullIndicator.classList.add("refreshing");
    pullStatus.textContent = "Refreshing…";
    try {
        await loadSubmissions({ quiet: true });
        pullStatus.textContent = loadError.hidden ? "Ocular Visits updated" : loadError.textContent;
    } finally {
        pullIndicator.classList.remove("refreshing", "ready");
        drawPull(0);
        pullIndicator.classList.remove("shown");
        pullRefreshing = false;
    }
}

// Touch: phones anywhere on the page; desktop layouts only on the list column.
document.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || !canPull() || !atTop()) return;
    if (desktop.matches && !listScroll.contains(e.target)) return;
    pullStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}, { passive: true });

document.addEventListener("touchmove", (e) => {
    if (!pullStart) return;
    const dx = e.touches[0].clientX - pullStart.x;
    const dy = e.touches[0].clientY - pullStart.y;
    if (!pulling) {
        // Only a downward, mostly vertical drag from the very top counts.
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
        if (dy <= 0 || Math.abs(dx) > dy || !atTop()) { endPull(); return; }
        startPull();
    }
    e.preventDefault();
    // Resistance: the indicator moves half as far as the finger, up to PULL_MAX.
    pullDistance = Math.max(0, Math.min(dy * 0.5, PULL_MAX));
    drawPull(pullDistance);
}, { passive: false });

document.addEventListener("touchend", finishPull);
document.addEventListener("touchcancel", () => {
    pullDistance = 0;
    finishPull();
});

// Wheel / trackpad (desktop): scrolling up while the list is at its top pulls;
// scrolling back down eases it off; a pause ends the pull.
listScroll.addEventListener("wheel", (e) => {
    const now = performance.now();
    const fresh = now - lastWheelAt > WHEEL_NEW_MS;
    lastWheelAt = now;
    if (!desktop.matches) return;
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? listScroll.clientHeight : 1);
    if (!pulling) {
        if (delta >= 0 || !fresh || pullStart || !canPull() || !atTop()) return;
        startPull();
    }
    e.preventDefault();
    pullDistance = Math.max(0, Math.min(pullDistance - delta * 0.35, PULL_MAX));
    drawPull(pullDistance);
    clearTimeout(wheelTimer);
    if (pullDistance <= 0) { finishPull(); return; }
    wheelTimer = setTimeout(finishPull, WHEEL_PAUSE_MS);
}, { passive: false });

// Names and addresses typed in ALL CAPS or all lowercase (mostly from before
// the website forms tidied them) are shown tidied, e.g. "JUAN DELA CRUZ" →
// "Juan Dela Cruz" (../text-format.js). Only the copy on this page changes;
// a saved entry is updated only if someone saves an edit to it. Checklists
// keep their client details as saved (the rules don't let those change).
const TIDY_FIELDS = {
    visits: { name: tidyName, address: tidyAddress },
    waitlist: { name: tidyName, address: tidyAddress },
    feedback: { name: tidyName },
    nda: { fullName: tidyName },
    events: { name: tidyName },
    installs: { clientName: tidyName, address: tidyAddress },
};

function tidyLoadedText() {
    // "Flat" was renamed "Balanced" on the Schedule a Visit form; older
    // requests show (and, if edited, save) the new name.
    for (const v of data.visits) if (v.usagePattern === "Flat") v.usagePattern = "Balanced";
    for (const i of data.visitInstalls) if (i.address) i.address = tidyAddress(i.address);
    for (const [tab, fields] of Object.entries(TIDY_FIELDS)) {
        for (const entry of data[tab]) {
            for (const [field, tidy] of Object.entries(fields)) {
                if (typeof entry[field] === "string" && entry[field]) entry[field] = tidy(entry[field]);
            }
        }
    }
}


// ---------------------------------------------------------------- display

// Per-tab settings. Tabs with a `pipeline` get stages: a badge on each entry,
// a stepper on the open entry, the stage filter and the overview's Pipeline
// box. A stage change saves stage, stageUpdatedAt and stageUpdatedBy (see
// isValidStageChange() in /firestore.rules, which lists the same stage keys,
// so keep both in step). Entries from before stages existed only have
// `status` ("new"/"done"); stageOf() reads a "done" one as `legacyDone`.
// `offPath` stages (Cancelled) sit off the stepper's line; `closed` ones end
// the pipeline and are dimmed in the list; `won` counts toward conversion.
const TABS = {
    visits: {
        collection: "visitRequests",
        label: "Ocular visit request",
        render: (entry) => renderVisit(entry),
        pipeline: {
            name: "Ocular visits",
            stages: [
                { key: "new", label: "New" },
                { key: "contacted", label: "Contacted" },
                { key: "scheduled", label: "Visit scheduled" },
                { key: "visited", label: "Visited" },
                { key: "quoted", label: "Quote sent" },
                // Quote accepted, installation under way.
                { key: "installing", label: "Installing" },
                { key: "installed", label: "Installed" },
            ],
            legacyDone: "visited",
            legacyMarked: "Marked done",
            won: "installed",
            closed: ["installed"],
            all: "All requests",
            noun: ["ocular visit request", "ocular visit requests"],
        },
    },
    waitlist: {
        collection: "waitlist",
        label: "Waitlist sign-up",
        render: (entry) => renderWaitlist(entry),
        pipeline: {
            name: "Waitlist",
            stages: [
                { key: "new", label: "New" },
                { key: "contacted", label: "Contacted" },
                { key: "reserved", label: "Reserved" },
                { key: "delivered", label: "Delivered" },
                // Installed systems (SigenStor Neo, MSU4000 Elite, older
                // MAU5000 Elite) carry on to Installing and Installed
                // (2026-12-21, at the owner's request). `install` stages are
                // left out of a Power Pack reservation's path (stagePath()),
                // which still ends at Delivered.
                { key: "installing", label: "Installing", install: true },
                { key: "installed", label: "Installed", install: true },
                { key: "cancelled", label: "Cancelled", offPath: true },
            ],
            legacyDone: "contacted",
            legacyMarked: "Marked contacted",
            won: "installed",
            closed: ["installed", "cancelled"],
            all: "All sign-ups",
            noun: ["waitlist sign-up", "waitlist sign-ups"],
        },
    },
    feedback: {
        collection: "feedback",
        label: "Feedback",
        render: (entry) => renderFeedback(entry),
    },
    // Installations (serial numbers) — see the "installs" section below.
    installs: {
        collection: "installs",
        label: "Installation",
        render: (entry) => renderInstall(entry),
    },
    // Confidentiality Agreement (NDA) responses from
    // legal-policies/confidentiality-agreement/ (admins only).
    nda: {
        collection: "ndaResponses",
        label: "NDA response",
        render: (entry) => renderNda(entry),
    },
    // Contacts collected at conventions on the booth page (event-signup/):
    // name, mobile, email and the event (?event= in the link).
    events: {
        collection: "eventContacts",
        label: "Event contact",
        render: (entry) => renderEventContact(entry),
    },
    // Installer checklist: one per job, with Site inspection and
    // Commissioning tabs. See the "installer checklist" section below.
    checklists: {
        collection: "checklists",
        label: "Checklist",
        render: (entry) => renderChecklist(entry),
    },
    // Stock on hand (installer and admins). See the "inventory" section below.
    inventory: {
        collection: "inventory",
        label: "Inventory item",
        render: (entry) => renderInventoryItem(entry),
    },
    // Who can use this page (admins only). See the "accounts" section below.
    accounts: {
        collection: "staffRoles",
        label: "Account",
        render: (entry) => renderAccount(entry),
    },
    // Things to buy (admins and the team account). See the "wishlist" section below.
    wishlist: {
        collection: "wishlist",
        label: "Wishlist item",
        render: (entry) => renderWish(entry),
    },
};

// ---- more than one install per client
//
// An Ocular Visits entry is the client's ticket and their Install 1. Further
// installs ("Add install") are Firestore `visitInstalls/{id}`, each pointing to
// its ticket (visitId) with its own stage, quotations, address, roof pin, files
// and OpenSolar projects. The rest (name, phone, bill…) is the ticket's.
//
// jobsOf(ticket) lists all its installs in order: the ticket itself, then a
// "job" per further install, which looks like an entry (the ticket's fields
// with the install's own over them) so stages, quotations, checklists and the
// CSV work on either. A job's `id` is its visitInstalls id; `ticketId` is the
// ticket's and `installNo` its number. A checklist's visitId may be either.
let installIndex = { from: null, byVisit: new Map() };
function furtherInstalls(visitId) {
    if (installIndex.from !== data.visitInstalls) {
        const byVisit = new Map();
        for (const i of data.visitInstalls) {
            if (!byVisit.has(i.visitId)) byVisit.set(i.visitId, []);
            byVisit.get(i.visitId).push(i);
        }
        for (const list of byVisit.values()) list.sort((a, b) => (toDate(a.createdAt) || 0) - (toDate(b.createdAt) || 0));
        installIndex = { from: data.visitInstalls, byVisit };
    }
    return installIndex.byVisit.get(visitId) || [];
}

const JOB_OWN_FIELDS = ["address", "roofPin", "attachments", "quotes", "quotesUpdatedAt", "quotesUpdatedBy",
    "stage", "stageUpdatedAt", "stageUpdatedBy", "createdAt", "createdBy", "editedAt", "editedBy",
    "openSolarIds", "openSolarStage", "openSolarSyncedAt"];

function jobsOf(v) {
    return [v, ...furtherInstalls(v.id).map((install, n) => {
        const job = { ...v, status: "new", roofPhotos: [], addressPlace: undefined, id: install.id, ticketId: v.id, installNo: n + 2 };
        for (const field of JOB_OWN_FIELDS) job[field] = install[field];
        return job;
    })];
}

const visitJobs = () => data.visits.flatMap(jobsOf);
const jobById = (id) => data.visits.find((v) => v.id === id)
    || data.visits.filter((v) => furtherInstalls(v.id).length).flatMap(jobsOf).find((j) => j.id === id) || null;
const ticketIdOf = (entry) => entry.ticketId || entry.id;
// "Install 2", or "" for a client with just the one.
const installLabel = (v) => (v.installNo ? `Install ${v.installNo}` : furtherInstalls(v.id).length ? "Install 1" : "");
// The entries a tab's stages count: for Ocular Visits, every install.
const stagedEntries = (tab) => (tab === "visits" ? visitJobs() : data[tab]);
const jobsIn = (tab, entry) => (tab === "visits" ? jobsOf(entry) : [entry]);
const entryRef = (tab, entry) => firestore.doc(db, entry.ticketId ? "visitInstalls" : TABS[tab].collection, entry.id);

// After a save: updates the entry on screen and, for a further install (a
// merged copy), the loaded record behind it.
function keepFields(entry, fields) {
    Object.assign(entry, fields);
    const record = entry.ticketId && data.visitInstalls.find((i) => i.id === entry.id);
    if (record) Object.assign(record, fields);
}

// Whether an entry (or install) is at the stage the filter asks for.
function atStage(tab, entry, wanted) {
    return wanted === "all" || (wanted === "stale" ? isStale(tab, entry)
        : wanted === "open" ? !isClosed(tab, entry)
        : stageOf(tab, entry) === wanted);
}

// Which install the open ticket shows. Until someone picks a tab: the first
// one at the filtered stage, else the first still in progress, else the last.
let openJob = { visitId: "", id: "" };
function shownJob(v, jobs = jobsOf(v)) {
    const picked = openJob.visitId === v.id && jobs.find((j) => j.id === openJob.id);
    if (picked) return picked;
    const wanted = activeTab === "visits" ? statusFilter.value : "all";
    return (wanted !== "all" && jobs.find((j) => atStage("visits", j, wanted)))
        || jobs.find((j) => !isClosed("visits", j)) || jobs[jobs.length - 1];
}

function stageOf(tab, entry) {
    const { stages, legacyDone } = TABS[tab].pipeline;
    if (stages.some((s) => s.key === entry.stage)) return entry.stage;
    return entry.status === "done" ? legacyDone : "new";
}

function stageInfo(tab, key) {
    return TABS[tab].pipeline.stages.find((s) => s.key === key);
}

// The stages an entry moves through, in order (no off-path ones): every
// stage, except that a Power Pack reservation skips the `install` ones.
function stagePath(tab, entry) {
    const noInstall = tab === "waitlist" && entry && entry.system === "Power Pack";
    return TABS[tab].pipeline.stages.filter((s) => !s.offPath && !(noInstall && s.install));
}

// At the end of its own path: Installed, or Delivered for a Power Pack.
function isWon(tab, entry) {
    const path = stagePath(tab, entry);
    return stageOf(tab, entry) === path[path.length - 1].key;
}

function isClosed(tab, entry) {
    return TABS[tab].pipeline.closed.includes(stageOf(tab, entry)) || isWon(tab, entry);
}

// Hours since an entry still at "New" was submitted; null once it has moved
// on (or has no date).
function hoursWaiting(tab, entry) {
    const created = toDate(entry.createdAt);
    if (stageOf(tab, entry) !== "new" || !created) return null;
    return (Date.now() - created.getTime()) / 3600000;
}

function isStale(tab, entry) {
    const hours = hoursWaiting(tab, entry);
    return hours !== null && hours >= STALE_WARN_HOURS;
}

// Amber "No contact · 2d" from 48 h, red "Stale · 3d" from 72 h.
function staleBadge(tab, entry) {
    const hours = hoursWaiting(tab, entry);
    if (hours === null || hours < STALE_WARN_HOURS) return null;
    const days = Math.floor(hours / 24);
    const late = hours >= STALE_HOURS;
    const badge = el("span", late ? "admin-badge admin-badge-stale" : "admin-badge admin-badge-warn",
        `${late ? "Stale" : "No contact"} · ${days}d`);
    badge.title = `No contact for ${Math.floor(hours)} hours`;
    return badge;
}

// Stage tag: green for New, black for the won stage (Installed/Delivered),
// grey for Cancelled, blue for the stages in between.
function stageBadge(tab, entry) {
    const key = stageOf(tab, entry);
    const stage = stageInfo(tab, key);
    let kind = "admin-badge-stage";
    if (key === "new") kind = "admin-badge-active";
    else if (isWon(tab, entry)) kind = "";
    else if (stage.offPath) kind = "admin-badge-off";
    return el("span", `admin-badge ${kind}`.trim(), stage.label);
}

function plural(count, [one, many]) {
    return `${count} ${count === 1 ? one : many}`;
}

// Switches the sidebar to `tab`, filtered to one stage (or "stale"/"all").
function showStage(tab, value) {
    selectTab(tab);
    statusFilter.value = value;
    renderList();
}

// Installs in the Installs tab that aren't the same client as a visit
// request already at Installed (same phone, last 10 digits, or else the same
// name), so they aren't counted twice. These are past installs that never
// went through the visit pipeline.
function pastInstallsNotInVisits() {
    const digits = (text) => (text || "").replace(/\D/g, "").slice(-10);
    const nameKey = (text) => (text || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const installedVisits = visitJobs().filter((v) => stageOf("visits", v) === TABS.visits.pipeline.won);
    const phones = new Set(installedVisits.map((v) => digits(v.phone)).filter((d) => d.length >= 7));
    const names = new Set(installedVisits.map((v) => nameKey(v.name)).filter(Boolean));
    // Installs copied into Ocular Visits ("Copy to Ocular Visits") are counted
    // there, at whatever stage they were given.
    const linked = new Set(data.visits.flatMap((v) => [v.installId, ...serialList(v.mergedIds).map((id) => id.replace(/^install-/, ""))]).filter(Boolean));
    return data.installs.filter((i) => {
        if (linked.has(i.id)) return false;
        const phone = digits(i.contact);
        if (phone.length >= 7) return !phones.has(phone);
        return !names.has(nameKey(i.clientName));
    });
}

// Overview "Pipeline" box: a bar per stage, per tab (Ocular visits and the
// Waitlist side by side on desktop), each as long as its share of the largest
// stage. Clicking a stage lists those entries.
// The visits' Installed bar also counts past installs from the Installs tab
// (pastInstallsNotInVisits()); its conversion line stays visits only.
function renderPipeline() {
    const groups = ["visits", "waitlist"].map((tab) => {
        const { name, stages, won } = TABS[tab].pipeline;
        const all = stagedEntries(tab);
        const total = all.length;
        const past = tab === "visits" ? pastInstallsNotInVisits().length : 0;
        const counts = stages.map((stage) => {
            const count = all.filter((e) => stageOf(tab, e) === stage.key).length;
            const extra = stage.key === won ? past : 0;
            return { stage, count, extra, shown: count + extra };
        });
        const wins = all.filter((e) => isWon(tab, e)).length;
        const open = all.filter((e) => !isClosed(tab, e)).length;
        const max = Math.max(1, ...counts.map((c) => c.shown));

        const head = el("div", "admin-pipeline-head");
        head.append(
            el("span", "admin-pipeline-name", name),
            el("span", "admin-pipeline-sub", total
                ? `${fmt(open)} open · ${Math.round((wins / total) * 100)}% ${stageInfo(tab, won).label.toLowerCase()}`
                : "Nothing yet"),
        );

        const list = el("div", "admin-pipeline-stages");
        for (const { stage, count, extra, shown } of counts) {
            const row = el("button", stage.offPath ? "admin-pipeline-stage admin-pipeline-off" : "admin-pipeline-stage");
            row.type = "button";
            row.title = `List ${stage.label.toLowerCase()} ${TABS[tab].pipeline.noun[1]}`;
            const label = el("span", "admin-pipeline-label", stage.label);
            if (extra) {
                // "3 visits + 20 past installs"; clicking still lists the visits.
                label.append(el("span", "admin-pipeline-note", `${plural(count, ["visit", "visits"])} + ${extra} past ${extra === 1 ? "install" : "installs"}`));
                row.title = `${plural(count, ["visit request", "visit requests"])} at Installed, plus ${extra} past ${extra === 1 ? "install" : "installs"} from the Installs tab. Click to list the visit requests.`;
            }
            const bar = el("span", "admin-pipeline-bar");
            const fill = el("span", "admin-pipeline-fill");
            fill.style.width = `${(shown / max) * 100}%`;
            bar.append(fill);
            row.append(label, bar, el("span", "admin-pipeline-count", fmt(shown)));
            // Phones hide empty stages.
            if (!shown) row.classList.add("admin-pipeline-empty");
            row.addEventListener("click", () => showStage(tab, stage.key));
            list.append(row);
        }

        const group = el("div", "admin-pipeline-group");
        group.append(head, list);
        return group;
    });
    document.querySelector(".admin-pipeline-groups").replaceChildren(...groups);
}

// Referral leaderboard: visit requests grouped by referral code, ranked by how
// many reached the won stage (Installed), then by how many were referred.
function renderReferrals() {
    const groups = new Map();
    for (const v of data.visits) {
        const typed = (v.referralCode || "").trim().toUpperCase();
        if (!typed) continue;
        const person = findReferrer(typed);
        const code = person ? person.code : typed;
        if (!groups.has(code)) groups.set(code, []);
        groups.get(code).push(v);
    }
    referrals.hidden = !groups.size;
    if (!groups.size) return;

    const won = TABS.visits.pipeline.won;
    const board = [...groups.entries()]
        .map(([code, list]) => ({ code, list, wins: list.filter((v) => jobsOf(v).some((j) => stageOf("visits", j) === won)).length }))
        .sort((a, b) => b.wins - a.wins || b.list.length - a.list.length || a.code.localeCompare(b.code));

    const referred = board.reduce((sum, { list }) => sum + list.length, 0);
    const installs = board.reduce((sum, { wins }) => sum + wins, 0);
    referrals.querySelector(".admin-referrals-count").textContent =
        `${plural(board.length, ["code", "codes"])} · ${plural(referred, ["referred visit", "referred visits"])} · ${installs} installed`;

    const most = Math.max(...board.map(({ list }) => list.length));
    const rows = board.map(({ code, list, wins }, i) => {
        const row = el("div", "admin-referral");
        const rank = el("span", i < 3 && wins ? `admin-referral-rank admin-referral-top` : "admin-referral-rank", String(i + 1));
        rank.setAttribute("aria-label", `Rank ${i + 1}`);
        const person = findReferrer(code);
        const codeButton = el("button", "admin-referral-code");
        codeButton.append(el("strong", "", person ? person.name : code), el("span", "", person ? code : "Unknown code"));
        codeButton.type = "button";
        codeButton.title = `Show visit requests referred by ${person ? person.name : code}`;
        codeButton.addEventListener("click", () => {
            showStage("visits", "all");
            search.value = code;
            renderList();
        });
        // Referrals as a bar, the installed part solid.
        const bar = el("span", "admin-referral-bar");
        bar.style.setProperty("--len", list.length / most);
        bar.style.setProperty("--won", list.length ? wins / list.length : 0);
        bar.setAttribute("aria-hidden", "true");
        bar.append(el("i"));
        const stats = el("span", "admin-referral-stats");
        stats.append(
            el("strong", "", `${wins} installed`),
            ` of ${plural(list.length, ["referral", "referrals"])} · ${Math.round((wins / list.length) * 100)}%`,
        );
        // Who they referred, folded away.
        const people = el("details", "admin-referral-people");
        people.append(el("summary", "", `Show ${plural(list.length, ["person", "people"])}`));
        const ul = el("ul");
        ul.append(...list.map((v) => {
            const item = el("li");
            item.append(el("span", "", v.name || "(no name)"));
            item.append(el("span", "admin-muted", ` · ${formatDate(toDate(v.createdAt))} · ${stageInfo("visits", stageOf("visits", v)).label}`));
            return item;
        }));
        people.append(ul);
        row.append(rank, codeButton, bar, stats, people);
        return row;
    });
    const list = referrals.querySelector(".admin-referrals-list");
    list.replaceChildren(...rows);
    capRows(list, rows);
}

// ---- the overview: Needs attention, and folding on phones
// "Needs attention" at the top lists what's waiting (renderAttention()), on
// desktop and phones. On phones (the "Overview dashboard" block in styles.css):
//   - Sections with data-collapse fold to their head, which shows a one-line
//     summary (setupCollapsibles(), updateFoldSums(), and setSum() in the
//     overview dashboard section); the folded portfolio keeps its 2 headline
//     numbers instead. Only New leads and the Pipeline start open; what you
//     open or close is remembered on the phone.
//   - Long lists show 3 rows and "Show all" (capRows()).

const FOLD_KEY = "hph-admin-overview-open";
const FOLD_OPEN_DEFAULT = ["leads", "pipeline"];
const CAP_ROWS = 3;

function foldState() {
    try {
        return JSON.parse(localStorage.getItem(FOLD_KEY)) || {};
    } catch {
        return {};
    }
}

function saveFold(key, open) {
    try {
        const state = foldState();
        state[key] = open;
        localStorage.setItem(FOLD_KEY, JSON.stringify(state));
    } catch {
        // Private browsing etc.: it just won't be remembered.
    }
}

function setupCollapsibles() {
    const saved = foldState();
    for (const section of document.querySelectorAll("[data-collapse]")) {
        const key = section.dataset.collapse;
        const head = section.querySelector(".admin-portfolio-head");
        const open = key in saved ? saved[key] : FOLD_OPEN_DEFAULT.includes(key);
        section.classList.toggle("admin-folded", !open);
        head.setAttribute("aria-expanded", String(open));
        const toggle = () => {
            const nowOpen = section.classList.toggle("admin-folded") === false;
            head.setAttribute("aria-expanded", String(nowOpen));
            saveFold(key, nowOpen);
        };
        head.addEventListener("click", (e) => {
            if (desktop.matches || e.target.closest("a, button")) return;
            toggle();
        });
        head.addEventListener("keydown", (e) => {
            if (desktop.matches || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            toggle();
        });
    }
    // The referral leaderboard is a <details>: folded by default on phones.
    if (!desktop.matches) referrals.open = "referrals" in saved ? saved.referrals : false;
    referrals.addEventListener("toggle", () => {
        if (!desktop.matches) saveFold("referrals", referrals.open);
    });
    syncFoldHeads();
    desktop.addEventListener("change", syncFoldHeads);
}

// The heads act as buttons only on phones.
function syncFoldHeads() {
    for (const head of document.querySelectorAll("[data-collapse] > .admin-portfolio-head")) {
        if (desktop.matches) {
            head.removeAttribute("role");
            head.removeAttribute("tabindex");
        } else {
            head.setAttribute("role", "button");
            head.tabIndex = 0;
        }
    }
}

const setSum = (key, text) => {
    const sum = document.querySelector(`[data-collapse="${key}"] .admin-sec-sum`);
    if (sum) sum.textContent = text;
};

function updateFoldSums() {
    const open = ["visits", "waitlist"].reduce((n, tab) => n + stagedEntries(tab).filter((e) => !isClosed(tab, e)).length, 0);
    setSum("pipeline", `${open} open`);
    const going = data.checklists.filter((c) => checklistStage(c) !== "complete").length;
    setSum("checklists", `${going} in progress`);
    const low = data.inventory.filter(needsRestock).length;
    setSum("inventory", low ? `${low} to restock` : plural(data.inventory.length, ["item", "items"]));
    const since = new Date(Date.now() - 30 * DAY_MS);
    setSum("leads", `${leadEvents().filter((e) => e.date >= since).length} in 30 days`);
}

// What's waiting on you, one tile per kind, each opening the list it's about.
// The close button hides it only until the page is reloaded or someone signs
// in again (attentionClosed lives in memory and is reset on sign-out).

function renderAttention() {
    const box = document.querySelector(".admin-attention");
    if (role !== "admin" || attentionClosed) {
        box.hidden = true;
        return;
    }
    // Each item: a short label, the count, and a small note under it (like
    // the headline tiles below), with an outlined "Late" / "Out of stock" tag.
    const items = [];
    for (const tab of ["visits", "waitlist"]) {
        const stale = stagedEntries(tab).filter((e) => isStale(tab, e));
        if (!stale.length) continue;
        const late = stale.filter((e) => hoursWaiting(tab, e) >= STALE_HOURS).length;
        items.push({
            icon: "schedule",
            label: tab === "visits" ? "Visit requests" : "Waitlist",
            count: stale.length,
            note: late ? `No contact · ${late} over 72 h` : "No contact for 48 h+",
            go: () => showStage(tab, "stale"),
        });
    }
    const questions = alertCount();
    if (questions) {
        items.push({
            icon: "notifications",
            label: "Alerts",
            count: questions,
            note: "Need your answer",
            go: showAlerts,
        });
    }
    const low = data.inventory.filter(needsRestock);
    if (low.length) {
        const out = low.filter((i) => stockState(i) === "out").length;
        items.push({
            icon: "inventory_2",
            label: "To restock",
            count: low.length,
            note: out ? `${out} out of stock` : "Running low",
            go: () => {
                lowOnly = true;
                selectTab("inventory");
                renderLowFilter();
                renderList();
            },
        });
    }
    const missing = visitJobs().filter((v) => stageOf("visits", v) === "installing" && !data.checklists.some((c) => c.visitId === v.id));
    if (missing.length) {
        items.push({
            icon: "construction",
            label: "No checklist",
            count: missing.length,
            note: "Jobs at Installing",
            go: () => showStage("visits", "installing"),
        });
    }
    box.hidden = !items.length;
    box.querySelector(".admin-attention-list").replaceChildren(...items.map((item) => {
        const li = el("li");
        const button = el("button", "admin-attention-item");
        button.type = "button";
        const head = el("span", "admin-attention-label");
        const icon = el("span", "material-symbols-rounded admin-attention-icon", item.icon);
        icon.setAttribute("aria-hidden", "true");
        const go = el("span", "material-symbols-rounded admin-attention-go", "arrow_forward");
        go.setAttribute("aria-hidden", "true");
        head.append(icon, el("span", "", item.label), go);
        button.append(
            head,
            el("span", "admin-attention-count", String(item.count)),
            el("span", "admin-attention-note", item.note),
        );
        button.addEventListener("click", item.go);
        li.append(button);
        return li;
    }));
}

// Close: fades and folds away (instantly with reduced motion), then stays
// hidden until a reload or the next sign-in.
// Tandem's summary card under it (renderBrief()) closes with it.
document.querySelector(".admin-attention-close").addEventListener("click", () => {
    const boxes = [document.querySelector(".admin-attention"), briefCard].filter((box) => box && !box.hidden);
    attentionClosed = true;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        boxes.forEach((box) => { box.hidden = true; });
        return;
    }
    boxes.forEach((box) => {
        box.style.height = `${box.offsetHeight}px`;
        box.getBoundingClientRect();
        box.classList.add("admin-attention-closing");
        box.style.height = "0px";
    });
    setTimeout(() => {
        boxes.forEach((box) => {
            box.hidden = true;
            box.classList.remove("admin-attention-closing");
            box.style.height = "";
        });
    }, 320);
});

// Phones: rows after the first CAP_ROWS hide until "Show all" (styles.css
// hides .admin-cap-hide and the button on desktop).
function capRows(container, rows) {
    const old = container.nextElementSibling;
    if (old && old.classList.contains("admin-show-all")) old.remove();
    container.classList.remove("admin-showing-all");
    rows.forEach((row, i) => row.classList.toggle("admin-cap-hide", i >= CAP_ROWS));
    if (rows.length <= CAP_ROWS) return;
    const button = el("button", "admin-show-all");
    button.type = "button";
    const label = () => (container.classList.contains("admin-showing-all") ? "Show fewer" : `Show all ${rows.length}`);
    button.textContent = label();
    button.addEventListener("click", () => {
        container.classList.toggle("admin-showing-all");
        button.textContent = label();
    });
    container.after(button);
}

// Product names in a waitlist sign-up (from `quantities`, or early test ones'
// `products` / `product`).
function waitlistProducts(w) {
    if (w.quantities && typeof w.quantities === "object") return Object.keys(w.quantities);
    return Array.isArray(w.products) ? w.products : [w.product].filter(Boolean);
}

// Above the waitlist: a button with the chosen product that unfolds chips for
// All and each product, with its sign-ups and units requested. Clicking one
// shows only sign-ups that include it, and folds the chips away.
let productsOpen = false;

function renderProductFilter() {
    const chip = (value, label, sub) => {
        const button = el("button", "admin-product-chip");
        button.type = "button";
        button.setAttribute("aria-pressed", String(activeProduct === value));
        button.append(el("span", "admin-product-name", label));
        if (sub) button.append(el("span", "admin-product-sub", sub));
        button.addEventListener("click", () => {
            activeProduct = value;
            productsOpen = false;
            renderProductFilter();
            productFilter.querySelector(".admin-product-toggle").focus();
            renderList();
        });
        return button;
    };
    const chips = [chip("all", "All products", plural(data.waitlist.length, ["sign-up", "sign-ups"]))];
    for (const name of WAITLIST_PRODUCTS) {
        const signups = data.waitlist.filter((w) => waitlistProducts(w).includes(name));
        if (RETIRED_PRODUCTS.has(name) && !signups.length && activeProduct !== name) continue;
        const units = signups.reduce((sum, w) => sum + (w.quantities && Number.isFinite(w.quantities[name]) ? w.quantities[name] : 0), 0);
        chips.push(chip(name, name, `${plural(signups.length, ["sign-up", "sign-ups"])} · ${units} units`));
    }
    const toggle = el("button", "admin-product-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(productsOpen));
    toggle.setAttribute("aria-controls", "admin-product-chips");
    toggle.append(el("span", "admin-product-name", activeProduct === "all" ? "All products" : activeProduct));
    const list = el("div", "admin-product-chips");
    list.id = "admin-product-chips";
    list.hidden = !productsOpen;
    list.append(...chips);
    toggle.addEventListener("click", () => {
        productsOpen = !productsOpen;
        toggle.setAttribute("aria-expanded", String(productsOpen));
        list.hidden = !productsOpen;
    });
    productFilter.replaceChildren(toggle, list);
}

function renderStats() {
    const set = (key, value) => { document.querySelector(`[data-stat="${key}"]`).textContent = value; };
    set("waitlist", data.waitlist.length);
    set("nda", data.nda.filter((n) => n.response === "agree").length);
    set("events", data.events.length);
    set("accounts", data.accounts.filter(hasAccess).length);

    for (const key of Object.keys(TABS)) {
        document.querySelector(`[data-count="${key}"]`).textContent = data[key].length;
    }
    renderDashboard();
    renderPipeline();
    renderChecklistOverview();
    renderReferrals();
    renderProductFilter();
    renderLowFilter();
    renderCategoryFilter();
    renderInventoryOverview();
    renderWishTotal();
    renderAlerts();
    renderAttention();
    updateFoldSums();
}

// ---- overview dashboard: tiles and charts
// The overview's headline tiles (renderKpis()), the New leads chart, the
// lead-source / interest / bill bars, the install charts, and the small
// Wishlist and Feedback boxes. Charts are inline SVG drawn to the box's width
// (mountChart() redraws them when it changes), coloured by the --ov-* tokens
// in styles.css ("Overview dashboard"), with one shared tooltip (tipShow())
// and a Table button for each chart. Everything here is read-only.

const SVG_NS = "http://www.w3.org/2000/svg";
const DAY_MS = 24 * 60 * 60 * 1000;
// The New leads chart's series, in a fixed colour order (--ov-s1…s4).
// Visit requests copied from installs or the waitlist aren't new leads, so
// they're left out (the waitlist sign-up itself is counted).
const LEAD_SERIES = [
    { key: "website", label: "Website form", color: 1 },
    { key: "waitlist", label: "Waitlist sign-ups", color: 2 },
    { key: "opensolar", label: "OpenSolar", color: 3 },
    { key: "admin", label: "Added by staff", color: 4 },
];
const LEAD_PERIODS = 12;
let leadsUnit = "week";

function svg(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
}

// Where a lead came from (LEAD_SERIES key), or null when it isn't one.
function leadSource(entry, tab) {
    if (tab === "waitlist") return "waitlist";
    if (entry.source === "install" || entry.source === "waitlist") return null;
    if (entry.source === "opensolar" || entry.source === "admin") return entry.source;
    return "website";
}

// Every lead as { date, source }.
function leadEvents() {
    const out = [];
    for (const tab of ["visits", "waitlist"]) {
        for (const entry of data[tab]) {
            const source = leadSource(entry, tab);
            const date = toDate(entry.createdAt);
            if (source && date) out.push({ date, source });
        }
    }
    return out;
}

// The starts of the last `count` weeks (Mondays) or months, oldest first;
// the last one is the current, unfinished period.
function periodStarts(unit, count, now = new Date()) {
    const starts = [];
    if (unit === "month") {
        for (let i = count - 1; i >= 0; i--) starts.push(new Date(now.getFullYear(), now.getMonth() - i, 1));
    } else {
        const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
        for (let i = count - 1; i >= 0; i--) starts.push(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - i * 7));
    }
    return starts;
}

function periodIndex(starts, date) {
    if (!date || date < starts[0]) return -1;
    for (let i = starts.length - 1; i >= 0; i--) if (date >= starts[i]) return i;
    return -1;
}

function periodLabel(unit, start, { long = false } = {}) {
    if (unit === "month") {
        return start.toLocaleDateString(undefined, long ? { month: "long", year: "numeric" } : { month: "short" });
    }
    const label = start.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return long ? `Week of ${label}` : label;
}

// "YYYY-MM-DD" (an install date) as a local Date.
function dayDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) : null;
}

const installDateOf = (i) => dayDate(i.installDate) || toDate(i.createdAt);
const invertersOf = (i) => serialList(i.inverterSerials).length;
const kwpOf = (i) => (Number.isFinite(i.capacityKwp) ? i.capacityKwp : capacityFor(panelCountOf(i)) || 0);
const fmt = (n, digits = 0) => n.toLocaleString(undefined, { maximumFractionDigits: digits });

// Round axis maximum and ticks (about 4) for values up to `max`.
function niceTicks(max) {
    if (max <= 0) return [0, 1];
    const rough = max / 4;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 2.5, 5, 10].map((f) => f * power).find((s) => s >= rough && (power >= 1 ? s % 1 === 0 : true)) || power * 10;
    const ticks = [];
    for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1000) / 1000);
    return ticks;
}

// A bar with 4px rounded top corners, square at the baseline.
function topRoundedPath(x, y, w, h, r = 4) {
    r = Math.min(r, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// ---- tooltip (one for the page)
let tip = null;

function tipShow(target, title, rows, event) {
    if (!tip) {
        tip = el("div", "admin-tip");
        tip.setAttribute("role", "tooltip");
        document.body.append(tip);
    }
    tip.replaceChildren(el("div", "admin-tip-title", title));
    for (const row of rows) {
        const line = el("div", "admin-tip-row");
        if (row.color) {
            const key = el("span", `admin-tip-key admin-ov-c${row.color}`);
            line.append(key);
        }
        line.append(el("strong", "", row.value), el("span", "", row.label));
        tip.append(line);
    }
    tip.hidden = false;
    const box = target.getBoundingClientRect();
    const x = event && event.clientX ? event.clientX : box.left + box.width / 2;
    const y = box.top;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2))}px`;
    tip.style.top = `${y - h - 10 < 8 ? box.bottom + 10 : y - h - 10}px`;
}

function tipHide() {
    if (tip) tip.hidden = true;
}

// Hover and keyboard focus on a chart's hit area show the same tooltip.
function hoverable(node, show, onEnter, onLeave) {
    node.setAttribute("tabindex", "0");
    node.addEventListener("pointermove", (e) => { onEnter?.(); show(e); });
    node.addEventListener("focus", () => { onEnter?.(); show(null); });
    for (const type of ["pointerleave", "blur"]) node.addEventListener(type, () => { onLeave?.(); tipHide(); });
}

// ---- charts drawn to their box's width
const chartObserver = "ResizeObserver" in window ? new ResizeObserver((entries) => {
    for (const entry of entries) entry.target._draw?.();
}) : null;

// `draw(width)` returns the chart's <svg>; `table` returns { head, rows } for
// the Table view. Redrawn on resize, skipped while the box is hidden.
function mountChart(box, { draw, table, legend }) {
    box._draw = () => {
        const width = box.querySelector(".admin-chart-plot")?.clientWidth || box.clientWidth;
        if (!width) return;
        if (box._width === width && box._drawn === box._version) return;
        box._width = width;
        box._drawn = box._version;
        box.querySelector(".admin-chart-plot").replaceChildren(draw(width));
    };
    box._version = (box._version || 0) + 1;
    if (!box.querySelector(".admin-chart-plot")) {
        const toggle = el("button", "admin-chart-table-btn");
        toggle.type = "button";
        toggle.setAttribute("aria-pressed", "false");
        toggle.title = "Show as a table";
        toggle.append(el("span", "material-symbols-rounded", "table_rows"), el("span", "", "Table"));
        toggle.addEventListener("click", () => {
            const on = toggle.getAttribute("aria-pressed") !== "true";
            toggle.setAttribute("aria-pressed", String(on));
            box.classList.toggle("admin-chart-as-table", on);
            box._draw();
        });
        box.replaceChildren(toggle, el("div", "admin-chart-plot"), el("div", "admin-chart-table"), el("div", "admin-chart-legend"));
        chartObserver?.observe(box);
    }
    const { head, rows } = table();
    const t = el("table");
    const tr = el("tr");
    tr.append(...head.map((h) => el("th", "", h)));
    t.append(el("thead"), el("tbody"));
    t.tHead.append(tr);
    for (const row of rows) {
        const line = el("tr");
        line.append(...row.map((cell, i) => el(i ? "td" : "th", "", cell)));
        t.tBodies[0].append(line);
    }
    box.querySelector(".admin-chart-table").replaceChildren(t);
    const legendBox = box.querySelector(".admin-chart-legend");
    legendBox.replaceChildren(...(legend || []).map(({ label, color, line }) => {
        const item = el("span", "admin-legend-item");
        item.append(el("span", `${line ? "admin-legend-line" : "admin-legend-swatch"} admin-ov-c${color}`), el("span", "", label));
        return item;
    }));
    legendBox.hidden = !legend || !legend.length;
    box._draw();
}

// Plot area inside an SVG of `width` × `height`, with the y axis on the left.
function chartFrame(width, height, max, { format = fmt, left = 34 } = {}) {
    const pad = { top: 12, right: 4, bottom: 24, left };
    const plotW = Math.max(10, width - pad.left - pad.right);
    const plotH = height - pad.top - pad.bottom;
    const ticks = niceTicks(max);
    const top = ticks[ticks.length - 1];
    const y = (v) => pad.top + plotH - (v / top) * plotH;
    const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, class: "admin-svg" });
    for (const t of ticks) {
        root.append(svg("line", { x1: pad.left, x2: width - pad.right, y1: y(t), y2: y(t), class: t ? "admin-svg-grid" : "admin-svg-base" }));
        const label = svg("text", { x: pad.left - 8, y: y(t) + 4, "text-anchor": "end", class: "admin-svg-tick" });
        label.textContent = format(t);
        root.append(label);
    }
    return { root, pad, plotW, plotH, y, top };
}

// x-axis labels under each band, thinned out so they never overlap.
function xLabels(frame, labels, bandX, band) {
    const every = Math.max(1, Math.ceil(46 / band));
    labels.forEach((text, i) => {
        if ((labels.length - 1 - i) % every) return;
        const label = svg("text", { x: bandX(i) + band / 2, y: frame.pad.top + frame.plotH + 17, "text-anchor": "middle", class: "admin-svg-tick" });
        label.textContent = text;
        frame.root.append(label);
    });
}

// Light vertical lines between the periods (and at both ends), so the plot
// reads as a grid like the horizontal lines.
function vGrid(frame, count, band) {
    const g = svg("g");
    for (let i = 0; i <= count; i++) {
        const x = Math.round(frame.pad.left + i * band) + 0.5;
        g.append(svg("line", { x1: x, x2: x, y1: frame.pad.top, y2: frame.pad.top + frame.plotH, class: "admin-svg-grid" }));
    }
    frame.root.append(g);
}

// Stacked columns: `periods` is [{ label, long, values: [n per series] }].
function columnChart(width, { periods, series, height = 220, unit = "" }) {
    const totals = periods.map((p) => p.values.reduce((a, b) => a + b, 0));
    const frame = chartFrame(width, height, Math.max(...totals, 1));
    const { root, pad, plotW, y } = frame;
    const band = plotW / periods.length;
    // Thin columns with a fully round top, square at the baseline.
    const barW = Math.max(4, Math.min(12, band * 0.32));
    const bandX = (i) => pad.left + i * band;
    vGrid(frame, periods.length, band);
    const bars = svg("g");
    periods.forEach((p, i) => {
        const g = svg("g", { class: "admin-svg-col" });
        const x = bandX(i) + (band - barW) / 2;
        let base = 0;
        const shown = p.values.map((v, s) => ({ v, s })).filter(({ v }) => v > 0);
        shown.forEach(({ v, s }, k) => {
            const y0 = y(base);
            const y1 = y(base + v);
            const gap = k ? 2 : 0;
            const h = Math.max(1, y0 - y1 - gap);
            const top = k === shown.length - 1;
            g.append(top
                ? svg("path", { d: topRoundedPath(x, y1, barW, h, barW / 2), class: `admin-ov-c${series[s].color}` })
                : svg("rect", { x, y: y1, width: barW, height: h, class: `admin-ov-c${series[s].color}` }));
            base += v;
        });
        const hit = svg("rect", { x: bandX(i), y: pad.top, width: band, height: frame.plotH, class: "admin-svg-hit" });
        hit.setAttribute("aria-label", `${p.long}: ${totals[i]}`);
        hoverable(hit, (e) => tipShow(hit, p.long, [
            { value: fmt(totals[i]), label: unit || "Total" },
            ...(series.length > 1 ? series.map((s, k) => ({ value: fmt(p.values[k]), label: s.label, color: s.color })) : []),
        ], e), () => { bars.classList.add("admin-svg-dim"); g.classList.add("is-on"); },
        () => { bars.classList.remove("admin-svg-dim"); g.classList.remove("is-on"); });
        bars.append(g);
        root.append(hit);
    });
    root.insertBefore(bars, root.querySelector(".admin-svg-hit"));
    // The latest period's total, on its cap.
    const last = periods.length - 1;
    if (totals[last]) {
        const label = svg("text", { x: bandX(last) + band / 2, y: y(totals[last]) - 6, "text-anchor": "middle", class: "admin-svg-value" });
        label.textContent = fmt(totals[last]);
        root.append(label);
    }
    xLabels(frame, periods.map((p) => p.label), bandX, band);
    return root;
}

// A thin line with a faint area under it and a hollow dot on each point, a
// crosshair on hover and the last value at its end.
function lineChart(width, { points, height = 200, unit = "", digits = 0 }) {
    const max = Math.max(...points.map((p) => p.value), 1);
    const frame = chartFrame(width, height, max, { left: 40 });
    const { root, pad, plotW, y } = frame;
    const band = plotW / points.length;
    const px = (i) => pad.left + band * i + band / 2;
    const line = points.map((p, i) => `${i ? "L" : "M"}${px(i)},${y(p.value)}`).join("");
    vGrid(frame, points.length, band);
    root.append(
        svg("path", { d: `${line}L${px(points.length - 1)},${y(0)}L${px(0)},${y(0)}Z`, class: "admin-svg-area" }),
        svg("path", { d: line, class: "admin-svg-line" }),
    );
    const cross = svg("line", { y1: pad.top, y2: pad.top + frame.plotH, class: "admin-svg-cross" });
    const dot = svg("circle", { r: 4.5, class: "admin-svg-dot" });
    cross.style.display = dot.style.display = "none";
    root.append(cross);
    const last = points.length - 1;
    points.forEach((p, i) => {
        if (i < last) root.append(svg("circle", { cx: px(i), cy: y(p.value), r: 3, class: "admin-svg-point" }));
    });
    root.append(svg("circle", { cx: px(last), cy: y(points[last].value), r: 4, class: "admin-svg-dot" }));
    const end = svg("text", { x: px(last), y: y(points[last].value) - 10, "text-anchor": "end", class: "admin-svg-value" });
    end.textContent = `${fmt(points[last].value, digits)} ${unit}`;
    root.append(end, dot);
    points.forEach((p, i) => {
        const hit = svg("rect", { x: pad.left + band * i, y: pad.top, width: band, height: frame.plotH, class: "admin-svg-hit" });
        hit.setAttribute("aria-label", `${p.long}: ${fmt(p.value, digits)} ${unit}`);
        hoverable(hit, (e) => tipShow(hit, p.long, [{ value: `${fmt(p.value, digits)} ${unit}`, label: p.note || "" }], e), () => {
            cross.setAttribute("x1", px(i));
            cross.setAttribute("x2", px(i));
            dot.setAttribute("cx", px(i));
            dot.setAttribute("cy", y(p.value));
            cross.style.display = dot.style.display = "";
        }, () => { cross.style.display = dot.style.display = "none"; });
        root.append(hit);
    });
    xLabels(frame, points.map((p) => p.label), (i) => pad.left + band * i, band);
    return root;
}

// A small trend line for a tile (no axes), the last point marked.
function sparkline(width, values, height = 36) {
    const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, class: "admin-svg admin-spark", "aria-hidden": "true" });
    const max = Math.max(...values, 1);
    const x = (i) => 4 + (i / Math.max(1, values.length - 1)) * (width - 8);
    const y = (v) => height - 4 - (v / max) * (height - 8);
    const d = values.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join("");
    root.append(
        svg("path", { d: `${d}L${x(values.length - 1)},${height}L${x(0)},${height}Z`, class: "admin-svg-area" }),
        svg("path", { d, class: "admin-svg-line" }),
        svg("circle", { cx: x(values.length - 1), cy: y(values[values.length - 1]), r: 3.5, class: "admin-svg-dot" }),
    );
    return root;
}

// Horizontal bars: [{ label, value, color?, note?, go? }], each bar's length
// out of the largest. Rows with `go` are buttons.
function hbars(box, rows, { total, empty = "Nothing yet.", footnote } = {}) {
    const max = Math.max(...rows.map((r) => r.value), 1);
    const sum = total ?? rows.reduce((a, r) => a + r.value, 0);
    if (!rows.some((r) => r.value)) {
        box.replaceChildren(el("p", "admin-ov-empty", empty));
        return;
    }
    const list = el("ul", "admin-hbar-list");
    for (const row of rows) {
        const li = el("li");
        const line = el(row.go ? "button" : "div", "admin-hbar");
        if (row.go) {
            line.type = "button";
            line.addEventListener("click", row.go);
        }
        const bar = el("span", "admin-hbar-track");
        const fill = el("span", `admin-hbar-fill admin-ov-c${row.color || 1}`);
        fill.style.width = `${(row.value / max) * 100}%`;
        bar.append(fill);
        const label = el("span", "admin-hbar-label", row.label);
        if (row.note) label.append(el("span", "admin-hbar-note", row.note));
        line.append(label, el("span", "admin-hbar-value", fmt(row.value)),
            el("span", "admin-hbar-share", sum ? `${Math.round((row.value / sum) * 100)}%` : ""), bar);
        li.append(line);
        list.append(li);
    }
    box.replaceChildren(list);
    if (footnote) box.append(el("p", "admin-ov-footnote", footnote));
}

// A whole split into parts, with a legend of counts: [{ label, value, cls }].
function segmentBar(parts, { label }) {
    const wrap = el("div", "admin-seg-figure");
    const total = parts.reduce((a, p) => a + p.value, 0);
    const bar = el("div", "admin-segbar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `${label}: ${parts.map((p) => `${p.value} ${p.label.toLowerCase()}`).join(", ")}`);
    for (const p of parts) {
        if (!p.value) continue;
        const seg = el("span", `admin-segbar-part ${p.cls}`);
        seg.style.flexGrow = String(p.value);
        hoverable(seg, (e) => tipShow(seg, p.label, [{ value: fmt(p.value), label: total ? `${Math.round((p.value / total) * 100)}% of ${fmt(total)}` : "" }], e));
        bar.append(seg);
    }
    if (!total) bar.classList.add("admin-segbar-empty");
    const legend = el("div", "admin-seg-legend");
    for (const p of parts) {
        const item = el("span", "admin-legend-item");
        // Status parts show their icon (in the part's colour) instead of a swatch.
        item.append(p.icon
            ? el("span", `material-symbols-rounded admin-legend-icon ${p.cls}`, p.icon)
            : el("span", `admin-legend-swatch ${p.cls}`));
        item.append(el("strong", "", fmt(p.value)), el("span", "", p.label));
        legend.append(item);
    }
    wrap.append(bar, legend);
    return wrap;
}

// ---- headline tiles
function countIn(dates, from, to) {
    return dates.filter((d) => d >= from && d < to).length;
}

// "▲ 20%" / "▼ 3" against the period before, with an icon (never colour alone).
function deltaChip(now, before, { upIsGood = true } = {}) {
    const chip = el("span", "admin-kpi-delta");
    if (!before && !now) {
        chip.textContent = "No change";
        return chip;
    }
    const diff = now - before;
    const text = before ? `${Math.abs(Math.round((diff / before) * 100))}%` : `+${fmt(now)}`;
    const dir = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
    chip.classList.add(`admin-kpi-${dir === "flat" ? "flat" : (dir === "up") === upIsGood ? "good" : "bad"}`);
    chip.append(el("span", "material-symbols-rounded", dir === "up" ? "trending_up" : dir === "down" ? "trending_down" : "trending_flat"), el("span", "", dir === "flat" ? "Same" : text));
    return chip;
}

function kpiTile({ label, value, sub, delta, spark, ring, go, title }) {
    const tile = el("button", "admin-kpi");
    tile.type = "button";
    if (title) tile.title = title;
    tile.addEventListener("click", go);
    const head = el("span", "admin-kpi-label", label);
    const row = el("span", "admin-kpi-row");
    row.append(el("span", "admin-kpi-value", value));
    if (delta) row.append(delta);
    tile.append(head, row, el("span", "admin-kpi-sub", sub));
    if (spark) {
        const box = el("span", "admin-kpi-spark");
        box._draw = () => {
            if (box.clientWidth && box._w !== box.clientWidth) {
                box._w = box.clientWidth;
                box.replaceChildren(sparkline(box.clientWidth, spark));
            }
        };
        chartObserver?.observe(box);
        tile.append(box);
        requestAnimationFrame(box._draw);
    }
    if (ring !== undefined) {
        const r = 22;
        const c = 2 * Math.PI * r;
        const figure = svg("svg", { width: 56, height: 56, viewBox: "0 0 56 56", class: "admin-kpi-ring", "aria-hidden": "true" });
        figure.append(
            svg("circle", { cx: 28, cy: 28, r, class: "admin-ring-track" }),
            svg("circle", { cx: 28, cy: 28, r, class: "admin-ring-fill", "stroke-dasharray": `${c * ring} ${c}`, transform: "rotate(-90 28 28)" }),
        );
        tile.classList.add("admin-kpi-has-ring");
        tile.append(figure);
    }
    return tile;
}

function renderKpis() {
    const box = document.querySelector(".admin-kpis");
    const now = new Date();
    const from30 = new Date(now - 30 * DAY_MS);
    const from60 = new Date(now - 60 * DAY_MS);
    const weeks = periodStarts("week", LEAD_PERIODS, now);
    const perWeek = (dates) => {
        const counts = weeks.map(() => 0);
        for (const d of dates) {
            const i = periodIndex(weeks, d);
            if (i >= 0) counts[i]++;
        }
        return counts;
    };
    const events = leadEvents();
    const visitDates = events.filter((e) => e.source !== "waitlist").map((e) => e.date);
    const waitDates = events.filter((e) => e.source === "waitlist").map((e) => e.date);

    // MX2250s installed this year, against the same part of last year.
    const year = now.getFullYear();
    const months = periodStarts("month", LEAD_PERIODS, now);
    const perMonth = months.map(() => 0);
    let thisYear = 0;
    let lastYear = 0;
    let jobsThisYear = 0;
    const lastYearCut = new Date(year - 1, now.getMonth(), now.getDate(), 23, 59);
    for (const i of data.installs) {
        const d = installDateOf(i);
        if (!d) continue;
        const n = invertersOf(i);
        if (d.getFullYear() === year) {
            thisYear += n;
            jobsThisYear++;
        } else if (d.getFullYear() === year - 1 && d <= lastYearCut) lastYear += n;
        const m = periodIndex(months, d);
        if (m >= 0) perMonth[m] += n;
    }

    const won = TABS.visits.pipeline.won;
    // Every install, like the Pipeline (a client can have more than one).
    const jobs = visitJobs();
    const total = jobs.length;
    const wins = jobs.filter((v) => stageOf("visits", v) === won).length;
    const open = jobs.filter((v) => !isClosed("visits", v)).length;

    const visits30 = countIn(visitDates, from30, now);
    const wait30 = countIn(waitDates, from30, now);
    box.replaceChildren(
        kpiTile({
            label: "New visit requests",
            value: fmt(visits30),
            delta: deltaChip(visits30, countIn(visitDates, from60, from30)),
            sub: `Last 30 days · ${fmt(open)} open now`,
            spark: perWeek(visitDates),
            title: "New ocular visit requests (website, OpenSolar and added by staff) in the last 30 days, against the 30 days before. The line shows the last 12 weeks.",
            go: () => showStage("visits", "open"),
        }),
        kpiTile({
            label: "New waitlist sign-ups",
            value: fmt(wait30),
            delta: deltaChip(wait30, countIn(waitDates, from60, from30)),
            sub: `Last 30 days · ${fmt(data.waitlist.length)} in all`,
            spark: perWeek(waitDates),
            title: "Waitlist sign-ups and Power Pack reservations in the last 30 days, against the 30 days before. The line shows the last 12 weeks.",
            go: () => showStage("waitlist", "all"),
        }),
        kpiTile({
            label: `MX2250s installed in ${year}`,
            value: fmt(thisYear),
            delta: deltaChip(thisYear, lastYear),
            sub: `${plural(jobsThisYear, ["job", "jobs"])} · vs ${fmt(lastYear)} by this date last year`,
            spark: perMonth,
            title: "Micro inverters on installs dated this year (Installs tab), against the same part of last year. The line shows the last 12 months.",
            go: () => selectTab("installs"),
        }),
        kpiTile({
            label: "Visit requests installed",
            value: total ? `${Math.round((wins / total) * 100)}%` : "–",
            sub: `${fmt(wins)} of ${fmt(total)} reached Installed`,
            ring: total ? wins / total : 0,
            title: "Share of all ocular visit requests that reached the Installed stage.",
            go: () => showStage("visits", won),
        }),
    );
}

// ---- Sales
function renderLeadsChart() {
    const box = document.querySelector('[data-chart="leads"]');
    const starts = periodStarts(leadsUnit, LEAD_PERIODS);
    const periods = starts.map((start) => ({
        label: periodLabel(leadsUnit, start),
        long: periodLabel(leadsUnit, start, { long: true }),
        values: LEAD_SERIES.map(() => 0),
    }));
    for (const { date, source } of leadEvents()) {
        const i = periodIndex(starts, date);
        if (i >= 0) periods[i].values[LEAD_SERIES.findIndex((s) => s.key === source)]++;
    }
    // A month label shows the year when it's January or the first one.
    if (leadsUnit === "month") {
        periods.forEach((p, i) => {
            if (i === 0 || starts[i].getMonth() === 0) p.label = starts[i].toLocaleDateString(undefined, { month: "short", year: "2-digit" });
        });
    }
    const sum = periods.reduce((a, p) => a + p.values.reduce((x, y) => x + y, 0), 0);
    document.querySelector(".admin-leads-total").textContent =
        `${fmt(sum)} in the last ${LEAD_PERIODS} ${leadsUnit === "week" ? "weeks" : "months"}`;
    mountChart(box, {
        draw: (width) => columnChart(width, { periods, series: LEAD_SERIES, height: desktop.matches ? 240 : 200, unit: "New leads" }),
        table: () => ({
            head: [leadsUnit === "week" ? "Week of" : "Month", ...LEAD_SERIES.map((s) => s.label), "Total"],
            rows: periods.map((p) => [p.long.replace(/^Week of /, ""), ...p.values.map((v) => fmt(v)), fmt(p.values.reduce((a, b) => a + b, 0))]),
        }),
        legend: LEAD_SERIES.map((s) => ({ label: s.label, color: s.color })),
    });
}

document.querySelectorAll("[data-leads]").forEach((button) => {
    button.addEventListener("click", () => {
        leadsUnit = button.dataset.leads;
        document.querySelectorAll("[data-leads]").forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
        renderLeadsChart();
    });
});

// Lists Ocular Visits from one source.
function showSource(source) {
    sourceFilter.value = source;
    showStage("visits", "all");
}

const INTERESTS = [
    { key: "Micro Inverter", label: "Solar (micro inverter)" },
    { key: "Battery", label: "Battery" },
    { key: "Micro Inverter + Battery", label: "Solar + battery" },
    { key: "Not sure yet", label: "Not sure yet" },
];
// The Schedule a Visit form's bill choices, in order.
const BILL_RANGES = ["Below ₱3,000", "₱3,000 – ₱6,000", "₱6,000 – ₱10,000", "₱10,000 – ₱15,000",
    "₱15,000 – ₱20,000", "₱20,000 – ₱25,000", "₱25,000 – ₱30,000", "Above ₱30,000"];

function renderLeadBreakdowns() {
    const counts = Object.fromEntries(LEAD_SERIES.map((s) => [s.key, 0]));
    for (const { source } of leadEvents()) counts[source]++;
    const past = data.visits.filter((v) => v.source === "install").length;
    hbars(document.querySelector('[data-chart="sources"]'), LEAD_SERIES.map((s) => ({
        label: s.label,
        value: counts[s.key],
        color: s.color,
        go: s.key === "waitlist" ? () => showStage("waitlist", "all") : () => showSource(s.key),
    })), { footnote: past ? `Plus ${plural(past, ["past install", "past installs"])} copied from the Installs tab.` : "" });
    const top = LEAD_SERIES.reduce((a, s) => (counts[s.key] > counts[a.key] ? s : a), LEAD_SERIES[0]);
    setSum("sources", counts[top.key] ? `Mostly ${top.label.toLowerCase()}` : "");

    // Website and staff-added requests carry the form's answers.
    const asked = data.visits.filter((v) => v.source !== "install" && v.source !== "waitlist" && v.source !== "opensolar");
    const interest = INTERESTS.map((i) => ({ ...i, value: 0 }));
    let other = 0;
    for (const v of asked) {
        const hit = interest.find((i) => i.key === v.product);
        if (hit) hit.value++;
        else if (v.product) other++;
    }
    const interestRows = interest.map((i) => ({ label: i.label, value: i.value }));
    if (other) interestRows.push({ label: "Other (older requests)", value: other });
    hbars(document.querySelector('[data-chart="interests"]'), interestRows, { empty: "No requests from the form yet." });
    const topInterest = interestRows.reduce((a, r) => (r.value > a.value ? r : a), interestRows[0]);
    setSum("interests", topInterest.value ? `Mostly ${topInterest.label.toLowerCase()}` : "");

    const bills = BILL_RANGES.map((label) => ({ label, value: asked.filter((v) => v.monthlyBill === label).length }));
    const answered = bills.reduce((a, b) => a + b.value, 0);
    hbars(document.querySelector('[data-chart="bills"]'), bills, { empty: "No bills given yet." });
    const topBill = bills.reduce((a, b) => (b.value > a.value ? b : a), bills[0]);
    setSum("bills", answered ? `Most: ${topBill.label}` : "");
}

// ---- Installations
function renderInstallCharts() {
    const starts = periodStarts("month", LEAD_PERIODS);
    const label = (start, i) => (i === 0 || start.getMonth() === 0
        ? start.toLocaleDateString(undefined, { month: "short", year: "2-digit" })
        : periodLabel("month", start));
    const perMonth = starts.map((start, i) => ({ label: label(start, i), long: periodLabel("month", start, { long: true }), values: [0], jobs: 0, kwp: 0 }));
    let before = 0;
    for (const i of data.installs) {
        const d = installDateOf(i);
        if (!d) continue;
        const m = periodIndex(starts, d);
        if (m >= 0) {
            perMonth[m].values[0] += invertersOf(i);
            perMonth[m].jobs++;
            perMonth[m].kwp += kwpOf(i);
        } else if (d < starts[0]) before += kwpOf(i);
    }
    mountChart(document.querySelector('[data-chart="installs"]'), {
        draw: (width) => columnChart(width, { periods: perMonth, series: [{ label: "MX2250s", color: 1 }], height: 190, unit: "MX2250s installed" }),
        table: () => ({ head: ["Month", "MX2250s", "Jobs", "kWp"], rows: perMonth.map((p) => [p.long, fmt(p.values[0]), fmt(p.jobs), fmt(p.kwp, 2)]) }),
    });
    let running = before;
    const points = perMonth.map((p) => {
        running += p.kwp;
        return { label: p.label, long: p.long, value: running, note: p.kwp ? `+${fmt(p.kwp, 2)} kWp that month` : "Nothing added that month" };
    });
    mountChart(document.querySelector('[data-chart="capacity"]'), {
        draw: (width) => lineChart(width, { points, height: 190, unit: "kWp", digits: 1 }),
        table: () => ({ head: ["Month", "Added (kWp)", "Running total (kWp)"], rows: points.map((p, i) => [p.long, fmt(perMonth[i].kwp, 2), fmt(p.value, 2)]) }),
    });
}

// ---- Wishlist and Feedback boxes
function renderWishOverview() {
    const box = document.querySelector(".admin-wish-box");
    box.hidden = role !== "admin";
    if (box.hidden) return;
    const open = data.wishlist.filter((w) => wishStatus(w) === "open").sort((a, b) => wishTotal(b) - wishTotal(a));
    const done = data.wishlist.length - open.length;
    const total = open.reduce((sum, w) => sum + wishTotal(w), 0);
    const body = el("div", "admin-wish-ov");
    const figure = el("div", "admin-ov-figure");
    figure.append(el("span", "admin-ov-figure-value", peso(total)), el("span", "admin-ov-figure-label",
        `${plural(open.length, ["open item", "open items"])} to buy${done ? ` · ${done} bought` : ""}`));
    body.append(figure);
    if (open.length) {
        const list = el("ul", "admin-ov-rows");
        list.append(...open.slice(0, 4).map((w) => {
            const li = el("li");
            const row = el("button", "admin-ov-row");
            row.type = "button";
            row.addEventListener("click", () => {
                selectTab("wishlist");
                showEntry("wishlist", w.id);
            });
            const name = el("span", "admin-ov-row-name", w.name || "(no name)");
            if (wishQty(w) > 1) name.append(el("span", "admin-ov-row-note", ` × ${wishQty(w)}`));
            row.append(name, el("span", "admin-ov-row-value", peso(wishTotal(w))), el("span", "material-symbols-rounded", "chevron_right"));
            li.append(row);
            return li;
        }));
        body.append(list);
        if (open.length > 4) body.append(moreLink(`See all ${open.length}`, () => showStage("wishlist", "open")));
    } else {
        body.append(el("p", "admin-ov-empty", "Nothing on the wishlist."));
    }
    box.querySelector(".admin-wish-box-body").replaceChildren(body);
    setSum("wishlist", open.length ? peso(total) : "Nothing open");
}

function moreLink(text, go) {
    const link = el("button", "admin-ov-more", text);
    link.type = "button";
    link.addEventListener("click", go);
    return link;
}

function renderRatingOverview() {
    const box = document.querySelector(".admin-rating-box");
    box.hidden = role !== "admin";
    if (box.hidden) return;
    const ratings = data.feedback.map((f) => f.rating).filter((r) => typeof r === "number");
    const body = box.querySelector(".admin-rating-body");
    if (!ratings.length) {
        body.replaceChildren(el("p", "admin-ov-empty", "No feedback yet."));
        setSum("feedback", "");
        return;
    }
    const average = ratings.reduce((a, b) => a + b, 0) / ratings.length;
    const head = el("div", "admin-rating-head");
    const value = el("span", "admin-ov-figure-value", average.toFixed(1));
    const stars = el("span", "admin-rating-stars");
    stars.setAttribute("aria-label", `${average.toFixed(1)} out of 5`);
    for (let s = 1; s <= 5; s++) {
        const star = el("span", "admin-rating-star", "★");
        // Partly filled star for the fraction.
        star.style.setProperty("--fill", `${Math.max(0, Math.min(1, average - s + 1)) * 100}%`);
        stars.append(star);
    }
    const figure = el("div", "admin-ov-figure");
    figure.append(value, stars, el("span", "admin-ov-figure-label", `Average of ${plural(ratings.length, ["rating", "ratings"])}`));
    head.append(figure);
    const bars = el("div", "admin-hbars");
    hbars(bars, [5, 4, 3, 2, 1].map((n) => ({ label: `${n} ★`, value: ratings.filter((r) => Math.round(r) === n).length, color: "star" })), { total: ratings.length });
    const open = moreLink("Read the feedback", () => selectTab("feedback"));
    body.replaceChildren(head, bars, open);
    setSum("feedback", `${average.toFixed(1)} ★ · ${ratings.length}`);
}

function renderDashboard() {
    if (role !== "admin") return;
    renderBrief();
    document.querySelector(".admin-ov-date").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    renderKpis();
    renderLeadsChart();
    renderLeadBreakdowns();
    renderInstallCharts();
    renderWishOverview();
    renderRatingOverview();
}

// ---- Tandem's summary (Overview) ----
// Asks the Tandem function for its read of the whole admin page ("brief" action,
// kept there for 3 hours per person) once per sign-in; the card's refresh button
// asks for a new one. The text has client names in it, so it's drawn with
// textContent only (a line of text, then "- " bullets with **bold** words).
const briefCard = document.querySelector(".admin-brief");
let brief = null;          // { text, at } for this sign-in
let briefLoading = null;   // the request in flight

function renderBrief(refresh = false) {
    if (!briefCard) return;
    const cfg = window.TANGEE_CONFIG;
    if (role === "admin" && briefPref === null) loadBriefPref();
    if (role !== "admin" || attentionClosed || !briefOn() || !cfg || !cfg.endpoint) {
        briefCard.hidden = true;
        return;
    }
    briefCard.hidden = false;
    briefFace();
    if (brief && !refresh) return drawBrief();
    if (briefLoading) return;
    const body = briefCard.querySelector(".admin-brief-body");
    const when = briefCard.querySelector(".admin-brief-when");
    const button = briefCard.querySelector(".admin-brief-refresh");
    if (!brief) body.replaceChildren(el("p", "admin-ov-empty admin-brief-wait", "Tandem is reading the admin page…"));
    when.textContent = refresh ? "Writing a new summary…" : "";
    button.disabled = true;
    briefCard.classList.add("admin-brief-busy");
    const signedIn = currentEmail;
    briefLoading = (async () => {
        try {
            const token = await window.tangeeIdToken();
            if (!token) throw new Error("Signed out");
            const res = await fetch(cfg.endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                body: JSON.stringify({ action: "brief", refresh }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok || !out.text) throw new Error(out.error || `HTTP ${res.status}`);
            if (currentEmail !== signedIn) return;   // signed out meanwhile
            brief = { text: out.text, at: out.at };
            drawBrief();
        } catch (e) {
            console.error("Tandem's summary", e);
            if (currentEmail !== signedIn) return;
            if (brief) drawBrief();
            else body.replaceChildren(el("p", "admin-ov-empty", "Tandem couldn't write a summary just now. Try the refresh button."));
            when.textContent = brief ? "Couldn't refresh. Showing the last summary." : "";
        } finally {
            briefLoading = null;
            button.disabled = false;
            briefCard.classList.remove("admin-brief-busy");
        }
    })();
}

// The live Tandem beside the summary, once tangee.js has loaded.
function briefFace() {
    const spot = briefCard.querySelector(".admin-brief-face");
    if (spot.firstChild || !window.Tandem || !window.Tandem.mascot) return;
    spot.append(window.Tandem.mascot());
}
document.addEventListener("tangee:ready", () => { if (briefCard && !briefCard.hidden) briefFace(); });

function drawBrief() {
    const body = briefCard.querySelector(".admin-brief-body");
    // "**bold**" inside a line, as text nodes and <strong>s.
    const words = (line) => {
        const out = [];
        line.split(/(\*\*[^*]+\*\*)/).forEach((part) => {
            if (!part) return;
            out.push(/^\*\*[^*]+\*\*$/.test(part) ? el("strong", "", part.slice(2, -2)) : document.createTextNode(part.replace(/\*\*/g, "")));
        });
        return out;
    };
    const parts = [];
    let list = null;
    for (const raw of brief.text.split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        const bullet = line.match(/^[-*•]\s+(.*)$/);
        if (bullet) {
            if (!list) parts.push(list = el("ul", "admin-brief-list"));
            const item = el("li");
            item.append(...words(bullet[1]));
            list.append(item);
        } else {
            list = null;
            const p = el("p", "admin-brief-lead");
            p.append(...words(line.replace(/^#+\s*/, "")));
            parts.push(p);
        }
    }
    body.replaceChildren(...parts);
    const at = new Date(brief.at);
    const sameDay = at.toDateString() === new Date().toDateString();
    briefCard.querySelector(".admin-brief-when").textContent = "Written " + (sameDay
        ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
        : formatDate(at));
}

if (briefCard) {
    briefCard.querySelector(".admin-brief-refresh").addEventListener("click", () => renderBrief(true));
    briefCard.querySelector(".admin-brief-ask").addEventListener("click", () => showTangee());
}

// Every string in an entry, including those inside lists and maps (both
// keys and values), e.g. the product names in a waitlist sign-up.
function searchableText(value) {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(searchableText);
    if (value && typeof value === "object" && typeof value.toDate !== "function") {
        return Object.entries(value).flatMap(([key, v]) => [key, ...searchableText(v)]);
    }
    return [];
}

function matches(entry, term) {
    if (!term) return true;
    // A referred visit is also found by its salesperson's name.
    const referrer = entry.referralCode ? findReferrer(entry.referralCode) : null;
    return [...Object.values(entry).flatMap(searchableText), ...(referrer ? [referrer.name] : [])]
        .some((text) => text.toLowerCase().includes(term));
}

// The active tab's entries that match the search, stage filter and (waitlist)
// product chip: what the list shows, and what Export CSV downloads.
// Where a visit request came from. Entries linked to an OpenSolar project count
// as OpenSolar, and also as Website when they began as a website request.
function fromOpenSolar(entry) {
    return entry.source === "opensolar" || serialList(entry.openSolarIds).length > 0;
}

function fromWebsite(entry) {
    return entry.source !== "opensolar" && entry.source !== "install" && entry.source !== "admin" && entry.source !== "waitlist";
}

function filteredEntries() {
    const term = search.value.trim().toLowerCase();
    const wanted = TABS[activeTab].pipeline || activeTab === "wishlist" ? statusFilter.value : "all";
    const product = activeTab === "waitlist" ? activeProduct : "all";
    const source = activeTab === "visits" ? sourceFilter.value : "all";
    const entries = data[activeTab].filter((entry) => (matches(entry, term)
            || (activeTab === "visits" && furtherInstalls(entry.id).some((i) => matches(i, term))))
        && (wanted === "all"
            || (activeTab === "wishlist" ? wishStatus(entry) === wanted
                : jobsIn(activeTab, entry).some((job) => atStage(activeTab, job, wanted))))
        && (product === "all" || waitlistProducts(entry).includes(product))
        && (source === "all" || (source === "opensolar" ? fromOpenSolar(entry)
            : source === "admin" || source === "waitlist" ? entry.source === source : fromWebsite(entry)))
        && (activeTab !== "inventory" || !lowOnly || needsRestock(entry))
        && (activeTab !== "inventory" || activeCategory === "all" || (entry.category || "") === activeCategory));
    const inventoryFilter = activeTab === "inventory" && (lowOnly || activeCategory !== "all");
    return { entries, filtered: Boolean(term) || wanted !== "all" || product !== "all" || source !== "all" || inventoryFilter };
}

function renderList() {
    const list = document.querySelector(`[data-list="${activeTab}"]`);
    const { entries, filtered } = filteredEntries();
    const total = data[activeTab].length;
    listCount.textContent = filtered ? `${entries.length} of ${total} shown` : plural(total, ["entry", "entries"]);
    exportButton.disabled = !entries.length;
    if (!entries.length) {
        const none = activeTab === "installs" ? "No installations yet."
            : activeTab === "inventory" ? "No items yet. Add the first one with “Add item”."
            : activeTab === "wishlist" ? "Nothing on the wishlist yet. Add the first one with “Add to wishlist”."
            : activeTab === "checklists" ? "No checklists yet. Start one with “Start a checklist”."
            : activeTab === "accounts" ? "No accounts."
            : "Nothing submitted yet.";
        list.replaceChildren(el("p", "admin-empty", filtered ? "No matches." : none));
        return;
    }
    list.replaceChildren(...(activeTab === "inventory" && activeCategory === "all"
        ? groupedInventory(entries)
        : entries.map((entry) => renderEntry(activeTab, entry))));
    if (activeTab === "accounts" && accountsUnavailable) {
        list.prepend(el("p", "admin-error", "Couldn't load the saved accounts, so only the owners and built-in accounts are listed. Publish the latest /firestore.rules in the Firebase console, then refresh."));
    }
    markSelected();
}

// An entry's <details>, tagged with its id so the sidebar can find it.
function renderEntry(tab, entry) {
    const details = TABS[tab].render(entry);
    details.dataset.id = entry.id;
    return details;
}

// A project's page in OpenSolar's app (the person must be signed in there).
function openSolarProjectUrl(id) {
    return `https://app.opensolar.com/#/projects/${encodeURIComponent(id)}`;
}

function detailRow(label, value, { href, wide, newTab } = {}) {
    const empty = value === "" || value === undefined || value === null;
    // Blank details are left out of view (hidden by CSS), so only what the
    // client gave shows.
    const row = el("div", `admin-detail${wide ? " admin-detail-wide" : ""}${empty ? " admin-detail-empty" : ""}`);
    row.append(el("dt", "", label));
    const dd = el("dd");
    if (href && value) {
        const link = el("a", "", value);
        link.href = href;
        if (newTab) {
            link.target = "_blank";
            link.rel = "noopener";
        }
        dd.append(link);
    } else {
        dd.textContent = value === "" || value === undefined || value === null ? "—" : value;
    }
    row.append(dd);
    if (value !== "" && value !== undefined && value !== null) makeCopyable(row, label, String(value));
    return row;
}

// A titled group of detail rows ("Contact", "Home & energy"…). A group with
// nothing filled in is hidden by CSS.
function detailGroup(title, ...rows) {
    const group = el("div", "admin-detail-group");
    group.append(el("div", "admin-detail-group-title", title), ...rows);
    return group;
}

// Click a detail (or its copy icon) to copy its value. Clicking a phone/email
// link still calls/emails; the icon copies it. A drag-selection is left alone
// so part of a value can still be copied by hand.
function makeCopyable(row, label, text) {
    row.classList.add("admin-detail-copy");
    const button = el("button", "admin-copy");
    button.type = "button";
    button.title = `Copy ${label.toLowerCase()}`;
    button.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
    const icon = el("span", "material-symbols-rounded", "content_copy");
    button.append(icon, el("span", "admin-copy-done", "Copied"));
    row.querySelector("dd").append(button);

    let timer;
    row.addEventListener("click", async (e) => {
        if (e.target.closest("a")) return;
        if (!button.contains(e.target) && String(window.getSelection())) return;
        try {
            await copyText(text);
        } catch (err) {
            console.error("Admin: copy failed", err);
            return;
        }
        row.classList.add("copied");
        icon.textContent = "check";
        clearTimeout(timer);
        timer = setTimeout(() => {
            row.classList.remove("copied");
            icon.textContent = "content_copy";
        }, 1400);
    });
}

// Click an entry's name to copy it: in the open entry's pinned header
// (desktop) and in an entry opened in place (phones), where the name sits in
// a <summary> that would otherwise close it. It tints blue for a moment once
// copied. One listener, so the header's cloned name works too. A closed
// entry's name still opens it.
document.addEventListener("click", async (e) => {
    const name = e.target.closest(".admin-entry-title[data-copy]");
    if (!name) return;
    const inHeader = name.closest(".admin-detail-title");
    const openOnPhone = !desktop.matches && name.closest(".admin-entry[open] > summary");
    if (!inHeader && !openOnPhone) return;
    // A drag-selection is left alone so part of the name can be copied.
    if (String(window.getSelection())) return;
    // Don't toggle the <summary> or open the entry.
    e.preventDefault();
    e.stopPropagation();
    try {
        await copyText(name.dataset.copy);
    } catch (err) {
        console.error("Admin: copy failed", err);
        return;
    }
    name.classList.add("copied");
    clearTimeout(name.copyTimer);
    name.copyTimer = setTimeout(() => name.classList.remove("copied"), 1400);
}, true);

async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return;
    }
    // Fallback for plain-http pages, where the Clipboard API isn't available.
    const area = el("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("execCommand copy failed");
}

// `meta` is text or a node (e.g. the feedback stars). `badge` is the stage
// tag from stageBadge(); `stale` the amber/red no-contact tag from
// staleBadge(), if any. `dim` (closed entries) fades the row in the list.
// `dateText` replaces the formatted `date` (installs show their install date).
function entryShell(title, meta, date, { dim, badge, stale, dateText } = {}) {
    const details = el("details", dim ? "admin-entry admin-entry-done" : "admin-entry");
    const summary = el("summary");
    const main = el("div", "admin-entry-main");
    const heading = el("span", "admin-entry-heading");
    const titleEl = el("span", "admin-entry-title", title || "(no name)");
    if (title) {
        titleEl.dataset.copy = title;
        titleEl.title = "Click to copy";
    }
    heading.append(titleEl);
    if (badge) heading.append(badge);
    if (stale) heading.append(stale);
    main.append(heading);
    const metaLine = el("span", "admin-entry-meta");
    metaLine.append(meta);
    main.append(metaLine);
    summary.append(main);
    summary.append(el("span", "admin-entry-date", dateText || formatDate(date)));
    summary.append(el("span", "material-symbols-rounded admin-chevron", "expand_more"));
    details.append(summary);
    return details;
}

function renderVisit(v) {
    const referral = (v.referralCode || "").trim();
    const referrer = referral ? findReferrer(referral) : null;
    const meta = [v.product, v.propertyType, v.phone, referral && `Referred by ${referrer ? referrer.name : `${referral} (Unknown code)`}`].filter(Boolean).join(" · ");
    // `j`: the install shown (the ticket itself, unless there are more).
    const jobs = jobsOf(v);
    const j = shownJob(v, jobs);
    const paths = serialList(j.attachments);
    const roofPaths = serialList(j.roofPhotos);
    const waiting = jobs.filter((job) => isStale("visits", job))
        .sort((a, b) => hoursWaiting("visits", b) - hoursWaiting("visits", a))[0];
    const details = entryShell(v.name, meta, toDate(v.createdAt), {
        dim: jobs.every((job) => isClosed("visits", job)),
        badge: jobs.length > 1 ? jobBadges(jobs) : stageBadge("visits", v),
        stale: waiting ? staleBadge("visits", waiting) : null,
    });
    addFileClip(details, jobs.flatMap((job) => [...serialList(job.attachments), ...serialList(job.roofPhotos)]));
    const tabs = installTabs(v, jobs, j);
    if (tabs) details.append(tabs);

    const list = el("dl", "admin-details");
    list.append(
        detailGroup("Contact",
            detailRow("Phone", v.phone, { href: v.phone ? `tel:${v.phone.replace(/[^\d+]/g, "")}` : "" }),
            detailRow("Email", v.email, { href: v.email ? `mailto:${v.email}` : "" }),
            detailRow("Address", j.address, { href: directionsUrl(j), newTab: true }),
        ),
        detailGroup("Home & Energy",
            detailRow("Property type", v.propertyType),
            detailRow("Interested in", v.product),
            detailRow("Monthly bill", v.monthlyBill),
            detailRow("Usage pattern", v.usagePattern),
            detailRow("Aircons", airconSummary(v)),
        ),
        detailGroup("Visit",
            detailRow("Preferred date", v.preferredDate),
            detailRow("Preferred time", v.preferredTime),
            detailRow("Referred by", referral ? referrerLabel(referral) : ""),
            detailRow("Message", v.message, { wide: true }),
        ),
        // Rows outside a group go into "Record" (entryDetails()).
        detailRow("Submitted", formatDate(toDate(v.createdAt))),
        detailRow("Request ID", v.id),
    );
    if (v.source === "install") list.append(detailRow("Source", "Added automatically from the Installs tab", { wide: true }));
    if (v.source === "waitlist") list.append(detailRow("Source", "Added automatically from the Waitlist tab", { wide: true }));
    if (v.source === "opensolar") list.append(detailRow("Source", "Imported from OpenSolar", { wide: true }));
    if (v.source === "admin") list.append(detailRow("Source", `Added on the admin page${v.createdBy ? ` by ${v.createdBy}` : ""}`, { wide: true }));
    if (j.ticketId) list.append(detailRow(`${installLabel(j)} added`, `${formatDate(toDate(j.createdAt))}${j.createdBy ? ` by ${j.createdBy}` : ""}`, { wide: true }));
    const openSolarIds = serialList(j.openSolarIds);
    if (openSolarIds.length) {
        list.append(
            // Each project links straight to it in OpenSolar (new tab).
            ...openSolarIds.map((id, i) =>
                detailRow(openSolarIds.length === 1 ? "OpenSolar project" : `OpenSolar project ${i + 1}`, `#${id}`, {
                    href: openSolarProjectUrl(id),
                    newTab: true,
                }),
            ),
            detailRow("OpenSolar stage", `${j.openSolarStage || "—"} · updated ${formatDate(toDate(j.openSolarSyncedAt))}`),
        );
    }
    if (j.editedAt) list.append(editedRow(j));
    appendStage("visits", j, list, details);
    addAttachments(details, paths);
    addQuotes(details, j, jobs);
    addAttachments(details, roofPaths, "Roof location");
    addRoofMap(details, j.roofPin, j.ticketId ? "team" : "client");
    return details;
}

// "1 Installed" "2 New": a stage tag per install, for a client with several.
function jobBadges(jobs) {
    const tags = document.createDocumentFragment();
    jobs.forEach((job, n) => {
        const badge = stageBadge("visits", job);
        badge.title = `Install ${n + 1}: ${badge.textContent}`;
        badge.prepend(el("span", "admin-badge-no", String(n + 1)));
        tags.append(badge);
    });
    return tags;
}

// Above the stages: a tab per install (only once there's more than one) and
// "Add install" for anyone who can edit. Each tab switches the stages,
// quotations, address, roof map and files below.
function installTabs(v, jobs, shown) {
    const editable = can("visits", "edit");
    if (jobs.length < 2 && !editable) return null;
    const bar = el("div", "admin-jobs");
    if (jobs.length > 1) {
        const tabs = el("div", "admin-job-tabs");
        tabs.setAttribute("role", "group");
        tabs.setAttribute("aria-label", "Installs");
        jobs.forEach((job, n) => {
            const button = el("button", "admin-job-tab", `Install ${n + 1}`);
            button.type = "button";
            button.title = stageInfo("visits", stageOf("visits", job)).label;
            button.setAttribute("aria-pressed", String(job.id === shown.id));
            button.addEventListener("click", () => {
                openJob = { visitId: v.id, id: job.id };
                showEntry("visits", v.id);
                const now = detailPane.querySelectorAll(".admin-job-tab")[n];
                if (now) now.focus({ preventScroll: true });
            });
            tabs.append(button);
        });
        bar.append(tabs);
    }
    if (editable) {
        const add = el("button", "admin-job-add");
        add.type = "button";
        add.append(el("span", "material-symbols-rounded", "add"), "Add install");
        add.addEventListener("click", () => showInstallTicketForm(v));
        bar.append(add);
    }
    return bar;
}

// The roof pinned on the Schedule a Visit page's satellite map (`roofPin`;
// adjusted: false means the visitor left the pin where the map opened, on
// their address): a small satellite map with the pin in its middle, loaded when the entry is
// opened, and a link to Google Maps. Older requests have roof screenshots
// (roofPhotos) instead, shown with the attachments.
let mapsPromise = null;

function loadMaps() {
    if (!mapsPromise) {
        mapsPromise = new Promise((resolve, reject) => {
            const callback = `hphAdminMapsReady${Date.now()}`;
            window[callback] = () => {
                delete window[callback];
                resolve(window.google.maps);
            };
            const script = document.createElement("script");
            script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}&v=weekly&loading=async&callback=${callback}`;
            script.async = true;
            script.onerror = () => reject(new Error("Google Maps didn't load"));
            document.head.append(script);
        }).catch((err) => {
            mapsPromise = null;
            throw err;
        });
    }
    return mapsPromise.then((maps) => maps.importLibrary("maps"));
}

function roofPinUrl(pin) {
    const url = new URL("https://www.google.com/maps/search/");
    url.searchParams.set("api", "1");
    url.searchParams.set("query", `${pin.lat},${pin.lng}`);
    return url.toString();
}

function hasRoofPin(v) {
    const pin = v.roofPin;
    return Boolean(pin && Number.isFinite(pin.lat) && Number.isFinite(pin.lng));
}

function addRoofMap(details, pin, by = "client") {
    if (!hasRoofPin({ roofPin: pin })) return;
    const box = el("div", "admin-attachments admin-roof");
    const link = el("a", "admin-roof-link", "Open in Google Maps");
    link.href = roofPinUrl(pin);
    link.target = "_blank";
    link.rel = "noopener";
    const label = el("span", "admin-attachments-label", `Roof location (${pin.adjusted === false ? "address, not adjusted by the client" : `pinned by the ${by}`}) · `);
    label.append(link);
    const wrap = el("div", "admin-roof-map-wrap");
    const map = el("div", "admin-roof-map");
    wrap.append(map, el("span", "material-symbols-rounded admin-roof-pin", "location_on"));
    box.append(label, wrap);
    details.append(box);
    let loaded = false;
    details.addEventListener("toggle", async () => {
        if (!details.open || loaded) return;
        loaded = true;
        if (!GOOGLE_MAPS_API_KEY || GOOGLE_MAPS_API_KEY.startsWith("YOUR_")) return wrap.remove();
        try {
            const { Map } = await loadMaps();
            // The pin is drawn in the middle, so the map can't be dragged off
            // it; the zoom buttons zoom around the middle.
            new Map(map, {
                center: { lat: pin.lat, lng: pin.lng },
                zoom: 19,
                mapTypeId: "satellite",
                tilt: 0,
                disableDefaultUI: true,
                zoomControl: true,
                clickableIcons: false,
                gestureHandling: "none",
            });
        } catch (err) {
            console.warn("Admin: the roof map couldn't load", err);
            wrap.remove();
        }
    });
}

// Google Maps directions to a visit request's address: to the pinned roof
// (roofPin) when there is one, else the exact place picked from the address
// suggestions (addressPlace), else the typed address. On a phone it opens the
// Google Maps app.
function directionsUrl(v) {
    const place = v.addressPlace;
    const url = new URL("https://www.google.com/maps/dir/");
    url.searchParams.set("api", "1");
    if (hasRoofPin(v)) {
        url.searchParams.set("destination", `${v.roofPin.lat},${v.roofPin.lng}`);
    } else if (place && Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
        url.searchParams.set("destination", `${place.lat},${place.lng}`);
        if (place.id) url.searchParams.set("destination_place_id", place.id);
    } else if ((v.address || "").trim()) {
        url.searchParams.set("destination", v.address.trim());
    } else {
        return "";
    }
    return url.toString();
}

// "3 aircons: 2 × 1 HP, 1 × 1.5 HP" from a visit request's `aircons` (one
// capacity per aircon; see AIRCON_SIZES in schedule-a-visit/visit-form.js).
function airconSummary(v) {
    const sizes = serialList(v.aircons);
    if (!sizes.length) return "";
    const counts = new Map();
    for (const size of sizes) counts.set(size, (counts.get(size) || 0) + 1);
    return `${plural(sizes.length, ["aircon", "aircons"])}: ${[...counts].map(([size, n]) => `${n} × ${size}`).join(", ")}`;
}

// Paperclip + count on the collapsed entry, so bills are easy to spot.
function addFileClip(details, paths) {
    if (!paths.length) return;
    const clip = el("span", "admin-entry-files");
    clip.title = `${paths.length} attachment${paths.length === 1 ? "" : "s"}`;
    clip.append(el("span", "material-symbols-rounded", "attach_file"), String(paths.length));
    details.querySelector(".admin-entry-heading").append(clip);
}

// The entry's files (visit requests; waitlist sign-ups' electricity bills),
// fetched the first time the entry is opened.
function addAttachments(details, paths, label = "Attachments") {
    if (!paths.length) return;
    const files = el("div", "admin-attachments");
    files.append(el("span", "admin-attachments-label", `${label} (${paths.length})`));
    const fileList = el("ul", "admin-attachment-grid");
    files.append(fileList);
    details.append(files);
    details.addEventListener("toggle", () => {
        if (details.open && !fileList.childElementCount) loadAttachments(paths, fileList);
    });
}

// ------------------------------------------------------------ quotations

// An Ocular Visits entry's quotation PDFs (`quotes`: [{ path, name, addedAt,
// addedBy, viaTangee?, approved?, approvedAt?, approvedBy? }]), in their own
// section under the attachments. Edit on Ocular Visits adds them (button or
// drag and drop), removes them, and marks one as the approved quotation (at
// most one per entry; the others are options). The approved one is listed
// first, with an "Approved" tag. Files go
// to visitRequests/<id>/quote-<time>-<n>-<name>.pdf. Only `quotes`,
// `quotesUpdatedAt` and `quotesUpdatedBy` change (isValidQuoteChange() in
// /firestore.rules). Tandem files them too, after asking (functions/quotes.js),
// and nothing else. Keep MAX_QUOTES in step with the rule and quotes.js.
const MAX_QUOTES = 20;
const MAX_QUOTE_BYTES = 10 * 1024 * 1024;
const quoteList = (v) => (Array.isArray(v && v.quotes) ? v.quotes.filter((q) => q && typeof q.path === "string") : []);
const approvedQuote = (v) => quoteList(v).find((q) => q.approved === true) || null;
// The approved quotation first, the rest in the order they were added.
const sortedQuotes = (v) => {
    const quotes = quoteList(v);
    return [...quotes.filter((q) => q.approved === true), ...quotes.filter((q) => q.approved !== true)];
};
const isPdf = (file) => fileType(file) === "application/pdf" || /\.pdf$/i.test(file.name);

// `card`: Tandem's record card, which only lists them (no adding or removing).
function quotesSection(v, details, { card = false } = {}) {
    const quotes = sortedQuotes(v);
    const editable = !card && can("visits", "edit");
    if (!quotes.length && !editable) return null;
    const box = el("div", "admin-attachments admin-quotes");
    box.append(el("span", "admin-attachments-label", quotes.length ? `Quotations (${quotes.length})` : "Quotations"));
    const list = el("ul", "admin-quote-list");
    const status = el("p", "admin-quote-status");
    status.setAttribute("role", "status");
    const links = new Map();
    for (const q of quotes) {
        const item = el("li", q.approved === true ? "admin-quote admin-quote-approved" : "admin-quote");
        const link = el("a", "admin-file-card admin-quote-card");
        link.target = "_blank";
        link.rel = "noopener";
        link.title = `Open ${q.name || "quotation"}`;
        const when = toDate(q.addedAt);
        const by = [q.addedBy && `by ${q.addedBy}`, q.viaTangee && "via Tandem"].filter(Boolean).join(" ");
        const approvedWhen = toDate(q.approvedAt);
        const approvedNote = q.approved === true
            ? `Approved${approvedWhen ? ` ${formatDate(approvedWhen)}` : ""}${q.approvedBy ? ` by ${q.approvedBy}` : ""}`
            : "";
        link.append(
            el("span", "material-symbols-rounded", "picture_as_pdf"),
            el("span", "admin-file-name", q.name || "Quotation.pdf"),
            el("span", "admin-file-type", [`PDF${when ? ` · added ${formatDate(when)}` : ""}`, by, approvedNote && `· ${approvedNote}`].filter(Boolean).join(" ")),
        );
        links.set(q.path, link);
        item.append(link);
        // View-only and Tandem's card: just the tag.
        if (q.approved === true && !editable) item.append(el("span", "admin-quote-tag", "Approved"));
        if (editable) {
            const approve = el("button", "admin-quote-approve");
            approve.type = "button";
            const on = q.approved === true;
            approve.setAttribute("aria-pressed", String(on));
            approve.title = on ? "This is the approved quotation. Click to unmark it." : "Mark this as the approved quotation";
            approve.append(el("span", "material-symbols-rounded", on ? "check_circle" : "radio_button_unchecked"), on ? "Approved" : "Approve");
            approve.addEventListener("click", () => approveQuote(v, q, !on, details, status, approve));
            item.append(approve);

            const remove = el("button", "admin-quote-remove");
            remove.type = "button";
            remove.title = `Remove ${q.name || "this quotation"}`;
            remove.setAttribute("aria-label", remove.title);
            remove.append(el("span", "material-symbols-rounded", "close"));
            remove.addEventListener("click", () => removeQuote(v, q, details, status, remove));
            item.append(remove);
        }
        list.append(item);
    }
    if (quotes.length) box.append(list);

    if (editable) {
        const input = el("input");
        input.type = "file";
        input.accept = "application/pdf,.pdf";
        input.multiple = true;
        input.hidden = true;
        const drop = el("button", "admin-quote-drop");
        drop.type = "button";
        drop.append(
            el("span", "material-symbols-rounded", "upload_file"),
            el("span", "admin-quote-drop-text", quotes.length >= MAX_QUOTES ? `${MAX_QUOTES} quotations is the most per entry` : "Add quotation PDFs, or drop them here"),
        );
        drop.disabled = quotes.length >= MAX_QUOTES;
        drop.addEventListener("click", () => input.click());
        input.addEventListener("change", () => {
            const files = [...input.files];
            input.value = "";
            addQuoteFiles(v, files, details, status, drop);
        });
        // Dropped files (the page ignores drops anywhere else).
        drop.addEventListener("dragover", (e) => {
            if (drop.disabled) return;
            e.preventDefault();
            drop.classList.add("admin-quote-drop-over");
        });
        drop.addEventListener("dragleave", () => drop.classList.remove("admin-quote-drop-over"));
        drop.addEventListener("drop", (e) => {
            e.preventDefault();
            drop.classList.remove("admin-quote-drop-over");
            if (!drop.disabled) addQuoteFiles(v, [...e.dataTransfer.files], details, status, drop);
        });
        box.append(drop, input);
    }
    box.append(status);

    // Links are fetched the first time it's shown.
    let loaded = false;
    const load = async () => {
        if (loaded || !links.size) return;
        loaded = true;
        try {
            const { storageSdk, storage } = await loadStorage();
            await Promise.all([...links].map(async ([path, link]) => {
                try {
                    link.href = await storageSdk.getDownloadURL(storageSdk.ref(storage, path));
                } catch (err) {
                    console.error("Admin: quotation link failed", path, err);
                    link.classList.add("admin-quote-missing");
                    link.querySelector(".admin-file-type").textContent = "Couldn't open this file";
                }
            }));
        } catch (err) {
            loaded = false;
            storagePromise = null;
            status.textContent = "Couldn't load the quotations. Check your connection.";
        }
    };
    if (card) load();
    else details.addEventListener("toggle", () => { if (details.open) load(); });
    return box;
}

// `jobs`: all the client's installs, for the count on the closed entry.
function addQuotes(details, v, jobs = [v]) {
    const quotes = jobs.flatMap(quoteList);
    const approved = jobs.filter(approvedQuote).length;
    if (quotes.length) {
        const tag = el("span", "admin-entry-files admin-entry-quotes");
        tag.title = plural(quotes.length, ["quotation", "quotations"]) + (approved ? `, ${approved} approved` : "");
        if (approved) tag.classList.add("admin-entry-quotes-approved");
        tag.append(el("span", "material-symbols-rounded", "request_quote"), String(quotes.length));
        details.querySelector(".admin-entry-heading").append(tag);
    }
    const box = quotesSection(v, details);
    if (box) details.append(box);
}

// Saves the new list in a transaction, so quotations added meanwhile (by
// someone else, or Tandem) aren't lost.
async function saveQuotes(entry, change) {
    const ref = entryRef("visits", entry);
    const email = auth.currentUser.email;
    let quotes = [];
    await firestore.runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) throw userError("This entry was deleted. Refresh the page.");
        quotes = change(quoteList(snap.data()));
        if (quotes.length > MAX_QUOTES) throw userError(`An entry can have up to ${MAX_QUOTES} quotations. Remove some first.`);
        tx.update(ref, { quotes, quotesUpdatedAt: firestore.serverTimestamp(), quotesUpdatedBy: email });
    });
    return quotes;
}

async function addQuoteFiles(v, files, details, status, drop) {
    if (!files.length) return;
    const pdfs = files.filter(isPdf);
    const tooBig = pdfs.filter((f) => f.size > MAX_QUOTE_BYTES);
    const ok = pdfs.filter((f) => f.size <= MAX_QUOTE_BYTES);
    const skipped = [
        files.length > pdfs.length && `${plural(files.length - pdfs.length, ["file isn't a PDF", "files aren't PDFs"])}`,
        tooBig.length && `${plural(tooBig.length, ["file is", "files are"])} over 10 MB`,
    ].filter(Boolean).join(", ");
    if (!ok.length) {
        status.textContent = `Nothing added: ${skipped}.`;
        return;
    }
    if (quoteList(v).length + ok.length > MAX_QUOTES) {
        status.textContent = `An entry can have up to ${MAX_QUOTES} quotations. Remove some first.`;
        return;
    }
    drop.disabled = true;
    status.textContent = `Uploading ${plural(ok.length, ["quotation", "quotations"])}…`;
    const email = auth.currentUser.email;
    const uploaded = [];
    try {
        const { storageSdk, storage } = await loadStorage();
        const stamp = Date.now();
        for (const [i, file] of ok.entries()) {
            const name = file.name.replace(/\.pdf$/i, "").trim().slice(0, 80) + ".pdf";
            const path = `visitRequests/${ticketIdOf(v)}/quote-${stamp}-${i + 1}-${safeFileName(name)}`;
            await storageSdk.uploadBytes(storageSdk.ref(storage, path), file, { contentType: "application/pdf" });
            uploaded.push({ path, name, addedAt: firestore.Timestamp.now(), addedBy: email });
        }
        const quotes = await saveQuotes(v, (list) => [...list, ...uploaded]);
        keepFields(v, { quotes, quotesUpdatedAt: firestore.Timestamp.now(), quotesUpdatedBy: email });
        redrawVisit(v, details, `Added ${plural(uploaded.length, ["quotation", "quotations"])}.${skipped ? ` Skipped: ${skipped}.` : ""}`);
    } catch (err) {
        console.error("Admin: adding a quotation failed", err);
        // Files uploaded before the failure aren't left behind.
        if (uploaded.length) {
            const { storageSdk, storage } = await loadStorage();
            await Promise.all(uploaded.map((q) => storageSdk.deleteObject(storageSdk.ref(storage, q.path)).catch(() => {})));
        }
        status.textContent = err.userMessage || (err.code === "permission-denied"
            ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
            : "Couldn't add the quotation. Check your connection and try again.");
        drop.disabled = false;
    }
}

async function removeQuote(v, q, details, status, button) {
    if (!confirm(`Remove “${q.name || "this quotation"}” from ${v.name || "this client"}'s quotations? The PDF is deleted for good.`)) return;
    button.disabled = true;
    status.textContent = "";
    try {
        keepFields(v, { quotes: await saveQuotes(v, (quotes) => quotes.filter((x) => x.path !== q.path)) });
        // The file goes too, unless it belongs to another entry.
        if (!linkedFile("visits", v, q.path)) {
            const { storageSdk, storage } = await loadStorage();
            await storageSdk.deleteObject(storageSdk.ref(storage, q.path)).catch((err) => {
                if (err.code !== "storage/object-not-found") console.warn("Admin: couldn't delete a removed quotation", q.path, err);
            });
        }
        redrawVisit(v, details, "Quotation removed.");
    } catch (err) {
        console.error("Admin: removing a quotation failed", err);
        status.textContent = err.userMessage || (err.code === "permission-denied"
            ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
            : "Couldn't remove it. Check your connection and try again.");
        button.disabled = false;
    }
}

// Marks one quotation as the approved one (and every other as an option), or
// unmarks it. Saved in the same transaction as adding and removing, by path,
// so quotations added meanwhile keep their place.
async function approveQuote(v, q, on, details, status, button) {
    if (!on && !confirm(`Unmark “${q.name || "this quotation"}” as the approved quotation? It stays in the list as an option.`)) return;
    const current = approvedQuote(v);
    if (on && current && current.path !== q.path
        && !confirm(`“${current.name || "Another quotation"}” is marked as approved. Approve “${q.name || "this quotation"}” instead?`)) return;
    button.disabled = true;
    status.textContent = "";
    const email = auth.currentUser.email;
    try {
        const saved = await saveQuotes(v, (quotes) => {
            if (on && !quotes.some((x) => x.path === q.path)) throw userError("That quotation was removed. Refresh the page.");
            return quotes.map((x) => {
                const { approved, approvedAt, approvedBy, ...rest } = x;
                if (on && x.path === q.path) return { ...rest, approved: true, approvedAt: firestore.Timestamp.now(), approvedBy: email };
                return rest;
            });
        });
        keepFields(v, { quotes: saved, quotesUpdatedAt: firestore.Timestamp.now(), quotesUpdatedBy: email });
        redrawVisit(v, details, on ? `“${q.name || "Quotation"}” is now the approved quotation.` : "Unmarked. No quotation is approved.");
    } catch (err) {
        console.error("Admin: approving a quotation failed", err);
        status.textContent = err.userMessage || (err.code === "permission-denied"
            ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
            : "Couldn't save it. Check your connection and try again.");
        button.disabled = false;
    }
}

// Redraws the entry where it's shown (the desktop pane, or in place in the
// phone list), kept open, with a note under its quotations.
function redrawVisit(v, details, note) {
    let updated;
    if (detailPane.contains(details)) {
        renderList();
        showEntry("visits", ticketIdOf(v));
        updated = detailPane.querySelector("details.admin-entry");
    } else {
        updated = renderEntry("visits", data.visits.find((one) => one.id === ticketIdOf(v)) || v);
        updated.open = true;
        details.replaceWith(updated);
    }
    const status = updated && updated.querySelector(".admin-quote-status");
    if (status) status.textContent = note;
}

// Tandem filed quotations or changed stock: the lists reload.
document.addEventListener("tangee:changed", (e) => {
    if (Array.isArray(e.detail) && (e.detail.includes("visits") || e.detail.includes("inventory")) && auth.currentUser) loadSubmissions({ quiet: true });
});

function renderFeedback(f) {
    const rating = typeof f.rating === "number" ? f.rating : 0;
    const stars = el("span", "admin-stars");
    stars.setAttribute("aria-label", `${rating} out of 5 stars`);
    stars.append(
        el("span", "admin-star-filled", "★".repeat(rating)),
        el("span", "admin-star-empty", "★".repeat(Math.max(0, 5 - rating))),
    );
    const details = entryShell(f.name || "Anonymous", stars, toDate(f.createdAt));

    const list = el("dl", "admin-details");
    const contact = f.contact || "";
    list.append(
        detailRow("Rating", rating ? `${rating} / 5` : ""),
        detailRow("Feedback", f.message, { wide: true }),
        detailRow("Contact", contact, { href: contact.includes("@") ? `mailto:${contact}` : "" }),
        detailRow("OK to publish", f.allowPublish ? "Yes" : "No"),
        detailRow("Submitted", formatDate(toDate(f.createdAt))),
    );
    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error, ...entryTools("feedback", f, error));
    details.append(actions, entryDetails(f, list));
    return details;
}

// An NDA response: who, whether they agreed (green Agreed / red Declined tag),
// and the quotation it's for.
function renderNda(n) {
    const agreed = n.response === "agree";
    const badge = el("span", `admin-badge ${agreed ? "admin-badge-active" : "admin-badge-stale"}`, agreed ? "Agreed" : "Declined");
    const meta = [n.email, n.company, n.reference].filter(Boolean).join(" · ");
    const details = entryShell(n.fullName, meta, toDate(n.createdAt), { badge, dim: !agreed });

    const list = el("dl", "admin-details");
    list.append(
        detailRow("Response", agreed ? "I Agree" : "I Do Not Agree"),
        detailRow("Email", n.email, { href: n.email ? `mailto:${n.email}` : "" }),
        detailRow("Mobile", n.phone, { href: n.phone ? `tel:${n.phone.replace(/[^\d+]/g, "")}` : "" }),
        detailRow("Quotation reference", n.reference),
        detailRow("Agreement date", n.agreementDate),
        detailRow("Wording version", n.statementVersion === NDA_IMPORT_VERSION ? "Google Form (earlier wording)" : n.statementVersion),
        detailRow("Submitted", formatDate(toDate(n.createdAt))),
    );
    // Responses imported from the old Google Form: their company, and when.
    if (n.company) list.insertBefore(detailRow("Company / organization", n.company), list.children[3]);
    if (n.source === "google-form") {
        list.append(detailRow("Source", `Imported from Google Form${n.importedBy ? ` by ${n.importedBy}` : ""} · ${formatDate(toDate(n.importedAt))}`, { wide: true }));
    }
    list.append(detailRow("Response ID", n.id));
    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error, ...entryTools("nda", n, error));
    details.append(actions, entryDetails(n, list));
    return details;
}

// A contact collected at a convention (event-signup/): who, how to reach them
// and which event.
function renderEventContact(c) {
    const meta = [c.event, c.phone, c.email].filter(Boolean).join(" · ");
    const details = entryShell(c.name, meta, toDate(c.createdAt));

    const list = el("dl", "admin-details");
    list.append(
        detailRow("Mobile", c.phone, { href: c.phone ? `tel:${c.phone.replace(/[^\d+]/g, "")}` : "" }),
        detailRow("Email", c.email, { href: c.email ? `mailto:${c.email}` : "" }),
        detailRow("Event", c.event || "Not named (no ?event= in the link)"),
        detailRow("Consent", c.consent ? "Agreed to be contacted" : "—"),
        detailRow("Submitted", formatDate(toDate(c.createdAt))),
        detailRow("Contact ID", c.id),
    );
    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error, ...entryTools("events", c, error));
    details.append(actions, entryDetails(c, list));
    return details;
}

// "1 × MAU5000 Elite", "2 × B5000 Elite": units (MSU/MAU) before batteries.
// Sign-ups store `quantities`; early test ones had a `products` list or a
// single `product`, shown without counts.
function waitlistItems(w) {
    if (w.quantities && typeof w.quantities === "object") {
        return Object.entries(w.quantities)
            .sort(([a], [b]) => a.startsWith("B") - b.startsWith("B") || a.localeCompare(b))
            .map(([name, count]) => `${count} × ${name}`);
    }
    return Array.isArray(w.products) ? w.products : [w.product].filter(Boolean);
}

function renderWaitlist(w) {
    const products = waitlistItems(w).join(", ");
    // Sign-ups store a full `address`; early test ones had `location` (city).
    const address = w.address || w.location || "";
    // A 0 estimate means no price yet (the SigenStor Neo, coming soon).
    const estimate = Number.isFinite(w.estimatedTotal) && w.estimatedTotal > 0 ? `₱${w.estimatedTotal.toLocaleString("en-PH")}` : "";
    const referral = (w.referralCode || "").trim();
    const referrer = referral ? findReferrer(referral) : null;
    const referredBy = referral ? `${referrer ? referrer.name : "Unknown code"} (${referrer ? referrer.code : referral})` : "";
    const meta = [products, estimate, w.phone, referral && `Referred by ${referrer ? referrer.name : `${referral} (Unknown code)`}`].filter(Boolean).join(" · ");
    const details = entryShell(w.name, meta, toDate(w.createdAt), {
        dim: isClosed("waitlist", w), badge: stageBadge("waitlist", w), stale: staleBadge("waitlist", w),
    });
    const paths = serialList(w.attachments);
    addFileClip(details, paths);

    const list = el("dl", "admin-details");
    list.append(
        detailGroup("Contact",
            detailRow("Phone", w.phone, { href: w.phone ? `tel:${w.phone.replace(/[^\d+]/g, "")}` : "" }),
            detailRow("Email", w.email, { href: w.email ? `mailto:${w.email}` : "" }),
            detailRow("Address", address),
        ),
        detailGroup("Order",
            // Power Pack reservations (reserve-power-pack/) aren't a system.
            detailRow("System", w.system ? (w.system === "Power Pack" ? "Power Pack reservation" : `${w.system} system`) : ""),
            // Set when Edit details moved the sign-up to another system.
            detailRow("Moved from", w.previousSystem ? `${w.previousSystem} system` : ""),
            // One product per line (the summary line above keeps them comma-separated).
            detailRow("Products", waitlistItems(w).join("\n")),
            detailRow("Estimated total", estimate ? `${estimate}\nFrom starting prices; not a quotation` : ""),
            detailRow("Referred by", referredBy),
            detailRow("Note", w.message, { wide: true }),
        ),
        // Rows outside a group go into "Record" (entryDetails()).
        detailRow("Submitted", formatDate(toDate(w.createdAt))),
    );
    if (w.source === "admin") list.append(detailRow("Source", `Added on the admin page${w.createdBy ? ` by ${w.createdBy}` : ""}`, { wide: true }));
    if (w.editedAt) list.append(editedRow(w));
    appendStage("waitlist", w, list, details);
    addAttachments(details, paths);
    return details;
}

// An entry's details, with its ticket number (the first 6 characters of the
// Firestore id, as in the new-request email and the Claude connector). When
// the details are grouped, the rows outside a group (ticket number, dates,
// source, edits) go into a last "Record" group; otherwise the ticket number
// leads the list.
function entryDetails(entry, list) {
    const ticketRow = entry.id ? detailRow("Ticket no.", `#${ticketIdOf(entry).slice(0, 6).toUpperCase()}`) : null;
    if (list.querySelector(":scope > .admin-detail-group")) {
        const loose = [...list.children].filter((child) => child.classList.contains("admin-detail"));
        list.append(detailGroup("Record", ...(ticketRow ? [ticketRow] : []), ...loose));
    } else if (ticketRow) {
        list.prepend(ticketRow);
    }
    return list;
}

// Adds the stage stepper (click any stage to set it), a blue "Move to <next
// stage>" button and, for pipelines with an off-path stage (waitlist:
// Cancelled), a button to set or undo it; then the details, with their "Stage
// updated" row.
function appendStage(tab, entry, list, details) {
    const pipeline = TABS[tab].pipeline;
    const current = stageOf(tab, entry);
    if (entry.stageUpdatedAt) {
        const by = entry.stageUpdatedBy ? ` by ${entry.stageUpdatedBy}` : "";
        list.append(detailRow("Stage updated", `${formatDate(toDate(entry.stageUpdatedAt))}${by}`, { wide: true }));
    } else if (entry.status === "done") {
        // Marked done/contacted before stages existed.
        const by = entry.completedBy ? ` by ${entry.completedBy}` : "";
        list.append(detailRow(pipeline.legacyMarked, `${formatDate(toDate(entry.completedAt))}${by}`, { wide: true }));
    }
    // View only: no stepper or buttons (the stage tag shows where it is).
    if (!can(tab, "edit")) {
        details.append(entryDetails(entry, list));
        return;
    }
    const actions = el("div", "admin-actions admin-stage-actions");
    const error = el("span", "admin-action-error");
    const save = (key) => setStage(tab, entry, key, details, actions, error);

    const path = stagePath(tab, entry);
    const at = path.findIndex((s) => s.key === current); // -1 when off the path (Cancelled)
    const stepper = el("ol", at === -1 ? "admin-stages admin-stages-off" : "admin-stages");
    stepper.setAttribute("aria-label", "Stage");
    path.forEach((stage, i) => {
        const item = el("li", i <= at ? "reached" : "");
        const button = el("button", "admin-stage");
        button.type = "button";
        button.append(el("span", "admin-stage-bar"), el("span", "admin-stage-label", stage.label));
        if (stage.key === current) {
            button.setAttribute("aria-current", "step");
            button.title = `Current stage: ${stage.label}`;
        } else {
            button.title = `Set stage to ${stage.label}`;
            button.addEventListener("click", () => save(stage.key));
        }
        item.append(button);
        stepper.append(item);
    });

    const buttons = el("div", "admin-stage-buttons");
    const next = at === -1 ? null : path[at + 1];
    if (next) {
        const move = el("button", "admin-action admin-action-primary");
        move.type = "button";
        move.append(el("span", "material-symbols-rounded", "arrow_forward"), `Move to ${next.label}`);
        move.addEventListener("click", () => save(next.key));
        buttons.append(move);
    }
    for (const stage of pipeline.stages.filter((s) => s.offPath)) {
        const on = current === stage.key;
        const button = el("button", "admin-action admin-stage-off-btn");
        button.type = "button";
        button.append(
            el("span", "material-symbols-rounded", on ? "undo" : "block"),
            on ? "Reopen as New" : `Mark as ${stage.label.toLowerCase()}`,
        );
        button.addEventListener("click", () => save(on ? "new" : stage.key));
        buttons.append(button);
    }
    buttons.prepend(error);
    // Edit details / Delete, between the error text and the stage buttons.
    error.after(...entryTools(tab, entry, error));
    actions.append(stepper, buttons);
    details.append(actions, entryDetails(entry, list));
}

// Only stage, stageUpdatedAt and stageUpdatedBy may change — see
// isValidStageChange() in /firestore.rules.
async function setStage(tab, entry, stage, details, actions, errorText) {
    const buttons = actions.querySelectorAll("button");
    buttons.forEach((b) => { b.disabled = true; });
    errorText.textContent = "";
    const email = auth.currentUser ? auth.currentUser.email : null;
    try {
        await firestore.updateDoc(entryRef(tab, entry), {
            stage,
            stageUpdatedAt: firestore.serverTimestamp(),
            stageUpdatedBy: email,
        });
        keepFields(entry, { stage, stageUpdatedAt: firestore.Timestamp.now(), stageUpdatedBy: email });

        renderStats();
        if (detailPane.contains(details)) {
            // Desktop: refresh the sidebar row's tags and the open entry.
            renderList();
            showEntry(tab, ticketIdOf(entry));
        } else if (statusFilter.value === "all") {
            const updated = renderEntry(tab, entry);
            updated.open = true;
            details.replaceWith(updated);
        } else {
            renderList();
        }
    } catch (err) {
        console.error("Admin: stage update failed", err);
        errorText.textContent = err.code === "permission-denied"
            ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
            : "Couldn't save. Check your connection and try again.";
        buttons.forEach((b) => { b.disabled = false; });
    }
}


// ------------------------------------------------------------------ export

// Export CSV: what the list shows (active tab, search, stage filter, product
// chip), for Excel or Google Sheets. Starts with a byte-order mark so Excel
// reads ₱ and ñ correctly.
const CSV_COLUMNS = {
    accounts: [
        ["Email", (a) => a.email],
        ["Name", (a) => a.name],
        ["Account", (a) => accountRoleLabel(a)],
        ...ACCESS_PAGES.map(([key, label]) => [label, (a) => (a.source === "owner" ? "Everything" : LEVEL_LABELS[a.access[key]] || "Off")]),
        ["Added", (a) => csvDate(toDate(a.createdAt))],
        ["Added by", (a) => a.createdBy],
        ["Last changed", (a) => csvDate(toDate(a.updatedAt))],
        ["Changed by", (a) => a.updatedBy],
    ],
    wishlist: [
        ["Added", (w) => csvDate(toDate(w.createdAt))],
        ["Item", (w) => w.name],
        ["Price (PHP)", (w) => wishPrice(w)],
        ["Quantity", (w) => wishQty(w)],
        ["Total (PHP)", (w) => wishTotal(w)],
        ["Link", (w) => w.link],
        ["Note", (w) => w.note],
        ["Status", (w) => (wishStatus(w) === "completed" ? "Completed" : "Open")],
        ["Added by", (w) => w.createdBy],
        ["Completed", (w) => csvDate(toDate(w.completedAt))],
        ["Completed by", (w) => w.completedBy],
        ["Item ID", (w) => w.id],
    ],
    checklists: checklistCsvColumns(),
    inventory: [
        ["Item", (i) => i.name],
        ["Category", (i) => i.category],
        ["Count", (i) => qtyOf(i)],
        ["Unit", (i) => unitOf(i)],
        ["Supplier", (i) => supplierLabel(i)],
        ["Restock at or below", (i) => (i.lowAt > 0 ? i.lowAt : "")],
        ["Status", (i) => ({ out: "Out of stock", low: "Restock needed", ok: "In stock" })[stockState(i)]],
        ["Note", (i) => i.note],
        ["Photos", (i) => serialList(i.photos).length],
        ["Last updated", (i) => csvDate(toDate(i.updatedAt))],
        ["Updated by", (i) => i.updatedBy],
        ["Item ID", (i) => i.id],
    ],
    visits: [
        // A row per install; a further install's date is when it was added.
        ["Submitted", (v) => csvDate(toDate(v.createdAt))],
        ["Name", (v) => v.name],
        ["Install", (v) => v.installNo || 1],
        ["Phone", (v) => v.phone],
        ["Email", (v) => v.email],
        ["Address", (v) => v.address],
        ["Property type", (v) => v.propertyType],
        ["Interested in", (v) => v.product],
        ["Monthly bill", (v) => v.monthlyBill],
        ["Usage pattern", (v) => v.usagePattern || ""],
        ["Aircons", (v) => airconSummary(v)],
        ["Preferred date", (v) => v.preferredDate],
        ["Preferred time", (v) => v.preferredTime],
        ["Referral code", (v) => (v.referralCode || "").trim().toUpperCase()],
        ["Referred by", (v) => { const p = findReferrer(v.referralCode); return p ? p.name : (v.referralCode || "").trim() ? "Unknown code" : ""; }],
        ["Message", (v) => v.message],
        ["Stage", (v) => stageInfo("visits", stageOf("visits", v)).label],
        ["Stage updated", (v) => csvDate(toDate(v.stageUpdatedAt || v.completedAt))],
        ["Updated by", (v) => v.stageUpdatedBy || v.completedBy],
        ["Attachments", (v) => (Array.isArray(v.attachments) ? v.attachments.length : 0)],
        ["Roof screenshots", (v) => serialList(v.roofPhotos).length],
        ["Quotations", (v) => sortedQuotes(v).map((q) => (q.approved === true ? `${q.name} (approved)` : q.name)).join("; ")],
        ["Roof pin", (v) => (hasRoofPin(v) ? `${v.roofPin.lat}, ${v.roofPin.lng}${v.roofPin.adjusted === false ? " (address, not adjusted)" : ""}` : "")],
        ["Request ID", (v) => ticketIdOf(v)],
    ],
    waitlist: [
        ["Submitted", (w) => csvDate(toDate(w.createdAt))],
        ["Name", (w) => w.name],
        ["Phone", (w) => w.phone],
        ["Email", (w) => w.email],
        ["Home / delivery address", (w) => w.address || w.location],
        ["System", (w) => w.system],
        ["Order", (w) => waitlistItems(w).join("; ")],
        ["Estimated total (PHP)", (w) => (Number.isFinite(w.estimatedTotal) ? w.estimatedTotal : "")],
        ["Referral code", (w) => (w.referralCode || "").trim().toUpperCase()],
        ["Referred by", (w) => { const p = findReferrer(w.referralCode); return p ? p.name : (w.referralCode || "").trim() ? "Unknown code" : ""; }],
        ["Note", (w) => w.message],
        ["Attachments", (w) => serialList(w.attachments).length],
        ["Stage", (w) => stageInfo("waitlist", stageOf("waitlist", w)).label],
        ["Stage updated", (w) => csvDate(toDate(w.stageUpdatedAt || w.completedAt))],
        ["Updated by", (w) => w.stageUpdatedBy || w.completedBy],
        ["Sign-up ID", (w) => w.id],
    ],
    installs: [
        ["Installation date", (i) => i.installDate],
        ["Client name", (i) => i.clientName],
        ["Email", (i) => i.email],
        ["Contact number", (i) => i.contact],
        ["Address", (i) => i.address],
        ["MX2250 count", (i) => serialList(i.inverterSerials).length],
        ["MX2250 serials", (i) => serialList(i.inverterSerials).join("; ")],
        ["Panel count", (i) => panelCountOf(i)],
        ["Panel serials", (i) => serialList(i.panelSerials).join("; ")],
        ["Batteries", (i) => batterySummary(i)],
        ["Battery serials", (i) => batteryGroups(i).map((g) => `${g.name}: ${g.serials.join(", ")}`).join("; ")],
        ["Capacity (kWp)", (i) => (Number.isFinite(i.capacityKwp) ? i.capacityKwp : "")],
        ["Added", (i) => csvDate(toDate(i.createdAt))],
        ["Added by", (i) => i.createdBy],
        ["Source", (i) => (i.source === "sheet" ? "Google Sheet import" : "Admin page")],
        ["Install ID", (i) => i.id],
    ],
    feedback: [
        ["Submitted", (f) => csvDate(toDate(f.createdAt))],
        ["Name", (f) => f.name],
        ["Rating", (f) => f.rating],
        ["Feedback", (f) => f.message],
        ["Contact", (f) => f.contact],
        ["OK to publish", (f) => (f.allowPublish ? "Yes" : "No")],
        ["Feedback ID", (f) => f.id],
    ],
    events: [
        ["Submitted", (c) => csvDate(toDate(c.createdAt))],
        ["Name", (c) => c.name],
        ["Mobile", (c) => c.phone],
        ["Email", (c) => c.email],
        ["Event", (c) => c.event],
        ["Consent", (c) => (c.consent ? "Yes" : "No")],
        ["Contact ID", (c) => c.id],
    ],
    nda: [
        ["Submitted", (n) => csvDate(toDate(n.createdAt))],
        ["Full name", (n) => n.fullName],
        ["Email", (n) => n.email],
        ["Mobile", (n) => n.phone],
        ["Quotation reference", (n) => n.reference],
        ["Company / organization", (n) => n.company],
        ["Response", (n) => (n.response === "agree" ? "I Agree" : "I Do Not Agree")],
        ["Agreement date", (n) => n.agreementDate],
        ["Wording version", (n) => n.statementVersion],
        ["Source", (n) => (n.source === "google-form" ? "Google Form import" : "Website")],
        ["Response ID", (n) => n.id],
    ],
};

// "2026-10-02 14:05": sorts correctly and spreadsheets read it as a date.
function csvDate(date) {
    if (!date) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Quotes a value if needed. Text from the public forms that starts with
// = + - @ gets a leading ' so a spreadsheet shows it instead of running it
// as a formula.
function csvCell(value) {
    let text = value === undefined || value === null ? "" : String(value);
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

exportButton.addEventListener("click", () => {
    const { entries } = filteredEntries();
    const columns = CSV_COLUMNS[activeTab];
    const rows = [
        columns.map(([heading]) => csvCell(heading)),
        // Ocular Visits: a row per install, only those at the filtered stage.
        ...entries.flatMap((entry) => (activeTab === "visits"
            ? jobsOf(entry).filter((job) => atStage("visits", job, statusFilter.value)) : [entry]))
            .map((entry) => columns.map(([, get]) => csvCell(get(entry)))),
    ];
    const csv = "﻿" + rows.map((row) => row.join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = el("a");
    link.href = url;
    link.download = `hph-${activeTab}-${csvDate(new Date()).slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});

let storagePromise = null;

// Cloud Storage, loaded the first time it's needed (attachments).
function loadStorage() {
    if (!storagePromise) {
        storagePromise = import(`${base}/firebase-storage.js`).then((storageSdk) => ({
            storageSdk, storage: storageSdk.getStorage(app),
        }));
        storagePromise.catch(() => { storagePromise = null; });
    }
    return storagePromise;
}

// Browsers can't show HEIC/HEIF photos (iPhone default), so those open as files.
function attachmentKind(contentType, name) {
    if (/^image\/(heic|heif)/i.test(contentType) || /\.(heic|heif)$/i.test(name)) return "file";
    if (/^image\//i.test(contentType) || /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(name)) return "image";
    if (contentType === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
    return "file";
}

// Images become thumbnails that open in the viewer; PDFs and other files
// become cards that open in a new tab.
async function loadAttachments(paths, fileList) {
    fileList.replaceChildren(el("li", "admin-empty", "Loading…"));
    try {
        const { storageSdk, storage } = await loadStorage();
        const files = await Promise.all(paths.map(async (path) => {
            const name = path.split("/").pop();
            const fileRef = storageSdk.ref(storage, path);
            try {
                const [url, metadata] = await Promise.all([
                    storageSdk.getDownloadURL(fileRef),
                    storageSdk.getMetadata(fileRef).catch(() => null),
                ]);
                return { name, url, kind: attachmentKind(metadata ? metadata.contentType || "" : "", name) };
            } catch (err) {
                console.error("Admin: attachment link failed", path, err);
                return { name, error: true };
            }
        }));

        const images = files.filter((f) => f.kind === "image");
        fileList.replaceChildren(...files.map((file) => {
            const item = el("li");
            if (file.error) {
                item.append(el("span", "admin-muted", `${file.name} (couldn't open — check /storage.rules)`));
            } else if (file.kind === "image") {
                const thumb = el("button", "admin-thumb");
                thumb.type = "button";
                thumb.title = `View ${file.name}`;
                const img = el("img");
                img.src = file.url;
                img.alt = file.name;
                img.loading = "lazy";
                thumb.append(img);
                thumb.addEventListener("click", () => openViewer(images, images.indexOf(file)));
                item.append(thumb);
            } else {
                const card = el("a", "admin-file-card");
                card.href = file.url;
                card.target = "_blank";
                card.rel = "noopener";
                card.title = `Open ${file.name}`;
                card.append(
                    el("span", "material-symbols-rounded", file.kind === "pdf" ? "picture_as_pdf" : "draft"),
                    el("span", "admin-file-name", file.name),
                    el("span", "admin-file-type", file.kind === "pdf" ? "PDF · opens in a new tab" : "File · opens in a new tab"),
                );
                item.append(card);
            }
            return item;
        }));
    } catch (err) {
        console.error("Admin: loading attachments failed", err);
        storagePromise = null;
        fileList.replaceChildren(el("li", "admin-muted", "Couldn't load attachments."));
    }
}


// ------------------------------------------------------------ image viewer

let viewer = null;

// One shared full-size viewer (<dialog>): previous/next between a request's
// images (also ← / →), Esc or a click outside the image to close.
function getViewer() {
    if (viewer) return viewer;
    const dialog = el("dialog", "admin-viewer");
    dialog.setAttribute("aria-label", "Attachment viewer");

    const bar = el("div", "admin-viewer-bar");
    const caption = el("span", "admin-viewer-caption");
    const original = el("a", "admin-viewer-original");
    original.target = "_blank";
    original.rel = "noopener";
    original.append(el("span", "material-symbols-rounded", "open_in_new"), "Open original");
    const close = el("button", "admin-viewer-close");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.append(el("span", "material-symbols-rounded", "close"));
    bar.append(caption, original, close);

    const stage = el("div", "admin-viewer-stage");
    const img = el("img", "admin-viewer-img");
    const prev = el("button", "admin-viewer-nav admin-viewer-prev");
    prev.type = "button";
    prev.setAttribute("aria-label", "Previous image");
    prev.append(el("span", "material-symbols-rounded", "chevron_left"));
    const next = el("button", "admin-viewer-nav admin-viewer-next");
    next.type = "button";
    next.setAttribute("aria-label", "Next image");
    next.append(el("span", "material-symbols-rounded", "chevron_right"));
    stage.append(prev, img, next);

    dialog.append(bar, stage);
    document.body.append(dialog);

    viewer = { dialog, caption, original, img, prev, next, images: [], index: 0 };
    const step = (delta) => showImage(viewer.index + delta);
    prev.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    close.addEventListener("click", () => dialog.close());
    // Clicks on the dark area around the image close the viewer.
    dialog.addEventListener("click", (e) => {
        if (e.target === dialog || e.target === stage) dialog.close();
    });
    dialog.addEventListener("keydown", (e) => {
        if (e.key === "ArrowLeft") step(-1);
        if (e.key === "ArrowRight") step(1);
    });
    dialog.addEventListener("close", () => { img.removeAttribute("src"); });
    return viewer;
}

function showImage(index) {
    const { images } = viewer;
    viewer.index = (index + images.length) % images.length;
    const file = images[viewer.index];
    viewer.img.src = file.url;
    viewer.img.alt = file.name;
    viewer.original.href = file.url;
    viewer.caption.textContent = images.length > 1 ? `${file.name} · ${viewer.index + 1} of ${images.length}` : file.name;
    viewer.prev.hidden = viewer.next.hidden = images.length < 2;
}

function openViewer(images, index) {
    getViewer();
    viewer.images = images;
    showImage(index);
    if (!viewer.dialog.open) viewer.dialog.showModal();
}


// --------------------------------------------------------------- installs

// Installations (Firestore `installs`), which replaced the installation
// Google Sheet. Each holds the client's details, the serial numbers
// installed, and `panelCount`: how many panels were installed, including any
// whose serial wasn't recorded (the sheet used all-zero placeholders such as
// Z000000000000000000 for those; they're never stored as serials). In the
// same batch as the install:
//   - `serials/<SN>` ({ type, installId }) for every recorded MX2250 / panel
//     serial, so a serial can't be on two installs (staff-only);
//   - `installCounts/<installId>` ({ inverters, panels }), public, which the
//     portfolio counters (../portfolio-counters.js) add up, so visitors'
//     browsers never see client details.
// Admins can add, edit and delete any install; the encoder account only the
// ones it added (see /firestore.rules).

// A stored list of serials (always an array of strings).
function serialList(value) {
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
}

// Newest installation date first, then newest added.
function byInstallDate(a, b) {
    return (b.installDate || "").localeCompare(a.installDate || "")
        || (toDate(b.createdAt) || 0) - (toDate(a.createdAt) || 0);
}

// "2025-08-28" -> "Aug 28, 2025".
function formatInstallDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
    if (!m) return value || "";
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
        .toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// All-zero stand-ins for a serial that wasn't recorded.
const PLACEHOLDER_SN = /^[A-Z]0+$/;

// Serial numbers typed or pasted in any layout (one per line, commas,
// spaces): upper-cased tokens, split into ones matching `pattern` (all of
// them when there's no pattern), ones that don't, repeats, and all-zero
// placeholders (counted in `placeholders`, never stored).
function parseSerials(text, pattern) {
    const valid = [];
    const invalid = [];
    const dupes = [];
    let placeholders = 0;
    for (const token of (text || "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)) {
        if (pattern && !pattern.test(token)) invalid.push(token);
        else if (pattern && PLACEHOLDER_SN.test(token)) placeholders++;
        else if (valid.includes(token)) dupes.push(token);
        else valid.push(token);
    }
    return { valid, invalid, dupes, placeholders };
}

// Solar panel rating (650 W), the same as portfolio-counters.js: an install's
// capacity is its panel count × this.
const PANEL_KWP = 0.65;

// null with no panels, so an install isn't shown as "0 kWp".
function capacityFor(panelCount) {
    return panelCount > 0 ? Math.round(panelCount * PANEL_KWP * 100) / 100 : null;
}

// Panels installed: panelCount, or the recorded serials for older data.
function panelCountOf(install) {
    return Number.isInteger(install.panelCount) ? install.panelCount : serialList(install.panelSerials).length;
}

// Admins and the encoder can edit any install; admins can delete any, the
// encoder only the ones it added (see /firestore.rules).
function canEditInstall() {
    return can("installs", "edit");
}

function canDeleteInstall(install) {
    return can("installs", "delete")
        || (can("installs", "edit") && (install.createdBy || "").toLowerCase() === currentEmail);
}

function renderInstall(i) {
    const inverters = serialList(i.inverterSerials);
    const panels = serialList(i.panelSerials);
    const batteries = serialList(i.batterySerials);
    const capacity = Number.isFinite(i.capacityKwp) ? `${i.capacityKwp} kWp` : "";
    const panelCount = panelCountOf(i);
    const meta = [
        plural(inverters.length, ["MX2250", "MX2250s"]),
        plural(panelCount, ["panel", "panels"]),
        capacity,
        batteryGroups(i).map((g) => `${g.serials.length} ${g.name}`).join(" + "),
        i.address,
    ].filter(Boolean).join(" · ");
    const details = entryShell(i.clientName, meta, null, {
        dateText: formatInstallDate(i.installDate) || "No install date",
    });

    const added = `${formatDate(toDate(i.createdAt))}${i.createdBy ? ` by ${i.createdBy}` : ""}`
        + (i.source === "sheet" ? " (imported from the Google Sheet)" : "");
    const list = el("dl", "admin-details");
    list.append(
        detailRow("Installation date", formatInstallDate(i.installDate)),
        detailRow("Capacity", capacity),
        detailRow("Address", i.address, { wide: true }),
        detailRow("Contact number", i.contact, { href: i.contact ? `tel:${i.contact.replace(/[^\d+]/g, "")}` : "" }),
        detailRow("Email", i.email, { href: i.email ? `mailto:${i.email}` : "" }),
        detailRow(`MX2250 serials (${inverters.length})`, inverters.join("\n")),
        detailRow(`Solar panels (${panelCount})`, panels.length
            ? `${panels.join("\n")}${panels.length < panelCount ? `\n+ ${panelCount - panels.length} without a recorded serial` : ""}`
            : `${panelCount} ${panelCount === 1 ? "panel" : "panels"}, serials not recorded`),
        detailRow(`Batteries (${batteries.length})`, batteryGroups(i)
            .map((g) => `${g.name} (${g.serials.length})\n${g.serials.join("\n")}`)
            .join("\n\n"), { wide: true }),
        detailRow("Added", added, { wide: true }),
    );
    if (i.updatedAt) {
        list.append(detailRow("Last edited",
            `${formatDate(toDate(i.updatedAt))}${i.updatedBy ? ` by ${i.updatedBy}` : ""}`, { wide: true }));
    }
    list.append(detailRow("Install ID", i.id));

    // Edit / Delete, above the details like the stage stepper, for installs
    // this account may change.
    if (canEditInstall()) {
        const actions = el("div", "admin-actions admin-install-entry-actions");
        const error = el("span", "admin-action-error");
        const edit = el("button", "admin-action admin-action-primary");
        edit.type = "button";
        edit.append(el("span", "material-symbols-rounded", "edit"), "Edit");
        edit.addEventListener("click", () => showInstallForm(i));
        const remove = el("button", "admin-action admin-action-danger");
        remove.type = "button";
        remove.append(el("span", "material-symbols-rounded", "delete"), "Delete");
        remove.addEventListener("click", async () => {
            if (!confirm(`Delete the installation for ${i.clientName}? Its ${plural(inverters.length, ["MX2250", "MX2250s"])} and ${plural(panelCount, ["panel", "panels"])} will stop counting toward the portfolio totals. This can't be undone.`)) return;
            remove.disabled = true;
            edit.disabled = true;
            error.textContent = "";
            try {
                await deleteInstall(i);
                selected = null;
                await loadSubmissions();
                closeEntry();
            } catch (err) {
                console.error("Admin: deleting installation failed", err);
                error.textContent = installErrorMessage(err);
                remove.disabled = false;
                edit.disabled = false;
            }
        });
        actions.append(error, edit);
        if (canDeleteInstall(i)) actions.append(remove);
        details.append(actions);
    }
    details.append(entryDetails(i, list));
    return details;
}

// The add / edit form, shown in the detail pane (on phones, at the top of
// the page). `install` is null for a new one.
function showInstallForm(install) {
    formOpen = true;
    selected = install ? { tab: "installs", id: install.id } : null;
    // The encoder's new-install form is its home page: no back button there.
    setBackButton({ hidden: role === "user" && !install });
    detailPane.querySelector(".admin-detail-kind").textContent = install ? "Edit installation" : "New installation";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", install ? install.clientName : "Add an installation"),
        el("span", "admin-entry-meta", install
            ? "Change the details or serial numbers, then save."
            : "Enter the client's details and the serial numbers that were installed."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(installForm(install));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches && install) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

// Serial number quick entry ------------------------------------------------

// The batch prefix (everything but the last 4 characters) shared by most
// recorded serials of a type, or the usual one before there are any.
const SERIAL_PREFIX_DEFAULT = { inverter: "Y0019A57121D", panel: "Z2026300G161002" };
const SERIAL_LENGTH = { inverter: 16, panel: 19, battery: 16 };

// Battery models and their serial prefixes (the serial's last 4 characters
// differ per unit). A head unit takes up to `perHead` of its extension
// battery. The ids are what an install's batteryModels map saves, so keep
// them in step with isValidInstall() in /firestore.rules; a new model or a
// new prefix is one line here.
const BATTERY_MODELS = [
    // Sold today first: a new install's battery batch starts on the first.
    { id: "msu4000", name: "MSU4000 Elite", prefix: "N001A8650207", ext: "b4000" },
    { id: "b4000", name: "B4000 Elite", prefix: "N001A9720019", head: "msu4000" },
    // No longer sold (2026-11-29), kept for older installs.
    { id: "mau5000", name: "MAU5000 Elite", prefix: "N001A96F0308", ext: "b5000" },
    { id: "b5000", name: "B5000 Elite", prefix: "N001A970000A", head: "mau5000" },
];
const BATTERIES_PER_HEAD = 4;
// Battery serials of this form are kept unique across installs (serials/).
const BATTERY_SN = /^N[0-9A-Z]{15}$/;
const batteryModel = (id) => BATTERY_MODELS.find((m) => m.id === id) || null;

// A battery serial's model: as saved with the install, else from its prefix.
function batteryModelOf(install, sn) {
    const saved = install && install.batteryModels && install.batteryModels[sn];
    if (batteryModel(saved)) return saved;
    const match = BATTERY_MODELS.find((m) => sn.length === m.prefix.length + 4 && sn.startsWith(m.prefix));
    return match ? match.id : "";
}

// [{ name, serials }] per model in BATTERY_MODELS order, then "Other battery".
function batteryGroups(install) {
    const groups = new Map();
    for (const sn of serialList(install.batterySerials)) {
        const id = batteryModelOf(install, sn);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(sn);
    }
    return [...BATTERY_MODELS.map((m) => m.id), ""]
        .filter((id) => groups.has(id))
        .map((id) => ({ name: id ? batteryModel(id).name : "Other battery", serials: groups.get(id) }));
}

// "1 MAU5000 Elite · 2 B5000 Elite"
function batterySummary(install) {
    return batteryGroups(install).map((g) => `${g.serials.length} ${g.name}`).join(" · ");
}

// Setups that can't work as recorded: extension batteries without their head
// unit, or more than BATTERIES_PER_HEAD per head unit. `counts` is { id: n }.
function batteryWarnings(counts) {
    const warnings = [];
    for (const ext of BATTERY_MODELS.filter((m) => m.head)) {
        const n = counts[ext.id] || 0;
        const heads = counts[ext.head] || 0;
        const head = batteryModel(ext.head);
        if (!n) continue;
        if (!heads) warnings.push(`No ${head.name} head unit is listed for the ${ext.name} ${n === 1 ? "battery" : "batteries"}.`);
        else if (n > heads * BATTERIES_PER_HEAD) {
            warnings.push(`${n} ${ext.name} batteries are more than ${plural(heads, [`${head.name} head unit`, `${head.name} head units`])} can take (up to ${BATTERIES_PER_HEAD} each).`);
        }
    }
    return warnings;
}

function usualSerialPrefix(type) {
    const field = type === "inverter" ? "inverterSerials" : "panelSerials";
    const counts = new Map();
    for (const install of data.installs) {
        for (const sn of serialList(install[field])) {
            if (sn.length !== SERIAL_LENGTH[type]) continue;
            const prefix = sn.slice(0, -4);
            counts.set(prefix, (counts.get(prefix) || 0) + 1);
        }
    }
    let best = SERIAL_PREFIX_DEFAULT[type];
    let most = 0;
    for (const [prefix, count] of counts) if (count > most) { best = prefix; most = count; }
    return best;
}

// Turns a serial box (`box` from installForm's field()) into batches: each
// batch has its own prefix (everything but the last 4 characters, editable)
// and rows where only the last 4 are typed. "Add another prefix" starts a
// batch for units from a different batch (its prefix starts as a copy of the
// one above, to edit). Serials that don't fit a batch (an unusual length) are
// listed as full serials. The rows write their serials into the box, which
// stays the form's source of truth; "Paste full serials" shows the box for
// pasting, and what's pasted is sorted into batches again (a serial of the
// usual length from a new batch starts one by itself).
// With `models` (batteries), each batch also has a model dropdown that fills
// in the model's prefix, and "Add another model" starts the next batch; the
// returned modelsBySerial() gives { serial: model id } for saving.
// `savedModels` is the install's batteryModels.
function serialPicker(box, type, { add, addMany = 0, startWith = 0, models = null, savedModels = {} }) {
    const textarea = box.input;
    // The field's <label> would send clicks anywhere in it to its first
    // input, so it becomes a plain container (keeping its contents).
    const wrap = el("div", box.wrap.className);
    wrap.append(...box.wrap.childNodes);
    box.wrap.replaceWith(wrap);
    box.wrap = wrap;
    const length = SERIAL_LENGTH[type];
    const clean = (text) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    // [{ prefix, model, rows: [{ last }] }], and serials that fit no batch:
    // [{ full }]. `model` is a BATTERY_MODELS id ("" = other), batteries only.
    let groups = [];
    let odd = [];
    const modelOfPrefix = (prefix) => {
        const match = models && models.find((m) => m.prefix === prefix);
        return match ? match.id : "";
    };

    // Sorts serial text into batches, keeping the batches in `keep`
    // ({ prefix, model }) even when empty.
    const parse = (text, keep = []) => {
        groups = keep.map(({ prefix, model }) => ({ prefix, model, rows: [] }));
        odd = [];
        for (const sn of (text || "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)) {
            let group = groups.find((g) => g.prefix && sn.length === g.prefix.length + 4 && sn.startsWith(g.prefix));
            if (!group && sn.length === length) {
                const prefix = sn.slice(0, -4);
                const saved = models && batteryModel(savedModels[sn]) ? savedModels[sn] : "";
                group = { prefix, model: saved || modelOfPrefix(prefix), rows: [] };
                groups.push(group);
            }
            if (group) group.rows.push({ last: sn.slice(group.prefix.length) });
            else odd.push({ full: sn });
        }
        if (!groups.length) {
            groups.push(models
                ? { prefix: models[0].prefix, model: models[0].id, rows: [] }
                : { prefix: usualSerialPrefix(type), model: "", rows: [] });
        }
    };

    const editor = el("div", "admin-sn");
    const batches = el("div", "admin-sn-batches");
    editor.append(batches);
    box.wrap.insertBefore(editor, textarea);
    textarea.classList.add("admin-sn-paste");
    textarea.hidden = true;

    let syncing = false;
    const sync = () => {
        syncing = true;
        textarea.value = [
            ...groups.flatMap((g) => g.rows.filter((row) => row.last).map((row) => g.prefix + row.last)),
            ...odd.map((row) => row.full).filter(Boolean),
        ].join("\n");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        syncing = false;
    };

    const removeButton = (label, onClick) => {
        const remove = el("button", "admin-sn-remove");
        remove.type = "button";
        remove.setAttribute("aria-label", label);
        remove.title = label;
        remove.append(el("span", "material-symbols-rounded", "close"));
        remove.addEventListener("click", onClick);
        return remove;
    };

    // Enter in a row: the next row of its batch (a new one at the end), so
    // serials can be typed in a run.
    const onEnter = (input, next) => {
        input.spellcheck = false;
        input.autocomplete = "off";
        input.addEventListener("keydown", (e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            next();
        });
    };

    // `focus`: { g, r } (a row), { g, prefix: true } or { odd: r }.
    const render = (focus = {}) => {
        let number = 0;
        const sections = groups.map((g, gi) => {
            const section = el("div", "admin-sn-group");
            const head = el("div", "admin-sn-head");
            const prefixInput = el("input", "admin-sn-prefix");
            prefixInput.value = g.prefix;
            prefixInput.maxLength = length - 4;
            prefixInput.spellcheck = false;
            prefixInput.dataset.g = gi;
            prefixInput.setAttribute("aria-label", `Batch ${gi + 1} prefix (all but the last 4 characters)`);
            // A batch's prefix applies to all its rows.
            prefixInput.addEventListener("input", () => {
                g.prefix = clean(prefixInput.value).slice(0, length - 4);
                prefixInput.value = g.prefix;
                section.querySelectorAll(".admin-sn-fixed").forEach((fixed) => { fixed.textContent = g.prefix; });
                sync();
            });
            if (models) {
                // Picking a model fills in its prefix (still editable).
                const select = el("select", "admin-sn-model");
                select.setAttribute("aria-label", `Batch ${gi + 1} model`);
                for (const m of models) select.append(new Option(m.name, m.id));
                select.append(new Option("Other battery", ""));
                select.value = g.model;
                select.addEventListener("change", () => {
                    g.model = select.value;
                    const m = batteryModel(g.model);
                    if (m) {
                        g.prefix = m.prefix;
                        prefixInput.value = g.prefix;
                        section.querySelectorAll(".admin-sn-fixed").forEach((fixed) => { fixed.textContent = g.prefix; });
                    }
                    sync();
                });
                head.append(select, el("span", "admin-sn-head-label", "Prefix"), prefixInput);
            } else {
                head.append(el("span", "admin-sn-head-label", groups.length > 1 ? `Batch ${gi + 1} prefix` : "Prefix"), prefixInput);
            }
            if (groups.length > 1) {
                head.append(removeButton(`Remove batch ${gi + 1}`, () => {
                    const filled = g.rows.filter((row) => row.last).length;
                    if (filled && !confirm(`Remove batch ${gi + 1} and its ${plural(filled, ["serial", "serials"])}?`)) return;
                    groups.splice(gi, 1);
                    render();
                    sync();
                }));
            }

            const list = el("ol", "admin-sn-rows");
            list.replaceChildren(...g.rows.map((row, ri) => {
                const n = ++number;
                const item = el("li", "admin-sn-row");
                item.append(el("span", "admin-sn-num", String(n)), el("span", "admin-sn-fixed", g.prefix));
                const input = el("input", "admin-sn-last");
                input.value = row.last || "";
                input.maxLength = 4;
                input.placeholder = "····";
                input.dataset.g = gi;
                input.dataset.r = ri;
                input.setAttribute("aria-label", `Last 4 characters of serial ${n}`);
                input.classList.toggle("short", row.last.length > 0 && row.last.length < 4);
                input.addEventListener("input", () => {
                    row.last = clean(input.value).slice(0, 4);
                    input.value = row.last;
                    input.classList.toggle("short", row.last.length > 0 && row.last.length < 4);
                    sync();
                });
                onEnter(input, () => {
                    if (ri === g.rows.length - 1) addRows(gi, 1);
                    else batches.querySelector(`input[data-g="${gi}"][data-r="${ri + 1}"]`).focus();
                });
                item.append(input, removeButton(`Remove serial ${n}`, () => {
                    g.rows.splice(ri, 1);
                    render();
                    sync();
                }));
                return item;
            }));

            const actions = el("div", "admin-sn-actions");
            const addButton = (label, count) => {
                const button = el("button", "admin-action");
                button.type = "button";
                button.append(el("span", "material-symbols-rounded", "add"), label);
                button.addEventListener("click", () => addRows(gi, count));
                actions.append(button);
            };
            addButton(add, 1);
            if (addMany) addButton(`Add ${addMany}`, addMany);
            section.append(head, list, actions);
            return section;
        });

        // Serials that fit no batch, as full serials.
        if (odd.length) {
            const section = el("div", "admin-sn-group");
            section.append(el("div", "admin-sn-head", "Other serials (full)"));
            const list = el("ol", "admin-sn-rows");
            list.replaceChildren(...odd.map((row, ri) => {
                const n = ++number;
                const item = el("li", "admin-sn-row");
                const input = el("input", "admin-sn-full");
                input.value = row.full;
                input.maxLength = 40;
                input.dataset.odd = ri;
                input.setAttribute("aria-label", `Serial ${n}`);
                input.addEventListener("input", () => {
                    row.full = clean(input.value);
                    input.value = row.full;
                    sync();
                });
                onEnter(input, () => {
                    const next = batches.querySelector(`input[data-odd="${ri + 1}"]`);
                    if (next) next.focus();
                });
                item.append(el("span", "admin-sn-num", String(n)), input, removeButton(`Remove serial ${n}`, () => {
                    odd.splice(ri, 1);
                    render();
                    sync();
                }));
                return item;
            }));
            section.append(list);
            sections.push(section);
        }
        batches.replaceChildren(...sections);
        // "Add another prefix" and "Paste full serials" share the last
        // batch's row of Add buttons.
        const rows = batches.querySelectorAll(".admin-sn-group > .admin-sn-actions");
        rows[rows.length - 1].append(addBatch, paste);

        const target = focus.odd !== undefined ? batches.querySelector(`input[data-odd="${focus.odd}"]`)
            : focus.prefix ? batches.querySelector(`.admin-sn-prefix[data-g="${focus.g}"]`)
            : focus.g !== undefined ? batches.querySelector(`input[data-g="${focus.g}"][data-r="${focus.r}"]`)
            : null;
        if (target) {
            target.focus();
            if (focus.prefix) target.setSelectionRange(target.value.length, target.value.length);
        }
    };

    const addRows = (gi, count) => {
        const first = groups[gi].rows.length;
        for (let n = 0; n < count; n++) groups[gi].rows.push({ last: "" });
        render({ g: gi, r: first });
    };

    // A new batch, its prefix copied from the last one to edit. For
    // batteries, the next model: a head unit's extension battery, else the
    // first model not listed yet.
    const addBatch = el("button", "admin-link-button admin-sn-more");
    addBatch.type = "button";
    addBatch.textContent = models ? "Add another model" : "Add another prefix";
    addBatch.addEventListener("click", () => {
        const last = groups[groups.length - 1];
        if (models) {
            const lastModel = last && batteryModel(last.model);
            const next = (lastModel && lastModel.ext && batteryModel(lastModel.ext))
                || models.find((m) => !groups.some((g) => g.model === m.id))
                || models[0];
            groups.push({ prefix: next.prefix, model: next.id, rows: [{ last: "" }] });
            render({ g: groups.length - 1, r: 0 });
        } else {
            groups.push({ prefix: last ? last.prefix : usualSerialPrefix(type), model: "", rows: [{ last: "" }] });
            render({ g: groups.length - 1, prefix: true });
        }
    });
    const paste = el("button", "admin-link-button admin-sn-toggle admin-sn-more");
    paste.type = "button";
    paste.textContent = "Paste full serials";
    paste.addEventListener("click", () => {
        textarea.hidden = !textarea.hidden;
        paste.textContent = textarea.hidden ? "Paste full serials" : "Hide full serials";
        if (!textarea.hidden) textarea.focus();
    });

    // Typing or pasting in the box sorts the serials into batches again.
    textarea.addEventListener("input", () => {
        if (syncing) return;
        parse(textarea.value, groups.map(({ prefix, model }) => ({ prefix, model })));
        render();
    });

    parse(textarea.value);
    if (!groups.some((g) => g.rows.length) && !odd.length && startWith) {
        groups[0].rows = Array.from({ length: startWith }, () => ({ last: "" }));
    }
    render();

    return {
        modelsBySerial: () => {
            const out = {};
            for (const g of groups) {
                if (!g.model) continue;
                for (const row of g.rows) if (row.last) out[g.prefix + row.last] = g.model;
            }
            return out;
        },
    };
}

function installForm(install) {
    const v = install || {};
    const form = el("form", "admin-install-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");

    const field = (label, tag, { name, type = "text", value = "", required, wide, section, placeholder, rows, attrs = {} }) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        if (section) wrap.classList.add("admin-install-section");
        const input = el(tag);
        input.name = name;
        if (tag === "input") input.type = type;
        if (rows) input.rows = rows;
        if (placeholder) input.placeholder = placeholder;
        input.value = value === null || value === undefined ? "" : value;
        Object.entries(attrs).forEach(([key, val]) => input.setAttribute(key, val));
        let count = null;
        if (section) {
            // Serial sections: a title with the count on the right.
            const head = el("div", "admin-install-section-head");
            count = el("span", "admin-install-count");
            head.append(el("span", "admin-install-section-title", label), count);
            wrap.append(head, input);
        } else {
            wrap.append(el("span", "admin-label", required ? `${label} *` : label), input);
        }
        grid.append(wrap);
        return { wrap, input, count };
    };

    const name = field("Client name", "input", { name: "clientName", value: v.clientName, required: true, attrs: { maxlength: 150, autocomplete: "off" } });
    const date = field("Installation date", "input", { name: "installDate", type: "date", value: v.installDate, required: true });
    const contact = field("Contact number", "input", { name: "contact", type: "tel", value: v.contact, attrs: { maxlength: 100 } });
    const email = field("Email", "input", { name: "email", type: "email", value: v.email, attrs: { maxlength: 200 } });
    const address = field("Address", "input", { name: "address", value: v.address, wide: true, attrs: { maxlength: 300 } });
    const inverters = field("MX2250 micro inverters", "textarea", {
        name: "inverterSerials", value: serialList(v.inverterSerials).join("\n"), wide: true, section: true, rows: 4,
        placeholder: "One per line, e.g. Y0019A57121D00D2",
    });
    const panels = field("Solar panels", "textarea", {
        name: "panelSerials", value: serialList(v.panelSerials).join("\n"), wide: true, section: true, rows: 6,
        placeholder: "One per line, e.g. Z2026300G1210029683",
    });
    const batteries = field("Batteries", "textarea", {
        name: "batterySerials", value: serialList(v.batterySerials).join("\n"), wide: true, section: true, rows: 2,
    });
    // Number of panels isn't typed in: it's the number of panel serials.
    // Older installs (from the sheet) may also have panels with no recorded
    // serial; those are kept on top, so editing them never drops panels.
    const unserialised = install ? Math.max(0, panelCountOf(install) - serialList(install.panelSerials).length) : 0;
    // The system at a glance, worked out from the serials: MX2250s, panels
    // and capacity (capacity is never typed in; see capacityOf below).
    const system = el("div", "admin-field admin-install-wide admin-install-section admin-install-system");
    const systemHead = el("div", "admin-install-section-head");
    systemHead.append(el("span", "admin-install-section-title", "System"));
    const stats = el("div", "admin-install-stats");
    const stat = (label) => {
        const item = el("div", "admin-install-stat");
        const value = el("span", "admin-install-stat-value");
        const note = el("span", "admin-install-stat-note");
        item.append(el("span", "admin-install-stat-label", label), value, note);
        stats.append(item);
        return { value, note };
    };
    const inverterStat = stat("MX2250s");
    const countStat = stat("Solar panels");
    const capacityStat = stat("Capacity");
    system.append(systemHead, stats);
    grid.append(system);
    const capacityOf = (count) => (install && Number.isFinite(install.capacityKwp) && count === panelCountOf(install)
        ? install.capacityKwp
        : capacityFor(count));

    // Live check under each serial box: how many were read, and any that
    // don't look like a serial of that kind.
    const summary = (box, pattern, noun) => {
        const out = el("span", "admin-serial-summary");
        box.wrap.append(out);
        const update = () => {
            const parsed = parseSerials(box.input.value, pattern);
            out.classList.toggle("bad", parsed.invalid.length > 0);
            box.input.classList.toggle("invalid", parsed.invalid.length > 0);
            box.count.textContent = plural(parsed.valid.length, noun);
            const notes = [];
            if (parsed.invalid.length) notes.push(`Not recognised: ${parsed.invalid.join(", ")}`);
            if (parsed.dupes.length) notes.push(`Repeats ignored: ${parsed.dupes.join(", ")}`);
            if (parsed.placeholders) notes.push(`${parsed.placeholders} all-zero ${parsed.placeholders === 1 ? "placeholder" : "placeholders"} skipped (not real serials)`);
            out.textContent = notes.join(" · ");
            return parsed;
        };
        box.input.addEventListener("input", update);
        update();
        return update;
    };
    const readInverters = summary(inverters, INVERTER_SN, ["serial", "serials"]);
    const readPanels = summary(panels, PANEL_SN_ANY, ["serial", "serials"]);
    const readBatteries = summary(batteries, null, ["serial", "serials"]);

    // Quick entry: a row per unit with the batch prefix filled in, so only the
    // last 4 characters are typed. Writes into the serial boxes above (now
    // hidden behind "Paste full serials"), so the checks below still apply.
    serialPicker(inverters, "inverter", { add: "Add MX2250", startWith: install ? 0 : 1 });
    serialPicker(panels, "panel", { add: "Add panel", addMany: 4 });
    const batteryPicker = serialPicker(batteries, "battery", {
        add: "Add unit", models: BATTERY_MODELS, savedModels: v.batteryModels || {},
    });

    // Under the battery serials: the setup by model, and an amber note for a
    // setup that can't work as recorded (it doesn't stop the save, e.g. when
    // batteries were added to a head unit recorded elsewhere).
    const batteryNote = el("div", "admin-battery-note");
    batteries.wrap.append(batteryNote);
    const updateBatteryNote = () => {
        const serials = readBatteries().valid;
        const modelOf = batteryPicker.modelsBySerial();
        const counts = {};
        serials.forEach((sn) => { const id = modelOf[sn] || ""; counts[id] = (counts[id] || 0) + 1; });
        const setup = [...BATTERY_MODELS.map((m) => m.id), ""]
            .filter((id) => counts[id])
            .map((id) => `${counts[id]} ${id ? batteryModel(id).name : "Other battery"}`)
            .join(" · ");
        batteryNote.replaceChildren();
        if (setup) batteryNote.append(el("span", "admin-battery-setup", setup));
        for (const warning of batteryWarnings(counts)) {
            const line = el("span", "admin-battery-warn");
            line.append(el("span", "material-symbols-rounded", "warning"), warning);
            batteryNote.append(line);
        }
    };
    batteries.input.addEventListener("input", updateBatteryNote);
    updateBatteryNote();

    // Panels = panel serials (+ an older install's panels without serials).
    const currentPanelCount = () => readPanels().valid.length + unserialised;

    // "8 panels · from 8 serials", and "5.2 kWp · 8 panels × 650 W", updated
    // as panel serials are added or removed.
    const updateCapacity = () => {
        const count = currentPanelCount();
        countStat.value.textContent = String(count);
        countStat.note.textContent = unserialised
            ? `${count - unserialised} from serials + ${unserialised} without`
            : "from serials";
        const kwp = capacityOf(count);
        capacityStat.value.textContent = kwp === null ? "—" : `${kwp} kWp`;
        const kept = install && Number.isFinite(install.capacityKwp) && count === panelCountOf(install)
            && install.capacityKwp !== capacityFor(count);
        capacityStat.note.textContent = kept
            ? `as recorded (${count} × 650 W would be ${capacityFor(count)} kWp)`
            : `${count} × 650 W`;
    };
    const updateInverterStat = () => {
        inverterStat.value.textContent = String(readInverters().valid.length);
        inverterStat.note.textContent = "micro inverters";
    };
    inverters.input.addEventListener("input", updateInverterStat);
    updateInverterStat();
    panels.input.addEventListener("input", updateCapacity);
    updateCapacity();

    const actions = el("div", "admin-install-form-actions");
    const error = el("p", "admin-action-error admin-install-error");
    error.setAttribute("role", "alert");
    const save = el("button", "admin-action admin-action-primary");
    save.type = "submit";
    const saveLabel = install ? "Save changes" : "Add installation";
    save.append(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
    actions.append(error);
    if (install) {
        const cancel = el("button", "admin-action");
        cancel.type = "button";
        cancel.textContent = "Cancel";
        cancel.addEventListener("click", () => showEntry("installs", install.id));
        actions.append(cancel);
    }
    actions.append(save);
    form.append(grid, actions);

    const fail = (message, input) => {
        error.textContent = message;
        if (input) input.focus();
    };

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const inv = readInverters();
        const pan = readPanels();
        const values = {
            clientName: name.input.value.trim(),
            installDate: date.input.value,
            contact: contact.input.value.trim(),
            email: email.input.value.trim(),
            address: address.input.value.trim(),
            inverterSerials: inv.valid,
            panelSerials: pan.valid,
            panelCount: currentPanelCount(),
            batterySerials: readBatteries().valid,
        };
        // Each battery serial's model (serials under "Other battery" have none).
        const modelOf = batteryPicker.modelsBySerial();
        values.batteryModels = Object.fromEntries(values.batterySerials.filter((sn) => modelOf[sn]).map((sn) => [sn, modelOf[sn]]));
        if (!values.clientName) return fail("Enter the client's name.", name.input);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(values.installDate)) return fail("Enter the installation date.", date.input);
        if (inv.invalid.length) return fail("Some MX2250 serial numbers aren't recognised (shown in red). They start with Y and have 16 characters.", inverters.input);
        if (pan.invalid.length) return fail("Some solar panel serial numbers aren't recognised (shown in red). They start with Z and have 19 characters.", panels.input);
        if (!inv.valid.length && !values.panelCount) return fail("Add at least one MX2250 or solar panel serial number.", inverters.input);
        if (values.panelCount > 2000) return fail("That's more panels than one installation can hold (2,000). Split it into several installations.");
        if (inv.valid.length > 100 || pan.valid.length > 400) return fail("That's more serials than one installation can hold (100 MX2250s, 400 panels). Split it into several installations.");
        if (values.batterySerials.length > 50) return fail("That's more batteries than one installation can hold (50). Split it into several installations.", batteries.input);
        values.capacityKwp = capacityOf(values.panelCount);

        save.disabled = true;
        save.replaceChildren(el("span", "material-symbols-rounded", "hourglass_top"), "Saving…");
        try {
            const id = await saveInstall(install, values);
            // Reload, then show the saved installation.
            formOpen = false;
            selected = { tab: "installs", id };
            await loadSubmissions();
        } catch (err) {
            console.error("Admin: saving installation failed", err);
            error.textContent = installErrorMessage(err);
            save.disabled = false;
            save.replaceChildren(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
        }
    });
    return form;
}

function installErrorMessage(err) {
    if (err && err.userMessage) return err.userMessage;
    if (err && err.code === "permission-denied") {
        return "Permission denied. Publish the latest /firestore.rules in the Firebase console, or ask an admin (this account can only change installations it added).";
    }
    return "Couldn't save. Check your connection and try again.";
}

function userError(message) {
    return Object.assign(new Error(message), { userMessage: message });
}

const serialDoc = (sn) => firestore.doc(db, "serials", sn);
const countDoc = (installId) => firestore.doc(db, "installCounts", installId);

// Saves a new or edited install and its serial documents in one batch. A
// serial already recorded on a different install stops the save.
async function saveInstall(existing, values) {
    const email = auth.currentUser.email;
    const ref = existing
        ? firestore.doc(db, "installs", existing.id)
        : firestore.doc(firestore.collection(db, "installs"));
    const before = {
        inverter: existing ? serialList(existing.inverterSerials) : [],
        panel: existing ? serialList(existing.panelSerials).filter((sn) => PANEL_SN.test(sn)) : [],
        battery: existing ? serialList(existing.batterySerials).filter((sn) => BATTERY_SN.test(sn)) : [],
    };
    const after = {
        inverter: values.inverterSerials,
        panel: values.panelSerials.filter((sn) => PANEL_SN.test(sn)),
        battery: values.batterySerials.filter((sn) => BATTERY_SN.test(sn)),
    };
    const added = [];
    const removed = [];
    for (const type of ["inverter", "panel", "battery"]) {
        // Battery serials saved before they were kept unique have no serial
        // document yet, so every one is checked and the missing ones added.
        after[type].filter((sn) => type === "battery" || !before[type].includes(sn)).forEach((sn) => added.push({ sn, type }));
        before[type].filter((sn) => !after[type].includes(sn)).forEach((sn) => removed.push(sn));
    }

    const [addedSnaps, removedSnaps] = await Promise.all([
        Promise.all(added.map(({ sn }) => firestore.getDoc(serialDoc(sn)))),
        Promise.all(removed.map((sn) => firestore.getDoc(serialDoc(sn)))),
    ]);
    const taken = added.filter((a, i) => addedSnaps[i].exists() && addedSnaps[i].data().installId !== ref.id);
    if (taken.length) {
        throw userError(`Already recorded on another installation: ${taken.map((a) => a.sn).join(", ")}. A serial number can only be on one installation.`);
    }
    const toCreate = added.filter((a, i) => !addedSnaps[i].exists());
    const toDelete = removed.filter((sn, i) => removedSnaps[i].exists() && removedSnaps[i].data().installId === ref.id);
    if (toCreate.length + toDelete.length + 1 > 500) {
        throw userError("Too many serial number changes at once. Save in smaller steps.");
    }

    const fields = {
        clientName: values.clientName,
        email: values.email,
        contact: values.contact,
        address: values.address,
        installDate: values.installDate,
        capacityKwp: values.capacityKwp,
        inverterSerials: values.inverterSerials,
        panelSerials: values.panelSerials,
        panelCount: values.panelCount,
        batterySerials: values.batterySerials,
        batteryModels: values.batteryModels,
    };
    const batch = firestore.writeBatch(db);
    if (existing) {
        batch.update(ref, { ...fields, updatedAt: firestore.serverTimestamp(), updatedBy: email });
    } else {
        batch.set(ref, {
            ...fields,
            source: "admin",
            sheetTimestamp: "",
            createdAt: firestore.serverTimestamp(),
            createdBy: email,
            updatedAt: null,
            updatedBy: null,
        });
    }
    toDelete.forEach((sn) => batch.delete(serialDoc(sn)));
    toCreate.forEach(({ sn, type }) => batch.set(serialDoc(sn), { type, installId: ref.id }));
    batch.set(countDoc(ref.id), { inverters: values.inverterSerials.length, panels: values.panelCount });
    // A new install goes into Ocular Visits at Quote sent (unless that client
    // is already a visit request).
    const install = { ...fields, id: existing ? existing.id : null };
    if (!existing && !installHasVisit(install)) {
        batch.set(installVisitDoc(ref.id), installVisit(install, ref.id, "quoted"));
    }
    await batch.commit();
    return ref.id;
}

// Installs saved without a capacity (blank in the old sheet) get panels ×
// 0.65 kWp filled in, once, the first time an admin opens the page after
// they're loaded. Installs that have a capacity are left as they are.
async function fillMissingCapacities() {
    if (role !== "admin") return;
    const missing = data.installs.filter((i) => !Number.isFinite(i.capacityKwp) && panelCountOf(i) > 0).slice(0, 450);
    if (!missing.length) return;
    const email = auth.currentUser.email;
    const batch = firestore.writeBatch(db);
    missing.forEach((i) => {
        batch.update(firestore.doc(db, "installs", i.id), {
            capacityKwp: capacityFor(panelCountOf(i)),
            updatedAt: firestore.serverTimestamp(),
            updatedBy: email,
        });
    });
    try {
        await batch.commit();
        missing.forEach((i) => {
            i.capacityKwp = capacityFor(panelCountOf(i));
            i.updatedAt = firestore.Timestamp.now();
            i.updatedBy = email;
        });
        renderList();
        if (selected && !formOpen) showEntry(selected.tab, selected.id);
    } catch (err) {
        console.warn("Admin: filling in missing capacities failed", err);
    }
}

// Deletes an install and the serial documents that belong to it.
async function deleteInstall(install) {
    const serials = [
        ...serialList(install.inverterSerials),
        ...serialList(install.panelSerials).filter((sn) => PANEL_SN.test(sn)),
        ...serialList(install.batterySerials).filter((sn) => BATTERY_SN.test(sn)),
    ];
    const snaps = await Promise.all(serials.map((sn) => firestore.getDoc(serialDoc(sn))));
    const batch = firestore.writeBatch(db);
    batch.delete(firestore.doc(db, "installs", install.id));
    batch.delete(countDoc(install.id));
    serials.forEach((sn, i) => {
        if (snaps[i].exists() && snaps[i].data().installId === install.id) batch.delete(serialDoc(sn));
    });
    await batch.commit();
}

document.querySelector(".admin-add-install").addEventListener("click", () => showInstallForm(null));


// NDA responses imported from the old Google Form (a one-off import, since
// removed) have `company`, `source: "google-form"`, `importedAt` / `importedBy`
// and this wording version; renderNda() shows them.
const NDA_IMPORT_VERSION = "google-form";


// ----- installs -> Ocular Visits (automatic)

// Every install has an Ocular Visits entry, so it goes through the pipeline:
//   - a new install (installForm) gets one at Quote sent, in the same batch;
//   - installs that had none (from before this, or the sheet import) get one
//     at Installed the next time staff open the page (syncInstallsToVisits).
// The entry's ID is "install-<installId>", so it's only ever created once,
// and it points back to its install (installId). An install whose client is
// already a visit request (same phone, last 10 digits, or else same name)
// gets no second entry. Checked by isValidCopiedVisit() in /firestore.rules.

// One-time exception for the first sync: SHA-256 of the normalised client
// name (lower-case letters/digits only) of installs that were still ongoing
// then, which start at Quote sent instead of Installed. Hashed so no client
// name sits in this public file.
const LEGACY_QUOTED = new Set(["9f276b137abe9f05416462ad5c314a70961d4443b96772255f1d2149ed1b51ce"]);

const digitsKey = (text) => (text || "").replace(/\D/g, "").slice(-10);
const nameKey = (text) => (text || "").toLowerCase().replace(/[^a-z0-9]/g, "");

async function nameFingerprint(name) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(nameKey(name)));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// True when this install already has an Ocular Visits entry (linked, or the
// same client by phone or name).
function installHasVisit(install) {
    if (install.id && data.visits.some((v) => v.installId === install.id || serialList(v.mergedIds).includes(`install-${install.id}`))) return true;
    const phone = digitsKey(install.contact);
    if (phone.length >= 7) return data.visits.some((v) => digitsKey(v.phone) === phone);
    const name = nameKey(install.clientName);
    return Boolean(name) && data.visits.some((v) => nameKey(v.name) === name);
}

const installVisitDoc = (installId) => firestore.doc(db, TABS.visits.collection, `install-${installId}`);

// The visit request fields for an install, at `stage`.
function installVisit(install, installId, stage) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(install.installDate || "");
    const dated = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) : (toDate(install.createdAt) || new Date());
    return {
        name: (install.clientName || "Unnamed client").slice(0, 100),
        phone: (install.contact || "").slice(0, 30),
        email: (install.email || "").slice(0, 200),
        address: (install.address || "").slice(0, 300),
        propertyType: "Residential",
        product: serialList(install.batterySerials).length ? "Micro Inverter + Battery" : "Micro Inverter",
        monthlyBill: "",
        preferredDate: "",
        preferredTime: "Any time",
        message: "",
        attachments: [],
        consent: false,
        sourcePage: "",
        status: "new",
        createdAt: firestore.Timestamp.fromDate(dated),
        stage,
        stageUpdatedAt: firestore.serverTimestamp(),
        stageUpdatedBy: auth.currentUser.email,
        installId,
        source: "install",
    };
}

// Gives installs without an Ocular Visits entry one at Installed (Quote sent
// for LEGACY_QUOTED), then reloads if any were added. Each is its own write,
// so one that already exists (another admin got there first) is just skipped.
let syncingInstalls = false;
async function syncInstallsToVisits() {
    // Needs to see the visit requests (to avoid duplicates) and edit installs.
    if (!role || !can("visits") || !can("installs", "edit") || syncingInstalls) return;
    const missing = data.installs.filter((install) => !installHasVisit(install));
    if (!missing.length) return;
    syncingInstalls = true;
    let added = 0;
    try {
        for (const install of missing) {
            const stage = LEGACY_QUOTED.has(await nameFingerprint(install.clientName)) ? "quoted" : TABS.visits.pipeline.won;
            try {
                await firestore.setDoc(installVisitDoc(install.id), installVisit(install, install.id, stage));
                added++;
            } catch (err) {
                console.warn("Admin: adding an install to Ocular Visits failed", install.id, err);
                // Rules not published yet: stop, and try again next time.
                if (err.code === "permission-denied" && !added) break;
            }
        }
    } finally {
        syncingInstalls = false;
    }
    if (added) await loadSubmissions();
}


// ----- waitlist -> Ocular Visits (automatic)

// Every waitlist sign-up also gets an Ocular Visits entry, so it goes through
// the visit pipeline too (its waitlist stage carries on separately). It's
// added the next time staff open the page (syncWaitlistToVisits), with the ID
// "waitlist-<signupId>", so it's only ever created once, and points back to
// its sign-up (waitlistId). Interest is Battery, the order and estimate go in
// the message, and the sign-up's bills are linked (the same waitlist/<id>/
// paths, not copies, so deleting or editing the visit entry never deletes
// them). A sign-up whose client is already a visit request (same phone, last
// 10 digits, or else same name) gets none, and cancelled ones are skipped.
// Checked by isValidWaitlistVisit() in /firestore.rules.

// The visit stage a sign-up starts at, from how far it got on the waitlist.
const WAITLIST_TO_VISIT_STAGE = { new: "new", contacted: "contacted", reserved: "contacted", delivered: "installing", installing: "installing", installed: "installed" };

function waitlistHasVisit(w) {
    if (data.visits.some((v) => v.waitlistId === w.id || serialList(v.mergedIds).includes(`waitlist-${w.id}`))) return true;
    const phone = digitsKey(w.phone);
    if (phone.length >= 7) return data.visits.some((v) => digitsKey(v.phone) === phone);
    const name = nameKey(w.name);
    return Boolean(name) && data.visits.some((v) => nameKey(v.name) === name);
}

// True for a file that belongs to another entry (a sign-up's bill linked to
// its Ocular Visits entry), which only that entry may delete.
// Files of entries combined into this one (mergedIds) are its own.
const linkedFile = (tab, entry, path) => ![entry.id, ticketIdOf(entry), ...serialList(entry.mergedIds)].some((id) => path.startsWith(`${TABS[tab].collection}/${id}/`));

function waitlistVisit(w, stage) {
    const estimate = Number.isFinite(w.estimatedTotal) && w.estimatedTotal > 0 ? ` · est. ₱${w.estimatedTotal.toLocaleString("en-PH")} (starting prices)` : "";
    const order = `Joined the waitlist: ${waitlistItems(w).join(", ") || "no order"}${estimate}.`;
    return {
        name: (w.name || "Unnamed client").slice(0, 100),
        phone: (w.phone || "").slice(0, 30),
        email: (w.email || "").slice(0, 200),
        address: (w.address || w.location || "").slice(0, 300),
        propertyType: "Residential",
        product: "Battery",
        monthlyBill: "",
        preferredDate: "",
        preferredTime: "Any time",
        message: (w.message ? `${order}\n\n${w.message}` : order).slice(0, 2000),
        attachments: serialList(w.attachments).slice(0, 10),
        consent: w.consent === true,
        sourcePage: (w.sourcePage || "").slice(0, 300),
        status: "new",
        createdAt: w.createdAt instanceof firestore.Timestamp ? w.createdAt : firestore.Timestamp.fromDate(toDate(w.createdAt) || new Date()),
        stage,
        stageUpdatedAt: firestore.serverTimestamp(),
        stageUpdatedBy: auth.currentUser.email,
        waitlistId: w.id,
        source: "waitlist",
    };
}

// Gives sign-ups without an Ocular Visits entry one, then reloads if any were
// added. Each is its own write, so one that already exists is just skipped.
let syncingWaitlist = false;
async function syncWaitlistToVisits() {
    if (!role || !can("visits", "edit") || !can("waitlist") || syncingWaitlist) return;
    // Power Pack reservations are portable units that need no site visit, so
    // they stay on the Waitlist tab only.
    const missing = data.waitlist.filter((w) => w.system !== "Power Pack"
        && WAITLIST_TO_VISIT_STAGE[stageOf("waitlist", w)] && !waitlistHasVisit(w));
    if (!missing.length) return;
    syncingWaitlist = true;
    let added = 0;
    try {
        for (const w of missing) {
            try {
                await firestore.setDoc(firestore.doc(db, TABS.visits.collection, `waitlist-${w.id}`),
                    waitlistVisit(w, WAITLIST_TO_VISIT_STAGE[stageOf("waitlist", w)]));
                added++;
            } catch (err) {
                console.warn("Admin: adding a waitlist sign-up to Ocular Visits failed", w.id, err);
                // Rules not published yet: stop, and try again next time.
                if (err.code === "permission-denied" && !added) break;
            }
        }
    } finally {
        syncingWaitlist = false;
    }
    if (added) await loadSubmissions();
}


// ----- OpenSolar (owners)

// OpenSolar clients come in through the automatic sync (functions/opensolar.js,
// every 10 minutes). Clients it couldn't place wait on the Alerts page, whose
// "New in OpenSolar" choices save through runOpenSolarImport() below. (The
// earlier "Import OpenSolar" CSV button was removed on 2026-12-10, since the
// sync does the same.) Checked by isValidOpenSolarVisit / isValidOpenSolarSync
// in /firestore.rules.

const visitRank = (key) => TABS.visits.pipeline.stages.findIndex((s) => s.key === key);

// Name and contact details to update on an entry from OpenSolar: filled in
// where ours is empty; replaced where OpenSolar's value changed since the
// last import (openSolarLast). On a first link (a match) only blanks are
// filled. Blank OpenSolar values are skipped.
const OPENSOLAR_FIELDS = ["name", "phone", "email", "address"];

function detailChanges(visit, group, firstLink) {
    const last = visit.openSolarLast && typeof visit.openSolarLast === "object" ? visit.openSolarLast : null;
    const changes = [];
    for (const field of OPENSOLAR_FIELDS) {
        const theirs = group.last[field];
        const ours = visit[field] || "";
        if (!theirs || theirs === ours) continue;
        if (!ours) changes.push({ field, from: "", to: theirs });
        else if (!firstLink && last && typeof last[field] === "string" && theirs !== last[field]) changes.push({ field, from: ours, to: theirs });
    }
    return changes;
}

// Looser name and address matching, used by the Alerts page's duplicate
// finder.
const NAME_TITLES = new Set(["mr", "ms", "mrs", "miss", "engr", "dr", "atty", "arch", "jr", "sr", "fr", "father", "rev", "reverend"]);
const ADDRESS_FILLER = new Set(["st", "street", "ave", "avenue", "rd", "road", "blvd", "dr", "drive", "ext", "extension",
    "city", "brgy", "barangay", "village", "subd", "subdivision", "lot", "blk", "block", "phase", "the", "of", "metro", "manila"]);

const nameTokens = (name) => (name || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((t) => t.length > 1 && !NAME_TITLES.has(t));
const addressTokens = (address) => (address || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((t) => t && !ADDRESS_FILLER.has(t));

function tokenOverlap(a, b) {
    const A = new Set(a);
    const B = new Set(b);
    let shared = 0;
    for (const t of A) if (B.has(t)) shared++;
    return { shared, smaller: Math.min(A.size, B.size), larger: Math.max(A.size, B.size) };
}

async function runOpenSolarImport(plan) {
    const email = auth.currentUser.email;
    let created = 0;
    let updated = 0;
    let skipped = 0;
    for (const item of plan) {
        const { group } = item;
        if (item.kind === "new") {
            try {
                await firestore.setDoc(firestore.doc(db, TABS.visits.collection, `opensolar-${group.ids[0]}`), {
                    name: group.name,
                    phone: group.phone,
                    email: group.email,
                    address: group.address,
                    propertyType: group.residential ? "Residential" : "Commercial",
                    product: "Not sure yet",
                    monthlyBill: "",
                    preferredDate: "",
                    preferredTime: "Any time",
                    message: "",
                    attachments: [],
                    consent: false,
                    sourcePage: "",
                    status: "new",
                    createdAt: firestore.serverTimestamp(),
                    stage: group.stage,
                    stageUpdatedAt: firestore.serverTimestamp(),
                    stageUpdatedBy: email,
                    source: "opensolar",
                    openSolarIds: group.ids.slice(0, 50),
                    openSolarStage: group.openSolarStage,
                    openSolarSyncedAt: firestore.serverTimestamp(),
                    openSolarLast: group.last,
                });
                created++;
            } catch (err) {
                // Already there (another import got to it first): not an error.
                if (err.code === "permission-denied" && created + updated === 0 && skipped === 0) throw err;
                skipped++;
            }
        } else if (item.kind === "update" || item.kind === "match") {
            const visit = item.visit;
            const update = {
                openSolarIds: [...new Set([...serialList(visit.openSolarIds), ...group.ids])].slice(0, 50),
                openSolarStage: group.openSolarStage,
                openSolarSyncedAt: firestore.serverTimestamp(),
                openSolarLast: group.last,
            };
            if (visitRank(group.stage) > visitRank(stageOf("visits", visit))) {
                update.stage = group.stage;
                update.stageUpdatedAt = firestore.serverTimestamp();
                update.stageUpdatedBy = email;
            }
            for (const change of item.changes || []) update[change.field] = change.to;
            await firestore.updateDoc(firestore.doc(db, TABS.visits.collection, visit.id), update);
            // Keep the local copy in step, in case another group in this file
            // matches the same entry.
            visit.openSolarIds = update.openSolarIds;
            visit.openSolarLast = update.openSolarLast;
            if (update.stage) visit.stage = update.stage;
            for (const field of OPENSOLAR_FIELDS) if (update[field]) visit[field] = update[field];
            updated++;
        }
    }
    return { created, updated, skipped };
}

// ------------------------------------------------------- edit and delete

// Admins can correct a visit request's or waitlist sign-up's details (and a
// visit request's attachments, e.g. adding the client's electricity bills),
// and delete visit requests, waitlist sign-ups and feedback. Checked by
// isValidVisitEdit / isValidWaitlistEdit and the delete rules in
// /firestore.rules, and /storage.rules for the files.

// Uploads: same limits as the public form (visit-form.js), but up to 10
// files on a request, since admins may add bills for the client.
const MAX_ATTACHMENTS = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_TYPE = /^(image\/.+|application\/pdf)$/;
const SHRINK_OVER_BYTES = 2 * 1024 * 1024;
const SHRINK_MAX_EDGE = 2400;
const SHRINKABLE_TYPE = /^image\/(jpeg|png|webp)$/;
const TYPE_BY_EXTENSION = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
    heic: "image/heic", heif: "image/heif", pdf: "application/pdf",
};

// The edit form's fields, per tab. `options` makes a select (the public
// form's choices; an older value not in the list is kept as an extra
// option). Keep in step with schedule-a-visit/index.html and the rules.
const EDIT_FIELDS = {
    visits: [
        { name: "name", label: "Name", required: true, max: 100 },
        { name: "phone", label: "Phone", type: "tel", min: 7, max: 30 },
        { name: "email", label: "Email", type: "email", max: 200 },
        { name: "propertyType", label: "Property type", required: true, options: ["Residential", "Commercial", "Industrial"] },
        { name: "address", label: "Address", required: true, min: 3, max: 300, wide: true },
        // Saved as `product`; older requests named a specific product, which
        // stays selectable for them (see the extra-option rule above).
        { name: "product", label: "Interested in", options: ["Not sure yet", "Micro Inverter", "Battery", "Micro Inverter + Battery"] },
        { name: "monthlyBill", label: "Monthly bill", options: ["", "Below ₱3,000", "₱3,000 – ₱6,000", "₱6,000 – ₱10,000", "₱10,000 – ₱15,000", "₱15,000 – ₱20,000", "₱20,000 – ₱25,000", "₱25,000 – ₱30,000", "Above ₱30,000"], blank: "Prefer not to say" },
        { name: "usagePattern", label: "Usage pattern", options: ["", "Balanced", "Mostly Day", "Middle of Day", "Mostly Night"], blank: "Not sure" },
        { name: "preferredDate", label: "Preferred date", type: "date" },
        { name: "preferredTime", label: "Preferred time", options: ["Any time", "Morning (9AM – 12PM)", "Afternoon (1PM – 5PM)"] },
        { name: "referralCode", label: "Referral code", max: 50, upper: true },
        { name: "message", label: "Message", textarea: true, max: 2000, wide: true },
    ],
    waitlist: [
        { name: "name", label: "Name", required: true, max: 100 },
        { name: "phone", label: "Phone", type: "tel", min: 7, max: 30 },
        { name: "email", label: "Email", type: "email", max: 200 },
        { name: "address", label: "Home / delivery address", required: true, min: 5, max: 300, wide: true },
        { name: "referralCode", label: "Referral code", max: 50, upper: true },
        { name: "message", label: "Note", textarea: true, max: 2000, wide: true },
    ],
};

function fileType(file) {
    if (file.type) return file.type;
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    return TYPE_BY_EXTENSION[ext] || "";
}

function safeFileName(name) {
    return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(-80) || "file";
}

function formatSize(bytes) {
    return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

// Large JPEG/PNG/WebP photos -> JPEG at most SHRINK_MAX_EDGE px, as on the
// public form. Anything else, or anything that fails to shrink, is unchanged.
async function shrinkImage(file) {
    if (!SHRINKABLE_TYPE.test(fileType(file)) || file.size <= SHRINK_OVER_BYTES) return file;
    try {
        const blob = await resizeToJpeg(file, SHRINK_MAX_EDGE, 0.85);
        if (!blob || blob.size >= file.size) return file;
        return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
    } catch (err) {
        console.warn("Admin: couldn't shrink image, uploading as is", err);
        return file;
    }
}

// An image as a JPEG whose long edge is at most `maxEdge` px (on white, for
// transparent PNGs). Throws if the browser can't decode it (e.g. HEIC).
async function resizeToJpeg(blob, maxEdge, quality) {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    context.fillStyle = "#FFFFFF";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

// "Edit details" and "Delete" for an entry, next to its stage buttons (or
// above the details for feedback). Feedback can only be deleted, and only
// admins can delete.
function entryTools(tab, entry, errorText) {
    const tools = [];
    if (entry.ticketId) return installTools(entry, errorText);
    if (can(tab, "delete")) tools.push(deleteButton(tab, entry, errorText));
    if (EDIT_FIELDS[tab] && can(tab, "edit")) {
        const edit = el("button", "admin-action admin-edit-btn");
        edit.type = "button";
        edit.append(el("span", "material-symbols-rounded", "edit"), "Edit details");
        edit.addEventListener("click", () => showEditForm(tab, entry));
        tools.push(edit);
    }
    return tools;
}

function deleteButton(tab, entry, errorText) {
    const remove = el("button", "admin-action admin-action-danger");
    remove.type = "button";
    remove.append(el("span", "material-symbols-rounded", "delete"), "Delete");
    remove.addEventListener("click", async () => {
        const jobs = jobsIn(tab, entry);
        const more = jobs.length - 1;
        const files = tab === "visits" || tab === "waitlist" ? jobs.reduce((n, job) => n + serialList(job.attachments).length + serialList(job.roofPhotos).length + quoteList(job).length, 0) : 0;
        const what = `${TABS[tab].label.toLowerCase()} from ${entry.name || entry.clientName || entry.fullName || "this client"}`;
        if (!confirm(`Delete this ${what}?${more ? ` All ${jobs.length} of their installs go with it. To delete just one, open its tab first.` : ""}${files ? ` Its ${plural(files, ["attachment", "attachments"])} will be deleted too.` : ""} It's removed from Firebase for good and can't be undone.`)) return;
        remove.disabled = true;
        errorText.textContent = "";
        try {
            await deleteEntry(tab, entry);
            selected = null;
            await loadSubmissions();
            closeEntry();
        } catch (err) {
            console.error("Admin: delete failed", err);
            errorText.textContent = err.code === "permission-denied"
                ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
                : "Couldn't delete. Check your connection and try again.";
            remove.disabled = false;
        }
    });
    return remove;
}

// A sign-up's bill still linked from its Ocular Visits entry: kept when the
// sign-up is deleted.
const linkedToVisit = (tab, entry, path) => tab === "waitlist"
    && data.visits.some((v) => serialList(v.attachments).includes(path));

// Deletes the entry, then (visit requests, waitlist sign-ups, checklists) its
// uploaded files, but not files linked from another entry (linkedFile). A file
// that's already gone is fine.
async function deleteEntry(tab, entry) {
    // A client's further installs go with their ticket, with their files.
    const further = tab === "visits" ? await installsOnTicket(entry.id) : [];
    if (further.length) {
        const batch = firestore.writeBatch(db);
        batch.delete(firestore.doc(db, TABS[tab].collection, entry.id));
        for (const i of further) batch.delete(firestore.doc(db, "visitInstalls", i.id));
        await batch.commit();
    } else {
        await firestore.deleteDoc(firestore.doc(db, TABS[tab].collection, entry.id));
    }
    // Copies kept for undoing a combine (Alerts) go with the client.
    if (tab === "visits") {
        await Promise.all(serialList(entry.mergedIds).map((id) => firestore.deleteDoc(firestore.doc(db, "visitMerges", id))
            .catch((err) => console.warn("Admin: couldn't delete a combined entry's copy", id, err))));
    }
    // A visit request's roof screenshots (roofPhotos) go with it too.
    const paths = tab === "visits" || tab === "waitlist" ? [...serialList(entry.attachments), ...serialList(entry.roofPhotos), ...quoteList(entry).map((q) => q.path),
        ...further.flatMap((i) => [...serialList(i.attachments), ...quoteList(i).map((q) => q.path)])].filter((path) => !linkedFile(tab, entry, path) && !linkedToVisit(tab, entry, path))
        : tab === "checklists" ? checklistPhotoPaths(entry) : [];
    if (paths.length) {
        const { storageSdk, storage } = await loadStorage();
        await Promise.all(paths.map((path) => storageSdk.deleteObject(storageSdk.ref(storage, path)).catch((err) => {
            if (err.code !== "storage/object-not-found") console.warn("Admin: couldn't delete attachment", path, err);
        })));
    }
}

// The edit form in the detail pane (top of the page on phones), like the
// install form.
// `entry` null: add a new one by hand (admins and the team account), e.g.
// from a phone call. It's saved at the New stage, marked as added on the
// admin page (isValidStaffVisit / isValidStaffWaitlist in /firestore.rules).
function showEditForm(tab, entry) {
    formOpen = true;
    selected = entry ? { tab, id: entry.id } : null;
    setBackButton();
    detailPane.querySelector(".admin-detail-kind").textContent = `${entry ? "Edit" : "New"} ${TABS[tab].label.toLowerCase()}`;
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", entry ? entry.name || "(no name)" : tab === "visits" ? "Add an ocular visit request" : "Add a waitlist sign-up"),
        el("span", "admin-entry-meta", !entry
            ? tab === "visits"
                ? "For a client who called, messaged or walked in. Add their bills if you have them."
                : "For someone who asked to join the waitlist by phone or message."
            : tab === "visits"
                ? "Correct the client's details, or add their electricity bills, then save."
                : "Correct the contact details, or change the order (e.g. move them to another system), then save."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(editForm(tab, entry));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

// A file dropped anywhere but the attachments area would make the browser
// open it and leave the page (losing unsaved edits), so ignore those drops.
for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, (e) => {
        if (e.dataTransfer && [...e.dataTransfer.types].includes("Files") && !e.target.closest(".admin-edit-files")) {
            e.preventDefault();
            if (type === "dragover") e.dataTransfer.dropEffect = "none";
        }
    });
}

// The attachments part of a form: keep or remove the saved files (`kept`, a
// list of paths it edits), add new ones (`added`), picked or dropped.
function filesField(kept, added, noun, showError) {
    const savedCount = kept.length;
    const box = el("div", "admin-field admin-install-wide admin-edit-files");
    const list = el("ul", "admin-edit-file-list");
    const picker = el("input");
    picker.type = "file";
    picker.multiple = true;
    picker.accept = "image/*,application/pdf";
    picker.hidden = true;
    const add = el("button", "admin-action");
    add.type = "button";
    add.append(el("span", "material-symbols-rounded", "upload_file"), "Add files");
    add.addEventListener("click", () => picker.click());
    const note = el("span", "admin-serial-summary");

    const row = (name, detail, onRemove, isNew) => {
        const item = el("li", isNew ? "admin-edit-file is-new" : "admin-edit-file");
        item.append(
            el("span", "material-symbols-rounded", /\.pdf$/i.test(name) ? "picture_as_pdf" : "image"),
            el("span", "admin-edit-file-name", name),
            el("span", "admin-edit-file-detail", detail),
        );
        const x = el("button", "admin-edit-file-remove");
        x.type = "button";
        x.setAttribute("aria-label", `Remove ${name}`);
        x.append(el("span", "material-symbols-rounded", "close"));
        x.addEventListener("click", onRemove);
        item.append(x);
        return item;
    };
    const refreshFiles = () => {
        list.replaceChildren(
            ...kept.map((path, i) => row(path.split("/").pop(), "Saved", () => { kept.splice(i, 1); refreshFiles(); })),
            ...added.map((file, i) => row(file.name, `New · ${formatSize(file.size)}`, () => { added.splice(i, 1); refreshFiles(); }, true)),
        );
        const total = kept.length + added.length;
        const removed = savedCount - kept.length;
        note.textContent = `${plural(total, ["file", "files"])} (up to ${MAX_ATTACHMENTS})`
            + (added.length ? ` · ${added.length} to upload` : "")
            + (removed ? ` · ${removed} to delete when you save` : "");
        add.disabled = total >= MAX_ATTACHMENTS;
    };
    // Picked or dropped files: checked, large photos shrunk, then listed.
    const addFiles = async (files) => {
        showError("");
        const room = MAX_ATTACHMENTS - kept.length - added.length;
        if (files.length > room) showError(`Only ${room} more ${room === 1 ? "file fits" : "files fit"}; the rest were left out.`);
        for (const file of files.slice(0, Math.max(0, room))) {
            if (!ACCEPTED_TYPE.test(fileType(file))) { showError(`${file.name}: only images or PDF files can be added.`); continue; }
            const prepared = await shrinkImage(file);
            if (prepared.size > MAX_FILE_BYTES) { showError(`${file.name} is over 10 MB.`); continue; }
            added.push(prepared);
        }
        refreshFiles();
    };
    picker.addEventListener("change", () => {
        const files = [...picker.files];
        picker.value = "";
        addFiles(files);
    });

    // Drag and drop onto the attachments area.
    const drop = el("div", "admin-edit-drop");
    drop.append(
        el("span", "material-symbols-rounded", "cloud_upload"),
        el("span", "admin-edit-drop-text", "Drag images or PDFs here, or"),
        add,
    );
    let depth = 0;
    box.addEventListener("dragenter", (e) => {
        if (![...e.dataTransfer.types].includes("Files")) return;
        e.preventDefault();
        depth++;
        box.classList.add("dragging");
    });
    box.addEventListener("dragover", (e) => {
        if (![...e.dataTransfer.types].includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = add.disabled ? "none" : "copy";
    });
    box.addEventListener("dragleave", () => {
        depth = Math.max(0, depth - 1);
        if (!depth) box.classList.remove("dragging");
    });
    box.addEventListener("drop", (e) => {
        e.preventDefault();
        depth = 0;
        box.classList.remove("dragging");
        if (add.disabled) {
            showError(`This ${noun} already has ${MAX_ATTACHMENTS} files. Remove one to add another.`);
            return;
        }
        addFiles([...e.dataTransfer.files]);
    });
    box.append(el("span", "admin-label", "Attachments (e.g. the latest electricity bill)"), list, drop, picker, note);
    refreshFiles();
    return box;
}

function editForm(tab, entry) {
    const form = el("form", "admin-install-form admin-edit-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const inputs = {};

    for (const spec of EDIT_FIELDS[tab]) {
        const wrap = el("label", spec.wide ? "admin-field admin-install-wide" : "admin-field");
        const current = entry && typeof entry[spec.name] === "string" ? entry[spec.name] : "";
        let input;
        if (spec.options) {
            input = el("select", "admin-select");
            const values = spec.options.includes(current) ? spec.options : [...spec.options, current];
            for (const value of values) {
                const option = el("option", "", value || spec.blank || "—");
                option.value = value;
                input.append(option);
            }
            input.value = current || spec.options[0];
        } else if (spec.textarea) {
            input = el("textarea");
            input.rows = 4;
            input.value = current;
        } else {
            input = el("input");
            input.type = spec.type || "text";
            input.value = current;
        }
        input.name = spec.name;
        if (spec.max) input.maxLength = spec.max;
        wrap.append(el("span", "admin-label", spec.required ? `${spec.label} *` : spec.label), input);
        grid.append(wrap);
        inputs[spec.name] = input;
    }

    // Attachments (visit requests and waitlist sign-ups, e.g. a bill the client
    // sent us): keep / remove the current files, add new ones (images or PDFs,
    // up to MAX_ATTACHMENTS in all).
    const kept = hasAttachments(tab) ? [...serialList(entry && entry.attachments)] : null;
    const added = [];
    if (kept) {
        const noun = tab === "visits" ? "request" : "sign-up";
        grid.append(filesField(kept, added, noun, (text) => { error.textContent = text; }));
    }

    const actions = el("div", "admin-install-form-actions");
    const error = el("p", "admin-action-error admin-install-error");
    error.setAttribute("role", "alert");
    const cancel = el("button", "admin-action");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => (entry ? showEntry(tab, entry.id) : closeEntry()));
    const save = el("button", "admin-action admin-action-primary");
    save.type = "submit";
    const saveLabel = entry ? "Save changes" : tab === "visits" ? "Add visit request" : "Add sign-up";
    save.append(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
    actions.append(error, cancel, save);
    // A waitlist sign-up's order: a new one needs it, and an existing one can
    // be changed or moved to another system (e.g. from the MAU5000 Elite to
    // the SigenStor Neo). Not offered for a sign-up whose system isn't listed.
    const order = tab === "waitlist" && (!entry || WAITLIST_SYSTEMS[entry.system]) ? waitlistOrderFields(grid, entry) : null;
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const values = {};
        for (const spec of EDIT_FIELDS[tab]) {
            let value = inputs[spec.name].value.trim();
            if (spec.upper) value = value.toUpperCase();
            if (spec.required && !value) {
                error.textContent = `Enter the ${spec.label.toLowerCase()}.`;
                inputs[spec.name].focus();
                return;
            }
            if (value && spec.min && value.length < spec.min) {
                error.textContent = `The ${spec.label.toLowerCase()} looks too short.`;
                inputs[spec.name].focus();
                return;
            }
            if (spec.name === "phone" && value && !/^[0-9+()\-\s]{7,30}$/.test(value)) {
                error.textContent = "Enter a valid phone number.";
                inputs.phone.focus();
                return;
            }
            // A referral code must be a sales team code (saved in its official
            // spelling); an older unknown code left unchanged is kept.
            if (spec.name === "referralCode" && value) {
                const person = findReferrer(value);
                if (person) value = person.code;
                else if (value !== (entry ? (entry.referralCode || "").trim().toUpperCase() : "")) {
                    error.textContent = "That referral code doesn't exist. Check it against the sales team's codes, or leave it blank.";
                    inputs.referralCode.focus();
                    return;
                }
            }
            if (spec.name === "name") value = tidyName(value);
            if (spec.name === "address") value = tidyAddress(value);
            values[spec.name] = value;
        }
        if (tab === "visits" && !values.product) values.product = "Not sure yet";
        if (tab === "visits" && !values.preferredTime) values.preferredTime = "Any time";
        let orderValues = null;
        if (order) {
            orderValues = order.read();
            if (orderValues.problem) {
                error.textContent = orderValues.problem;
                return;
            }
            // An edit saves the order only when it changed, with the system
            // it was moved from.
            if (entry && orderChanged(entry, orderValues)) {
                values.system = orderValues.system;
                values.quantities = orderValues.quantities;
                values.estimatedTotal = orderValues.estimatedTotal;
                if (orderValues.system !== entry.system) values.previousSystem = entry.system;
            }
        }

        save.disabled = true;
        cancel.disabled = true;
        save.replaceChildren(el("span", "material-symbols-rounded", "hourglass_top"), added.length ? "Uploading…" : "Saving…");
        try {
            const id = entry ? entry.id : await saveNewEntry(tab, values, added, orderValues);
            if (entry) await saveEdit(tab, entry, values, kept, added);
            formOpen = false;
            selected = { tab, id };
            await loadSubmissions();
        } catch (err) {
            console.error("Admin: saving edit failed", err);
            error.textContent = err.code === "permission-denied" || (err.code || "").startsWith("storage/unauthorized")
                ? "Permission denied. Publish the latest /firestore.rules and /storage.rules in the Firebase console."
                : "Couldn't save. Check your connection and try again.";
            save.disabled = false;
            cancel.disabled = false;
            save.replaceChildren(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
        }
    });
    return form;
}

// ----- a client's further installs: add, edit, delete

// "Edit install" and "Delete install", beside a further install's stage
// buttons. The client's own details are edited on Install 1.
function installTools(job, errorText) {
    const tools = [];
    if (can("visits", "delete")) {
        const remove = el("button", "admin-action admin-action-danger");
        remove.type = "button";
        remove.append(el("span", "material-symbols-rounded", "delete"), "Delete install");
        remove.addEventListener("click", async () => {
            const files = [...serialList(job.attachments), ...quoteList(job).map((q) => q.path)];
            if (!confirm(`Delete ${installLabel(job)} of ${job.name || "this client"}?${files.length ? ` Its ${plural(files.length, ["file", "files"])} will be deleted too.` : ""} Their other installs stay. This can't be undone.`)) return;
            remove.disabled = true;
            errorText.textContent = "";
            try {
                await firestore.deleteDoc(entryRef("visits", job));
                await deleteInstallFiles(job, files);
                openJob = { visitId: "", id: "" };
                await loadSubmissions({ quiet: true });
            } catch (err) {
                console.error("Admin: deleting an install failed", err);
                errorText.textContent = err.code === "permission-denied"
                    ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
                    : "Couldn't delete. Check your connection and try again.";
                remove.disabled = false;
            }
        });
        tools.push(remove);
    }
    if (can("visits", "edit")) {
        const edit = el("button", "admin-action admin-edit-btn");
        edit.type = "button";
        edit.append(el("span", "material-symbols-rounded", "edit"), "Edit install");
        edit.addEventListener("click", () => showInstallTicketForm(data.visits.find((v) => v.id === job.ticketId) || job, job));
        tools.push(edit);
    }
    return tools;
}

// Files belonging to another entry (linkedFile) are left in Storage.
async function deleteInstallFiles(job, paths) {
    const own = paths.filter((path) => !linkedFile("visits", job, path));
    if (!own.length) return;
    const { storageSdk, storage } = await loadStorage();
    await Promise.all(own.map((path) => storageSdk.deleteObject(storageSdk.ref(storage, path)).catch((err) => {
        if (err.code !== "storage/object-not-found") console.warn("Admin: couldn't delete an install's file", path, err);
    })));
}

// "Add install" on a client's ticket `v`, or (with `job`) "Edit install".
function showInstallTicketForm(v, job = null) {
    formOpen = true;
    selected = { tab: "visits", id: v.id };
    setBackButton();
    detailPane.querySelector(".admin-detail-kind").textContent = job ? "Edit install" : "New install";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", `${job ? installLabel(job) : `Install ${jobsOf(v).length + 1}`} · ${v.name || "(no name)"}`),
        el("span", "admin-entry-meta", job
            ? "Its address, roof pin and files. The client's other details are edited on Install 1."
            : "Another install for this client, with its own stages and quotations. It starts at New."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(installTicketForm(v, job));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    detailPane.scrollTop = 0;
    markSelected();
}

function installTicketForm(v, job) {
    const form = el("form", "admin-install-form admin-edit-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const error = el("p", "admin-action-error admin-install-error");
    error.setAttribute("role", "alert");

    const addressWrap = el("label", "admin-field admin-install-wide");
    const address = el("input");
    address.type = "text";
    address.name = "address";
    address.maxLength = 300;
    address.value = (job || v).address || "";
    addressWrap.append(el("span", "admin-label", "Address *"), address);

    // A new install starts on the ticket's own pin while the address is the same.
    const roof = roofPinField(address, hasRoofPin(job || v) ? (job || v).roofPin : null, job ? null : v.addressPlace);
    const kept = [...serialList(job && job.attachments)];
    const added = [];
    grid.append(addressWrap, roof.box, filesField(kept, added, "install", (text) => { error.textContent = text; }));

    const actions = el("div", "admin-install-form-actions");
    const cancel = el("button", "admin-action", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => showEntry("visits", v.id));
    const save = el("button", "admin-action admin-action-primary");
    save.type = "submit";
    const saveLabel = job ? "Save changes" : "Add install";
    save.append(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
    actions.append(error, cancel, save);
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (save.disabled) return;
        error.textContent = "";
        const text = tidyAddress(address.value.trim());
        if (text.length < 3) {
            error.textContent = text ? "The address looks too short." : "Enter the address.";
            address.focus();
            return;
        }
        const pin = roof.read();
        const email = auth.currentUser.email;
        save.disabled = true;
        cancel.disabled = true;
        save.replaceChildren(el("span", "material-symbols-rounded", "hourglass_top"), added.length ? "Uploading…" : "Saving…");
        let uploaded = [];
        let saved = false;
        try {
            // Files go in the ticket's folder, as Install 1's do.
            uploaded = await uploadEntryFiles("visits", v.id, added);
            const ref = job ? entryRef("visits", job) : firestore.doc(firestore.collection(db, "visitInstalls"));
            const fields = { address: text, attachments: [...kept, ...uploaded] };
            if (job) {
                await firestore.updateDoc(ref, {
                    ...fields, roofPin: pin || firestore.deleteField(), editedAt: firestore.serverTimestamp(), editedBy: email,
                });
                saved = true;
                await deleteInstallFiles(job, serialList(job.attachments).filter((path) => !kept.includes(path)));
            } else {
                await firestore.setDoc(ref, {
                    visitId: v.id, ...fields, ...(pin ? { roofPin: pin } : {}),
                    stage: "new", createdAt: firestore.serverTimestamp(), createdBy: email,
                });
            }
            openJob = { visitId: v.id, id: ref.id };
            formOpen = false;
            selected = { tab: "visits", id: v.id };
            await loadSubmissions({ quiet: true });
        } catch (err) {
            console.error("Admin: saving an install failed", err);
            // Nothing points to what was just uploaded.
            if (!saved) await deleteInstallFiles({ id: v.id }, uploaded).catch(() => {});
            error.textContent = err.code === "permission-denied" || (err.code || "").startsWith("storage/unauthorized")
                ? "Permission denied. Publish the latest /firestore.rules and /storage.rules in the Firebase console."
                : "Couldn't save. Check your connection and try again.";
            save.disabled = false;
            cancel.disabled = false;
            save.replaceChildren(el("span", "material-symbols-rounded", "check_circle"), saveLabel);
        }
    });
    return form;
}

// Pin the roof (optional), like the Schedule a Visit form: the pin stays in the
// middle and the map moves under it. Dragging the map, clicking a spot or "The
// pin is on the roof" pins it; "Remove pin" clears it. Changing the address
// moves the map there and clears the pin. read() gives { lat, lng, adjusted }
// or null.
function roofPinField(address, saved, place) {
    const box = el("div", "admin-field admin-install-wide admin-roof-field");
    const wrap = el("div", "admin-roof-map-wrap");
    const mapEl = el("div", "admin-roof-map");
    wrap.append(mapEl, el("span", "material-symbols-rounded admin-roof-pin", "location_on"));
    const status = el("span", "admin-serial-summary");
    status.setAttribute("role", "status");
    const confirmPin = el("button", "admin-action", "The pin is on the roof");
    confirmPin.type = "button";
    const clear = el("button", "admin-action", "Remove pin");
    clear.type = "button";
    const tools = el("div", "admin-roof-tools");
    tools.append(status, confirmPin, clear);
    box.append(el("span", "admin-label", "Roof location"), wrap, tools);

    let map = null;
    let pin = saved ? { ...saved } : null;
    let lookedUp = address.value.trim();
    const opened = lookedUp;
    let lookup = 0;

    const draw = (text) => {
        status.textContent = text || (pin ? "Roof pinned." : "No pin yet. Move the map until the pin is on the roof.");
        confirmPin.hidden = !map || Boolean(pin);
        clear.hidden = !pin;
    };
    const pinHere = () => {
        const at = map.getCenter();
        pin = { lat: at.lat(), lng: at.lng(), adjusted: true };
        draw();
    };
    const find = async (text) => {
        const mine = ++lookup;
        if (!map || !text) return;
        try {
            const { Place } = await window.google.maps.importLibrary("places");
            const { places } = await Place.searchByText({ textQuery: text, fields: ["location"], region: "ph", maxResultCount: 1 });
            // They moved the map or changed the address meanwhile.
            if (mine !== lookup || pin) return;
            if (!places.length || !places[0].location) {
                draw("That address wasn't found on the map. Move the map to the roof by hand.");
                return;
            }
            map.setCenter(places[0].location);
            map.setZoom(19);
        } catch (err) {
            console.warn("Admin: couldn't find the address on the map", err);
        }
    };

    confirmPin.addEventListener("click", pinHere);
    clear.addEventListener("click", () => { pin = null; draw(); });
    address.addEventListener("change", () => {
        const text = address.value.trim();
        if (text === lookedUp) return;
        lookedUp = text;
        pin = null;
        draw();
        find(text);
    });

    (async () => {
        if (!GOOGLE_MAPS_API_KEY || GOOGLE_MAPS_API_KEY.startsWith("YOUR_")) throw new Error("No Google Maps key");
        const { Map } = await loadMaps();
        const start = pin || (place && Number.isFinite(place.lat) && Number.isFinite(place.lng) ? place : null);
        map = new Map(mapEl, {
            center: start ? { lat: start.lat, lng: start.lng } : { lat: 12.6, lng: 122.2 },
            zoom: start ? 19 : 5,
            mapTypeId: "satellite",
            tilt: 0,
            disableDefaultUI: true,
            zoomControl: true,
            clickableIcons: false,
            // Scrolling the form past the map doesn't zoom it.
            gestureHandling: desktop.matches ? "cooperative" : "greedy",
        });
        map.addListener("dragend", pinHere);
        map.addListener("click", (e) => { map.setCenter(e.latLng); pinHere(); });
        draw();
        // The address may have been changed while the map loaded.
        if (!pin && (!start || address.value.trim() !== opened)) find(address.value.trim());
    })().catch((err) => {
        console.warn("Admin: the roof map couldn't load", err);
        wrap.hidden = true;
        draw(pin ? "Roof pinned. The map couldn't load." : "The map couldn't load, so the roof can't be pinned now.");
    });
    draw("Loading the map…");
    return { box, read: () => pin };
}

// Tabs whose entries keep files in `attachments` (Storage folder named after
// the collection), which the edit and add forms can manage.
function hasAttachments(tab) {
    return tab === "visits" || tab === "waitlist";
}

// Uploads files added on the admin page into the entry's folder.
async function uploadEntryFiles(tab, id, files) {
    const uploaded = [];
    if (!files.length) return uploaded;
    const { storageSdk, storage } = await loadStorage();
    const stamp = Date.now();
    for (const [i, file] of files.entries()) {
        const path = `${TABS[tab].collection}/${id}/admin-${stamp}-${i + 1}-${safeFileName(file.name)}`;
        await storageSdk.uploadBytes(storageSdk.ref(storage, path), file, { contentType: fileType(file) });
        uploaded.push(path);
    }
    return uploaded;
}

// Uploads new files, saves the entry, then deletes the files that were
// removed (only once the entry no longer lists them).
async function saveEdit(tab, entry, values, kept, added) {
    const update = { ...values, editedAt: firestore.serverTimestamp(), editedBy: auth.currentUser.email };
    // A changed address no longer matches its Google Maps place.
    if (entry && entry.addressPlace && values.address !== undefined && values.address !== entry.address) update.addressPlace = firestore.deleteField();
    let removed = [];
    if (hasAttachments(tab)) {
        const uploaded = await uploadEntryFiles(tab, entry.id, added);
        removed = serialList(entry.attachments).filter((path) => !kept.includes(path));
        // Waitlist: only when the files changed, so a sign-up that never had
        // any doesn't gain an empty list.
        if (tab === "visits" || uploaded.length || removed.length) update.attachments = [...kept, ...uploaded];
        // Unlinked files that belong to another entry stay in Storage.
        removed = removed.filter((path) => !linkedFile(tab, entry, path) && !linkedToVisit(tab, entry, path));
    }
    await firestore.updateDoc(firestore.doc(db, TABS[tab].collection, entry.id), update);
    if (removed.length) {
        const { storageSdk, storage } = await loadStorage();
        await Promise.all(removed.map((path) => storageSdk.deleteObject(storageSdk.ref(storage, path)).catch((err) => {
            if (err.code !== "storage/object-not-found") console.warn("Admin: couldn't delete removed attachment", path, err);
        })));
    }
}


// Starting prices for a new waitlist sign-up's estimate, per system (unit,
// then its battery). Keep in sync with the data-price values in
// join-waitlist/index.html, and the limits with waitlist-form.js and the rule.
// The SigenStor Neo is coming soon: units only (battery null) and no price
// yet (0), so its estimate is 0.
const WAITLIST_SYSTEMS = {
    "MSU4000 Elite": { unit: ["MSU4000 Elite", 250000], battery: ["B4000 Elite", 90000] },
    // Retired: not offered in Add sign-up, only in Edit details for a sign-up
    // still on it (so it can be moved to another system).
    "MAU5000 Elite": { unit: ["MAU5000 Elite", 150000], battery: ["B5000 Elite", 100000], retired: true },
    // Comes with a 12 kW inverter and 15 kWh; extra 7.5 kWh batteries are 1-4
    // per unit, or up to 100 on their own (isSigenQty() in the rules).
    "SigenStor Neo": { unit: ["SigenStor Neo", 0], battery: ["Sigen Battery 7.5 kWh", 0], batteryLabel: "Extra 7.5 kWh batteries", perUnit: 4, alone: 100 },
    // Power Pack reservations (reserve-power-pack/): Basic and DIY Kit, each
    // 1-10 and independent of each other (`kit`: no per-unit battery limit).
    // Prices: keep in step with that form's data-price and the Power Pack page.
    "Power Pack": { unit: ["Power Pack", 50000], battery: ["Power Pack DIY Kit", 70000], kit: true },
};
const WAITLIST_MAX_UNITS = 10;
const WAITLIST_BATTERIES_PER_UNIT = 4;

// Whether the order picked in Edit details differs from the saved one.
function orderChanged(entry, order) {
    const saved = entry.quantities && typeof entry.quantities === "object" ? entry.quantities : {};
    const keys = new Set([...Object.keys(saved), ...Object.keys(order.quantities)]);
    return order.system !== entry.system || [...keys].some((k) => Number(saved[k] || 0) !== Number(order.quantities[k] || 0));
}

// System, units and batteries for a sign-up, with the running estimate: a new
// one (Add sign-up), or an existing one's order to change (Edit details).
function waitlistOrderFields(grid, entry = null) {
    const box = el("div", "admin-field admin-install-wide admin-waitlist-order");
    const system = el("select", "admin-select");
    for (const key of Object.keys(WAITLIST_SYSTEMS)) {
        if (WAITLIST_SYSTEMS[key].retired && !(entry && entry.system === key)) continue;
        const option = el("option", "", WAITLIST_SYSTEMS[key].kit ? `${key} reservation` : `${key} system`);
        option.value = key;
        system.append(option);
    }
    const number = (label) => {
        const wrap = el("label", "admin-field");
        const input = el("input");
        input.type = "number";
        input.min = "0";
        input.step = "1";
        input.inputMode = "numeric";
        input.value = "0";
        const name = el("span", "admin-label", label);
        wrap.append(name, input);
        return { wrap, input, name };
    };
    const units = number("Units");
    const batteries = number("Batteries");
    units.input.value = "1";
    if (entry) {
        const saved = entry.quantities && typeof entry.quantities === "object" ? entry.quantities : {};
        const { unit, battery } = WAITLIST_SYSTEMS[entry.system];
        system.value = entry.system;
        units.input.value = String(Number(saved[unit[0]]) || 0);
        batteries.input.value = String(battery ? Number(saved[battery[0]]) || 0 : 0);
    }
    const row = el("div", "admin-waitlist-order-row");
    row.append(units.wrap, batteries.wrap);
    const estimate = el("span", "admin-serial-summary");
    const systemWrap = el("label", "admin-field");
    systemWrap.append(el("span", "admin-label", "System *"), system);
    box.append(el("span", "admin-label", "Order"), systemWrap, row, estimate);
    grid.prepend(box);

    const peso = (n) => `₱${n.toLocaleString()}`;
    function read() {
        const { unit, battery, kit, perUnit = WAITLIST_BATTERIES_PER_UNIT, alone = WAITLIST_BATTERIES_PER_UNIT } = WAITLIST_SYSTEMS[system.value];
        const u = Number(units.input.value);
        const b = battery ? Number(batteries.input.value) : 0;
        let problem = "";
        if (!Number.isInteger(u) || u < 0 || u > WAITLIST_MAX_UNITS) problem = `Units must be a whole number from 0 to ${WAITLIST_MAX_UNITS}.`;
        else if (kit && (!Number.isInteger(b) || b < 0 || b > WAITLIST_MAX_UNITS)) problem = `Each option must be a whole number from 0 to ${WAITLIST_MAX_UNITS}.`;
        else if (kit && !u && !b) problem = "Add at least one Power Pack.";
        else if (kit) problem = "";
        else if (!Number.isInteger(b) || b < 0 || b > (u > 0 ? perUnit * u : alone)) problem = u > 0
            ? `Batteries must be a whole number up to ${perUnit * u} (${perUnit} per unit).`
            : `Batteries must be a whole number up to ${alone} when no unit is ordered.`;
        else if (!u && !b) problem = "Add at least one unit or battery.";
        const quantities = {};
        if (u > 0) quantities[unit[0]] = u;
        if (b > 0) quantities[battery[0]] = b;
        return { problem, system: system.value, quantities, estimatedTotal: (u || 0) * unit[1] + (battery ? (b || 0) * battery[1] : 0) };
    }
    function update() {
        const { unit, battery, kit } = WAITLIST_SYSTEMS[system.value];
        units.name.textContent = kit ? `Basic: ${unit[0]} (${peso(unit[1])} each)`
            : unit[1] ? `${unit[0]} units (${peso(unit[1])} each)` : `${unit[0]} units (price to be announced)`;
        batteries.wrap.hidden = !battery;
        // `batteryLabel`: a shorter name for the field, e.g. "Extra 7.5 kWh batteries".
        const batteryName = WAITLIST_SYSTEMS[system.value].batteryLabel || `${battery ? battery[0] : ""} batteries`;
        if (battery) batteries.name.textContent = kit ? `${battery[0]} (${peso(battery[1])} each)`
            : battery[1] ? `${batteryName} (${peso(battery[1])} each)` : `${batteryName} (price to be announced)`;
        // Only problems show here; the estimate isn't shown (it's still saved
        // with the order), at the owner's request (2026-12-21).
        const r = read();
        estimate.textContent = r.problem;
        estimate.hidden = !r.problem;
        estimate.classList.toggle("bad", Boolean(r.problem));
    }
    for (const node of [system, units.input, batteries.input]) node.addEventListener("input", update);
    update();
    return { read };
}

// Saves a visit request or waitlist sign-up added by hand: uploads its files
// first, then creates it at the New stage.
async function saveNewEntry(tab, values, added, order) {
    const ref = firestore.doc(firestore.collection(db, TABS[tab].collection));
    const entry = {
        ...values,
        consent: false,
        sourcePage: "Admin page",
        status: "new",
        createdAt: firestore.serverTimestamp(),
        source: "admin",
        createdBy: currentEmail,
    };
    const uploaded = await uploadEntryFiles(tab, ref.id, added);
    if (tab === "visits") {
        entry.attachments = uploaded;
    } else {
        delete order.problem;
        Object.assign(entry, order);
        if (uploaded.length) entry.attachments = uploaded;
    }
    await firestore.setDoc(ref, entry);
    return ref.id;
}

// "Details edited Oct 4, 2026, 2:05 PM by …", on entries an admin corrected.
function editedRow(entry) {
    return detailRow("Details edited", `${formatDate(toDate(entry.editedAt))}${entry.editedBy ? ` by ${entry.editedBy}` : ""}`, { wide: true });
}

// ------------------------------------------------------------ detail pane

// Desktop: a clicked sidebar entry opens in the right-hand pane in place of
// the overview. It's a fresh render of the same <details>, kept open, so the
// done/contacted toggle and attachments work just as they do inline.
function showEntry(tab, id) {
    const entry = data[tab].find((e) => e.id === id);
    if (!entry) {
        closeEntry();
        return;
    }
    // Another client starts on their own first tab (shownJob()), then stays on it.
    if (tab === "visits" && openJob.visitId !== id) openJob = { visitId: id, id: shownJob(entry).id };
    const sameEntry = selected && selected.tab === tab && selected.id === id && !formOpen;
    selected = { tab, id };
    formOpen = false;
    itemFormOpen = false;
    setBackButton();

    const details = renderEntry(tab, entry);
    details.classList.add("admin-entry-full");
    details.open = true;
    detailPane.querySelector(".admin-detail-kind").textContent = TABS[tab].label;
    // The pinned header shows the summary line (name, tags, details, date);
    // the entry's own summary is hidden in the pane. Inventory items skip it:
    // their photo, name and category already lead the pane (itemGallery()),
    // and the stock panel shows the count and status.
    detailPane.querySelector(".admin-detail-title").replaceChildren(
        ...[...(tab === "inventory" ? [] : details.querySelector("summary").children)]
            // The quick − / + stays in the list (a copy wouldn't work).
            .filter((child) => !child.classList.contains("admin-chevron") && !child.classList.contains("admin-inv-quick"))
            .map((child) => child.cloneNode(true)),
    );
    detailPane.querySelector(".admin-detail-body").replaceChildren(details);
    hydrateThumbs(detailPane.querySelector(".admin-detail-title"));
    overview.hidden = true;
    const wasShown = !detailPane.hidden;
    detailPane.hidden = false;
    const sheet = opensInSheet(tab);
    detailPane.classList.toggle("admin-sheet", sheet);
    // A different entry starts at the top; a refresh of the same one stays put.
    if (!sameEntry) {
        mainArea.scrollTop = 0;
        detailPane.scrollTop = 0;
    }
    if (sheet && !wasShown) slideSheet(true);
    markSelected();
}

// ---- Phones: Ocular Visits and Waitlist entries open as a full-screen sheet
// (2026-12-21, at the owner's request), not in place in the list. It's the
// same detail pane as on desktop, fixed over the page (.admin-sheet), sliding
// up when it opens and down when its X (the pane's back button) or Escape
// closes it. Edit details opens inside it. The sheet class goes whenever the
// pane is hidden, so a form opened later from the list isn't a sheet.
const SHEET_TABS = new Set(["visits", "waitlist"]);
const SHEET_MS = 320;

function opensInSheet(tab) {
    return !desktop.matches && SHEET_TABS.has(tab);
}

function sheetOpen() {
    return detailPane.classList.contains("admin-sheet") && !detailPane.hidden;
}

function slideSheet(open) {
    if (reduceMotion.matches) return Promise.resolve();
    const anim = detailPane.animate(
        { transform: open ? ["translateY(100%)", "translateY(0)"] : ["translateY(0)", "translateY(100%)"] },
        { duration: SHEET_MS, easing: open ? "cubic-bezier(0.2, 0.8, 0.2, 1)" : "cubic-bezier(0.4, 0, 1, 1)", fill: open ? "none" : "forwards" },
    );
    return anim.finished.catch(() => {}).then(() => anim);
}

let sheetClosing = false;
async function closeSheet() {
    if (sheetClosing) return;
    sheetClosing = true;
    const anim = await slideSheet(false);
    sheetClosing = false;
    closeEntry();
    if (anim) anim.cancel();
}

new MutationObserver(() => {
    if (detailPane.hidden) detailPane.classList.remove("admin-sheet");
}).observe(detailPane, { attributes: true, attributeFilter: ["hidden"] });

document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sheetOpen() && !document.querySelector("dialog[open]") && !e.defaultPrevented) closeSheet();
});

// A user's right-hand pane when nothing is open, if the page has one: the add
// form or summary it starts on. [icon, back button label, show it], or null
// ("Select an entry" on desktop, just the list on phones).
function userHome(tab) {
    if (tab === "installs" && can("installs", "edit")) return ["add", "New installation", () => showInstallForm(null)];
    if (tab === "checklists" && can("checklists", "edit")) return ["add_task", "New checklist", () => showChecklistForm(null)];
    if (tab === "inventory") return ["inventory_2", "Stock on hand", showInventoryHome];
    if (tab === "wishlist" && can("wishlist", "edit")) return ["add", "Add to wishlist", () => showWishForm(null)];
    return null;
}

function showUserHome() {
    const home = userHome(activeTab);
    if (home) home[2]();
    else closeEntry();
}

function closeEntry() {
    // A user's page may start on its own pane (e.g. "Add installation").
    const home = role === "user" ? userHome(activeTab) : null;
    if (home) {
        home[2]();
        return;
    }
    selected = null;
    openJob = { visitId: "", id: "" };
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    // List view: no overview (desktop shows "Select an entry" instead, or, on
    // the Inventory tab, "Stock on hand"; phones just the list).
    overview.hidden = document.body.dataset.view !== "overview";
    markSelected();
    if (role === "admin" && desktop.matches && document.body.dataset.view === "list" && activeTab === "inventory") showInventoryHome();
}

// The pane's back button: "Close" (back to the list), or for a user on a page
// with its own home pane, back to it (and hidden on that pane).
function setBackButton({ hidden = false } = {}) {
    const back = detailPane.querySelector(".admin-back");
    back.hidden = hidden;
    const home = role === "user" ? userHome(activeTab) : null;
    back.replaceChildren(el("span", "material-symbols-rounded", home ? home[0] : "close"), home ? home[1] : "Close");
}

// Highlights the open entry in the sidebar list.
function markSelected() {
    document.querySelectorAll(".admin-list .admin-entry").forEach((entry) => {
        const on = Boolean(selected) && entry.closest(".admin-list").dataset.list === selected.tab
            && entry.dataset.id === selected.id;
        entry.classList.toggle("admin-entry-selected", on);
        entry.querySelector("summary").setAttribute("aria-current", String(on));
    });
}

// On desktop a sidebar entry opens in the pane instead of expanding in place.
// On phones it expands in place, animated, and opening one closes the one
// already open in that list.
document.querySelectorAll(".admin-list").forEach((list) => {
    list.addEventListener("click", (e) => {
        const summary = e.target.closest("summary");
        if (!summary || !list.contains(summary)) return;
        if (desktop.matches || (opensInSheet(list.dataset.list) && !e.defaultPrevented)) {
            e.preventDefault();
            showEntry(list.dataset.list, summary.parentElement.dataset.id);
            return;
        }
        if (e.defaultPrevented) return;
        const details = summary.parentElement;
        if (!details.classList.contains("admin-entry")) return;
        e.preventDefault();
        if (details.open && !details.closing) {
            animateEntry(details, false);
            return;
        }
        list.querySelectorAll(".admin-entry[open]").forEach((other) => {
            if (other !== details && !other.closing) animateEntry(other, false);
        });
        animateEntry(details, true);
    });
});

// Opens or closes a phone list entry with a height animation. `closing` marks
// an entry that's still open but on its way shut. Reduced motion just
// toggles it. Once open, the entry is scrolled into view if closing the one
// above pulled its top under the fixed top bar.
const ENTRY_ANIM_MS = 380;
const ENTRY_EASE = "cubic-bezier(0.4, 0, 0.2, 1)";
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function entryClosedHeight(details) {
    const style = getComputedStyle(details);
    const summary = details.querySelector(":scope > summary");
    return summary.offsetHeight
        + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
}

function animateEntry(details, open) {
    // Start from where it is now, even mid-animation.
    const from = details.offsetHeight;
    if (details.entryAnim) {
        details.entryAnim.cancel();
        details.entryAnim = null;
    }
    (details.contentAnims || []).forEach((a) => a.cancel());
    details.contentAnims = null;
    details.closing = false;
    details.classList.remove("admin-entry-closing");
    if (open) details.open = true;
    const to = open ? details.offsetHeight : entryClosedHeight(details);
    const done = () => {
        details.entryAnim = null;
        details.style.overflow = "";
        if (!open) {
            details.closing = false;
            details.classList.remove("admin-entry-closing");
            details.open = false;
        } else {
            revealEntry(details);
        }
    };
    if (reduceMotion.matches || from === to) {
        done();
        return;
    }
    if (!open) {
        details.closing = true;
        details.classList.add("admin-entry-closing");
    }
    details.style.overflow = "hidden";
    const timing = { duration: ENTRY_ANIM_MS, easing: ENTRY_EASE };
    const anim = details.animate({ height: [`${from}px`, `${to}px`] }, timing);
    details.entryAnim = anim;
    anim.onfinish = done;
    // The details fade and slide in (or out) as the entry grows (or shrinks).
    const shown = { opacity: 1, transform: "translateY(0)" };
    const hidden = { opacity: 0, transform: "translateY(-8px)" };
    details.contentAnims = [...details.children]
        .filter((child) => child.tagName !== "SUMMARY")
        .map((child) => child.animate(open ? [hidden, shown] : [shown, hidden], timing));
}

function revealEntry(details) {
    const barBottom = 72; // the phone top bar is 64px
    const top = details.getBoundingClientRect().top;
    if (top < barBottom) {
        window.scrollTo({ top: window.scrollY + top - barBottom, behavior: reduceMotion.matches ? "auto" : "smooth" });
    }
}

// The open entry in the pane can't be collapsed. The system presets' fold-up
// cards (also <details>) still open and close.
detailPane.addEventListener("click", (e) => {
    const summary = e.target.closest("summary");
    if (summary && !summary.closest(".admin-presets-pane")) e.preventDefault();
});

detailPane.querySelector(".admin-back").addEventListener("click", () => (sheetOpen() ? closeSheet() : closeEntry()));

// Shrinking to the phone layout: back to entries opening in place.
desktop.addEventListener("change", () => {
    if (!desktop.matches && selected) closeEntry();
    else if (role === "admin" && !selected && !formOpen) {
        overview.hidden = document.body.dataset.view !== "overview";
    }
});


// ------------------------------------------------------------------ alerts
//
// Owners only: the Alerts page (body[data-view="alerts"]), for anything the
// page isn't sure about.
//   - Possible duplicates in Ocular Visits (duplicatePairs()): combine them or
//     say they're different. Near-certain ones are combined by themselves when
//     an owner loads the page (combineSureDuplicates()) and listed here.
//   - OpenSolar clients the automatic sync (functions/opensolar.js) couldn't
//     place, from syncState/opensolarReview: pick who they are, add or ignore.
// Combining (combineVisits()) adds the second entry's information to the main
// one, then removes it. visitMerges/{removed id} keeps a full copy, for Undo.
// The main entry lists removed ids in mergedIds, so the installs and waitlist
// syncs don't add them again. "Not the same" and "Ignore" are kept in
// alertChoices. Rules: isValidVisitMerge() and friends in /firestore.rules.
const alertsPane = document.querySelector(".admin-alerts");
const navAlerts = document.querySelector(".admin-nav-alerts");
const emptyAlerts = () => ({ choices: new Set(), merges: [], openSolar: [], ready: false });
let alertInfo = emptyAlerts();
let alertBusy = false;

navAlerts.addEventListener("click", showAlerts);

// ------------------------------------------------------------------- Tandem
// The AI assistant's own page. The chat is drawn by ../tangee/tangee.js
// (window.Tandem.mount).
const navTangee = document.querySelector(".admin-nav-tangee");
const tangeePane = document.querySelector(".admin-tangee");

function showTangee() {
    if (!role) return;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView("tangee");
    markSelected();
    setChatsDrawer(false);
    const mount = () => {
        window.Tandem.mountHistory(tangeePane.querySelector(".admin-tangee-side"));
        window.Tandem.mount(tangeePane.querySelector(".admin-tangee-chat")).focus();
    };
    if (window.Tandem) mount();
    else document.addEventListener("tangee:ready", mount, { once: true });
    mainArea.scrollTop = 0;
    if (!desktop.matches) window.scrollTo({ top: 0 });
}

navTangee.addEventListener("click", showTangee);

// ---------------------------------------------------------- To-do, Calendar
// Their own pages, drawn by ./planner.js (styles in planner.css): the To-do
// list is personal (everyone signed in), the Calendar shared (the Calendar
// page in Accounts). Tandem changes both too.
const plannerPanes = { todo: document.querySelector(".admin-todo"), calendar: document.querySelector(".admin-calendar") };
const plannerNav = { todo: document.querySelector(".admin-nav-todo"), calendar: document.querySelector(".admin-nav-calendar") };

function showPlanner(page) {
    if (!role || (page === "calendar" && !can("calendar"))) return;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView(page);
    markSelected();
    if (page === "todo") showTodo();
    else showCalendar();
    mainArea.scrollTop = 0;
    if (!desktop.matches) window.scrollTo({ top: 0 });
}

for (const page of ["todo", "calendar"]) plannerNav[page].addEventListener("click", () => showPlanner(page));

initPlanner({
    db,
    firestore,
    el,
    can: (page, level) => can(page, level),
    email: () => currentEmail,
    // The email as Firebase has it, which the rules compare createdBy/updatedBy with.
    tokenEmail: () => (auth.currentUser ? auth.currentUser.email : ""),
    // The Google Maps link behind an event's address: the linked client's
    // pinned roof, else the exact place picked on the form, else "" (the
    // planner then searches the address as typed).
    mapUrl: (e) => {
        const v = e.visitId && data.visits.find((x) => x.id === e.visitId);
        if (!v) return "";
        const at = hasRoofPin(v) ? v.roofPin
            : v.addressPlace && Number.isFinite(v.addressPlace.lat) && Number.isFinite(v.addressPlace.lng) ? v.addressPlace : null;
        if (!at) return "";
        const url = new URL("https://www.google.com/maps/search/");
        url.searchParams.set("api", "1");
        url.searchParams.set("query", `${at.lat},${at.lng}`);
        if (!hasRoofPin(v) && at.id) url.searchParams.set("query_place_id", at.id);
        return url.toString();
    },
    // "Open client" on an event linked to an Ocular Visits record.
    openVisit: (id) => {
        selectTab("visits");
        if (desktop.matches) {
            showEntry("visits", id);
        } else {
            const visit = data.visits.find((v) => v.id === id);
            if (visit) {
                search.value = visit.name || "";
                renderList();
            }
        }
    },
});

// ---------------------------------------------------------------- OneDrive
// The team's files in one connected OneDrive, drawn by ./onedrive.js (styles in
// onedrive.css) through functions/onedrive.js. A page in Accounts: View lists
// and downloads, Edit also uploads (the server checks too).
function showOneDrivePage() {
    if (!role || !can("onedrive")) return;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView("onedrive");
    markSelected();
    showOneDrive();
    mainArea.scrollTop = 0;
    if (!desktop.matches) window.scrollTo({ top: 0 });
}

navOneDrive.addEventListener("click", showOneDrivePage);
initOneDrive({
    pane: oneDrivePane,
    el,
    can: (level) => can("onedrive", level),
    owner: () => role === "admin",
    token: () => (auth.currentUser ? auth.currentUser.getIdToken() : ""),
});
setupOneDriveDrop();

// ------------------------------------------------------ Quotation Template
// Builds a quotation PDF from the HPH template, a QuickBooks PDF and an
// OpenSolar PDF, all in the browser (./quotation.js, styles in quotation.css).
// It sits with the Clients lists but is its own page, like OneDrive. A page in
// Accounts: any level can use it. The bank details and usual terms are in
// settings/quotation, which only owners change.
function showQuotationPage() {
    if (!role || !can("quotation")) return;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView("quotation");
    const group = navGroups.find((g) => g.contains(navQuotation));
    if (group) setNavFolded(group, false);
    markSelected();
    showQuotation();
    mainArea.scrollTop = 0;
    if (!desktop.matches) window.scrollTo({ top: 0 });
}

// Adds a finished quotation to an Ocular Visits entry, as "Add quotation PDFs"
// does there.
async function saveQuotationFor(id, file) {
    const v = jobById(id);
    if (!v) throw userError("That client isn't in Ocular Visits any more. Choose the client again.");
    if (quoteList(v).length >= MAX_QUOTES) throw userError(`${v.name || "This client"} already has ${MAX_QUOTES} quotations. Remove some in Ocular Visits first.`);
    const email = auth.currentUser.email;
    const { storageSdk, storage } = await loadStorage();
    const name = file.name.replace(/\.pdf$/i, "").trim().slice(0, 140) + ".pdf";
    const path = `visitRequests/${ticketIdOf(v)}/quote-${Date.now()}-1-${safeFileName(name)}`;
    const ref = storageSdk.ref(storage, path);
    await storageSdk.uploadBytes(ref, file, { contentType: "application/pdf" });
    try {
        const quotes = await saveQuotes(v, (list) => [...list, { path, name, addedAt: firestore.Timestamp.now(), addedBy: email }]);
        keepFields(v, { quotes, quotesUpdatedAt: firestore.Timestamp.now(), quotesUpdatedBy: email });
    } catch (err) {
        await storageSdk.deleteObject(ref).catch(() => {});
        if (err.code === "permission-denied") throw userError("Permission denied. Publish the latest /firestore.rules in the Firebase console.");
        throw err;
    }
    renderList();
}

initQuotation({
    pane: quotationPane,
    el,
    email: () => currentEmail,
    owner: () => role === "admin",
    // A client with several installs is listed once for each (`install`).
    clients: () => (can("visits") ? visitJobs().map((v) => (installLabel(v) ? { ...v, install: installLabel(v) } : v)) : []),
    canSave: () => can("visits", "edit"),
    saveQuote: saveQuotationFor,
    canDrive: () => can("onedrive", "edit"),
    saveDrive: saveToOneDrive,
    loadSettings: async () => {
        const snap = await firestore.getDoc(firestore.doc(db, "settings", "quotation"));
        return snap.exists() ? snap.data() : {};
    },
    saveSettings: (values) => firestore.setDoc(firestore.doc(db, "settings", "quotation"), {
        ...values, updatedAt: firestore.serverTimestamp(), updatedBy: auth.currentUser.email,
    }),
});

// -------------------------------------------------------- links to a record
// …/admin/#<page>/<id> opens that record, e.g. #visits/abc123: a page in
// LINK_PAGES, or #suppliers/<id> (a profile in Settings), or
// #calendar/<event id>. The Tandem connector returns these (ADMIN_PAGES in
// functions/mcp.js), so keep the names in step. The link waits through
// sign-in, opens only if the account can see that page (Firebase's rules
// check too), and is then taken off the address, so a reload doesn't jump
// back to it and the same link works again.
function linkFromAddress() {
    const m = /^#([a-z]+)\/([^/]+)$/.exec(window.location.hash);
    if (!m || !["visits", "waitlist", "feedback", "nda", "events", "installs", "checklists", "inventory", "wishlist", "suppliers", "calendar"].includes(m[1])) return null;
    try {
        const id = decodeURIComponent(m[2]);
        return id && !id.includes("/") ? { page: m[1], id } : null;
    } catch {
        return null;
    }
}

// Google's full-page sign-in can drop the #, so it's kept for the way back.
function linkOnArrival() {
    let kept = null;
    try {
        kept = JSON.parse(sessionStorage.getItem(LINK_KEY));
        sessionStorage.removeItem(LINK_KEY);
    } catch { /* no link */ }
    return linkFromAddress() || kept;
}
function keepLinkForRedirect() {
    try { if (pendingLink) sessionStorage.setItem(LINK_KEY, JSON.stringify(pendingLink)); } catch { /* just the home page then */ }
}

window.addEventListener("hashchange", () => {
    const link = linkFromAddress();
    if (!link) return;
    pendingLink = link;
    openLink();
});

async function openLink() {
    const link = pendingLink;
    if (!link || !role) return;   // signed out: opened after signing in
    const who = currentEmail;
    await firstLoad;
    if (pendingLink !== link || currentEmail !== who || !role) return;
    pendingLink = null;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);

    const { page, id } = link;
    const needs = page === "suppliers" ? "inventory" : page;
    const label = ACCESS_PAGES.find(([key]) => key === needs)[1];
    if (!can(needs)) {
        alert(`This account can't open ${label}. An owner can change that in Settings → Accounts.`);
        return;
    }
    if (checklistDirty && checklistDirty()) {
        if (!confirm("This checklist has unsaved changes. Leave without saving?")) return;
        checklistDirty = null;
    }
    setMenu(false);
    try {
        const found = page === "calendar" ? await openLinkedEvent(id)
            : page === "suppliers" ? openLinkedSupplier(id)
            : await openLinkedEntry(page, id);
        if (!found) alert(`That record isn't in ${page === "suppliers" ? "Suppliers" : label} anymore. It may have been deleted or combined with another.`);
    } catch (err) {
        console.error("Admin: opening a linked record failed", err);
        alert("Couldn't open that record. Check your connection and try the link again.");
    }
}

async function openLinkedEvent(id) {
    showPlanner("calendar");
    return showCalendarEvent(id);
}

function openLinkedSupplier(id) {
    if (!supplierById(id)) return false;
    showSettings();
    showSuppliers({ page: "profile", id });
    return true;
}

// Adds a linked record to the loaded lists if it isn't there: it's older than
// the newest MAX_ROWS they hold, or was just added. False if it doesn't exist.
async function fetchLinkedEntry(lists, tab, id) {
    const has = () => lists[tab].some((e) => e.id === id);
    if (has()) return true;
    const snap = await firestore.getDoc(firestore.doc(db, TABS[tab].collection, id));
    if (!snap.exists()) return false;
    if (!has()) lists[tab].push({ id: snap.id, ...snap.data() });
    return true;
}

async function openLinkedEntry(tab, id) {
    const who = currentEmail;
    const found = await fetchLinkedEntry(data, tab, id);
    if (currentEmail !== who) return true;   // signed out meanwhile
    if (!found) return false;
    linkedEntry = { tab, id };
    tidyLoadedText();
    // Any search or filter could hide it from the list.
    search.value = "";
    tabSearches[tab] = "";
    statusFilter.value = "all";
    sourceFilter.value = "all";
    activeProduct = "all";
    activeCategory = "all";
    lowOnly = false;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    renderStats();
    selectTab(tab);
    // Someone who can edit checklists gets the form, as from the list.
    if (tab === "checklists" && can("checklists", "edit")) {
        showChecklistForm(data.checklists.find((c) => c.id === id));
        return true;
    }
    const row = document.querySelector(`[data-list="${tab}"] .admin-entry[data-id="${CSS.escape(id)}"]`);
    if (desktop.matches || opensInSheet(tab)) {
        showEntry(tab, id);
        if (row && desktop.matches) row.scrollIntoView({ block: "nearest" });
    } else if (row) {
        // Phones: open it in its list, at the top of the screen.
        row.open = true;
        window.scrollTo({ top: window.scrollY + row.getBoundingClientRect().top - 72 });
    }
    return true;
}

// ---- Tandem record cards
// When Tandem brings up a client or another record, his reply carries a
// ```record block ("visit abc123", one record per line) and the chat
// (tangee.js) asks window.tangeeRecord() for a card. The card is drawn from
// the record as the admin page has it loaded, with the same name, tags and
// details list as the entry on its page, so nothing Tandem retyped can be
// wrong. Only pages this account can open are drawn (null otherwise, and the
// chat shows a short note). "Open in …" goes to the entry on its page.
const TANGEE_RECORD_TABS = {
    visit: "visits", waitlist: "waitlist", install: "installs", feedback: "feedback",
    nda: "nda", inventory: "inventory", wishlist: "wishlist", contact: "events",
};
function tangeeRecordEntry(type, id) {
    const tab = TANGEE_RECORD_TABS[type];
    if (!tab || !can(tab)) return null;
    const key = String(id || "").trim().replace(/^#/, "").toLowerCase();
    if (!key) return null;
    const list = data[tab] || [];
    let entry = list.find((e) => e.id.toLowerCase() === key);
    // Visits and sign-ups also by their 6-character ticket number.
    if (!entry && (tab === "visits" || tab === "waitlist") && key.length >= 6) {
        const found = list.filter((e) => e.id.toLowerCase().startsWith(key));
        if (found.length === 1) entry = found[0];
    }
    return entry ? { tab, entry } : null;
}
function openFromTangee(tab, id) {
    selectTab(tab);
    if (desktop.matches || opensInSheet(tab)) {
        showEntry(tab, id);
        return;
    }
    // Phones: the list, searched down to that entry.
    const entry = data[tab].find((e) => e.id === id);
    const name = entry && (entry.name || entry.clientName || entry.fullName);
    if (name) {
        search.value = name;
        renderList();
    }
}
window.tangeeRecord = (type, id) => {
    const found = tangeeRecordEntry(type, id);
    if (!found) return null;
    const { tab, entry } = found;
    const details = TABS[tab].render(entry);
    const card = el("div", "admin-tg-card");
    card.append(el("div", "admin-tg-card-kind", TABS[tab].label));
    const head = el("div", "admin-tg-card-head");
    head.append(...[...details.querySelector("summary").children]
        .filter((child) => !child.classList.contains("admin-chevron") && !child.classList.contains("admin-inv-quick")));
    card.append(head);
    const list = details.querySelector("dl.admin-details");
    if (list) card.append(list);
    // A visit's quotation PDFs, to open (filed on its page or by Tandem).
    // Someone with several installs: a line for each, then each one's quotations.
    const jobs = tab === "visits" ? jobsOf(entry) : [];
    if (list && jobs.length > 1) {
        list.append(detailGroup("Installs", ...jobs.map((job) => detailRow(installLabel(job), [stageInfo("visits", stageOf("visits", job)).label, job.address].filter(Boolean).join(" · ")))));
    }
    for (const job of jobs) {
        const quotes = quotesSection(job, details, { card: true });
        if (!quotes) continue;
        if (jobs.length > 1) quotes.querySelector(".admin-attachments-label").prepend(`${installLabel(job)} · `);
        card.append(quotes);
    }
    const open = el("button", "admin-tg-card-open", `Open in ${TABS[tab].label}`);
    open.type = "button";
    open.addEventListener("click", () => openFromTangee(tab, entry.id));
    card.append(open);
    hydrateThumbs(card);
    return card;
};
// A card asked for before the lists loaded shows "Loading…"; this redraws it.
let tangeeRecordsReady = false;
function tangeeRecordsLoaded() {
    if (tangeeRecordsReady) return;
    tangeeRecordsReady = true;
    document.dispatchEvent(new CustomEvent("tangee:records"));
}
window.tangeeRecordsReady = () => tangeeRecordsReady;

// ---- Tandem chats drawer (phones)
// The saved chats slide in from the left as a full-height drawer, 75% of the
// screen wide, over a dimmed backdrop (styles.css, "Tandem"). It opens with
// the "Chats" button or a swipe to the right anywhere on the chat, and
// closes with a swipe to the left, a tap on the backdrop, Escape, or by
// picking a chat (which then opens). While a swipe is under way the drawer
// follows the finger (--drawer-x, --drawer-p); letting go past a third of
// its width, or with a quick flick, finishes the move. Desktop keeps the
// chats as a column, so none of this applies there.
const tangeeSide = tangeePane.querySelector(".admin-tangee-side");
const tangeeScrim = tangeePane.querySelector(".admin-tangee-scrim");
const tangeeChatsBtn = tangeePane.querySelector(".admin-tangee-chats-btn");
const DRAWER_FLICK_MS = 250;

function setChatsDrawer(open) {
    tangeePane.classList.toggle("chats-open", open);
    tangeePane.classList.remove("chats-dragging");
    tangeePane.style.removeProperty("--drawer-x");
    tangeePane.style.removeProperty("--drawer-p");
    tangeeChatsBtn.setAttribute("aria-expanded", String(open));
    // A closed drawer is off screen, so keyboards and screen readers skip it.
    tangeeSide.inert = !desktop.matches && !open;
}

tangeeChatsBtn.addEventListener("click", () => setChatsDrawer(!tangeePane.classList.contains("chats-open")));
tangeeScrim.addEventListener("click", () => setChatsDrawer(false));
tangeeSide.addEventListener("click", (e) => {
    if (e.target.closest(".tg-history-open, .tg-history-new, .tg-history-gear")) setChatsDrawer(false);
});
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && tangeePane.classList.contains("chats-open") && !desktop.matches) {
        setChatsDrawer(false);
        tangeeChatsBtn.focus();
    }
});
desktop.addEventListener("change", () => setChatsDrawer(false));
setChatsDrawer(false);

let drawerDrag = null;
tangeePane.addEventListener("touchstart", (e) => {
    if (desktop.matches || e.touches.length !== 1) return;
    const open = tangeePane.classList.contains("chats-open");
    // Typing, and the voice caption, keep their own gestures while closed.
    if (!open && e.target.closest("textarea, input, select, .tg-caption, .tg-page")) return;
    const t = e.touches[0];
    drawerDrag = { x: t.clientX, y: t.clientY, at: Date.now(), open, width: tangeeSide.offsetWidth, axis: null, dx: 0 };
}, { passive: true });

tangeePane.addEventListener("touchmove", (e) => {
    const d = drawerDrag;
    if (!d) return;
    const t = e.touches[0];
    const dx = t.clientX - d.x;
    const dy = t.clientY - d.y;
    if (!d.axis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        // Mostly sideways, and in a direction that does something.
        d.axis = Math.abs(dx) > Math.abs(dy) * 1.2 && (d.open ? dx < 0 : dx > 0) ? "x" : "y";
        if (d.axis === "y") {
            drawerDrag = null;
            return;
        }
        tangeePane.classList.add("chats-dragging");
    }
    e.preventDefault();
    d.dx = dx;
    const shown = Math.max(0, Math.min(d.width, (d.open ? d.width : 0) + dx));
    tangeePane.style.setProperty("--drawer-x", `${shown}px`);
    tangeePane.style.setProperty("--drawer-p", String(shown / d.width));
}, { passive: false });

function endDrawerDrag() {
    const d = drawerDrag;
    drawerDrag = null;
    if (!d || d.axis !== "x") return;
    const flick = Date.now() - d.at < DRAWER_FLICK_MS && Math.abs(d.dx) > 30;
    const open = flick ? d.dx > 0 : d.open ? d.dx > -d.width / 3 : d.dx > d.width / 3;
    setChatsDrawer(open);
}
tangeePane.addEventListener("touchend", endDrawerDrag);
tangeePane.addEventListener("touchcancel", endDrawerDrag);

function showAlerts() {
    if (role !== "admin") return;
    selected = null;
    formOpen = false;
    itemFormOpen = false;
    detailPane.hidden = true;
    detailPane.querySelector(".admin-detail-body").replaceChildren();
    detailPane.querySelector(".admin-detail-title").replaceChildren();
    overview.hidden = true;
    setView("alerts");
    markSelected();
    renderAlerts();
    mainArea.scrollTop = 0;
    if (!desktop.matches) window.scrollTo({ top: 0 });
}

// On its own, so unpublished rules don't stop the rest of the page.
async function loadAlerts() {
    if (role !== "admin") return emptyAlerts();
    try {
        const [choices, merges, review] = await Promise.all([
            fetchCollection("alertChoices"),
            fetchCollection("visitMerges"),
            firestore.getDoc(firestore.doc(db, "syncState", "opensolarReview")),
        ]);
        return {
            choices: new Set(choices.map((c) => c.id)),
            merges,
            openSolar: review.exists() && Array.isArray(review.data().items) ? review.data().items : [],
            ready: true,
        };
    } catch (err) {
        console.warn("Admin: couldn't load alerts (publish the latest /firestore.rules)", err);
        return emptyAlerts();
    }
}

// ----- finding duplicates

const pairKey = (a, b) => [a.id, b.id].sort().join("__");
const sourceOf = (v) => v.source || "website";

// "same" (one address is all in the other, house number included),
// "different", or "" (can't tell).
function compareAddresses(a, b) {
    const A = new Set(addressTokens(a));
    const B = new Set(addressTokens(b));
    if (!A.size || !B.size) return "";
    const [small, large] = A.size <= B.size ? [A, B] : [B, A];
    const hasNumber = (set) => [...set].some((t) => /\d/.test(t));
    if (small.size >= 3 && hasNumber(small) && [...small].every((t) => large.has(t))) return "same";
    const shared = [...small].filter((t) => large.has(t));
    if (!shared.length) return "different";
    if (hasNumber(A) && hasNumber(B) && !shared.some((t) => /\d/.test(t))) return "different";
    return "";
}

// Every word the same, apart from the client's name typed into the address. One
// extra word can be another building ("Cabana") or meter, so it must be exact.
function identicalAddress(a, b) {
    const names = new Set([...nameTokens(a.name), ...nameTokens(b.name), ...NAME_TITLES]);
    const [A, B] = [a, b].map((v) => new Set(addressTokens(v.address).filter((t) => !names.has(t))));
    return A.size >= 3 && A.size === B.size && [...A].every((t) => B.has(t));
}

// Whether two entries look like one client: null, or { sure, reasons }.
function compareVisits(a, b) {
    // Two installs of one client are two systems, not a duplicate.
    if (a.installId && b.installId) return null;
    const phones = [digitsKey(a.phone), digitsKey(b.phone)];
    const phone = phones[0].length >= 7 && phones[0] === phones[1];
    const emails = [a.email, b.email].map((e) => (e || "").trim().toLowerCase());
    const email = Boolean(emails[0]) && emails[0] === emails[1];
    const words = [nameTokens(a.name), nameTokens(b.name)];
    const n = tokenOverlap(...words);
    const real = words.every((list) => list.some((t) => /^[a-z]+$/.test(t)));
    const name = real && n.smaller >= 2 && n.shared === n.smaller;
    const exact = name && n.smaller === n.larger;
    const address = compareAddresses(a.address, b.address);
    if (!phone && !email && !exact && !(name && address !== "different")) return null;

    const reasons = [
        phone && "same phone", email && "same email",
        exact ? "same name" : name && "similar name",
        address === "same" && "same address", address === "different" && "different addresses",
    ].filter(Boolean);
    const identical = identicalAddress(a, b);
    const blankAddress = !(a.address || "").trim() || !(b.address || "").trim();
    const conflict = (phones.every((p) => p.length >= 7) && !phone)
        || (emails.every(Boolean) && !email);
    // A past client's new request, or a second request from someone already
    // further along, needs a person to see it.
    const won = TABS.visits.pipeline.won;
    const stages = [stageOf("visits", a), stageOf("visits", b)];
    const oneInstalled = (stages[0] === won) !== (stages[1] === won);
    const copied = [a, b].some((v) => ["install", "waitlist", "opensolar"].includes(sourceOf(v)));
    // Someone with several installs is never combined without asking.
    const several = furtherInstalls(a.id).length > 0 || furtherInstalls(b.id).length > 0;
    const sure = !several && name && (identical || (phone && blankAddress)) && !conflict && !oneInstalled && (copied || stages[0] === stages[1]);
    return { sure, reasons };
}

// Worked out once per load (every entry is compared with every other).
let pairCache = { visits: null, info: null, pairs: [] };
function duplicatePairs() {
    if (pairCache.visits === data.visits && pairCache.info === alertInfo) return pairCache.pairs;
    const pairs = [];
    const matches = new Map();
    data.visits.forEach((a, i) => {
        for (const b of data.visits.slice(i + 1)) {
            if (alertInfo.choices.has(pairKey(a, b))) continue;
            const found = compareVisits(a, b);
            if (!found) continue;
            pairs.push({ a, b, ...found });
            for (const v of [a, b]) matches.set(v.id, (matches.get(v.id) || 0) + 1);
        }
    });
    // Alike to more than one entry: not certain which.
    for (const p of pairs) if (matches.get(p.a.id) > 1 || matches.get(p.b.id) > 1) p.sure = false;
    pairCache = { visits: data.visits, info: alertInfo, pairs };
    return pairs;
}

// The entry to keep: the one with the client's own details, else the one
// further along, else the older.
const MAIN_SOURCES = ["opensolar", "install", "waitlist", "admin", "website"];
function mainFirst(a, b) {
    const score = (v) => MAIN_SOURCES.indexOf(sourceOf(v));
    const diff = score(b) - score(a)
        || visitRank(stageOf("visits", b)) - visitRank(stageOf("visits", a))
        || (toDate(a.createdAt) || 0) - (toDate(b.createdAt) || 0);
    return diff > 0 ? [b, a] : [a, b];
}

// ----- combining

const MERGE_BLANKS = { product: ["Not sure yet"], preferredTime: ["Any time"] };
const MERGE_FILL = ["name", "phone", "email", "address", "propertyType", "product", "monthlyBill", "preferredDate",
    "preferredTime", "usagePattern", "referralCode", "aircons", "installId", "waitlistId"];
const MERGE_LISTS = ["attachments", "roofPhotos", "openSolarIds", "mergedIds"];
const MERGE_NOTED = { name: "Name", phone: "Phone", email: "Email", address: "Address", monthlyBill: "Monthly bill", referralCode: "Referral code" };
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The fields of `keep` that change when `drop` is added to it.
function combinedFields(keep, drop, dropId) {
    const out = {};
    const blank = (f, v) => v === undefined || v === null || v === "" || (MERGE_BLANKS[f] || []).includes(v);
    for (const f of MERGE_FILL) if (blank(f, keep[f]) && !blank(f, drop[f])) out[f] = drop[f];
    const products = new Set([keep.product, drop.product].flatMap((p) => (p || "").split(" + ")));
    if (products.has("Micro Inverter") && products.has("Battery")) out.product = "Micro Inverter + Battery";

    const sameAddress = out.address || nameKey(keep.address) === nameKey(drop.address);
    for (const f of ["addressPlace", "roofPin"]) if (!keep[f] && drop[f] && sameAddress) out[f] = drop[f];

    for (const f of MERGE_LISTS) {
        const extra = f === "mergedIds" ? [...serialList(drop[f]), dropId] : serialList(drop[f]);
        const all = [...new Set([...serialList(keep[f]), ...extra])];
        if (all.length !== serialList(keep[f]).length) out[f] = all;
    }
    if (out.attachments && out.attachments.length > MAX_ATTACHMENTS) {
        throw userError(`Together they have more than ${MAX_ATTACHMENTS} attachments. Remove some from either entry first.`);
    }
    // Quotation PDFs ({ path, name, … }) are joined too.
    const dropQuotes = quoteList(drop).filter((q) => !quoteList(keep).some((k) => k.path === q.path));
    if (dropQuotes.length) {
        // Only one approved: the kept entry's, else the removed one's.
        const keepHasApproved = quoteList(keep).some((q) => q.approved === true);
        out.quotes = [...quoteList(keep), ...dropQuotes.map((q) => {
            if (!keepHasApproved || q.approved !== true) return q;
            const { approved, approvedAt, approvedBy, ...rest } = q;
            return rest;
        })];
        if (out.quotes.length > MAX_QUOTES) throw userError(`Together they have more than ${MAX_QUOTES} quotations. Remove some from either entry first.`);
    }

    // Details that differ are kept as a note.
    const differs = Object.keys(MERGE_NOTED).filter((f) => !blank(f, drop[f]) && !blank(f, keep[f])
        && (f === "phone" ? digitsKey(keep[f]) !== digitsKey(drop[f]) : nameKey(keep[f]) !== nameKey(drop[f])));
    const notes = [
        (drop.message || "").trim() !== (keep.message || "").trim() && (drop.message || "").trim(),
        differs.length && `From the combined entry: ${differs.map((f) => `${MERGE_NOTED[f]}: ${drop[f]}`).join(" · ")}`,
    ].filter(Boolean);
    if (notes.length) {
        const message = [(keep.message || "").trim(), ...notes].filter(Boolean).join("\n\n");
        if (message.length > 2000) throw userError("Their messages are too long to combine. Shorten one with Edit details first.");
        out.message = message;
    }

    // The further stage; OpenSolar's record comes with its projects.
    const ahead = visitRank(stageOf("visits", drop)) > visitRank(stageOf("visits", keep));
    if (ahead) out.stage = stageOf("visits", drop);
    if (drop.openSolarStage && (!keep.openSolarStage || ahead)) {
        for (const f of ["openSolarStage", "openSolarLast", "openSolarSyncedAt"]) if (drop[f]) out[f] = drop[f];
    }
    return out;
}

async function combineVisits(keepId, dropId, { auto = false, reasons = [] } = {}) {
    const ref = (id) => firestore.doc(db, "visitRequests", id);
    const email = auth.currentUser.email;
    const now = firestore.serverTimestamp();
    const checklists = data.checklists.filter((c) => c.visitId === dropId).map((c) => c.id);
    // Its further installs move to the entry that's kept.
    const installs = (await installsOnTicket(dropId)).map((i) => i.id);
    await firestore.runTransaction(db, async (tx) => {
        // Read fresh: what's on screen is tidied and may be out of date.
        const [keepSnap, dropSnap] = await Promise.all([tx.get(ref(keepId)), tx.get(ref(dropId))]);
        if (!keepSnap.exists() || !dropSnap.exists()) throw userError("One of these entries was already removed. Refresh the page.");
        const keep = keepSnap.data();
        const drop = dropSnap.data();
        const after = combinedFields(keep, drop, dropId);
        const before = {};
        for (const f of Object.keys(after)) if (keep[f] !== undefined) before[f] = keep[f];
        tx.set(firestore.doc(db, "visitMerges", dropId), {
            keptId: keepId, keptName: keep.name || "", removed: drop, before, after, checklists,
            ...(installs.length ? { installs } : {}),
            reasons, auto, createdAt: now, createdBy: email,
        });
        tx.update(ref(keepId), {
            ...after, editedAt: now, editedBy: email,
            ...(after.stage ? { stageUpdatedAt: now, stageUpdatedBy: email } : {}),
        });
        tx.delete(ref(dropId));
        for (const id of checklists) tx.update(firestore.doc(db, "checklists", id), { visitId: keepId, updatedAt: now, updatedBy: email });
        for (const id of installs) tx.update(firestore.doc(db, "visitInstalls", id), { visitId: keepId, editedAt: now, editedBy: email });
    });
}

// Puts the removed entry back, and takes back what it added, except anything
// changed since.
async function undoCombine(merge) {
    const ref = (id) => firestore.doc(db, "visitRequests", id);
    const email = auth.currentUser.email;
    const now = firestore.serverTimestamp();
    await firestore.runTransaction(db, async (tx) => {
        const keepSnap = await tx.get(ref(merge.keptId));
        const mergeSnap = await tx.get(firestore.doc(db, "visitMerges", merge.id));
        const lists = await Promise.all(serialList(merge.checklists).map((id) => tx.get(firestore.doc(db, "checklists", id))));
        const moved = await Promise.all(serialList(merge.installs).map((id) => tx.get(firestore.doc(db, "visitInstalls", id))));
        if (!mergeSnap.exists()) throw userError("This was already undone. Refresh the page.");
        if (!keepSnap.exists()) throw userError(`${merge.keptName || "The main entry"} was combined or deleted since. Undo that first.`);
        const { removed, before, after } = mergeSnap.data();
        const keep = keepSnap.data();
        const update = { editedAt: now, editedBy: email };
        for (const f of Object.keys(after)) {
            if (f === "quotes") {
                // Takes back the removed entry's quotations, keeping any added since.
                const theirs = quoteList(removed).map((q) => q.path);
                const left = quoteList(keep).filter((q) => !theirs.includes(q.path));
                update.quotes = left.length || f in before ? left : firestore.deleteField();
            } else if (MERGE_LISTS.includes(f)) {
                const had = serialList(before[f]);
                const left = serialList(keep[f]).filter((x) => had.includes(x) || !after[f].includes(x));
                update[f] = left.length || f in before ? left : firestore.deleteField();
            } else if (sameValue(keep[f], after[f])) {
                update[f] = f in before ? before[f] : firestore.deleteField();
                if (f === "stage") Object.assign(update, { stageUpdatedAt: now, stageUpdatedBy: email });
            }
        }
        tx.set(ref(merge.id), removed);
        tx.update(ref(merge.keptId), update);
        tx.delete(mergeSnap.ref);
        // Not combined again by itself.
        tx.set(firestore.doc(db, "alertChoices", pairKey({ id: merge.id }, { id: merge.keptId })), { choice: "different", createdAt: now, createdBy: email });
        for (const c of lists) {
            if (c.exists() && c.data().visitId === merge.keptId) tx.update(c.ref, { visitId: merge.id, updatedAt: now, updatedBy: email });
        }
        for (const i of moved) {
            if (i.exists() && i.data().visitId === merge.keptId) tx.update(i.ref, { visitId: merge.id, editedAt: now, editedBy: email });
        }
    });
}

const saveAlertChoice = (key, choice) => firestore.setDoc(firestore.doc(db, "alertChoices", key),
    { choice, createdAt: firestore.serverTimestamp(), createdBy: auth.currentUser.email });

// Runs after an owner's lists load; the Alerts page lists what it combined.
async function combineSureDuplicates() {
    if (role !== "admin" || !alertInfo.ready || alertBusy || formOpen) return;
    const sure = duplicatePairs().filter((p) => p.sure);
    if (!sure.length) return;
    alertBusy = true;
    let done = 0;
    try {
        for (const p of sure) {
            const [keep, drop] = mainFirst(p.a, p.b);
            try {
                await combineVisits(keep.id, drop.id, { auto: true, reasons: p.reasons });
                done++;
            } catch (err) {
                console.warn("Admin: combining a duplicate failed", keep.id, drop.id, err);
                if (err.code === "permission-denied") break;
            }
        }
    } finally {
        alertBusy = false;
    }
    if (done) await loadSubmissions({ quiet: true });
}

// ----- the page

// OpenSolar clients still waiting: not linked since, and not ignored.
function openSolarQuestions() {
    const linked = new Set([...data.visits, ...data.visitInstalls].flatMap((v) => serialList(v.openSolarIds)));
    return alertInfo.openSolar
        .map((g) => ({ ...g, ids: serialList(g.ids).filter((id) => !linked.has(id)) }))
        .filter((g) => g.ids.length && !alertInfo.choices.has(`project-${g.ids[0]}`));
}

const alertCount = () => (alertInfo.ready ? duplicatePairs().length : 0) + openSolarQuestions().length;

function renderAlerts() {
    const count = role === "admin" ? alertCount() : 0;
    navAlerts.querySelector(".admin-tab-count").textContent = count || "";
    if (role !== "admin" || document.body.dataset.view !== "alerts" || alertBusy) return;

    const body = alertsPane.querySelector(".admin-alerts-body");
    if (!alertInfo.ready) {
        body.replaceChildren(el("p", "admin-alerts-empty", "Alerts aren't available yet. Publish the latest /firestore.rules, then refresh."));
        return;
    }
    const section = (title, cards) => (cards.length ? [el("h2", "admin-alerts-heading", `${title} (${cards.length})`), ...cards] : []);
    const parts = [
        ...section("Possible duplicates", duplicatePairs().map(duplicateCard)),
        ...section("New in OpenSolar", openSolarQuestions().map(openSolarCard)),
    ];
    if (!parts.length) parts.push(el("p", "admin-alerts-empty", "Nothing needs your answer right now."));
    parts.push(...section("Combined", alertInfo.merges.slice(0, 30).map(mergeRow)));
    body.replaceChildren(...parts);
}

function alertButton(text, primary) {
    const button = el("button", `admin-action${primary ? " admin-action-primary" : ""}`, text);
    button.type = "button";
    return button;
}

// A ticket's further installs, read fresh (one may have been added since the
// page loaded). None if their rules aren't published yet.
async function installsOnTicket(visitId) {
    try {
        const snap = await firestore.getDocs(firestore.query(firestore.collection(db, "visitInstalls"), firestore.where("visitId", "==", visitId)));
        return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    } catch (err) {
        if (err.code === "permission-denied" && !data.visitInstalls.length) return [];
        throw err;
    }
}

// Runs a card's action once, then reloads; a failure shows on the card.
function alertAction(card, button, work) {
    button.addEventListener("click", async () => {
        if (alertBusy) return;
        const error = card.querySelector(".admin-alert-error");
        const controls = [...card.querySelectorAll("button, select")];
        error.textContent = "";
        alertBusy = true;
        controls.forEach((c) => { c.disabled = true; });
        try {
            await work();
            alertBusy = false;
            await loadSubmissions({ quiet: true });
        } catch (err) {
            alertBusy = false;
            console.error("Admin: alert action failed", err);
            error.textContent = err.userMessage || (err.code === "permission-denied"
                ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
                : "Couldn't save. Check your connection and try again.");
            controls.forEach((c) => { c.disabled = false; });
        }
    });
}

const SOURCE_LABELS = { website: "Website form", admin: "Added on the admin page", install: "Installs", waitlist: "Waitlist", opensolar: "OpenSolar" };
const visitStageLabel = (v) => stageInfo("visits", stageOf("visits", v)).label;

// Two entries side by side; the chosen one keeps its name and details.
function duplicateCard({ a, b, reasons }) {
    const card = el("section", "admin-alert");
    const sides = el("div", "admin-alert-sides");
    const order = mainFirst(a, b);
    let [keep, drop] = order;
    const buttons = order.map((v) => {
        const side = el("button", "admin-alert-side");
        side.type = "button";
        const files = serialList(v.attachments).length + serialList(v.roofPhotos).length;
        side.append(
            el("span", "admin-alert-main", "Main entry"),
            el("span", "admin-alert-name", v.name || "(no name)"),
            ...[visitStageLabel(v), v.phone, v.email, v.address,
                `${SOURCE_LABELS[sourceOf(v)] || sourceOf(v)} · ${formatDate(toDate(v.createdAt))}`,
                files && plural(files, ["file", "files"])].filter(Boolean).map((text) => el("span", "admin-alert-line", text)),
        );
        side.addEventListener("click", () => {
            keep = v;
            drop = v === a ? b : a;
            mark();
        });
        return side;
    });
    const mark = () => buttons.forEach((side, i) => side.setAttribute("aria-pressed", String(order[i] === keep)));
    mark();
    sides.append(...buttons);
    const combine = alertButton("Combine into one", true);
    const different = alertButton("Not the same");
    const actions = el("div", "admin-alert-actions");
    actions.append(combine, different);
    card.append(
        el("p", "admin-alert-why", `${reasons.join(", ").replace(/^./, (c) => c.toUpperCase())}. Click the one whose details to keep.`),
        sides, actions, el("p", "admin-alert-error"),
    );
    alertAction(card, combine, () => combineVisits(keep.id, drop.id, { reasons }));
    alertAction(card, different, () => saveAlertChoice(pairKey(a, b), "different"));
    return card;
}

// An OpenSolar client the sync couldn't place.
function openSolarCard(group) {
    const card = el("section", "admin-alert");
    const select = el("select", "admin-alert-select");
    select.setAttribute("aria-label", `Who is ${group.name}?`);
    const like = serialList(group.like).map((id) => data.visits.find((v) => v.id === id)).filter(Boolean);
    const add = (parent, value, text) => {
        const option = el("option", "", text);
        option.value = value;
        parent.append(option);
    };
    // Which of that client's installs the project is for.
    const which = el("select", "admin-alert-select");
    which.setAttribute("aria-label", "Which install is it for?");
    const drawWhich = () => {
        const visit = data.visits.find((v) => v.id === select.value);
        which.replaceChildren();
        which.hidden = !visit;
        if (!visit) return;
        add(which, "", "Which install?");
        jobsOf(visit).forEach((job, n) => add(which, job.id,
            `${serialList(job.openSolarIds).length ? "Another design for" : "It's"} Install ${n + 1} (${visitStageLabel(job)})`));
        add(which, "new", "A new install");
    };
    select.addEventListener("change", drawWhich);
    const label = (v) => [v.name || "(no name)", visitStageLabel(v), v.address].filter(Boolean).join(" · ").slice(0, 90);
    add(select, "", "Choose…");
    add(select, "new", "Add as a new client");
    for (const [title, list] of [["Looks like", like], ["Everyone else", data.visits.filter((v) => !like.includes(v)).sort((x, y) => (x.name || "").localeCompare(y.name || ""))]]) {
        if (!list.length) continue;
        const set = document.createElement("optgroup");
        set.label = title;
        for (const v of list) add(set, v.id, `Same as ${label(v)}`);
        select.append(set);
    }
    const save = alertButton("Save", true);
    const ignore = alertButton("Ignore");
    const actions = el("div", "admin-alert-actions");
    actions.append(select, which, save, ignore);
    // A new project for a client already here (`ticket`): only asks which install.
    if (data.visits.some((v) => v.id === group.ticket)) select.value = group.ticket;
    drawWhich();
    card.append(
        el("span", "admin-alert-name", group.name),
        el("span", "admin-alert-line", [group.phone, group.email, group.address !== group.name && group.address, `OpenSolar: ${group.openSolarStage}`,
            plural(group.ids.length, ["project", "projects"])].filter(Boolean).join(" · ")),
        actions, el("p", "admin-alert-error"),
    );
    alertAction(card, save, async () => {
        if (!select.value) throw userError("Choose who this is first.");
        if (select.value === "new") {
            const result = await runOpenSolarImport([{ group, kind: "new" }]);
            if (!result.created) throw userError("This client was already added. Refresh the page.");
            return;
        }
        const visit = data.visits.find((v) => v.id === select.value);
        if (!which.value) throw userError("Choose which install it's for.");
        if (which.value === "new") return addOpenSolarInstall(visit, group);
        if (which.value !== visit.id) return linkOpenSolarInstall(jobsOf(visit).find((job) => job.id === which.value), group);
        // Already linked: only the projects are added, and the sync does the rest.
        const linked = serialList(visit.openSolarIds).length > 0;
        await runOpenSolarImport([linked
            ? { kind: "match", visit, changes: [], group: { ...group, stage: "new", openSolarStage: visit.openSolarStage || "", last: visit.openSolarLast || group.last } }
            : { kind: "match", visit, changes: detailChanges(visit, group, true), group }]);
    });
    alertAction(card, ignore, () => saveAlertChoice(`project-${group.ids[0]}`, "ignore"));
    return card;
}

// A new project that's another install: added at the project's own stage, and
// followed from there by the sync (functions/opensolar.js).
async function addOpenSolarInstall(visit, group) {
    const email = auth.currentUser.email;
    const now = firestore.serverTimestamp();
    await firestore.setDoc(firestore.doc(db, "visitInstalls", `project-${group.ids[0]}`), {
        visitId: visit.id,
        address: (group.address || visit.address || "").slice(0, 300),
        attachments: [],
        stage: group.stage, stageUpdatedAt: now, stageUpdatedBy: email,
        createdAt: now, createdBy: email,
        openSolarIds: group.ids.slice(0, 50), openSolarStage: group.openSolarStage, openSolarSyncedAt: now,
    });
}

// Another design for one of a client's further installs. The first project
// linked moves it forward at once; after that the sync follows them.
async function linkOpenSolarInstall(job, group) {
    const first = !serialList(job.openSolarIds).length;
    const now = firestore.serverTimestamp();
    const ahead = first && visitRank(group.stage) > visitRank(stageOf("visits", job));
    await firestore.updateDoc(entryRef("visits", job), {
        openSolarIds: [...new Set([...serialList(job.openSolarIds), ...group.ids])].slice(0, 50),
        openSolarStage: first ? group.openSolarStage : job.openSolarStage || "",
        openSolarSyncedAt: now,
        ...(ahead ? { stage: group.stage, stageUpdatedAt: now, stageUpdatedBy: auth.currentUser.email } : {}),
    });
}

function mergeRow(merge) {
    const row = el("section", "admin-alert admin-alert-done");
    const text = el("div", "admin-alert-text");
    text.append(
        el("span", "admin-alert-name", `${(merge.removed && merge.removed.name) || "(no name)"} → ${merge.keptName || "(no name)"}`),
        el("span", "admin-alert-line", [merge.auto ? "Combined automatically" : `Combined by ${merge.createdBy}`,
            formatDate(toDate(merge.createdAt)), serialList(merge.reasons).join(", ")].filter(Boolean).join(" · ")),
    );
    const undo = alertButton("Undo");
    row.append(text, undo, el("p", "admin-alert-error"));
    alertAction(row, undo, () => undoCombine(merge));
    return row;
}


// ------------------------------------------------------ installer checklist
//
// One checklist per job (Firestore `checklists`), with two tabs: Site
// inspection and Commissioning. At the top are the job's details: client name,
// address and system type (an MX2250 micro inverter with its size in kWp, an
// MAU5000 Elite or an MSU4000 Elite). The items depend on the system type and
// live in checklist-templates.js; only the MX2250 has items so far, the others
// show "coming soon". Typing the client's name suggests clients from Ocular
// Visits, which links the checklist to that visit request (visitId), so the
// bill the client uploaded can be imported.
// Nothing saves until Save is pressed (leaving with unsaved changes asks
// first). An existing checklist saves only the items that changed
// (items.<id>), so two people working on different items don't overwrite
// each other. Print report opens the browser's print dialog with a report of
// what's entered (Save as PDF makes the PDF). Anyone who can edit the
// Checklists page can edit any checklist; there's no locking. Photos are in
// Storage under checklists/<id>/. Security rules: isValidChecklist in
// /firestore.rules, checklists/ in /storage.rules. Checklists from the
// earlier version (jobChecklists) aren't shown.

const CK_COLLECTION = "checklists";
const CK_MAX_PHOTOS = 6;
const CK_MAX_METERS = 10000;
const CK_MAX_KWP = 1000;
// Ocular Visits suggestions under the client's name.
const CK_SUGGESTIONS = 6;
const CK_STAGES = {
    inspection: "Site inspection",
    commissioning: "Commissioning",
    complete: "Complete",
    soon: "Coming soon",
};
// The tab shown when a checklist opens: the one used last.
let ckTab = CHECKLIST_TABS[0].id;

const systemInfo = (id) => SYSTEMS.find((s) => s.id === id) || null;
const checklistOf = (c) => CHECKLISTS[c.system] || null;
const tabItems = (c, tab) => (checklistOf(c) || {})[tab] || [];
const clone = (value) => JSON.parse(JSON.stringify(value));

// "MX2250 · 5.2 kWp", "MAU5000 Elite".
function systemLabel(c, { full = false } = {}) {
    const s = systemInfo(c.system);
    if (!s) return c.system || "";
    const name = full ? s.label : s.short;
    return s.kwp && Number.isFinite(c.kwp) ? `${name} · ${c.kwp} kWp` : name;
}

// Whether an item is done (see the kinds in checklist-templates.js).
function itemDone(item, answer) {
    answer = answer || {};
    switch (item.type) {
        case "photo": return Array.isArray(answer.photos) && answer.photos.length > 0;
        case "text": return Boolean((answer.v || "").trim());
        case "lengths": return Number.isFinite(answer.ac) && Number.isFinite(answer.dc);
        case "choice": return item.options.includes(answer.v)
            && (!item.photoRequired || (Array.isArray(answer.photos) && answer.photos.length > 0));
        case "check": return answer.done === true;
        default: return false;
    }
}

// { inspection: { done, total }, commissioning: { done, total } }, or {} when
// the system's checklist is coming soon.
function checklistProgress(c) {
    const out = {};
    if (!checklistOf(c)) return out;
    for (const tab of CHECKLIST_TABS) {
        const items = tabItems(c, tab.id);
        out[tab.id] = { done: items.filter((item) => itemDone(item, (c.items || {})[item.id])).length, total: items.length };
    }
    return out;
}

// Where the job is: "inspection" until the site inspection is done, then
// "commissioning", then "complete"; "soon" with no checklist for its system.
function checklistStage(c) {
    const p = checklistProgress(c);
    if (!p.inspection) return "soon";
    if (p.inspection.done < p.inspection.total) return "inspection";
    if (p.commissioning.done < p.commissioning.total) return "commissioning";
    return "complete";
}

// An answer as text, for the report and the CSV ("" when not answered).
function answerText(item, answer) {
    answer = answer || {};
    switch (item.type) {
        case "photo": return answer.photos && answer.photos.length ? plural(answer.photos.length, ["file", "files"]) : "";
        case "text": return (answer.v || "").trim();
        case "lengths": return [
            Number.isFinite(answer.ac) ? `AC ${answer.ac} m` : "",
            Number.isFinite(answer.dc) ? `DC ${answer.dc} m` : "",
        ].filter(Boolean).join(" · ");
        case "choice": return answer.v || "";
        case "check": return answer.done ? "Done" : "";
        default: return "";
    }
}

// Photos uploaded to this checklist (checklists/<id>/…), the ones deleted with
// it. Files linked from the visit request ("Import from Ocular Visit") belong
// to the request and are left alone.
const isChecklistFile = (path) => path.startsWith(`${CK_COLLECTION}/`);

function checklistPhotoPaths(c) {
    return Object.values(c.items || {})
        .flatMap((answer) => (Array.isArray(answer.photos) ? answer.photos : []))
        .filter(isChecklistFile);
}

// The line under a checklist's name: system and each tab's progress.
function checklistMeta(c) {
    const p = checklistProgress(c);
    const bits = [systemLabel(c)];
    if (p.inspection) for (const tab of CHECKLIST_TABS) bits.push(`${tab.title} ${p[tab.id].done}/${p[tab.id].total}`);
    else bits.push("Checklist coming soon");
    return bits.filter(Boolean).join(" · ");
}

function checklistBadge(c) {
    const stage = checklistStage(c);
    const kind = stage === "complete" ? "" : stage === "soon" ? "admin-badge-off" : "admin-badge-stage";
    return el("span", `admin-badge ${kind}`.trim(), CK_STAGES[stage]);
}

// Who can delete a checklist: Edit + delete, or Edit for one they started.
const canDeleteChecklist = (c) => can("checklists", "delete")
    || (can("checklists", "edit") && (c.createdBy || "").toLowerCase() === currentEmail);

// Editors open the checklist itself; viewers its read-only report.
function openChecklist(c) {
    if (can("checklists", "edit")) showChecklistForm(c);
    else showEntry("checklists", c.id);
}

// One checklist as a list entry. Editors open the form (in the pane, or at the
// top of the page on phones); for viewers it opens the report.
function renderChecklist(c) {
    const details = entryShell(c.clientName, checklistMeta(c), toDate(c.updatedAt) || toDate(c.createdAt), { badge: checklistBadge(c) });
    if (can("checklists", "edit")) {
        details.querySelector("summary").addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            showChecklistForm(c);
        });
        return details;
    }
    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error, printButton(() => c));
    details.append(actions);
    const body = el("div", "admin-ck-body");
    details.append(body);
    let built = false;
    details.addEventListener("toggle", () => {
        if (!details.open || built) return;
        built = true;
        body.replaceChildren(checklistReport(c));
    });
    return details;
}

function printButton(getChecklist, localUrls) {
    const button = el("button", "admin-action");
    button.type = "button";
    button.append(el("span", "material-symbols-rounded", "print"), "Print report");
    button.addEventListener("click", async () => {
        button.disabled = true;
        try {
            await printChecklist(getChecklist(), localUrls);
        } finally {
            button.disabled = false;
        }
    });
    return button;
}

// A Storage path's address to show it (a just-uploaded photo's local copy if
// there is one).
function fileUrl(path, localUrls) {
    if (localUrls && localUrls.has(path)) return Promise.resolve(localUrls.get(path));
    return loadStorage().then(({ storageSdk, storage }) => storageSdk.getDownloadURL(storageSdk.ref(storage, path)));
}

const isPdfPath = (path) => /\.pdf$/i.test(path);
const isPhotoPath = (path) => attachmentKind("", path) === "image";

// The read-only view: the job, then each tab's items with answers, notes and
// photos.
function checklistReport(c) {
    const wrap = el("div", "admin-ck-report");
    const facts = el("dl", "admin-details");
    facts.append(
        detailRow("Address", c.address),
        detailRow("System type", systemLabel(c, { full: true })),
        detailRow("Started", `${formatDate(toDate(c.createdAt))}${c.createdBy ? ` · ${c.createdBy}` : ""}`),
        detailRow("Last saved", `${formatDate(toDate(c.updatedAt))}${c.updatedBy ? ` · ${c.updatedBy}` : ""}`),
    );
    wrap.append(facts);
    if (!checklistOf(c)) {
        wrap.append(soonNote(c));
        return wrap;
    }
    const p = checklistProgress(c);
    for (const tab of CHECKLIST_TABS) {
        const sec = el("section", "admin-ck-report-tab");
        sec.append(el("h3", "admin-ck-report-title", `${tab.title} · ${p[tab.id].done} of ${p[tab.id].total} done`));
        for (const item of tabItems(c, tab.id)) {
            const answer = (c.items || {})[item.id] || {};
            const done = itemDone(item, answer);
            const row = el("div", "admin-ck-item");
            row.dataset.done = String(done);
            const head = el("div", "admin-ck-item-head");
            head.append(tickMark(), itemLabel(item));
            row.append(head);
            if (!done || item.type !== "photo") row.append(el("div", "admin-ck-report-answer", done ? answerText(item, answer) || "Done" : "Not done yet"));
            if (answer.note) row.append(el("div", "admin-ck-report-note", answer.note));
            const photos = Array.isArray(answer.photos) ? answer.photos : [];
            if (photos.length) {
                const grid = el("ul", "admin-attachment-grid");
                row.append(grid);
                loadAttachments(photos, grid);
            }
            sec.append(row);
        }
        wrap.append(sec);
    }
    return wrap;
}

function tickMark() {
    const mark = el("span", "admin-ck-tick");
    mark.append(el("span", "material-symbols-rounded", "check"));
    return mark;
}

function itemLabel(item) {
    const label = el("div", "admin-ck-label");
    label.append(el("div", "admin-ck-text", item.text));
    if (item.hint) label.append(el("div", "admin-ck-hint", item.hint));
    return label;
}

function soonNote(c) {
    const note = el("div", "admin-ck-soon");
    note.append(
        el("span", "material-symbols-rounded", "hourglass_top"),
        el("strong", "", `${(systemInfo(c.system) || {}).label || "This system"} checklist coming soon`),
        el("span", "", "For now, only the MX2250 micro inverter has a checklist. The job's details can still be saved."),
    );
    return note;
}

// ---- the checklist form

// True while the open checklist form has unsaved changes (see the guard
// below, and the beforeunload handler near the inventory's).
let checklistDirty = null;
// Saves the open checklist's changes, if any (before an automatic sign-out).
let flushChecklist = null;

// The form in the detail pane (at the top of the page on phones). `c` null
// starts a new checklist: it's created when first saved.
function showChecklistForm(c) {
    formOpen = true;
    itemFormOpen = false;
    selected = c ? { tab: "checklists", id: c.id } : null;
    // A user's "New checklist" is their home page: no back button there.
    setBackButton({ hidden: role === "user" && !c });
    detailPane.querySelector(".admin-detail-kind").textContent = c ? TABS.checklists.label : "New checklist";
    const main = el("div", "admin-entry-main");
    const title = el("span", "admin-entry-title", c ? c.clientName || "(no name)" : "New checklist");
    const meta = el("span", "admin-entry-meta", c ? checklistMeta(c) : "Enter the job's details, then work through each tab.");
    main.append(title, meta);
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(checklistForm(c, { title, meta }));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

function checklistForm(existing, header) {
    const id = existing ? existing.id : firestore.doc(firestore.collection(db, CK_COLLECTION)).id;
    const ref = firestore.doc(db, CK_COLLECTION, id);
    // The entry deleting works on; follows each save.
    const record = existing || { id };
    let saved = Boolean(existing);
    const fields = (c) => ({
        clientName: c.clientName || "",
        address: c.address || "",
        system: systemInfo(c.system) ? c.system : SYSTEMS[0].id,
        kwp: Number.isFinite(c.kwp) ? c.kwp : null,
        visitId: c.visitId || "",
        items: clone(c.items || {}),
    });
    // `state` is what's on screen; `base` what's saved.
    let base = fields(record);
    const state = clone(base);
    // Uploaded photos shown from the local file, and uploaded files taken off
    // an item (deleted from Storage once the removal is saved).
    const localUrls = new Map();
    const removed = new Set();

    const form = el("div", "admin-ck-form");

    // ---- job details
    const job = el("section", "admin-ck-job");
    job.append(el("h3", "admin-ck-heading", "Job details"));
    const grid = el("div", "admin-install-grid");
    const field = (label, { wide, required } = {}) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        wrap.append(el("span", "admin-label", required ? `${label} *` : label));
        grid.append(wrap);
        return wrap;
    };
    const input = (attrs) => Object.assign(el("input"), { type: "text", autocomplete: "off", ...attrs });

    const nameWrap = field("Client name", { wide: true, required: true });
    nameWrap.classList.add("admin-ck-name");
    const nameInput = input({ maxLength: 100, value: state.clientName, placeholder: "Type to search Ocular Visits, or enter a name" });
    const suggest = el("ul", "admin-ck-suggest");
    suggest.hidden = true;
    const linkNote = el("div", "admin-ck-linked");
    nameWrap.append(nameInput, suggest, linkNote);

    const addressInput = input({ maxLength: 300, value: state.address });
    field("Address", { wide: true }).append(addressInput);

    // System type: a segmented control; the micro inverter also asks for kWp.
    const systemWrap = el("div", "admin-field admin-install-wide");
    systemWrap.append(el("span", "admin-label", "System type *"));
    const systems = el("div", "admin-ck-systems");
    systems.setAttribute("role", "radiogroup");
    systems.setAttribute("aria-label", "System type");
    const systemButtons = SYSTEMS.map((s) => {
        const button = el("button", "admin-ck-system");
        button.type = "button";
        button.setAttribute("role", "radio");
        button.append(el("span", "", s.label));
        if (!CHECKLISTS[s.id]) button.append(el("span", "admin-ck-system-soon", "Coming soon"));
        button.addEventListener("click", () => {
            state.system = s.id;
            // The kWp box keeps its value while hidden, for switching back.
            const kwp = parseFloat(kwpInput.value);
            state.kwp = s.kwp && Number.isFinite(kwp) ? kwp : null;
            drawSystem();
            drawTabs();
            changed();
        });
        systems.append(button);
        return [s.id, button];
    });
    systemWrap.append(systems);
    grid.append(systemWrap);

    const kwpWrap = field("System size (kWp)");
    const kwpInput = input({ type: "number", inputMode: "decimal", min: "0", step: "0.01", value: state.kwp ?? "", placeholder: "e.g. 5.2" });
    kwpWrap.append(kwpInput);
    job.append(grid);

    function drawSystem() {
        for (const [key, button] of systemButtons) button.setAttribute("aria-checked", String(key === state.system));
        kwpWrap.hidden = !(systemInfo(state.system) || {}).kwp;
    }

    // The visit request this checklist is linked to, with Unlink.
    function drawLink() {
        const visit = state.visitId ? jobById(state.visitId) : null;
        linkNote.hidden = !state.visitId;
        if (!state.visitId) return;
        const unlink = el("button", "admin-ck-unlink");
        unlink.type = "button";
        unlink.textContent = "Unlink";
        unlink.addEventListener("click", () => {
            state.visitId = "";
            drawLink();
            drawTabs();
            changed();
        });
        linkNote.replaceChildren(
            el("span", "material-symbols-rounded", "link"),
            el("span", "", visit ? `Linked to ${visit.name || "a client"}'s Ocular Visit request${installLabel(visit) ? ` (${installLabel(visit)})` : ""}` : "Linked to an Ocular Visit request"),
            unlink,
        );
    }

    // Suggestions from Ocular Visits as the name is typed.
    function drawSuggestions() {
        const term = nameInput.value.trim().toLowerCase();
        // Each of a client's installs has its own checklist.
        const found = term.length < 2 ? [] : visitJobs()
            .filter((v) => v.id !== state.visitId && [v.name, v.address, v.phone].join(" ").toLowerCase().includes(term))
            .slice(0, CK_SUGGESTIONS);
        suggest.hidden = !found.length;
        suggest.replaceChildren(...found.map((v) => {
            const other = data.checklists.find((x) => x.visitId === v.id && x.id !== id);
            const stage = stageInfo("visits", stageOf("visits", v));
            const li = el("li");
            const button = el("button", "admin-ck-suggestion");
            button.type = "button";
            const info = el("span", "admin-ck-suggestion-info");
            info.append(el("strong", "", v.name || "(no name)"), el("span", "", [installLabel(v), v.address, stage && stage.label].filter(Boolean).join(" · ")));
            button.append(info);
            if (other) button.append(el("span", "admin-badge admin-badge-stage", "Open checklist"));
            button.addEventListener("click", () => {
                suggest.hidden = true;
                // That client already has a checklist: open it instead.
                if (other) {
                    if (dirty() && !confirm("This checklist has unsaved changes. Leave without saving?")) return;
                    checklistDirty = null;
                    showChecklistForm(other);
                    return;
                }
                state.clientName = (v.name || "").slice(0, 100);
                state.address = (v.address || "").slice(0, 300);
                state.visitId = v.id;
                nameInput.value = state.clientName;
                addressInput.value = state.address;
                drawLink();
                drawTabs();
                changed();
            });
            li.append(button);
            return li;
        }));
    }

    nameInput.addEventListener("input", () => {
        state.clientName = nameInput.value;
        drawSuggestions();
        changed();
    });
    nameInput.addEventListener("keydown", (e) => {
        if (e.key === "Escape") suggest.hidden = true;
    });
    nameWrap.addEventListener("focusout", (e) => {
        if (!nameWrap.contains(e.relatedTarget)) suggest.hidden = true;
    });
    nameInput.addEventListener("change", () => {
        nameInput.value = tidyName(nameInput.value);
        state.clientName = nameInput.value;
        changed();
    });
    addressInput.addEventListener("input", () => {
        state.address = addressInput.value;
        changed();
    });
    addressInput.addEventListener("change", () => {
        addressInput.value = tidyAddress(addressInput.value);
        state.address = addressInput.value;
        changed();
    });
    kwpInput.addEventListener("input", () => {
        const value = parseFloat(kwpInput.value);
        state.kwp = Number.isFinite(value) ? value : null;
        changed();
    });

    // ---- the two tabs
    const tabBar = el("div", "admin-ck-tabs");
    tabBar.setAttribute("role", "tablist");
    tabBar.setAttribute("aria-label", "Checklist");
    const tabButtons = CHECKLIST_TABS.map((tab) => {
        const button = el("button", "admin-ck-tab");
        button.type = "button";
        button.setAttribute("role", "tab");
        const count = el("span", "admin-ck-tab-count");
        button.append(el("span", "material-symbols-rounded", tab.icon), el("span", "admin-ck-tab-name", tab.title), count);
        button.addEventListener("click", () => {
            ckTab = tab.id;
            drawTabs();
        });
        tabBar.append(button);
        return { tab, button, count };
    });
    const panel = el("section", "admin-ck-panel");
    panel.setAttribute("role", "tabpanel");

    function drawTabs() {
        const p = checklistProgress(state);
        for (const { tab, button, count } of tabButtons) {
            button.setAttribute("aria-selected", String(tab.id === ckTab));
            count.textContent = p[tab.id] ? `${p[tab.id].done}/${p[tab.id].total}` : "";
            button.classList.toggle("admin-ck-tab-done", Boolean(p[tab.id]) && p[tab.id].done === p[tab.id].total);
        }
        panel.replaceChildren(...(checklistOf(state) ? tabItems(state, ckTab).map(itemRow) : [soonNote(state)]));
    }

    // Updates the tab counts (and the header) without redrawing the items.
    function drawCounts() {
        const p = checklistProgress(state);
        for (const { tab, count, button } of tabButtons) {
            count.textContent = p[tab.id] ? `${p[tab.id].done}/${p[tab.id].total}` : "";
            button.classList.toggle("admin-ck-tab-done", Boolean(p[tab.id]) && p[tab.id].done === p[tab.id].total);
        }
    }

    // One item's answer; empty parts are dropped, and so is an empty answer.
    function setItem(itemId, patch) {
        const next = { ...(state.items[itemId] || {}), ...patch };
        for (const key of Object.keys(next)) {
            const value = next[key];
            if (value === "" || value === null || value === undefined || value === false || (Array.isArray(value) && !value.length)) delete next[key];
        }
        if (Object.keys(next).length) state.items[itemId] = next;
        else delete state.items[itemId];
    }
    const answerOf = (itemId) => state.items[itemId] || {};

    function itemRow(item) {
        const row = el("div", `admin-ck-item admin-ck-item-${item.type}`);
        const head = el("div", "admin-ck-item-head");
        row.append(head);
        const sync = () => {
            row.dataset.done = String(itemDone(item, answerOf(item.id)));
            drawCounts();
            changed();
        };

        // Note: behind a button until there's one.
        const note = el("textarea", "admin-ck-note");
        note.rows = 2;
        note.maxLength = 500;
        note.placeholder = item.notePlaceholder || "Add a note";
        note.setAttribute("aria-label", `Note for: ${item.text}`);
        note.value = answerOf(item.id).note || "";
        note.hidden = !note.value && !item.showNote;
        note.addEventListener("input", () => {
            setItem(item.id, { note: note.value.trim() ? note.value : "" });
            sync();
        });
        const noteButton = el("button", "admin-ck-tool");
        noteButton.type = "button";
        noteButton.append(el("span", "material-symbols-rounded", "edit_note"), "Note");
        noteButton.hidden = !note.hidden;
        noteButton.addEventListener("click", () => {
            note.hidden = false;
            noteButton.hidden = true;
            note.focus();
        });
        const tools = el("div", "admin-ck-tools");

        if (item.type === "check") {
            // The whole line is the tick.
            const toggle = el("button", "admin-ck-check");
            toggle.type = "button";
            toggle.append(tickMark(), itemLabel(item));
            const draw = () => toggle.setAttribute("aria-pressed", String(answerOf(item.id).done === true));
            toggle.addEventListener("click", () => {
                setItem(item.id, { done: answerOf(item.id).done !== true });
                draw();
                sync();
            });
            draw();
            head.append(toggle);
        } else {
            head.append(tickMark(), itemLabel(item));
        }

        if (item.type === "text") {
            const box = Object.assign(el("input", "admin-ck-input"), {
                type: "text", maxLength: 100, value: answerOf(item.id).v || "", placeholder: item.placeholder || "",
            });
            box.setAttribute("aria-label", item.text);
            box.addEventListener("input", () => {
                setItem(item.id, { v: box.value.trim() ? box.value : "" });
                sync();
            });
            row.append(box);
        }

        if (item.type === "lengths") {
            const pair = el("div", "admin-ck-lengths");
            for (const key of ["ac", "dc"]) {
                const wrap = el("label", "admin-ck-length");
                const box = Object.assign(el("input", "admin-ck-input"), {
                    type: "number", inputMode: "decimal", min: "0", max: String(CK_MAX_METERS), step: "0.1",
                    value: answerOf(item.id)[key] ?? "", placeholder: "0",
                });
                box.addEventListener("input", () => {
                    const value = parseFloat(box.value);
                    setItem(item.id, { [key]: Number.isFinite(value) && value >= 0 && value <= CK_MAX_METERS ? value : null });
                    sync();
                });
                wrap.append(el("span", "admin-ck-length-key", key.toUpperCase()), box, el("span", "admin-ck-length-unit", "m"));
                pair.append(wrap);
            }
            row.append(pair);
        }

        if (item.type === "choice") {
            const choices = el("div", "admin-ck-choices");
            choices.setAttribute("role", "radiogroup");
            choices.setAttribute("aria-label", item.text);
            const buttons = item.options.map((option) => {
                const button = el("button", "admin-ck-choice", option);
                button.type = "button";
                button.setAttribute("role", "radio");
                button.addEventListener("click", () => {
                    // Tapping the chosen one again clears it.
                    setItem(item.id, { v: answerOf(item.id).v === option ? "" : option });
                    draw();
                    sync();
                });
                choices.append(button);
                return [option, button];
            });
            const draw = () => { for (const [option, button] of buttons) button.setAttribute("aria-checked", String(answerOf(item.id).v === option)); };
            draw();
            row.append(choices);
        }

        // Photos: the answer to a photo item, optional on a choice that allows them.
        const photoError = el("p", "admin-ck-error");
        const photos = el("ul", "admin-attachment-grid admin-ck-photos");
        if (item.type === "photo" || item.allowPhoto) {
            const add = el("label", `admin-ck-tool${item.type === "photo" || item.photoRequired ? " admin-ck-tool-main" : ""}`);
            add.append(el("span", "material-symbols-rounded", "photo_camera"), item.type === "photo" ? item.label || "Add photo" : item.photoRequired ? "Add photo" : "Photo (optional)");
            const fileInput = Object.assign(el("input"), { type: "file", accept: "image/*", multiple: true, hidden: true });
            add.append(fileInput);
            fileInput.addEventListener("change", async () => {
                const files = [...fileInput.files];
                fileInput.value = "";
                if (files.length) await upload(files);
            });
            tools.append(add);

            // "Import from Ocular Visit": links the visit request's files.
            if (item.fromVisit) {
                const visit = state.visitId ? jobById(state.visitId) : null;
                const visitFiles = visit ? serialList(visit.attachments) : [];
                if (visitFiles.length) {
                    const importButton = el("button", "admin-ck-tool");
                    importButton.type = "button";
                    importButton.append(el("span", "material-symbols-rounded", "attach_file"), `Import from Ocular Visit (${visitFiles.length})`);
                    importButton.addEventListener("click", () => {
                        const current = answerOf(item.id).photos || [];
                        const fresh = visitFiles.filter((path) => !current.includes(path));
                        const room = Math.max(0, CK_MAX_PHOTOS - current.length);
                        photoError.textContent = !fresh.length ? "Those files are already added."
                            : fresh.length > room ? `Up to ${CK_MAX_PHOTOS} files per item${room ? `: added the first ${room}` : ""}.` : "";
                        if (!fresh.length || !room) return;
                        setItem(item.id, { photos: [...current, ...fresh.slice(0, room)] });
                        drawPhotos();
                        sync();
                    });
                    tools.append(importButton);
                }
            }
        }
        tools.append(noteButton);
        row.append(photos, tools, photoError, note);

        async function upload(files) {
            photoError.textContent = "";
            say("Uploading…", "busy");
            try {
                const { storageSdk, storage } = await loadStorage();
                let n = 0;
                for (const file of files) {
                    if ((answerOf(item.id).photos || []).length >= CK_MAX_PHOTOS) {
                        photoError.textContent = `Up to ${CK_MAX_PHOTOS} photos per item.`;
                        break;
                    }
                    if (!/^image\//i.test(fileType(file))) {
                        photoError.textContent = `${file.name} isn't a photo.`;
                        continue;
                    }
                    const prepared = await shrinkImage(file);
                    if (prepared.size > MAX_FILE_BYTES) {
                        photoError.textContent = `${file.name} is over 10 MB.`;
                        continue;
                    }
                    const path = `${CK_COLLECTION}/${id}/${item.id}-${Date.now()}-${++n}-${safeFileName(prepared.name)}`;
                    await storageSdk.uploadBytes(storageSdk.ref(storage, path), prepared, { contentType: fileType(prepared) });
                    localUrls.set(path, URL.createObjectURL(prepared));
                    setItem(item.id, { photos: [...(answerOf(item.id).photos || []), path] });
                    drawPhotos();
                    sync();
                }
            } catch (err) {
                console.error("Admin: uploading checklist photo failed", err);
                photoError.textContent = err.code === "storage/unauthorized"
                    ? "Couldn't upload: publish the latest /storage.rules in the Firebase console."
                    : "Couldn't upload that photo. Check your connection and try again.";
            }
            changed();
        }

        function photoThumb(path, index, all) {
            const li = el("li");
            const linked = !isChecklistFile(path);
            const pdf = isPdfPath(path);
            const frame = el(pdf ? "a" : "button", `admin-thumb admin-ck-photo${pdf ? " admin-ck-photo-pdf" : ""}`);
            const url = fileUrl(path, localUrls);
            if (pdf) {
                frame.target = "_blank";
                frame.rel = "noopener";
                frame.title = `Open ${path.split("/").pop()}`;
                frame.append(el("span", "material-symbols-rounded", "picture_as_pdf"), el("span", "admin-ck-photo-label", "PDF"));
                url.then((href) => { frame.href = href; }).catch(() => frame.classList.add("admin-ck-photo-broken"));
            } else {
                frame.type = "button";
                frame.title = "View photo";
                const img = el("img");
                img.alt = item.text;
                img.addEventListener("error", () => frame.classList.add("admin-ck-photo-broken"));
                url.then((src) => { img.src = src; }).catch(() => frame.classList.add("admin-ck-photo-broken"));
                frame.append(img);
                // Opens the full-size viewer over this item's photos.
                frame.addEventListener("click", async () => {
                    const shown = all.filter((p) => !isPdfPath(p));
                    const images = await Promise.all(shown.map(async (p) => ({ name: p.split("/").pop(), url: await fileUrl(p, localUrls).catch(() => "") })));
                    const ready = images.filter((f) => f.url);
                    if (ready.length) openViewer(ready, Math.max(0, ready.findIndex((f) => f.name === path.split("/").pop())));
                });
            }
            if (linked) {
                const tag = el("span", "admin-ck-photo-linked", "From visit");
                tag.title = "Linked from the Ocular Visit request; removing it here doesn't delete the client's file.";
                frame.append(tag);
            }
            const remove = el("button", "admin-ck-photo-remove");
            remove.type = "button";
            remove.setAttribute("aria-label", linked ? "Unlink file" : "Remove photo");
            remove.append(el("span", "material-symbols-rounded", "close"));
            remove.addEventListener("click", () => {
                setItem(item.id, { photos: (answerOf(item.id).photos || []).filter((p) => p !== path) });
                // Linked files belong to the visit request: only unlinked.
                if (!linked) removed.add(path);
                drawPhotos();
                sync();
            });
            li.append(frame, remove);
            return li;
        }
        function drawPhotos() {
            const all = answerOf(item.id).photos || [];
            photos.replaceChildren(...all.map((path, i) => photoThumb(path, i, all)));
        }

        drawPhotos();
        row.dataset.done = String(itemDone(item, answerOf(item.id)));
        return row;
    }

    // ---- save, print, delete
    const bar = el("div", "admin-ck-bar");
    const statusText = el("span", "admin-ck-status");
    statusText.setAttribute("role", "status");
    const error = el("span", "admin-action-error");
    const buttons = el("div", "admin-ck-bar-buttons");
    const saveButton = el("button", "admin-action admin-action-primary");
    saveButton.type = "button";
    saveButton.append(el("span", "material-symbols-rounded", "save"), "Save");
    buttons.append(printButton(() => ({ ...record, ...state, id }), localUrls));
    const deleteSlot = el("span", "admin-ck-delete");
    buttons.append(deleteSlot, saveButton);
    const statusLine = el("div", "admin-ck-bar-text");
    statusLine.append(statusText, error);
    bar.append(statusLine, buttons);

    function drawDelete() {
        deleteSlot.replaceChildren(...(saved && canDeleteChecklist(record) ? [deleteButton("checklists", record, error)] : []));
    }

    let saving = false;
    // Fields that differ from what's saved, and item ids whose answer does.
    const changes = () => {
        const fieldKeys = ["clientName", "address", "system", "kwp", "visitId"].filter((key) => state[key] !== base[key]);
        const ids = [...new Set([...Object.keys(state.items), ...Object.keys(base.items)])]
            .filter((key) => JSON.stringify(state.items[key]) !== JSON.stringify(base.items[key]));
        return { fieldKeys, ids };
    };
    const dirty = () => {
        const { fieldKeys, ids } = changes();
        return fieldKeys.length > 0 || ids.length > 0;
    };
    function say(text, tone = "") {
        statusText.textContent = text;
        statusText.dataset.state = tone;
    }
    function changed() {
        const isDirty = dirty();
        saveButton.disabled = saving || (saved && !isDirty);
        if (saving) return;
        if (!saved) say(isDirty ? "Not saved yet" : "New checklist: nothing saved yet", isDirty ? "dirty" : "");
        else if (isDirty) say("Unsaved changes", "dirty");
        else say(`Saved${record.updatedAt ? ` · ${formatDate(toDate(record.updatedAt))}` : ""}`, "ok");
        header.meta.textContent = checklistMeta(state);
    }

    async function save() {
        error.textContent = "";
        state.clientName = tidyName(state.clientName.trim());
        state.address = tidyAddress(state.address.trim());
        nameInput.value = state.clientName;
        addressInput.value = state.address;
        if (!state.clientName) {
            error.textContent = "Enter the client's name.";
            nameInput.focus();
            return false;
        }
        if (state.kwp !== null && !(state.kwp > 0 && state.kwp <= CK_MAX_KWP)) {
            error.textContent = `Enter the system size in kWp (up to ${CK_MAX_KWP}), or leave it blank.`;
            kwpInput.focus();
            return false;
        }
        saving = true;
        changed();
        say("Saving…", "busy");
        const snapshot = clone(state);
        try {
            if (!saved) {
                await firestore.setDoc(ref, {
                    ...snapshot,
                    version: CHECKLIST_VERSION,
                    createdAt: firestore.serverTimestamp(),
                    createdBy: currentEmail,
                    updatedAt: firestore.serverTimestamp(),
                    updatedBy: currentEmail,
                });
            } else {
                const { fieldKeys, ids } = changes();
                const patch = { updatedAt: firestore.serverTimestamp(), updatedBy: currentEmail };
                for (const key of fieldKeys) patch[key] = snapshot[key];
                for (const itemId of ids) patch[`items.${itemId}`] = snapshot.items[itemId] || firestore.deleteField();
                await firestore.updateDoc(ref, patch);
            }
        } catch (err) {
            console.error("Admin: saving checklist failed", err);
            saving = false;
            error.textContent = err.code === "permission-denied"
                ? "Couldn't save. Publish the latest /firestore.rules in the Firebase console, then try again."
                : "Couldn't save. Check your connection and try again.";
            changed();
            return false;
        }
        const now = { toDate: () => new Date() };
        if (!saved) Object.assign(record, { createdAt: now, createdBy: currentEmail, version: CHECKLIST_VERSION });
        Object.assign(record, snapshot, { updatedAt: now, updatedBy: currentEmail });
        base = snapshot;
        saved = true;
        saving = false;
        // Uploaded photos taken off an item, now that's saved.
        const gone = [...removed].filter((path) => !Object.values(state.items).some((a) => (a.photos || []).includes(path)));
        removed.clear();
        if (gone.length) {
            loadStorage().then(({ storageSdk, storage }) => Promise.all(gone.map((path) => storageSdk.deleteObject(storageSdk.ref(storage, path))
                .catch((err) => console.warn("Admin: couldn't delete checklist photo", path, err)))));
        }
        selected = { tab: "checklists", id };
        header.title.textContent = state.clientName;
        detailPane.querySelector(".admin-detail-kind").textContent = TABS.checklists.label;
        setBackButton();
        drawDelete();
        changed();
        // Refreshes the list; the form stays as it is (formOpen).
        loadSubmissions();
        return true;
    }
    saveButton.addEventListener("click", save);

    checklistDirty = () => form.isConnected && dirty();
    flushChecklist = () => (form.isConnected && dirty() && !saving ? save() : null);

    form.append(job, tabBar, panel, bar);
    drawSystem();
    drawLink();
    drawTabs();
    drawDelete();
    changed();
    return form;
}

// Leaving the checklist form with unsaved changes (another entry, a tab, the
// back button, the menu) asks first.
document.addEventListener("click", (e) => {
    if (!checklistDirty || !checklistDirty()) return;
    const target = e.target.closest("button, summary, a");
    if (!target || target.closest(".admin-ck-form, dialog, .admin-refresh, .admin-export")) return;
    if (confirm("This checklist has unsaved changes. Leave without saving?")) {
        checklistDirty = null;
        return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
}, true);

// ---- the printed report

// Prints a report of the checklist (the browser's print dialog, where "Save as
// PDF" makes a PDF): the job's details, then each tab's items with answers,
// notes and photos. Only the report is printed (the "Print report" block at
// the end of styles.css).
async function printChecklist(c, localUrls) {
    document.querySelectorAll(".admin-print").forEach((old) => old.remove());
    const sheet = el("div", "admin-print");
    const tpl = checklistOf(c);

    // Header: a small logo, then the report's number and when it was printed.
    const head = el("header", "admin-print-head");
    const logo = el("img", "admin-print-logo");
    logo.src = "../global-elements/element3.png";
    logo.alt = "HPH Renewable";
    const ref = String(c.id || "").slice(0, 6).toUpperCase();
    head.append(logo, el("span", "admin-print-ref", `${ref ? `Checklist ${ref} · ` : ""}Printed ${formatDate(new Date())}`));
    sheet.append(head, el("h1", "admin-print-title", tpl ? tpl.title : "Installer checklist"));

    // The job, as a two-column box.
    const facts = el("dl", "admin-print-facts");
    const fact = (label, value, wide) => {
        const cell = el("div", wide ? "admin-print-fact admin-print-fact-wide" : "admin-print-fact");
        cell.append(el("dt", "", label), el("dd", "", value || "—"));
        facts.append(cell);
    };
    const when = (date, by) => (date ? `${formatDate(date)}${by ? ` · ${by}` : ""}` : "Not saved yet");
    fact("Client name", c.clientName);
    fact("System type", systemLabel(c, { full: true }));
    fact("Address", c.address, true);
    fact("Started", when(toDate(c.createdAt), c.createdBy));
    fact("Last saved", when(toDate(c.updatedAt), c.updatedBy));
    sheet.append(facts);

    const pictures = [];
    if (!tpl) {
        sheet.append(el("p", "admin-print-soon", `The ${(systemInfo(c.system) || {}).label || ""} checklist is coming soon.`));
    } else {
        const p = checklistProgress(c);
        for (const tab of CHECKLIST_TABS) {
            const sec = el("section", "admin-print-section");
            const h2 = el("h2");
            h2.append(el("span", "", tab.title), el("span", "admin-print-count", `${p[tab.id].done} of ${p[tab.id].total} done`));
            sec.append(h2);
            for (const item of tabItems(c, tab.id)) {
                const answer = (c.items || {})[item.id] || {};
                const done = itemDone(item, answer);
                const paths = Array.isArray(answer.photos) ? answer.photos : [];
                // One line: mark, item, answer on the right; then any note
                // and photos underneath.
                const row = el("div", "admin-print-item");
                row.dataset.done = String(done);
                const photoCount = paths.filter(isPhotoPath).length;
                const fileCount = paths.length - photoCount;
                const result = !done ? (item.type === "photo" ? "No photo" : "Not done")
                    : item.type === "photo" || (item.allowPhoto && paths.length && !answerText(item, answer))
                        ? [photoCount && plural(photoCount, ["photo", "photos"]), fileCount && plural(fileCount, ["file", "files"])].filter(Boolean).join(" · ")
                        : answerText(item, answer) || "Done";
                row.append(
                    el("span", "admin-print-mark", done ? "✓" : "○"),
                    el("span", "admin-print-text", item.text),
                    el("span", "admin-print-answer", result),
                );
                if (answer.note) row.append(el("div", "admin-print-note", answer.note));
                if (paths.length) {
                    const grid = el("div", "admin-print-photos");
                    for (const path of paths) {
                        if (isPhotoPath(path)) {
                            const img = el("img");
                            img.alt = item.text;
                            grid.append(img);
                            pictures.push(fileUrl(path, localUrls).then((src) => new Promise((resolve) => {
                                img.addEventListener("load", resolve, { once: true });
                                img.addEventListener("error", () => { img.remove(); resolve(); }, { once: true });
                                img.src = src;
                            })).catch(() => img.remove()));
                        } else {
                            const file = el("div", "admin-print-file");
                            file.append(el("strong", "", isPdfPath(path) ? "PDF" : "File"), el("span", "", path.split("/").pop()));
                            grid.append(file);
                        }
                    }
                    row.append(grid);
                }
                sec.append(row);
            }
            sheet.append(sec);
        }
    }
    sheet.append(el("footer", "admin-print-foot", `HPH Renewable${ref ? ` · Checklist ${ref}` : ""}`));
    document.body.append(sheet);
    // Photos load before the print dialog opens (or after 10 s, whichever's first).
    await Promise.race([Promise.all(pictures), new Promise((resolve) => setTimeout(resolve, 10000))]);
    // The browser suggests the page title as the PDF's file name:
    // "Maria Santos - MX2250 Checklist - 2026-10-21" (the last-saved date).
    const pageTitle = document.title;
    document.title = printFileName(c);
    window.addEventListener("afterprint", () => {
        sheet.remove();
        document.title = pageTitle;
    }, { once: true });
    window.print();
}

// "<client> - <checklist> - <YYYY-MM-DD>", without characters file names
// can't hold.
function printFileName(c) {
    const date = toDate(c.updatedAt) || new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const tpl = checklistOf(c);
    const checklist = tpl ? tpl.title : `${(systemInfo(c.system) || {}).short || "Installer"} Checklist`;
    return [c.clientName || "No name", checklist, day]
        .map((part) => part.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim())
        .join(" - ");
}

// ---- the admin overview's "Installer checklists" box

function checklistCell(c, tab) {
    const p = checklistProgress(c)[tab];
    const cell = el("button", "admin-ck-cell");
    cell.type = "button";
    if (p) {
        const bar = el("span", "admin-ck-minibar");
        const fill = el("i");
        fill.style.width = `${p.total ? Math.round((p.done / p.total) * 100) : 0}%`;
        bar.append(fill);
        cell.append(bar, el("span", "admin-ck-cell-text", p.done === p.total ? "Done" : `${p.done}/${p.total}`));
    } else {
        cell.append(el("span", "admin-ck-cell-text", "Coming soon"));
    }
    cell.addEventListener("click", () => {
        selectTab("checklists");
        openChecklist(c);
    });
    return cell;
}

function renderChecklistOverview() {
    const box = document.querySelector(".admin-checklists");
    if (role !== "admin") {
        box.hidden = true;
        return;
    }
    box.hidden = false;
    const all = data.checklists;
    const summary = box.querySelector(".admin-checklists-summary");
    const table = box.querySelector(".admin-checklists-table");

    // Where the jobs are, as one bar split by stage (ordered light to dark).
    const stages = all.map(checklistStage);
    const latest = all.map((c) => toDate(c.updatedAt) || toDate(c.createdAt)).filter(Boolean).sort((a, b) => b - a)[0];
    const parts = [
        { label: "At site inspection", value: stages.filter((s) => s === "inspection").length, cls: "admin-ov-o1" },
        { label: "At commissioning", value: stages.filter((s) => s === "commissioning").length, cls: "admin-ov-o2" },
        { label: "Complete", value: stages.filter((s) => s === "complete").length, cls: "admin-ov-o3" },
    ];
    const soon = stages.filter((s) => s === "soon").length;
    if (soon) parts.push({ label: "Checklist coming soon", value: soon, cls: "admin-ov-o0" });
    const figure = segmentBar(parts, { label: "Checklists by stage" });
    figure.append(el("p", "admin-ov-footnote", `${plural(all.length, ["checklist", "checklists"])} · last activity ${latest ? formatDate(latest) : "—"}`));
    summary.replaceChildren(figure);

    const rows = [...all].sort((a, b) => (toDate(b.updatedAt) || toDate(b.createdAt) || 0) - (toDate(a.updatedAt) || toDate(a.createdAt) || 0)).slice(0, 12);
    if (!rows.length) {
        table.replaceChildren(el("p", "admin-empty", "No checklists yet. Installers start them on the Checklists page."));
        capRows(table, []);
        return;
    }
    const head = el("div", "admin-checklists-row admin-checklists-head");
    head.append(el("span", "", "Job"), el("span", "", "System"), ...CHECKLIST_TABS.map((tab) => el("span", "", tab.title)));
    const jobRows = rows.map((c) => {
        const row = el("div", "admin-checklists-row");
        const name = el("span", "admin-checklists-job");
        name.append(el("strong", "", c.clientName || "(no name)"), el("span", "", c.address || ""));
        row.append(name, el("span", "admin-checklists-system", systemLabel(c)), ...CHECKLIST_TABS.map((tab) => checklistCell(c, tab.id)));
        return row;
    });
    table.replaceChildren(head, ...jobRows);
    capRows(table, jobRows);
}

// The Checklists page's CSV: the job, each tab's progress, then every item's
// answer (photo items: how many files), and the notes.
function checklistCsvColumns() {
    const columns = [
        ["Started", (c) => csvDate(toDate(c.createdAt))],
        ["Client", (c) => c.clientName],
        ["Address", (c) => c.address],
        ["System", (c) => (systemInfo(c.system) || {}).label || c.system],
        ["System size (kWp)", (c) => (Number.isFinite(c.kwp) ? c.kwp : "")],
        ["Status", (c) => CK_STAGES[checklistStage(c)]],
        ...CHECKLIST_TABS.map((tab) => [`${tab.title} done`, (c) => {
            const p = checklistProgress(c)[tab.id];
            return p ? `${p.done} of ${p.total}` : "";
        }]),
    ];
    for (const [system, tpl] of Object.entries(CHECKLISTS)) {
        for (const tab of CHECKLIST_TABS) {
            for (const item of tpl[tab.id]) {
                const answer = (c) => (c.system === system ? (c.items || {})[item.id] || {} : null);
                if (item.type === "lengths") {
                    for (const key of ["ac", "dc"]) {
                        columns.push([`${item.text}: ${key.toUpperCase()} (m)`, (c) => {
                            const a = answer(c);
                            return a && Number.isFinite(a[key]) ? a[key] : "";
                        }]);
                    }
                } else {
                    columns.push([item.text, (c) => {
                        const a = answer(c);
                        if (!a) return "";
                        if (item.type === "photo") return a.photos && a.photos.length ? a.photos.length : "";
                        if (item.type === "check") return a.done ? "Yes" : "";
                        return answerText(item, a);
                    }]);
                }
            }
        }
    }
    columns.push(
        ["Notes", (c) => {
            const tpl = checklistOf(c);
            if (!tpl) return "";
            return CHECKLIST_TABS.flatMap((tab) => tpl[tab.id])
                .filter((item) => ((c.items || {})[item.id] || {}).note)
                .map((item) => `${item.text}: ${c.items[item.id].note}`).join("; ");
        }],
        ["Started by", (c) => c.createdBy],
        ["Last updated", (c) => csvDate(toDate(c.updatedAt))],
        ["Last updated by", (c) => c.updatedBy],
        ["Checklist ID", (c) => c.id],
    );
    return columns;
}


// -------------------------------------------------------------- inventory

// Stock on hand, kept by the installer account and admins on the Inventory
// tab. One document per item in `inventory` (name, category, unit, qty, the
// restock level `lowAt`, a note and up to INV_MAX_PHOTOS photos in Storage
// under inventory/<item id>/). Every change to the count (Use, Add stock, Set
// count, and the starting count) is written together with a record in
// `inventoryLog` in one transaction, and the item points at it (`lastLogId`),
// so the history always explains the count. Checked by isValidInventoryItem /
// isValidInventoryLog in /firestore.rules and the inventory/ rule in
// /storage.rules.
const INV_MAX_PHOTOS = 6;
const INV_MAX_QTY = 1000000;
// The add / edit form's choices. An item saved with something else (from
// before these lists) keeps it as an extra choice. The rules only limit length
// (category ≤ 50, unit 1–20 characters), so changing these needs no rule change.
const INV_CATEGORIES = ["Cables & Wiring", "Connectors", "Major Equipment", "Mounting & Racking", "Grounding Hardware"];
const INV_UNITS = ["pcs", "mtrs"];
const INV_REASONS = {
    create: { label: "Added to inventory", icon: "add_box" },
    restock: { label: "Stock added", icon: "add_circle" },
    use: { label: "Used", icon: "remove_circle" },
    count: { label: "Count corrected", icon: "fact_check" },
};
// The stock panel's three ways to change the count.
const INV_MODES = [
    { key: "use", label: "Use", icon: "remove" },
    { key: "restock", label: "Add stock", icon: "add" },
    { key: "count", label: "Set count", icon: "fact_check" },
];
// "Restock needed" filter on the Inventory tab.
let lowOnly = false;
// Category chip on the Inventory tab: "all", a category, or "" (no category).
let activeCategory = "all";
// True while the add / edit item form is in the detail pane.
let itemFormOpen = false;

const inventoryActions = document.querySelector(".admin-inventory-actions");
const lowFilterButton = inventoryActions.querySelector(".admin-low-filter");
const categoryFilter = document.querySelector(".admin-category-filter");

const qtyOf = (item) => (Number.isInteger(item.qty) ? item.qty : 0);
const unitOf = (item) => item.unit || "pcs";
const qtyText = (item, qty = qtyOf(item)) => `${qty.toLocaleString()} ${unitOf(item)}`;

// "out" (none left), "low" (at or below its restock level) or "ok".
function stockState(item) {
    const qty = qtyOf(item);
    if (qty <= 0) return "out";
    if (item.lowAt > 0 && qty <= item.lowAt) return "low";
    return "ok";
}

const needsRestock = (item) => stockState(item) !== "ok";

function stockStateText(item) {
    const state = stockState(item);
    if (state === "out") return "Out of stock";
    if (state === "low") return `Restock needed · at or below ${item.lowAt.toLocaleString()}`;
    return item.lowAt > 0 ? `In stock · restock at ${item.lowAt.toLocaleString()}` : "In stock";
}

function stockBadge(item) {
    const state = stockState(item);
    if (state === "ok") return null;
    return el("span", `admin-badge ${state === "out" ? "admin-badge-stale" : "admin-badge-warn"}`, state === "out" ? "Out of stock" : "Restock");
}

// Out of stock first, then low, then the rest; by name within each.
function byStock(a, b) {
    const rank = { out: 0, low: 1, ok: 2 };
    return rank[stockState(a)] - rank[stockState(b)] || (a.name || "").localeCompare(b.name || "");
}

const canDeleteItem = (item) => can("inventory", "delete")
    || (can("inventory", "edit") && (item.createdBy || "").toLowerCase() === currentEmail);

function inventoryErrorMessage(err) {
    if (err && err.userMessage) return err.userMessage;
    if (err && (err.code === "permission-denied" || err.code === "storage/unauthorized")) {
        return "Permission denied. Publish the latest /firestore.rules and /storage.rules in the Firebase console, then try again.";
    }
    return "Couldn't save. Check your connection and try again.";
}

// Download links for item photos, fetched once per path and shared by the
// list thumbnails, the pane header and the gallery.
const photoUrls = new Map();

function photoUrl(path) {
    if (!photoUrls.has(path)) {
        const url = loadStorage().then(({ storageSdk, storage }) => storageSdk.getDownloadURL(storageSdk.ref(storage, path)));
        url.catch(() => photoUrls.delete(path));
        photoUrls.set(path, url);
    }
    return photoUrls.get(path);
}

// Each photo also has a small JPEG copy beside it, "thumb-<name>" (long edge
// INV_THUMB_EDGE px, a few tens of KB instead of up to a few MB). The list,
// the pane header, the profile photo and the edit form show that; only the
// full-size viewer downloads the photo itself. Paths are never reused, so
// both are uploaded with a year-long browser cache (INV_CACHE).
const INV_THUMB_EDGE = 320;
const INV_CACHE = "private, max-age=31536000, immutable";

function thumbPath(path) {
    return path.replace(/[^/]+$/, (name) => `thumb-${name}`);
}

async function uploadThumb(storageSdk, storage, image, path) {
    const thumb = await resizeToJpeg(image, INV_THUMB_EDGE, 0.8);
    if (!thumb) throw new Error("Couldn't make a thumbnail");
    await storageSdk.uploadBytes(storageSdk.ref(storage, thumbPath(path)), thumb, { contentType: "image/jpeg", cacheControl: INV_CACHE });
}

// The thumbnail's link, or the full photo's for a photo without one (added
// before thumbnails, or one the browser couldn't shrink).
const thumbUrls = new Map();

function thumbUrl(path) {
    if (!thumbUrls.has(path)) {
        const url = loadStorage()
            .then(({ storageSdk, storage }) => storageSdk.getDownloadURL(storageSdk.ref(storage, thumbPath(path))))
            .catch((err) => {
                if (err.code !== "storage/object-not-found") throw err;
                backfillThumb(path);
                return photoUrl(path);
            });
        url.catch(() => thumbUrls.delete(path));
        thumbUrls.set(path, url);
    }
    return thumbUrls.get(path);
}

// Older photos get their thumbnail the first time someone who can edit the
// inventory sees them, one at a time so the visible photos load first. This
// downloads the photo with getBlob, which needs CORS on the Storage bucket;
// if that fails, it stops trying until the page is reloaded.
const thumbsQueued = new Set();
let thumbQueue = Promise.resolve();
let thumbBackfillOff = false;

function backfillThumb(path) {
    if (thumbBackfillOff || thumbsQueued.has(path) || !can("inventory", "edit")) return;
    thumbsQueued.add(path);
    thumbQueue = thumbQueue.then(async () => {
        if (thumbBackfillOff) return;
        try {
            const { storageSdk, storage } = await loadStorage();
            const blob = await storageSdk.getBlob(storageSdk.ref(storage, path));
            await uploadThumb(storageSdk, storage, blob, path);
        } catch (err) {
            if (err.code !== "storage/object-not-found") thumbBackfillOff = true;
            console.warn("Admin: couldn't add a thumbnail for", path, err);
        }
    });
}

// Item photos are saved as a JPEG with a long edge of at most INV_PHOTO_EDGE
// px, whatever their size (enough to tell items apart, and a few hundred KB).
// GIFs, and photos the browser can't open, are kept as they are.
const INV_PHOTO_EDGE = 1600;
const INV_PHOTO_QUALITY = 0.82;

async function shrinkItemPhoto(file) {
    if (!/^image\//i.test(fileType(file)) || /gif$/i.test(fileType(file))) return file;
    try {
        const blob = await resizeToJpeg(file, INV_PHOTO_EDGE, INV_PHOTO_QUALITY);
        if (!blob || blob.size >= file.size) return file;
        return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
    } catch (err) {
        console.warn("Admin: couldn't shrink item photo, uploading as is", err);
        return file;
    }
}

// Photos added before that (up to 2400px, or full size under 2 MB) are
// swapped for a smaller copy the first time an owner opens the page, one at a
// time in the background. Storage files can't be replaced, so each copy is a
// new file; the item then points at it (in a transaction, skipped if the
// photo was removed meanwhile) and the old photo and its thumbnail are
// deleted. Photos already checked are remembered in localStorage
// (PHOTOS_CHECKED_KEY) so they aren't checked again.
const INV_REDO_OVER_BYTES = 500 * 1024;
const PHOTOS_CHECKED_KEY = "hph-admin-photos-checked";
let shrinkingOldPhotos = false;

async function shrinkOldPhotos() {
    if (role !== "admin" || shrinkingOldPhotos) return;
    let checked;
    try { checked = new Set(JSON.parse(localStorage.getItem(PHOTOS_CHECKED_KEY) || "[]")); } catch { checked = new Set(); }
    const remember = (path) => {
        checked.add(path);
        try { localStorage.setItem(PHOTOS_CHECKED_KEY, JSON.stringify([...checked])); } catch { /* not saved, checked again next time */ }
    };
    const todo = data.inventory.flatMap((item) => serialList(item.photos)
        .filter((path) => !checked.has(path))
        .map((path) => ({ id: item.id, path })));
    if (!todo.length) return;
    shrinkingOldPhotos = true;
    let swappedAny = false;
    try {
        const { storageSdk, storage } = await loadStorage();
        for (const { id, path } of todo) {
            // Leave a photo alone while its item's edit form is open here.
            if (formOpen && selected && selected.tab === "inventory" && selected.id === id) continue;
            try {
                const photoRef = storageSdk.ref(storage, path);
                const { size } = await storageSdk.getMetadata(photoRef);
                const small = size > INV_REDO_OVER_BYTES
                    ? await resizeToJpeg(await storageSdk.getBlob(photoRef), INV_PHOTO_EDGE, INV_PHOTO_QUALITY).catch(() => null)
                    : null;
                if (!small || small.size > size * 0.8) { remember(path); continue; }
                const name = path.split("/").pop().replace(/^\d+-\d+-/, "").replace(/\.[^.]+$/, "");
                const newPath = `inventory/${id}/${Date.now()}-1-${safeFileName(name)}.jpg`;
                await storageSdk.uploadBytes(storageSdk.ref(storage, newPath), small, { contentType: "image/jpeg", cacheControl: INV_CACHE });
                await uploadThumb(storageSdk, storage, small, newPath)
                    .catch((err) => console.warn("Admin: couldn't add a thumbnail for", newPath, err));
                const itemRef = firestore.doc(db, "inventory", id);
                const photos = await firestore.runTransaction(db, async (tx) => {
                    const snap = await tx.get(itemRef);
                    const current = snap.exists() ? serialList(snap.data().photos) : [];
                    if (!current.includes(path)) return null;
                    const next = current.map((p) => (p === path ? newPath : p));
                    tx.update(itemRef, { photos: next, updatedAt: firestore.serverTimestamp(), updatedBy: currentEmail });
                    return next;
                });
                if (photos) {
                    await deletePhotos([path]);
                    const local = data.inventory.find((i) => i.id === id);
                    if (local) {
                        local.photos = photos;
                        local.updatedAt = firestore.Timestamp.now();
                        local.updatedBy = currentEmail;
                    }
                    swappedAny = true;
                } else {
                    await deletePhotos([newPath]);
                }
                remember(path);
                remember(newPath);
            } catch (err) {
                if (err.code === "storage/object-not-found") { remember(path); continue; }
                // Offline, or the rules aren't published: try again next time.
                console.warn("Admin: couldn't shrink older item photo", path, err);
                break;
            }
        }
    } finally {
        shrinkingOldPhotos = false;
        // Only the list: re-showing an open item could drop a stock change
        // that's waiting to save. It picks up the new photo when reopened.
        if (swappedAny) renderList();
    }
}

// Deletes item photos and their thumbnails (missing ones are fine).
async function deletePhotos(paths) {
    if (!paths.length) return;
    const { storageSdk, storage } = await loadStorage();
    await Promise.all(paths.flatMap((path) => [path, thumbPath(path)]).map((path) => storageSdk.deleteObject(storageSdk.ref(storage, path)).catch((err) => {
        if (err.code !== "storage/object-not-found") console.warn("Admin: couldn't delete item photo", path, err);
    })));
}

// The square photo beside an item's name (its first photo, or a box icon).
function itemThumb(item) {
    const path = serialList(item.photos)[0];
    const thumb = el("span", path ? "admin-inv-thumb" : "admin-inv-thumb admin-inv-thumb-empty");
    thumb.setAttribute("aria-hidden", "true");
    if (path) {
        thumb.dataset.photo = path;
        const img = el("img");
        img.alt = "";
        img.loading = "lazy";
        img.decoding = "async";
        thumb.append(img);
        thumbUrl(path)
            .then((url) => { img.src = url; })
            .catch(() => thumb.classList.add("admin-inv-thumb-broken"));
    } else {
        thumb.append(el("span", "material-symbols-rounded", "inventory_2"));
    }
    return thumb;
}

// Fills in the thumbnails under `root` (also used on the pane header, which
// is a copy of the list row made before its photo had loaded).
function hydrateThumbs(root) {
    for (const thumb of root.querySelectorAll(".admin-inv-thumb[data-photo]")) {
        const img = thumb.querySelector("img");
        if (!img || img.getAttribute("src")) continue;
        thumbUrl(thumb.dataset.photo)
            .then((url) => { img.src = url; })
            .catch(() => thumb.classList.add("admin-inv-thumb-broken"));
    }
}

// The open item's photo, shown like a social media profile: a square photo
// (tap to view full size, with the others) beside the item's name and
// category. No photo yet: a dashed box that opens the edit form.
function itemGallery(item) {
    const paths = serialList(item.photos);
    const profile = el("figure", "admin-inv-profile");
    const avatar = el("button", paths.length ? "admin-inv-avatar" : "admin-inv-avatar admin-inv-avatar-empty");
    avatar.type = "button";
    const info = el("figcaption", "admin-inv-profile-info");
    info.append(el("strong", "admin-inv-profile-name", item.name));
    // View-only accounts have no stock panel, so the count shows here.
    const sub = (can("inventory", "edit") ? [item.category, unitOf(item)] : [qtyText(item), item.category]).filter(Boolean).join(" · ");
    if (sub) info.append(el("span", "admin-inv-profile-sub", sub));
    profile.append(avatar, info);

    if (!paths.length) {
        avatar.setAttribute("aria-label", "Add a photo");
        avatar.append(el("span", "material-symbols-rounded", "add_a_photo"));
        avatar.addEventListener("click", () => showItemForm(item));
        info.append(el("span", "admin-inv-profile-hint", "No photo yet. Tap the box to add one."));
        return { node: profile, load: () => {} };
    }

    avatar.setAttribute("aria-label", `View photo of ${item.name} full size`);
    const img = el("img");
    img.alt = item.name;
    avatar.append(img);
    let urls = [];
    const open = (i = 0) => {
        const images = urls.map((url, n) => ({ url, name: `${item.name} · photo ${n + 1}` })).filter((x) => x.url);
        if (images.length) openViewer(images, Math.min(i, images.length - 1));
    };
    avatar.addEventListener("click", () => open(0));
    if (paths.length > 1) {
        const more = el("button", "admin-inv-profile-photos");
        more.type = "button";
        more.append(el("span", "material-symbols-rounded", "photo_library"), `${paths.length} photos`);
        more.addEventListener("click", () => open(0));
        info.append(more);
    }
    // The profile photo is the first photo's thumbnail; the viewer gets the
    // full photos.
    const load = () => {
        avatar.classList.add("loading");
        thumbUrl(paths[0])
            .then((url) => { img.src = url; })
            .catch(() => avatar.classList.add("broken"))
            .finally(() => avatar.classList.remove("loading"));
        Promise.all(paths.map((path) => photoUrl(path).catch(() => ""))).then((list) => { urls = list; });
    };
    return { node: profile, load };
}

// Quick − / + on each list row. Taps made close together are added up and
// saved as one change QUICK_SAVE_MS after the last tap: − as "Used", + as
// "Stock added" (no client or note; the full Use / Add stock controls in the
// open item have those). Until it's saved the count shows the new number in
// blue. `quick` holds, per item id, the taps not yet sent (`delta`) and those
// being saved (`saving`).
const QUICK_SAVE_MS = 1500;
const quick = new Map();

function quickState(item) {
    if (!quick.has(item.id)) quick.set(item.id, { delta: 0, saving: 0, timer: 0 });
    return quick.get(item.id);
}

// The count the row shows: saved count plus taps not saved yet.
const quickQty = (item) => qtyOf(item) + quickState(item).saving + quickState(item).delta;

function quickStepper(item) {
    const box = el("span", "admin-inv-quick");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", `Quick count for ${item.name}`);
    const minus = el("button", "admin-inv-quick-btn");
    minus.type = "button";
    minus.setAttribute("aria-label", `Use one ${item.name}`);
    minus.append(el("span", "material-symbols-rounded", "remove"));
    const count = el("span", "admin-inv-quick-count");
    count.setAttribute("aria-live", "polite");
    const plus = el("button", "admin-inv-quick-btn");
    plus.type = "button";
    plus.setAttribute("aria-label", `Add one ${item.name}`);
    plus.append(el("span", "material-symbols-rounded", "add"));
    box.append(minus, count, plus);

    const draw = () => {
        const st = quickState(item);
        const shown = quickQty(item);
        count.textContent = shown.toLocaleString();
        box.classList.toggle("pending", Boolean(st.delta || st.saving));
        minus.disabled = shown <= 0;
        plus.disabled = shown >= INV_MAX_QTY;
    };
    const tap = (step) => (e) => {
        // Inside the row's <summary>: don't open the item.
        e.preventDefault();
        e.stopPropagation();
        const st = quickState(item);
        const next = quickQty(item) + step;
        if (next < 0 || next > INV_MAX_QTY) return;
        st.delta += step;
        draw();
        clearTimeout(st.timer);
        st.timer = setTimeout(() => saveQuick(item), QUICK_SAVE_MS);
    };
    minus.addEventListener("click", tap(-1));
    plus.addEventListener("click", tap(1));
    // A click between the buttons shouldn't open the item either.
    box.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
    draw();
    return box;
}

async function saveQuick(item) {
    const st = quickState(item);
    const delta = st.delta;
    if (!delta) return;
    st.delta = 0;
    st.saving += delta;
    try {
        await changeStock(item, delta < 0 ? "use" : "restock", Math.abs(delta), "", "");
        st.saving -= delta;
        loadError.hidden = true;
        // The list may have been reloaded meanwhile: update its copy too.
        const current = data.inventory.find((i) => i.id === item.id);
        if (current && current !== item) {
            Object.assign(current, { qty: item.qty, lastLogId: item.lastLogId, updatedAt: item.updatedAt, updatedBy: item.updatedBy });
        }
    } catch (err) {
        st.saving -= delta;
        console.error("Admin: quick count change failed", err);
        loadError.textContent = `Couldn't save the change to ${item.name} (${delta > 0 ? "+" : ""}${delta}). ${inventoryErrorMessage(err)}`;
        loadError.hidden = false;
    }
    redrawInventory(item);
}

// Closing or reloading the page before a quick tap or a stock panel change
// has saved would lose it:
// save what's waiting straight away and ask the browser to confirm leaving.
window.addEventListener("beforeunload", (e) => {
    // A system preset (or its undo) part-way through counts as waiting too.
    if (saveWaitingStock().waiting || presetRun || oneDriveBusy() || quotationUnsaved() || (checklistDirty && checklistDirty())) e.preventDefault();
});

// Starts saving every count change that's waiting; `saves` settle when done.
function saveWaitingStock() {
    let waiting = false;
    const saves = [];
    for (const [id, st] of quick) {
        if (st.delta) {
            clearTimeout(st.timer);
            const item = data.inventory.find((i) => i.id === id);
            if (item) saves.push(saveQuick(item));
        }
        if (st.delta || st.saving) waiting = true;
    }
    for (const flush of [...panelFlushes]) {
        saves.push(flush());
        waiting = true;
    }
    return { waiting, saves };
}

// ------------------------------------------------------------- auto sign-out

// Signed out after AWAY_SIGNOUT_MS away from the page: another tab or app,
// a locked screen, or the page left or closed and then come back to (the
// time it was left is kept in sessionStorage, LEFT_AT_KEY, which a reopened
// tab keeps too). Choosing a file or taking a photo also hides the page on
// phones, so that time doesn't count. Changes waiting to save are saved
// first. Only someone signed in when they left is tracked, so a Google
// sign-in pop-up or redirect isn't cut short.
// (AWAY_SIGNOUT_MS, the state and forgetLeaving() are near the top, since
// the sign-in check on arrival and onAuthStateChanged use them.)
async function signOutAway() {
    forgetLeaving();
    if (!auth.currentUser) return;
    signedOutAway = true;
    try {
        await Promise.allSettled([...saveWaitingStock().saves, flushChecklist ? flushChecklist() : null, presetRun, oneDriveUploads()]);
    } finally {
        await authSdk.signOut(auth);
    }
}

function pageLeft() {
    if (leftAt || !auth.currentUser || pickingFile) return;
    leftAt = Date.now();
    try { sessionStorage.setItem(LEFT_AT_KEY, String(leftAt)); } catch { /* the timer still works */ }
    awayTimer = setTimeout(signOutAway, AWAY_SIGNOUT_MS);
}

function pageBack() {
    if (pickingFile) {
        pickingFile = false;
        forgetLeaving();
        return;
    }
    if (!leftAt) return;
    if (Date.now() - leftAt >= AWAY_SIGNOUT_MS) signOutAway();
    else forgetLeaving();
}

document.addEventListener("visibilitychange", () => (document.hidden ? pageLeft() : pageBack()));
window.addEventListener("pagehide", pageLeft);
window.addEventListener("pageshow", (e) => { if (e.persisted) pageBack(); });
// A file input opening its picker (clicked directly or by an "Add photo"
// button) marks the next time away as not counting.
document.addEventListener("click", (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type === "file") pickingFile = true;
}, true);
// On a computer the picker closes without hiding the page: clear the mark
// then, or the next real time away wouldn't count.
for (const type of ["change", "cancel"]) {
    document.addEventListener(type, (e) => {
        if (e.target instanceof HTMLInputElement && e.target.type === "file" && !document.hidden) pickingFile = false;
    }, true);
}

// Re-draws after a count change (quick − / + or the item's stock panel)
// without opening or scrolling to anything:
// the list (keeping open rows open on phones), the counts and filter, and the
// open item or the installer's home if they're showing.
function redrawInventory(item) {
    const openIds = [...document.querySelectorAll('[data-list="inventory"] .admin-entry[open]')].map((d) => d.dataset.id);
    data.inventory.sort(byStock);
    renderStats();
    renderList();
    for (const id of openIds) {
        const node = document.querySelector(`[data-list="inventory"] [data-id="${CSS.escape(id)}"]`);
        if (node) node.open = true;
    }
    if (selected && selected.tab === "inventory" && selected.id === item.id && !formOpen) showEntry("inventory", item.id);
    else if (inventoryHomeShown()) showInventoryHome();
}

function renderInventoryItem(item) {
    const meta = [qtyText(item), item.category].filter(Boolean).join(" · ");
    const details = entryShell(item.name, meta, toDate(item.updatedAt) || toDate(item.createdAt));
    details.classList.add("admin-inv-entry", `admin-inv-entry-${stockState(item)}`);
    const summary = details.querySelector("summary");
    // The Restock / Out of stock tag goes on its own line under the count, so
    // the name keeps the full width.
    const badge = stockBadge(item);
    if (badge) {
        const tagLine = el("span", "admin-inv-tagline");
        tagLine.append(badge);
        summary.querySelector(".admin-entry-main").append(tagLine);
    }
    summary.prepend(itemThumb(item));
    if (can("inventory", "edit")) summary.insertBefore(quickStepper(item), summary.querySelector(".admin-entry-date"));

    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error);
    if (can("inventory", "edit")) {
        const edit = el("button", "admin-action");
        edit.type = "button";
        edit.append(el("span", "material-symbols-rounded", "edit"), "Edit item");
        edit.addEventListener("click", () => showItemForm(item));
        actions.append(edit);
    }
    if (canDeleteItem(item)) {
        const remove = el("button", "admin-action admin-action-danger");
        remove.type = "button";
        remove.append(el("span", "material-symbols-rounded", "delete"), "Delete");
        remove.addEventListener("click", async () => {
            if (!confirm(`Delete ${item.name} from the inventory? Its photos are deleted too. Its history stays on record. This can't be undone.`)) return;
            remove.disabled = true;
            error.textContent = "";
            try {
                await deleteItem(item);
                selected = null;
                await loadSubmissions();
                closeEntry();
            } catch (err) {
                console.error("Admin: deleting inventory item failed", err);
                error.textContent = inventoryErrorMessage(err);
                remove.disabled = false;
            }
        });
        actions.append(remove);
    }

    const body = el("div", "admin-inv");
    const gallery = itemGallery(item);
    body.append(gallery.node);
    if (can("inventory", "edit")) body.append(stockPanel(item));

    const list = el("dl", "admin-details");
    list.append(
        detailRow("Category", item.category),
        detailRow("Unit", unitOf(item)),
        detailRow("Supplier", supplierLabel(item)),
        detailRow("Restock level", item.lowAt > 0 ? `At or below ${qtyText(item, item.lowAt)}` : "No warning set"),
        detailRow("Note", item.note, { wide: true }),
        detailRow("Added", `${formatDate(toDate(item.createdAt))}${item.createdBy ? ` by ${item.createdBy}` : ""}`, { wide: true }),
        detailRow("Last updated", `${formatDate(toDate(item.updatedAt))}${item.updatedBy ? ` by ${item.updatedBy}` : ""}`, { wide: true }),
    );
    body.append(list);

    const history = el("section", "admin-inv-history");
    const historyList = el("ol", "admin-inv-log");
    history.append(el("h3", "admin-ck-section-title", "History"), historyList);
    body.append(history);

    details.append(actions, body);
    // Photos and history load the first time the entry is opened.
    let loaded = false;
    details.addEventListener("toggle", () => {
        if (!details.open || loaded) return;
        loaded = true;
        gallery.load();
        loadItemHistory(item, historyList);
    });
    return details;
}

// The count and the Use / Add stock / Set count controls. There's no save
// button: a change saves itself PANEL_SAVE_MS after the last tap or keystroke
// (a "Saving in a moment… Cancel" line shows meanwhile). It waits while the
// "Used for" or note field is being typed in, and saves once you leave the
// field (or press Enter). Use and Add stock start at 0, so nothing is saved
// until you choose an amount; Set count starts at the current count.
const PANEL_SAVE_MS = 1500;
// The mode each item's panel was last in, so it stays put after a save.
const panelModes = new Map();
// Saves waiting in open panels, run straight away if the page is closed.
const panelFlushes = new Set();

function stockPanel(item) {
    const panel = el("section", `admin-inv-stock admin-inv-stock-${stockState(item)}`);
    const top = el("div", "admin-inv-top");
    const count = el("div", "admin-inv-count");
    count.append(el("span", "admin-inv-qty", qtyOf(item).toLocaleString()), el("span", "admin-inv-unit", unitOf(item)));
    const state = el("span", "admin-inv-state");
    state.append(el("span", "admin-inv-state-dot"), stockStateText(item));
    top.append(count, state);

    let mode = panelModes.get(item.id) || "use";
    const startAmount = () => (mode === "count" ? String(qtyOf(item)) : "0");
    const modes = el("div", "admin-inv-modes");
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "Change the count");
    const modeButtons = INV_MODES.map((m) => {
        const button = el("button", "admin-inv-mode");
        button.type = "button";
        button.dataset.mode = m.key;
        button.append(el("span", "material-symbols-rounded", m.icon), m.label);
        button.addEventListener("click", () => {
            if (mode === m.key) return;
            // Switching drops a change that hasn't saved yet.
            cancelPending();
            mode = m.key;
            panelModes.set(item.id, mode);
            amount.value = startAmount();
            update();
        });
        modes.append(button);
        return button;
    });

    // − [n] +
    const stepper = el("div", "admin-inv-stepper");
    const minus = el("button", "admin-inv-step");
    minus.type = "button";
    minus.setAttribute("aria-label", "One less");
    minus.append(el("span", "material-symbols-rounded", "remove"));
    const amount = el("input", "admin-inv-amount");
    amount.type = "number";
    amount.inputMode = "numeric";
    amount.min = "0";
    amount.max = String(INV_MAX_QTY);
    amount.step = "1";
    amount.value = startAmount();
    const plus = el("button", "admin-inv-step");
    plus.type = "button";
    plus.setAttribute("aria-label", "One more");
    plus.append(el("span", "material-symbols-rounded", "add"));
    stepper.append(minus, amount, plus);
    const preview = el("div", "admin-inv-preview");
    const stepRow = el("div", "admin-inv-steprow");
    stepRow.append(stepper, preview);

    // Use: which job it's for (suggests clients from Ocular Visits).
    const jobWrap = el("label", "admin-field admin-inv-field");
    const job = el("input");
    job.type = "text";
    job.maxLength = 150;
    job.placeholder = "Client or job (optional)";
    const jobs = el("datalist");
    jobs.id = `inv-jobs-${item.id}`;
    const names = [...new Set(data.visits.map((v) => v.name).filter(Boolean))].slice(0, 300);
    jobs.append(...names.map((name) => { const o = el("option"); o.value = name; return o; }));
    job.setAttribute("list", jobs.id);
    jobWrap.append(el("span", "admin-label", "Used for"), job, jobs);

    const noteWrap = el("label", "admin-field admin-inv-field");
    const note = el("input");
    note.type = "text";
    note.maxLength = 300;
    note.placeholder = "Note (optional)";
    noteWrap.append(el("span", "admin-label", "Note"), note);

    // "Saving in a moment… Cancel" / "Saving…" / "Saved" / an error.
    const status = el("p", "admin-inv-autosave");
    status.setAttribute("role", "status");
    const statusText = el("span", "admin-inv-autosave-text");
    const cancel = el("button", "admin-inv-autosave-cancel");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    status.append(statusText, cancel);
    // Hidden while empty, so the panel's bottom edge is its padding, like
    // its sides.
    const say = (text, tone = "", canCancel = false) => {
        statusText.textContent = text;
        status.dataset.tone = tone;
        cancel.hidden = !canCancel;
        status.hidden = !text;
    };

    const read = () => {
        const n = Number(amount.value);
        return amount.value.trim() !== "" && Number.isInteger(n) ? n : NaN;
    };
    // What's wrong with the chosen amount, "" if it can be saved, or null if
    // nothing has been chosen yet (0 to use or add, or the count unchanged).
    function problemWith(n) {
        const qty = qtyOf(item);
        if (!Number.isInteger(n) || n < 0) return "Enter a whole number.";
        if (mode !== "count" && n === 0) return null;
        if (mode === "count" && n === qty) return null;
        const next = mode === "use" ? qty - n : mode === "restock" ? qty + n : n;
        if (mode === "use" && n > qty) return qty ? `Only ${qtyText(item)} left.` : "None left to use.";
        if (next > INV_MAX_QTY) return "That's more than the limit.";
        return "";
    }

    function update() {
        const qty = qtyOf(item);
        const n = read();
        modeButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
        jobWrap.hidden = mode !== "use";
        const problem = problemWith(n);
        preview.replaceChildren();
        if (problem) preview.append(el("span", "admin-inv-preview-bad", problem));
        else if (problem === null) {
            preview.append(el("span", "", mode === "count"
                ? "Change the number to correct the count"
                : mode === "use" ? "Tap + for how many were used" : "Tap + for how many were added"));
        } else {
            const next = mode === "use" ? qty - n : mode === "restock" ? qty + n : n;
            preview.append(
                el("span", "", qty.toLocaleString()),
                el("span", "material-symbols-rounded", "arrow_forward"),
                el("strong", "", qtyText(item, next)),
            );
            if (item.lowAt > 0 && next <= item.lowAt) preview.append(el("span", "admin-badge admin-badge-warn", next <= 0 ? "Out of stock" : "Restock"));
        }
        minus.disabled = !(n > 0);
        plus.disabled = mode === "use" && n >= qty;
    }

    // ---- saving
    let timer = 0;
    let saving = false;
    const typing = () => document.activeElement === job || document.activeElement === note;

    function cancelPending() {
        clearTimeout(timer);
        timer = 0;
        panelFlushes.delete(flush);
        if (!saving) say("");
    }

    // Called after every change: saves after a pause, unless there's nothing
    // to save or a text field is still being typed in.
    function schedule() {
        clearTimeout(timer);
        timer = 0;
        if (saving) return;
        const problem = problemWith(read());
        if (problem !== "") {
            panelFlushes.delete(flush);
            say("");
            return;
        }
        panelFlushes.add(flush);
        if (typing()) {
            say("Saves when you finish typing", "wait", true);
            return;
        }
        say("Saving in a moment…", "wait", true);
        timer = setTimeout(flush, PANEL_SAVE_MS);
    }

    async function flush() {
        clearTimeout(timer);
        timer = 0;
        panelFlushes.delete(flush);
        const n = read();
        if (saving || problemWith(n) !== "") return;
        saving = true;
        say("Saving…", "busy");
        [amount, minus, plus, job, note, ...modeButtons].forEach((node) => { node.disabled = true; });
        try {
            await changeStock(item, mode, n, mode === "use" ? job.value.trim() : "", note.value.trim());
            say("Saved", "ok");
            // Re-draws the item (a fresh panel, in the same mode) and the list.
            setTimeout(() => redrawInventory(item), 600);
        } catch (err) {
            console.error("Admin: changing stock failed", err);
            saving = false;
            [amount, job, note, ...modeButtons].forEach((node) => { node.disabled = false; });
            update();
            say(inventoryErrorMessage(err), "error");
        }
    }

    const changed = () => { update(); schedule(); };
    minus.addEventListener("click", () => { amount.value = String(Math.max(0, (read() || 0) - 1)); changed(); });
    plus.addEventListener("click", () => { amount.value = String(Math.min(INV_MAX_QTY, (read() || 0) + 1)); changed(); });
    amount.addEventListener("input", changed);
    amount.addEventListener("focus", () => amount.select());
    for (const field of [job, note]) {
        field.addEventListener("input", schedule);
        field.addEventListener("blur", () => setTimeout(schedule, 0));
        field.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                field.blur();
            }
        });
    }
    cancel.addEventListener("click", () => {
        cancelPending();
        amount.value = startAmount();
        update();
        say("Cancelled — nothing was saved");
    });

    panel.append(top, modes, stepRow, jobWrap, noteWrap, status);
    update();
    say("");
    return panel;
}

// Changes the count and records why, in one transaction (so two people
// changing it at once can't lose an update).
async function changeStock(item, reason, amount, job, note) {
    const itemRef = firestore.doc(db, "inventory", item.id);
    const logRef = firestore.doc(firestore.collection(db, "inventoryLog"));
    const { after } = await firestore.runTransaction(db, async (tx) => {
        const snap = await tx.get(itemRef);
        if (!snap.exists()) throw userError("This item was deleted. Refresh the list.");
        const current = snap.data();
        const before = Number.isInteger(current.qty) ? current.qty : 0;
        const next = reason === "use" ? before - amount : reason === "restock" ? before + amount : amount;
        if (next < 0) throw userError(`Only ${before.toLocaleString()} ${current.unit || "pcs"} left (someone may have just used some).`);
        if (next === before) throw userError("That's already the count.");
        if (next > INV_MAX_QTY) throw userError("That's more than the limit.");
        tx.update(itemRef, {
            qty: next,
            lastLogId: logRef.id,
            updatedAt: firestore.serverTimestamp(),
            updatedBy: currentEmail,
        });
        tx.set(logRef, {
            itemId: item.id,
            itemName: current.name,
            reason,
            change: next - before,
            qtyBefore: before,
            qtyAfter: next,
            job,
            note,
            at: firestore.serverTimestamp(),
            by: currentEmail,
        });
        return { after: next };
    });
    Object.assign(item, { qty: after, lastLogId: logRef.id, updatedAt: { toDate: () => new Date() }, updatedBy: currentEmail });
}

async function loadItemHistory(item, list) {
    list.replaceChildren(el("li", "admin-empty", "Loading…"));
    try {
        // Filtered by item only (no orderBy), so no composite index is needed.
        const snapshot = await firestore.getDocs(firestore.query(
            firestore.collection(db, "inventoryLog"),
            firestore.where("itemId", "==", item.id),
            firestore.limit(200),
        ));
        const rows = snapshot.docs.map((doc) => doc.data())
            .sort((a, b) => (toDate(b.at) || 0) - (toDate(a.at) || 0))
            .slice(0, 30);
        if (!rows.length) {
            list.replaceChildren(el("li", "admin-empty", "No changes recorded yet."));
            return;
        }
        list.replaceChildren(...rows.map((log) => {
            const info = INV_REASONS[log.reason] || { label: log.reason, icon: "history" };
            const li = el("li", `admin-inv-log-row admin-inv-log-${log.change < 0 ? "down" : "up"}`);
            li.append(el("span", "material-symbols-rounded admin-inv-log-icon", info.icon));
            const main = el("div", "admin-inv-log-main");
            const line = el("div", "admin-inv-log-line");
            line.append(el("strong", "", info.label), el("span", "", log.job ? ` for ${log.job}` : ""));
            main.append(line);
            main.append(el("div", "admin-inv-log-meta", [formatDate(toDate(log.at)), log.by, log.viaTangee ? "via Tandem" : ""].filter(Boolean).join(" · ")));
            if (log.note) main.append(el("div", "admin-inv-log-note", log.note));
            const change = el("div", "admin-inv-log-change");
            change.append(
                el("strong", "", `${log.change > 0 ? "+" : ""}${(log.change || 0).toLocaleString()}`),
                el("span", "", `${(log.qtyBefore || 0).toLocaleString()} → ${(log.qtyAfter || 0).toLocaleString()}`),
            );
            li.append(main, change);
            return li;
        }));
    } catch (err) {
        console.error("Admin: loading inventory history failed", err);
        list.replaceChildren(el("li", "admin-muted", err.code === "permission-denied"
            ? "Couldn't load the history. Publish the latest /firestore.rules in the Firebase console."
            : "Couldn't load the history."));
    }
}

// The add / edit form in the detail pane (top of the page on phones).
function showItemForm(item) {
    formOpen = true;
    itemFormOpen = true;
    selected = item ? { tab: "inventory", id: item.id } : null;
    setBackButton();
    detailPane.querySelector(".admin-detail-kind").textContent = item ? "Edit item" : "New item";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", item ? item.name : "Add an item"),
        el("span", "admin-entry-meta", item
            ? "Change the details or photos, then save. Change the count from the item's Use / Add stock / Set count controls."
            : "Name it, set the starting count and when to warn for a restock, and add a photo."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(itemForm(item));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

function itemForm(item) {
    const form = el("form", "admin-install-form admin-inv-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const field = (label, input, { wide, hint } = {}) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        wrap.append(el("span", "admin-label", label), input);
        if (hint) wrap.append(el("span", "admin-serial-summary", hint));
        grid.append(wrap);
        return input;
    };
    const input = (type, value, attrs = {}) => {
        const node = el("input");
        node.type = type;
        node.value = value;
        Object.assign(node, attrs);
        return node;
    };

    const name = field("Item name *", input("text", item ? item.name : "", { maxLength: 100, required: true, placeholder: "e.g. MC4 connector pair" }), { wide: true });
    // Dropdowns; an older value not in the list stays selectable.
    const select = (values, current, placeholder) => {
        const node = el("select", "admin-select");
        if (placeholder) {
            const none = el("option", "", placeholder);
            none.value = "";
            none.disabled = true;
            node.append(none);
        }
        for (const value of current && !values.includes(current) ? [...values, current] : values) {
            const option = el("option", "", value);
            option.value = value;
            node.append(option);
        }
        node.value = current || "";
        return node;
    };
    const category = field("Category *", select(INV_CATEGORIES, item ? item.category || "" : "", "Choose a category"));
    const unit = field("Unit", select(INV_UNITS, item ? unitOf(item) : "pcs"));
    // A supplier profile (Settings → Suppliers). A name typed before profiles
    // existed is shown as a hint until a profile is picked.
    const supplierSelect = el("select", "admin-select");
    const noSupplier = el("option", "", suppliers.length ? "No supplier" : "No suppliers yet (add them in Settings)");
    noSupplier.value = "";
    supplierSelect.append(noSupplier);
    for (const profile of [...suppliers].sort(bySupplierName)) {
        const option = el("option", "", profile.name);
        option.value = profile.id;
        supplierSelect.append(option);
    }
    supplierSelect.value = item && supplierById(item.supplierId) ? item.supplierId : "";
    const oldSupplier = item && !supplierById(item.supplierId) ? item.supplier || "" : "";
    const supplier = field("Supplier", supplierSelect, { hint: oldSupplier ? `Typed before as “${oldSupplier}”.` : "" });
    // Starts empty (a grey "0" placeholder) so the count can be typed straight
    // in; left blank, it's saved as 0.
    const qty = item ? null : field("Starting count *", input("number", "", { min: 0, max: INV_MAX_QTY, step: 1, inputMode: "numeric", placeholder: "0" }));
    const lowAt = field("Warn to restock at or below", input("number", item && item.lowAt ? String(item.lowAt) : "", { min: 0, max: INV_MAX_QTY, step: 1, inputMode: "numeric", placeholder: "e.g. 5" }), { hint: "Leave blank for no warning (it still warns when none are left)." });
    const note = field("Note", el("textarea"), { wide: true });
    note.rows = 3;
    note.maxLength = 500;
    note.value = item ? item.note || "" : "";
    note.placeholder = "Where it's kept, size… (optional)";

    // Photos: keep / remove saved ones, add new ones (camera or library).
    const kept = item ? [...serialList(item.photos)] : [];
    const added = [];
    const photoBox = el("div", "admin-field admin-install-wide");
    const thumbs = el("ul", "admin-attachment-grid admin-ck-photos admin-inv-form-photos");
    const picker = el("input");
    picker.type = "file";
    picker.accept = "image/*";
    picker.multiple = true;
    picker.hidden = true;
    // A standard outlined button, like the form's others (Cancel, Add files).
    const addPhoto = el("button", "admin-action admin-inv-add-photo");
    addPhoto.type = "button";
    addPhoto.append(el("span", "material-symbols-rounded", "photo_camera"), "Add photo");
    addPhoto.addEventListener("click", () => picker.click());
    const photoNote = el("span", "admin-serial-summary");
    photoBox.append(el("span", "admin-label", "Photos"), thumbs, addPhoto, photoNote, picker);
    grid.append(photoBox);

    const thumb = (src, onRemove) => {
        const li = el("li");
        const frame = el("span", "admin-thumb admin-ck-photo");
        const img = el("img");
        img.alt = "Photo";
        img.addEventListener("error", () => frame.classList.add("admin-ck-photo-broken"));
        if (typeof src === "string") img.src = src;
        else src.then((url) => { img.src = url; }).catch(() => frame.classList.add("admin-ck-photo-broken"));
        frame.append(img);
        const x = el("button", "admin-ck-photo-remove");
        x.type = "button";
        x.setAttribute("aria-label", "Remove photo");
        x.append(el("span", "material-symbols-rounded", "close"));
        x.addEventListener("click", onRemove);
        li.append(frame, x);
        return li;
    };
    const savedUrls = new Map();
    const savedUrl = (path) => {
        if (!savedUrls.has(path)) {
            savedUrls.set(path, thumbUrl(path));
        }
        return savedUrls.get(path);
    };
    function drawPhotos() {
        thumbs.replaceChildren(
            ...kept.map((path, i) => thumb(savedUrl(path), () => { kept.splice(i, 1); drawPhotos(); })),
            ...added.map((entry, i) => thumb(entry.url, () => { URL.revokeObjectURL(entry.url); added.splice(i, 1); drawPhotos(); })),
        );
        const total = kept.length + added.length;
        addPhoto.hidden = total >= INV_MAX_PHOTOS;
        photoNote.textContent = total ? `${total} of ${INV_MAX_PHOTOS} photos` : `Up to ${INV_MAX_PHOTOS} photos, so everyone knows exactly which item it is.`;
    }
    picker.addEventListener("change", () => {
        for (const file of picker.files) {
            if (kept.length + added.length >= INV_MAX_PHOTOS) break;
            if (!/^image\//i.test(fileType(file))) continue;
            added.push({ file, url: URL.createObjectURL(file) });
        }
        picker.value = "";
        drawPhotos();
    });
    drawPhotos();

    const actions = el("div", "admin-install-form-actions");
    const error = el("p", "admin-error admin-install-error");
    error.setAttribute("role", "alert");
    const cancel = el("button", "admin-action");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
        if (item) showEntry("inventory", item.id);
        else closeEntry();
    });
    const submit = el("button", "admin-action admin-action-primary");
    submit.type = "submit";
    submit.append(el("span", "material-symbols-rounded", "save"), item ? "Save changes" : "Add item");
    // Add item (or Save changes) on the left, Cancel on the right, equal widths.
    actions.classList.add("admin-inv-form-actions");
    actions.append(error, submit, cancel);
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const wholeNumber = (node, blank) => {
            const text = node.value.trim();
            if (!text) return blank;
            const n = Number(text);
            return Number.isInteger(n) && n >= 0 && n <= INV_MAX_QTY ? n : NaN;
        };
        const values = {
            name: name.value.trim(),
            category: category.value.trim(),
            unit: unit.value.trim() || "pcs",
            lowAt: wholeNumber(lowAt, 0),
            note: note.value.trim(),
            supplierId: supplier.value,
            // A name typed before profiles is kept until a profile is picked.
            supplier: supplier.value ? "" : oldSupplier,
        };
        const startQty = qty ? wholeNumber(qty, 0) : null;
        if (!values.name) { error.textContent = "Enter the item's name."; name.focus(); return; }
        if (!values.category) { error.textContent = "Choose a category."; category.focus(); return; }
        if (Number.isNaN(startQty)) { error.textContent = "The starting count must be a whole number."; qty.focus(); return; }
        if (Number.isNaN(values.lowAt)) { error.textContent = "The restock level must be a whole number."; lowAt.focus(); return; }
        const duplicate = data.inventory.find((i) => i.id !== (item && item.id) && (i.name || "").trim().toLowerCase() === values.name.toLowerCase());
        if (duplicate && !confirm(`There's already an item called ${duplicate.name}. Add another one anyway?`)) return;
        submit.disabled = true;
        cancel.disabled = true;
        try {
            const id = await saveItem(item, values, startQty, kept, added.map((a) => a.file));
            added.forEach((a) => URL.revokeObjectURL(a.url));
            itemFormOpen = false;
            formOpen = false;
            selected = { tab: "inventory", id };
            await loadSubmissions();
        } catch (err) {
            console.error("Admin: saving inventory item failed", err);
            error.textContent = inventoryErrorMessage(err);
            submit.disabled = false;
            cancel.disabled = false;
        }
    });
    return form;
}

// Uploads the new photos, then saves the item (and, for a new one, its
// starting count's history record) and deletes photos that were removed.
async function saveItem(existing, values, startQty, kept, files) {
    const itemRef = existing
        ? firestore.doc(db, "inventory", existing.id)
        : firestore.doc(firestore.collection(db, "inventory"));
    const uploaded = [];
    if (files.length) {
        const { storageSdk, storage } = await loadStorage();
        let n = 0;
        for (const file of files) {
            const prepared = await shrinkItemPhoto(file);
            if (prepared.size > MAX_FILE_BYTES) throw userError(`${file.name} is over 10 MB.`);
            const path = `inventory/${itemRef.id}/${Date.now()}-${++n}-${safeFileName(prepared.name)}`;
            await storageSdk.uploadBytes(storageSdk.ref(storage, path), prepared, { contentType: fileType(prepared) || "image/jpeg", cacheControl: INV_CACHE });
            // Without a thumbnail the photo still shows, just full size.
            await uploadThumb(storageSdk, storage, prepared, path)
                .catch((err) => console.warn("Admin: couldn't add a thumbnail for", path, err));
            uploaded.push(path);
        }
    }
    const photos = [...kept, ...uploaded];
    if (existing) {
        await firestore.updateDoc(itemRef, {
            ...values,
            photos,
            updatedAt: firestore.serverTimestamp(),
            updatedBy: currentEmail,
        });
        await deletePhotos(serialList(existing.photos).filter((path) => !kept.includes(path)));
    } else {
        const logRef = firestore.doc(firestore.collection(db, "inventoryLog"));
        const batch = firestore.writeBatch(db);
        batch.set(itemRef, {
            ...values,
            qty: startQty,
            photos,
            lastLogId: logRef.id,
            createdAt: firestore.serverTimestamp(),
            createdBy: currentEmail,
            updatedAt: firestore.serverTimestamp(),
            updatedBy: currentEmail,
        });
        batch.set(logRef, {
            itemId: itemRef.id,
            itemName: values.name,
            reason: "create",
            change: startQty,
            qtyBefore: 0,
            qtyAfter: startQty,
            job: "",
            note: "",
            at: firestore.serverTimestamp(),
            by: currentEmail,
        });
        await batch.commit();
    }
    return itemRef.id;
}

async function deleteItem(item) {
    await firestore.deleteDoc(firestore.doc(db, "inventory", item.id));
    await deletePhotos(serialList(item.photos));
}

// Stock on hand: Items / Running low / Out of stock as three flat stats
// (like the overview's Needs attention: a grey label with a thin icon over
// the count, hairlines between, no boxes), then the restock list as flat
// hairline rows with the item's photo. Shown as the installer's home on the
// Inventory tab and admins' on desktop. `onOpen(item)` opens a restock row's
// item. Running low / Out of stock turn on the sidebar's restock filter.
function inventorySummary(onOpen) {
    const items = data.inventory;
    const low = [...items.filter(needsRestock)].sort(byStock);
    const lowCount = low.filter((i) => stockState(i) === "low").length;
    const outCount = low.filter((i) => stockState(i) === "out").length;
    const home = el("div", "admin-inv-home");

    const stats = el("ul", "admin-inv-stats");
    const stat = (value, label, icon, tone, note, onClick) => {
        const li = el("li");
        const box = el(onClick ? "button" : "div", `admin-inv-stat${tone && value ? ` admin-inv-stat-${tone}` : ""}`);
        if (onClick) {
            box.type = "button";
            box.addEventListener("click", onClick);
        }
        const head = el("span", "admin-inv-stat-label");
        head.append(el("span", "material-symbols-rounded admin-inv-stat-icon", icon), el("span", "", label));
        if (onClick) head.append(el("span", "material-symbols-rounded admin-inv-stat-go", "arrow_forward"));
        box.append(head, el("span", "admin-inv-stat-count", value.toLocaleString()), el("span", "admin-inv-stat-note", note));
        li.append(box);
        return li;
    };
    const showRestock = () => {
        lowOnly = true;
        renderLowFilter();
        renderList();
    };
    const categories = new Set(items.map((i) => i.category).filter(Boolean)).size;
    stats.append(
        stat(items.length, "Items", "inventory_2", "", categories ? `In ${plural(categories, ["category", "categories"])}` : "In stock list"),
        stat(lowCount, "Running low", "warning", "low", lowCount ? "At or below restock level" : "None", lowCount ? showRestock : null),
        stat(outCount, "Out of stock", "error", "out", outCount ? "None left" : "None", outCount ? showRestock : null),
    );
    // "Add item" is in the sidebar of the Inventory tab, next to "Restock needed".
    home.append(stats);

    if (low.length) {
        const section = el("section", "admin-inv-restock");
        const head = el("div", "admin-inv-restock-head");
        head.append(el("h3", "admin-inv-restock-title", "Restock needed"), el("span", "admin-inv-restock-count", plural(low.length, ["item", "items"])));
        const list = el("ul", "admin-inv-restock-list");
        list.append(...low.map((item) => {
            const state = stockState(item);
            const li = el("li");
            const button = el("button", `admin-inv-restock-row admin-inv-restock-${state}`);
            button.type = "button";
            const info = el("span", "admin-inv-restock-info");
            const note = [item.category, item.lowAt > 0 ? `Restock at ${item.lowAt.toLocaleString()}` : ""].filter(Boolean).join(" · ");
            info.append(el("span", "admin-inv-restock-name", item.name), el("span", "admin-inv-restock-note", note || "Restock"));
            const qty = el("span", "admin-inv-restock-qty");
            qty.append(
                el("span", "material-symbols-rounded admin-inv-restock-icon", state === "out" ? "error" : "warning"),
                el("span", "", qtyText(item)),
            );
            button.append(itemThumb(item), info, qty, el("span", "material-symbols-rounded admin-inv-restock-go", "chevron_right"));
            button.addEventListener("click", () => onOpen(item));
            li.append(button);
            return li;
        }));
        section.append(head, list);
        home.append(section);
    } else if (items.length) {
        home.append(el("p", "admin-ck-intro", "Everything is above its restock level. Open an item in the list to use some, add stock or correct the count."));
    } else {
        home.append(el("p", "admin-ck-intro", "No items yet. Add the parts and tools you keep in stock, with a photo and the count you have, and set when to warn for a restock."));
    }
    return home;
}

// The admin overview's Inventory box: stock health as one bar, then the
// items to restock (opening an item on the Inventory tab).
function renderInventoryOverview() {
    const box = document.querySelector(".admin-inventory-box");
    if (role !== "admin") {
        box.hidden = true;
        return;
    }
    box.hidden = false;
    const items = data.inventory;
    const low = items.filter(needsRestock);
    box.querySelector(".admin-inventory-box-hint").textContent = items.length
        ? `${plural(items.length, ["item", "items"])} · ${low.length ? `${low.length} need restocking` : "nothing to restock"}`
        : "";
    const body = box.querySelector(".admin-inventory-box-body");
    if (!items.length) {
        body.replaceChildren(el("p", "admin-ov-empty", "No items yet. They're added on the Inventory page."));
        return;
    }
    // Stock health (status colours, each with an icon and label in the legend).
    const count = (state) => items.filter((i) => stockState(i) === state).length;
    const parts = [segmentBar([
        { label: "In stock", value: count("ok"), cls: "admin-ov-good", icon: "check_circle" },
        { label: "Running low", value: count("low"), cls: "admin-ov-warn", icon: "warning" },
        { label: "Out of stock", value: count("out"), cls: "admin-ov-bad", icon: "error" },
    ], { label: "Stock health" })];
    if (low.length) {
        parts.push(el("div", "admin-ov-chart-title", "Restock needed"));
        const list = el("ul", "admin-ov-rows");
        list.append(...[...low].sort(byStock).slice(0, 5).map((item) => {
            const li = el("li");
            const state = stockState(item);
            const row = el("button", `admin-ov-row admin-ov-row-${state}`);
            row.type = "button";
            row.addEventListener("click", () => {
                selectTab("inventory");
                openInventoryItem(item.id);
            });
            const name = el("span", "admin-ov-row-name", item.name);
            if (item.lowAt > 0) name.append(el("span", "admin-ov-row-note", ` · restock at ${item.lowAt.toLocaleString()}`));
            row.append(el("span", "material-symbols-rounded admin-ov-row-icon", state === "out" ? "error" : "warning"),
                name, el("span", "admin-ov-row-value", qtyText(item)), el("span", "material-symbols-rounded", "chevron_right"));
            li.append(row);
            return li;
        }));
        parts.push(list);
        if (low.length > 5) {
            parts.push(moreLink(`See all ${low.length} to restock`, () => {
                lowOnly = true;
                selectTab("inventory");
                renderLowFilter();
                renderList();
            }));
        }
    } else {
        parts.push(el("p", "admin-ov-empty", "Everything is above its restock level."));
    }
    body.replaceChildren(...parts);
}

// True while the right-hand pane shows "Stock on hand".
const inventoryHomeShown = () => !detailPane.hidden && Boolean(detailPane.querySelector(".admin-detail-body > .admin-inv-home"));

// The installer's pane on the Inventory tab (and admins' on desktop, when no
// item is open): totals and what needs
// restocking.
function showInventoryHome() {
    formOpen = true;
    itemFormOpen = false;
    selected = null;
    setBackButton({ hidden: true });
    const items = data.inventory;
    const low = items.filter(needsRestock);
    detailPane.querySelector(".admin-detail-kind").textContent = "Inventory";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", "Stock on hand"),
        el("span", "admin-entry-meta", `${plural(items.length, ["item", "items"])} · ${low.length ? `${low.length} need restocking` : "nothing to restock"}`),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);

    detailPane.querySelector(".admin-detail-body").replaceChildren(inventorySummary((item) => openInventoryItem(item.id)));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    markSelected();
}

// Opens an item: in the pane on desktop, in place in the list on phones.
function openInventoryItem(id) {
    if (desktop.matches) {
        showEntry("inventory", id);
        return;
    }
    const node = document.querySelector(`[data-list="inventory"] [data-id="${CSS.escape(id)}"]`);
    if (node) {
        node.open = true;
        node.scrollIntoView({ block: "start", behavior: "smooth" });
    }
}

function renderLowFilter() {
    const low = data.inventory.filter(needsRestock).length;
    lowFilterButton.setAttribute("aria-pressed", String(lowOnly));
    lowFilterButton.classList.toggle("admin-low-filter-alert", low > 0);
    lowFilterButton.querySelector(".admin-low-filter-text").textContent = `Restock needed (${low})`;
}

// The category dropdown: All categories, then INV_CATEGORIES, then any other
// category still on an item (from before the list), and "No category" if any,
// each with its item count.
function renderCategoryFilter() {
    const counts = new Map();
    for (const item of data.inventory) counts.set(item.category || "", (counts.get(item.category || "") || 0) + 1);
    const extra = [...counts.keys()].filter((c) => c && !INV_CATEGORIES.includes(c)).sort();
    const keys = ["all", ...INV_CATEGORIES, ...extra, ...(counts.has("") ? [""] : [])];
    // A chosen category that no longer exists goes back to All.
    if (!keys.includes(activeCategory)) activeCategory = "all";
    categoryFilter.replaceChildren(...keys.map((key) => {
        const n = key === "all" ? data.inventory.length : counts.get(key) || 0;
        const option = el("option", "", `${key === "all" ? "All categories" : key || "No category"} (${n})`);
        option.value = key;
        return option;
    }));
    categoryFilter.value = activeCategory;
}

// The Inventory list with all categories shown: one section per category,
// in the dropdown's order, each under a heading with its item count (and how
// many need restocking). Within a section the list's order holds: out of
// stock, then running low, then the rest, by name.
function categoryOrder(category) {
    const i = INV_CATEGORIES.indexOf(category);
    return i >= 0 ? i : category ? INV_CATEGORIES.length : INV_CATEGORIES.length + 1;
}

function groupedInventory(entries) {
    const groups = new Map();
    for (const item of entries) {
        const key = item.category || "";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    const keys = [...groups.keys()].sort((a, b) => categoryOrder(a) - categoryOrder(b) || a.localeCompare(b));
    return keys.flatMap((key) => {
        const items = groups.get(key);
        const low = items.filter(needsRestock).length;
        const head = el("div", "admin-inv-group");
        head.append(el("span", "admin-inv-group-name", key || "No category"), el("span", "admin-inv-group-count", String(items.length)));
        if (low) head.append(el("span", "admin-inv-group-low", `${low} to restock`));
        return [head, ...items.map((item) => renderEntry("inventory", item))];
    });
}

categoryFilter.addEventListener("change", () => {
    activeCategory = categoryFilter.value;
    renderList();
});

lowFilterButton.addEventListener("click", () => {
    lowOnly = !lowOnly;
    renderLowFilter();
    renderList();
});

inventoryActions.querySelector(".admin-add-item").addEventListener("click", () => showItemForm(null));

// ------------------------------------------------------- system presets
//
// "System presets" on the Inventory tab: one tap takes everything a 2, 4, 6
// or 8 kW system needs out of stock, with an Undo right after. Each preset
// line (PRESET_LINES) takes stock from one inventory item: the item whose
// name matches (presetNorm(): case, spacing, plurals, "Amp"/"A" and "w/"
// ignored; an exact match first, else the only item containing the name),
// or the item someone picked for it, saved for everyone in Firestore
// inventoryPresets/links ({ links: { <line key>: <item id> } }; the
// inventoryPresets rule in /firestore.rules). A preset is used only if every
// line is linked and in stock; otherwise nothing changes and the pane says
// what's short. Each item's count changes through changeStock(), so every
// change is in that item's History with the note "<preset> preset"; one
// failing part-way puts back what was already taken. Undo adds the same
// amounts back ("Undo: <preset> preset"). Quantities are the owner's lists;
// MC4 connectors are counted in sets, cables in metres.
const PRESET_LINES = {
    "pv-panel": { name: "PV Panel" },
    "rail": { name: "Rail" },
    "mid-clamp": { name: "Mid Clamp" },
    "end-clamp": { name: "End Clamp" },
    "grounding-lug": { name: "Grounding Lugs" },
    "grounding-clip": { name: "Grounding Clip" },
    "grounding-rod": { name: "Grounding Rod" },
    "micro-inverter": { name: "Micro Inverter" },
    "mi-box": { name: "MI Box" },
    "mi-box-13": { name: "MI Box (13 ways)" },
    "mcb-32": { name: "MCB 32 A" },
    "mcb-63": { name: "MCB 63 A" },
    "rs485": { name: "RS485" },
    "mc4": { name: "MC4 Connector", unit: ["set", "sets"] },
    "l-foot": { name: "L-Foot w/ TEK Screw" },
    "ac-cable": { name: "3GA AC Cable", unit: ["mtr", "mtrs"] },
    "cat6": { name: "Cat 6 Cable", unit: ["mtr", "mtrs"] },
    "ground-cable": { name: "Ground Cable", unit: ["mtr", "mtrs"] },
    "splice": { name: "Splice" },
};
const INV_PRESETS = [
    { key: "2kw", label: "2 kW system", lines: [
        ["pv-panel", 4], ["rail", 4], ["mid-clamp", 8], ["end-clamp", 8], ["grounding-lug", 4], ["grounding-clip", 6],
        ["grounding-rod", 1], ["micro-inverter", 1], ["mi-box", 1], ["rs485", 1], ["mc4", 1], ["l-foot", 12],
        ["ac-cable", 15], ["cat6", 15], ["ground-cable", 20], ["splice", 2],
    ] },
    { key: "4kw", label: "4 kW system", lines: [
        ["pv-panel", 8], ["rail", 8], ["mid-clamp", 10], ["end-clamp", 10], ["grounding-lug", 4], ["grounding-clip", 12],
        ["grounding-rod", 1], ["micro-inverter", 2], ["mi-box", 1], ["rs485", 3], ["mc4", 2], ["l-foot", 24],
        ["ac-cable", 15], ["cat6", 15], ["ground-cable", 20], ["splice", 6],
    ] },
    { key: "6kw", label: "6 kW system", lines: [
        ["pv-panel", 12], ["rail", 12], ["mid-clamp", 12], ["end-clamp", 12], ["grounding-lug", 4], ["grounding-clip", 18],
        ["grounding-rod", 1], ["micro-inverter", 3], ["mi-box", 1], ["mcb-32", 1], ["rs485", 5], ["mc4", 3], ["l-foot", 36],
        ["ac-cable", 15], ["cat6", 15], ["ground-cable", 20], ["splice", 10],
    ] },
    { key: "8kw", label: "8 kW system", lines: [
        ["pv-panel", 16], ["rail", 16], ["mid-clamp", 14], ["end-clamp", 14], ["grounding-lug", 4], ["grounding-clip", 24],
        ["grounding-rod", 1], ["micro-inverter", 4], ["mi-box-13", 1], ["mcb-32", 2], ["mcb-63", 1], ["rs485", 7], ["mc4", 4], ["l-foot", 48],
        ["ac-cable", 15], ["cat6", 15], ["ground-cable", 20], ["splice", 14],
    ] },
];

// Saved links (null until loaded), the presets used since the page was
// opened (newest first, each with its own Undo), and the run in progress.
let presetLinks = null;
let openPreset = null;
const presetUses = [];
let presetRun = null;

const presetsActionButton = inventoryActions.querySelector(".admin-presets");
const presetsShown = () => !detailPane.hidden && Boolean(detailPane.querySelector(".admin-detail-body > .admin-presets-pane"));

function presetNorm(text) {
    return String(text || "").toLowerCase().replace(/w\//g, "with ")
        .split(/[^a-z0-9]+/).filter(Boolean)
        .map((t) => (t === "amp" || t === "amps" ? "a" : t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t))
        .join("");
}

// The inventory item a line takes stock from, and whether it was picked.
function presetItem(lineKey) {
    const saved = presetLinks && presetLinks[lineKey];
    const linked = saved && data.inventory.find((i) => i.id === saved);
    if (linked) return { item: linked, picked: true };
    const want = presetNorm(PRESET_LINES[lineKey].name);
    const exact = data.inventory.filter((i) => presetNorm(i.name) === want);
    if (exact.length === 1) return { item: exact[0], picked: false };
    // A partial match never takes another line's exact item (e.g. "MI Box"
    // must not fall back to the "MI Box (13 ways)" item).
    const others = Object.entries(PRESET_LINES).filter(([key]) => key !== lineKey).map(([, line]) => presetNorm(line.name));
    const partial = data.inventory.filter((i) => presetNorm(i.name).includes(want) && !others.includes(presetNorm(i.name)));
    return { item: exact.length ? null : partial.length === 1 ? partial[0] : null, picked: false };
}

const presetQty = (lineKey, qty) => {
    const unit = PRESET_LINES[lineKey].unit;
    return unit ? `${qty} ${qty === 1 ? unit[0] : unit[1]}` : `${qty} pcs`;
};

// What a preset would take: per line its item and the amount, plus problems.
// Lines linked to the same item add up.
function presetPlan(preset) {
    const lines = preset.lines.map(([key, qty]) => ({ key, qty, ...presetItem(key) }));
    const need = new Map();
    for (const line of lines) if (line.item) need.set(line.item.id, (need.get(line.item.id) || 0) + line.qty);
    const unlinked = lines.filter((l) => !l.item);
    const short = [...need].map(([id, qty]) => ({ item: data.inventory.find((i) => i.id === id), qty }))
        .filter(({ item, qty }) => qtyOf(item) < qty);
    return { lines, need, unlinked, short };
}

async function loadPresetLinks() {
    if (presetLinks) return;
    try {
        const snap = await firestore.getDoc(firestore.doc(db, "inventoryPresets", "links"));
        presetLinks = snap.exists() && snap.data().links && typeof snap.data().links === "object" ? { ...snap.data().links } : {};
    } catch (err) {
        console.warn("Admin: couldn't load preset links (publish the latest /firestore.rules)", err);
        presetLinks = {};
    }
}

async function savePresetLink(lineKey, itemId) {
    const next = { ...presetLinks };
    if (itemId) next[lineKey] = itemId;
    else delete next[lineKey];
    await firestore.setDoc(firestore.doc(db, "inventoryPresets", "links"), {
        links: next,
        updatedAt: firestore.serverTimestamp(),
        updatedBy: currentEmail,
    });
    presetLinks = next;
}

async function showPresets() {
    formOpen = true;
    itemFormOpen = false;
    selected = null;
    setBackButton();
    detailPane.querySelector(".admin-detail-kind").textContent = "Inventory";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", "System presets"),
        el("span", "admin-entry-meta", "Tap a system to take everything it needs out of stock. You can undo it right after."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    const pane = el("div", "admin-presets-pane");
    pane.append(el("p", "admin-empty", "Loading…"));
    detailPane.querySelector(".admin-detail-body").replaceChildren(pane);
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches) detailPane.scrollIntoView({ block: "start" });
    markSelected();
    await loadPresetLinks();
    if (presetsShown()) drawPresets();
}

function drawPresets(message = "") {
    const pane = detailPane.querySelector(".admin-detail-body > .admin-presets-pane");
    if (!pane) return;
    const editable = can("inventory", "edit");
    const busy = Boolean(presetRun);
    const parts = [];
    const status = el("p", "admin-action-error admin-preset-status", message);
    status.setAttribute("role", "alert");
    parts.push(status);

    // Used this visit: what each took out, with Undo.
    if (presetUses.length) {
        const recent = el("section", "admin-preset-recent");
        recent.append(el("h3", "admin-ck-section-title", "Used just now"));
        for (const use of presetUses) {
            const card = el("div", `admin-preset-use${use.undone ? " is-undone" : ""}`);
            const head = el("div", "admin-preset-use-head");
            const title = el("div", "admin-preset-use-title");
            title.append(
                el("strong", "", use.preset.label),
                el("span", "", `${use.undone ? "Undone" : "Taken out of stock"} · ${use.at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`),
            );
            head.append(title);
            if (!use.undone && editable) {
                const undo = el("button", "admin-action");
                undo.type = "button";
                undo.disabled = busy;
                undo.append(el("span", "material-symbols-rounded", "undo"), "Undo");
                undo.addEventListener("click", () => undoPreset(use));
                head.append(undo);
            }
            const list = el("ul", "admin-preset-use-list");
            list.append(...use.taken.map((t) => el("li", "", `${use.undone ? "+" : "−"}${t.qty.toLocaleString()} ${t.name}`)));
            card.append(head, list);
            recent.append(card);
        }
        parts.push(recent);
    }

    const items = [...data.inventory].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    for (const preset of INV_PRESETS) {
        const plan = presetPlan(preset);
        const ready = !plan.unlinked.length && !plan.short.length;
        // Each system folds to its header (name, status, Use button); tap it
        // to see its parts. One is open at a time (openPreset), kept through
        // redraws such as linking an item.
        const card = el("details", `admin-preset${ready ? "" : " has-problem"}`);
        card.open = openPreset === preset.key;
        card.addEventListener("toggle", () => {
            if (card.open) {
                openPreset = preset.key;
                pane.querySelectorAll("details.admin-preset[open]").forEach((d) => { if (d !== card) d.open = false; });
            } else if (openPreset === preset.key) {
                openPreset = null;
            }
        });
        const head = el("summary", "admin-preset-head");
        const title = el("div", "admin-preset-title");
        title.append(
            el("strong", "", preset.label),
            el("span", ready ? "admin-preset-ok" : "admin-preset-warn", ready
                ? `${plural(preset.lines.length, ["item", "items"])} · ready`
                : [plan.unlinked.length && `${plan.unlinked.length} not linked`, plan.short.length && `${plan.short.length} short`].filter(Boolean).join(" · ")),
        );
        head.append(title);
        if (editable) {
            const use = el("button", "admin-action admin-action-primary");
            use.type = "button";
            use.disabled = busy || !ready;
            use.append(el("span", "material-symbols-rounded", "remove_circle"), `Use ${preset.label}`);
            // In the header: use the preset without folding the card.
            use.addEventListener("click", (e) => {
                e.preventDefault();
                usePreset(preset);
            });
            head.append(use);
        }
        head.append(el("span", "material-symbols-rounded admin-preset-chevron", "expand_more"));

        const partsBox = el("div", "admin-preset-parts");
        partsBox.append(el("p", "admin-preset-parts-title", `What it takes (${plural(preset.lines.length, ["item", "items"])})`));
        const list = el("ul", "admin-preset-lines");
        for (const line of plan.lines) {
            const li = el("li", "admin-preset-line");
            const total = line.item ? plan.need.get(line.item.id) : 0;
            const short = line.item && qtyOf(line.item) < total;
            if (!line.item) li.classList.add("is-unlinked");
            else if (short) li.classList.add("is-short");
            const what = el("div", "admin-preset-line-what");
            what.append(el("strong", "", `${presetQty(line.key, line.qty)} · ${PRESET_LINES[line.key].name}`));
            what.append(el("span", "", !line.item ? "Pick the inventory item it comes from"
                : short ? `Only ${qtyText(line.item)} in stock · short by ${(total - qtyOf(line.item)).toLocaleString()}`
                : `${qtyText(line.item)} in stock`));
            const pick = el("select", "admin-select admin-preset-pick");
            pick.setAttribute("aria-label", `Inventory item for ${PRESET_LINES[line.key].name}`);
            pick.disabled = !editable || busy;
            const none = el("option", "", "Not linked");
            none.value = "";
            pick.append(none, ...items.map((i) => {
                const o = el("option", "", `${i.name} (${qtyText(i)})`);
                o.value = i.id;
                return o;
            }));
            pick.value = line.item ? line.item.id : "";
            pick.addEventListener("change", async () => {
                pick.disabled = true;
                try {
                    await savePresetLink(line.key, pick.value);
                    drawPresets();
                } catch (err) {
                    console.error("Admin: saving preset link failed", err);
                    drawPresets(inventoryErrorMessage(err));
                }
            });
            li.append(what, pick);
            list.append(li);
        }
        partsBox.append(list);
        card.append(head, partsBox);
        parts.push(card);
    }
    pane.replaceChildren(...parts);
}

// Takes a preset's items out of stock, one item at a time. If one fails
// (e.g. someone just used the last few), what was already taken is put back.
function usePreset(preset) {
    if (presetRun) return;
    const plan = presetPlan(preset);
    if (plan.unlinked.length || plan.short.length) return drawPresets();
    const note = `${preset.label} preset`;
    presetRun = (async () => {
        const taken = [];
        try {
            for (const [id, qty] of plan.need) {
                const item = data.inventory.find((i) => i.id === id);
                drawPresets(`Taking out ${item.name}… (${taken.length + 1} of ${plan.need.size})`);
                await changeStock(item, "use", qty, "", note);
                taken.push({ id, name: item.name, qty });
            }
            presetUses.unshift({ preset, taken, at: new Date(), undone: false });
            return "";
        } catch (err) {
            console.error("Admin: using preset failed", err);
            const putBack = await restockAll(taken, `Put back: ${note} didn't finish`);
            return `Couldn't use the ${preset.label}: ${inventoryErrorMessage(err)}${putBack.length
                ? ` Couldn't put back ${putBack.map((t) => `${t.qty} ${t.name}`).join(", ")}; check those counts.`
                : taken.length ? " Nothing was taken out." : ""}`;
        }
    })();
    presetRun.then((message) => {
        presetRun = null;
        redrawInventory({ id: "" });
        if (presetsShown()) drawPresets(message);
    });
}

// Adds amounts back; returns the ones that couldn't be.
async function restockAll(taken, note) {
    const failed = [];
    for (const t of [...taken].reverse()) {
        const item = data.inventory.find((i) => i.id === t.id);
        try {
            if (!item) throw new Error("item deleted");
            await changeStock(item, "restock", t.qty, "", note);
        } catch (err) {
            console.error("Admin: putting stock back failed", t, err);
            failed.push(t);
        }
    }
    return failed;
}

function undoPreset(use) {
    if (presetRun || use.undone) return;
    presetRun = (async () => {
        drawPresets("Putting it back…");
        const failed = await restockAll(use.taken, `Undo: ${use.preset.label} preset`);
        if (!failed.length) {
            use.undone = true;
            return "";
        }
        // Keep what's left to undo, so Undo can be tried again.
        use.taken = failed;
        return `Couldn't put back ${failed.map((t) => `${t.qty} ${t.name}`).join(", ")}. Check your connection and tap Undo again.`;
    })();
    presetRun.then((message) => {
        presetRun = null;
        redrawInventory({ id: "" });
        if (presetsShown()) drawPresets(message);
    });
}

presetsActionButton.addEventListener("click", showPresets);



// --------------------------------------------------------------- accounts
//
// Who can use this page, and which pages (Main admins only). Owners
// (OWNER_EMAILS) are the Main admins: they see everything and can't be
// changed here. Everyone else is a user with a Firestore staffRoles/{email}
// entry (the ID is the email in lower case): `access`, a level per page
// ("view", "edit" or "delete" = edit + delete; a page left out is off), an
// optional `name`, and who added and last changed it. Removing access turns
// every page off; the entry stays as a record. The original Team Workspace and
// installer emails show as built-in accounts (LEGACY_ACCESS) until they're
// given an entry. The rules (can() and the staffRoles match in
// /firestore.rules and /storage.rules) are what enforce all this. A change
// applies in Firebase at once; the person's page shows it after they reload.

const accountsActions = document.querySelector(".admin-accounts-actions");

const LEVEL_HELP = "View: see the page. Edit: also add and change entries (and delete their own installs, inventory items and wishlist items). Edit + delete: also delete anyone's entries.";
const SIGN_IN_HELP = "They can use “Sign in with Google” with this email straight away. For a password instead, create it in the Firebase console → Authentication → Users → Add user, with this email.";
const EMAIL_PATTERN = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;

// Every account: owners, then users by email.
function buildAccounts(docs) {
    const saved = new Map(docs.filter((d) => !isOwnerEmail(d.id))
        .map((d) => [d.id, { ...d, email: d.id, name: d.name || "", access: withChecklists(d.access || {}), source: "page" }]));
    const list = OWNER_EMAILS.map((email) => ({ id: email, email, name: "", access: {}, source: "owner" }));
    for (const [email, pages] of Object.entries(LEGACY_ACCESS)) {
        if (!saved.has(email)) list.push({ id: email, email, name: "", access: pages, source: "built-in" });
    }
    const users = [...list.filter((a) => a.source !== "owner"), ...saved.values()]
        .sort((a, b) => hasAccess(b) - hasAccess(a) || a.email.localeCompare(b.email));
    return [...list.filter((a) => a.source === "owner"), ...users];
}

const hasAccess = (a) => a.source === "owner" || visiblePages(a.access).length > 0;
const accountRoleLabel = (a) => (a.source === "owner" ? "Main admin" : hasAccess(a) ? "User" : "No access");
const canEditAccount = (a) => role === "admin" && a.source !== "owner";

// "Ocular Visits (Edit), NDA (View)".
function accessSummary(a) {
    if (a.source === "owner") return "Everything";
    const pages = ACCESS_PAGES.filter(([key]) => ACCESS_LEVELS.includes(a.access[key]))
        .map(([key, label]) => `${label} (${LEVEL_LABELS[a.access[key]]})`);
    return pages.length ? pages.join(", ") : "No pages";
}

function accountBadge(a) {
    const kind = a.source === "owner" ? "" : hasAccess(a) ? "admin-badge-stage" : "admin-badge-off";
    return el("span", `admin-badge ${kind}`.trim(), accountRoleLabel(a));
}

function accountErrorMessage(err) {
    if (err && err.userMessage) return err.userMessage;
    return err && err.code === "permission-denied"
        ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
        : "Couldn't save. Check your connection and try again.";
}

// One row per page with Off / View / Edit / Edit + delete. Returns the
// element and a function reading the chosen levels ({ page: level }).
function accessPicker(current) {
    const box = el("fieldset", "admin-access");
    box.append(el("legend", "admin-label", "Pages they can use"));
    const selects = {};
    for (const [key, label] of ACCESS_PAGES) {
        const row = el("label", "admin-access-row");
        const select = el("select", "admin-select");
        for (const level of ["off", ...ACCESS_LEVELS]) {
            const option = el("option", "", LEVEL_LABELS[level]);
            option.value = level;
            select.append(option);
        }
        select.value = ACCESS_LEVELS.includes(current[key]) ? current[key] : "off";
        const sync = () => row.classList.toggle("admin-access-on", select.value !== "off");
        select.addEventListener("change", sync);
        sync();
        row.append(el("span", "admin-access-name", label), select);
        box.append(row);
        selects[key] = select;
    }
    box.append(el("p", "admin-serial-summary", LEVEL_HELP));
    box.append(el("p", "admin-serial-summary", "Anyone who can edit a checklist page can also see the clients' names, phones and addresses, to pick the job."));
    const read = () => Object.fromEntries(Object.entries(selects)
        .filter(([, select]) => select.value !== "off").map(([key, select]) => [key, select.value]));
    const set = (map) => { for (const [key, select] of Object.entries(selects)) { select.value = map[key] || "off"; select.dispatchEvent(new Event("change")); } };
    return { node: box, read, set };
}

// Saves an account's name and pages: a new entry, or a change to one.
async function saveAccount(existing, email, values) {
    const by = auth.currentUser ? auth.currentUser.email : currentEmail;
    const ref = firestore.doc(db, "staffRoles", email);
    const stamp = { updatedAt: firestore.serverTimestamp(), updatedBy: by };
    if (existing && existing.source === "page") {
        await firestore.updateDoc(ref, { ...values, ...stamp });
    } else {
        await firestore.setDoc(ref, { ...values, createdAt: firestore.serverTimestamp(), createdBy: by, ...stamp });
    }
}

function renderAccount(a) {
    const meta = [a.name ? a.email : "", accessSummary(a)].filter(Boolean).join(" · ");
    const details = entryShell(a.name || a.email, meta, toDate(a.updatedAt) || toDate(a.createdAt), {
        badge: accountBadge(a), dim: !hasAccess(a), dateText: a.createdAt ? undefined : " ",
    });

    // The editor (not for Main admins).
    if (canEditAccount(a)) {
        const form = el("form", "admin-account-editor");
        form.noValidate = true;
        const nameField = el("label", "admin-field");
        const nameInput = el("input");
        nameInput.type = "text";
        nameInput.maxLength = 100;
        nameInput.value = a.name || "";
        nameInput.placeholder = "e.g. Juan Dela Cruz (optional)";
        nameField.append(el("span", "admin-label", "Name"), nameInput);
        const picker = accessPicker(a.access);

        const actions = el("div", "admin-actions admin-install-entry-actions");
        const error = el("span", "admin-action-error");
        const save = el("button", "admin-action admin-action-primary");
        save.type = "submit";
        save.append(el("span", "material-symbols-rounded", "check_circle"), "Save changes");
        actions.append(error);
        if (hasAccess(a)) {
            const remove = el("button", "admin-action admin-action-danger");
            remove.type = "button";
            remove.append(el("span", "material-symbols-rounded", "person_remove"), "Remove access");
            remove.addEventListener("click", () => {
                if (!confirm(`Remove ${a.email}'s access to every page? You can give it back later.`)) return;
                picker.set({});
                form.requestSubmit();
            });
            actions.append(remove);
        }
        actions.append(save);
        form.append(nameField, picker.node, actions);

        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            error.textContent = "";
            form.querySelectorAll("button").forEach((b) => { b.disabled = true; });
            try {
                await saveAccount(a, a.email, { name: tidyName(nameInput.value), access: picker.read() });
                if (desktop.matches) selected = { tab: "accounts", id: a.email };
                await loadSubmissions();
            } catch (err) {
                console.error("Admin: saving account failed", err);
                error.textContent = accountErrorMessage(err);
                form.querySelectorAll("button").forEach((b) => { b.disabled = false; });
            }
        });
        details.append(form);
    }

    const list = el("dl", "admin-details");
    list.append(
        detailRow("Email", a.email),
        detailRow("Account", accountRoleLabel(a)),
        detailRow("Pages", a.source === "owner"
            ? "Everything, including the overview and this Accounts section. Main admins are set in the page's code, so they can't be changed here."
            : ACCESS_PAGES.filter(([key]) => ACCESS_LEVELS.includes(a.access[key])).map(([key, label]) => `${label}: ${LEVEL_LABELS[a.access[key]]}`).join("\n") || "None", { wide: true }),
    );
    if (a.name) list.append(detailRow("Name", a.name));
    if (a.source === "built-in") {
        list.append(detailRow("Note", "One of the original accounts. Its pages come from the page's code until you save a change here.", { wide: true }));
    }
    if (a.createdAt) list.append(detailRow("Added", `${formatDate(toDate(a.createdAt))}${a.createdBy ? ` by ${a.createdBy}` : ""}`, { wide: true }));
    if (a.updatedAt && String(toDate(a.updatedAt)) !== String(toDate(a.createdAt))) {
        list.append(detailRow("Last changed", `${formatDate(toDate(a.updatedAt))}${a.updatedBy ? ` by ${a.updatedBy}` : ""}`, { wide: true }));
    }
    if (hasAccess(a) && a.source !== "owner") list.append(detailRow("Signing in", SIGN_IN_HELP, { wide: true }));
    details.append(list);
    return details;
}

// The add form, in the detail pane (top of the page on phones).
function showAccountForm() {
    formOpen = true;
    itemFormOpen = false;
    selected = null;
    setBackButton();
    detailPane.querySelector(".admin-detail-kind").textContent = "New user";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", "Add a user"),
        el("span", "admin-entry-meta", "Give someone access to this page, and choose which pages they can use."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(accountForm());
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

function accountForm() {
    const form = el("form", "admin-install-form admin-account-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const field = (label, input, { wide, hint } = {}) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        wrap.append(el("span", "admin-label", label), input);
        if (hint) wrap.append(hint);
        grid.append(wrap);
        return input;
    };
    const email = el("input");
    email.type = "email";
    email.maxLength = 200;
    email.placeholder = "name@example.com";
    email.autocomplete = "off";
    field("Email *", email, { hint: el("span", "admin-serial-summary", SIGN_IN_HELP) });
    const name = el("input");
    name.type = "text";
    name.maxLength = 100;
    name.placeholder = "e.g. Juan Dela Cruz (optional)";
    field("Name", name);
    const picker = accessPicker({});
    picker.node.classList.add("admin-install-wide");
    grid.append(picker.node);

    const actions = el("div", "admin-install-form-actions admin-inv-form-actions");
    const error = el("p", "admin-error admin-install-error");
    error.setAttribute("role", "alert");
    const submit = el("button", "admin-action admin-action-primary");
    submit.type = "submit";
    submit.append(el("span", "material-symbols-rounded", "person_add"), "Add user");
    const cancel = el("button", "admin-action");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", closeEntry);
    actions.append(error, submit, cancel);
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const address = email.value.trim().toLowerCase();
        const pages = picker.read();
        if (!EMAIL_PATTERN.test(address)) { error.textContent = "Enter a valid email address."; email.focus(); return; }
        if (isOwnerEmail(address)) { error.textContent = "That's a Main admin account. It always has every page."; email.focus(); return; }
        if (!Object.keys(pages).length) { error.textContent = "Choose at least one page they can use."; return; }
        const existing = data.accounts.find((a) => a.email === address);
        if (existing && hasAccess(existing) && !confirm(`${address} already has access (${accessSummary(existing)}). Replace it with what you've chosen?`)) return;
        submit.disabled = true;
        cancel.disabled = true;
        try {
            await saveAccount(existing, address, { name: tidyName(name.value), access: pages });
            formOpen = false;
            selected = { tab: "accounts", id: address };
            await loadSubmissions();
        } catch (err) {
            console.error("Admin: adding account failed", err);
            error.textContent = accountErrorMessage(err);
            submit.disabled = false;
            cancel.disabled = false;
        }
    });
    return form;
}

accountsActions.querySelector(".admin-add-account").addEventListener("click", showAccountForm);

// The overview's "Staff accounts" tile opens the Accounts section.
document.querySelectorAll("[data-open-tab]").forEach((tile) => {
    tile.addEventListener("click", () => selectTab(tile.dataset.openTab));
});


// --------------------------------------------------------------- wishlist
//
// Things the team wants bought (tools, supplies, equipment), with a price.
// The team account (encoder) and admins add items; admins mark them complete
// (or reopen them). Firestore: wishlist/{id} with name, price (pesos), qty,
// link, note, status ("open" / "completed"), completedAt/By and
// createdAt/By, updatedAt/By. Security rules: isValidWish() in
// /firestore.rules. Only admins change the status; an open item can be edited
// by admins or whoever added it, and deleted by admins (or its adder while
// it's still open).

const WISH_MAX_PRICE = 10000000;
const WISH_MAX_QTY = 1000;

const wishlistActions = document.querySelector(".admin-wishlist-actions");

const wishStatus = (w) => (w.status === "completed" ? "completed" : "open");
const wishPrice = (w) => (Number.isFinite(w.price) ? w.price : 0);
const wishQty = (w) => (Number.isInteger(w.qty) && w.qty > 0 ? w.qty : 1);
const wishTotal = (w) => Math.round(wishPrice(w) * wishQty(w) * 100) / 100;
const peso = (n) => `₱${n.toLocaleString("en-PH", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const canEditWish = (w) => wishStatus(w) === "open"
    && (can("wishlist", "delete") || (can("wishlist", "edit") && (w.createdBy || "").toLowerCase() === currentEmail));
const canDeleteWish = (w) => can("wishlist", "delete")
    || (can("wishlist", "edit") && wishStatus(w) === "open" && (w.createdBy || "").toLowerCase() === currentEmail);

// Open items first, then newest first (the list arrives newest first).
function byWishStatus(a, b) {
    return (wishStatus(a) === "completed") - (wishStatus(b) === "completed");
}


function wishErrorMessage(err) {
    if (err && err.userMessage) return err.userMessage;
    return err && err.code === "permission-denied"
        ? "Permission denied. Publish the latest /firestore.rules in the Firebase console."
        : "Couldn't save. Check your connection and try again.";
}

// The sidebar line under "Add to wishlist": what the open items add up to.
function renderWishTotal() {
    const open = data.wishlist.filter((w) => wishStatus(w) === "open");
    const total = open.reduce((sum, w) => sum + wishTotal(w), 0);
    wishlistActions.querySelector(".admin-wish-total").textContent = open.length
        ? `${plural(open.length, ["open item", "open items"])} · ${peso(Math.round(total * 100) / 100)} in all`
        : "Nothing open on the wishlist.";
}

function renderWish(w) {
    const done = wishStatus(w) === "completed";
    const qty = wishQty(w);
    const priceText = qty > 1 ? `${qty} × ${peso(wishPrice(w))} = ${peso(wishTotal(w))}` : peso(wishPrice(w));
    const badge = el("span", `admin-badge ${done ? "admin-badge-active" : "admin-badge-stage"}`, done ? "Completed" : "Open");
    const meta = [priceText, w.createdBy && `Added by ${w.createdBy}`].filter(Boolean).join(" · ");
    const details = entryShell(w.name, meta, toDate(w.createdAt), { badge, dim: done });

    const actions = el("div", "admin-actions admin-install-entry-actions");
    const error = el("span", "admin-action-error");
    actions.append(error);
    if (canDeleteWish(w)) {
        const remove = el("button", "admin-action admin-action-danger");
        remove.type = "button";
        remove.append(el("span", "material-symbols-rounded", "delete"), "Delete");
        remove.addEventListener("click", async () => {
            if (!confirm(`Delete ${w.name} from the wishlist? This can't be undone.`)) return;
            remove.disabled = true;
            error.textContent = "";
            try {
                await firestore.deleteDoc(firestore.doc(db, "wishlist", w.id));
                selected = null;
                await loadSubmissions();
                closeEntry();
            } catch (err) {
                console.error("Admin: deleting wishlist item failed", err);
                error.textContent = wishErrorMessage(err);
                remove.disabled = false;
            }
        });
        actions.append(remove);
    }
    if (canEditWish(w)) {
        const edit = el("button", "admin-action");
        edit.type = "button";
        edit.append(el("span", "material-symbols-rounded", "edit"), "Edit item");
        edit.addEventListener("click", () => showWishForm(w));
        actions.append(edit);
    }
    // Admins: Mark as complete, or Reopen a completed one.
    if (role === "admin") {
        const toggle = el("button", done ? "admin-action" : "admin-action admin-action-primary");
        toggle.type = "button";
        toggle.append(el("span", "material-symbols-rounded", done ? "undo" : "check_circle"), done ? "Reopen" : "Mark as complete");
        toggle.addEventListener("click", async () => {
            actions.querySelectorAll("button").forEach((b) => { b.disabled = true; });
            error.textContent = "";
            try {
                await setWishStatus(w, done ? "open" : "completed");
                // Desktop: the pane re-shows it. Phones: it stays open in the list.
                if (desktop.matches) selected = { tab: "wishlist", id: w.id };
                await loadSubmissions();
                if (!desktop.matches) {
                    const node = document.querySelector(`[data-list="wishlist"] [data-id="${CSS.escape(w.id)}"]`);
                    if (node) node.open = true;
                }
            } catch (err) {
                console.error("Admin: wishlist status change failed", err);
                error.textContent = wishErrorMessage(err);
                actions.querySelectorAll("button").forEach((b) => { b.disabled = false; });
            }
        });
        actions.append(toggle);
    }

    const list = el("dl", "admin-details");
    list.append(
        detailRow("Price", peso(wishPrice(w))),
        detailRow("Quantity", String(qty)),
        detailRow("Total", peso(wishTotal(w))),
        detailRow("Status", done ? "Completed" : "Open"),
        detailRow("Link", w.link, { href: w.link, wide: true }),
        detailRow("Note", w.note, { wide: true }),
        detailRow("Added", `${formatDate(toDate(w.createdAt))}${w.createdBy ? ` by ${w.createdBy}` : ""}`, { wide: true }),
    );
    const link = list.querySelector("a[href^='http']");
    if (link) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
    }
    if (w.updatedAt && w.updatedBy && String(toDate(w.updatedAt)) !== String(toDate(w.createdAt))) {
        list.append(detailRow("Last updated", `${formatDate(toDate(w.updatedAt))} by ${w.updatedBy}`, { wide: true }));
    }
    if (done) list.append(detailRow("Completed", `${formatDate(toDate(w.completedAt))}${w.completedBy ? ` by ${w.completedBy}` : ""}`, { wide: true }));
    details.append(actions, entryDetails(w, list));
    return details;
}

// Only status, completedAt/By and updatedAt/By change (see the rules).
async function setWishStatus(w, status) {
    const completed = status === "completed";
    await firestore.updateDoc(firestore.doc(db, "wishlist", w.id), {
        status,
        completedAt: completed ? firestore.serverTimestamp() : null,
        completedBy: completed ? currentEmail : "",
        updatedAt: firestore.serverTimestamp(),
        updatedBy: currentEmail,
    });
}

// The add / edit form, in the detail pane (top of the page on phones).
function showWishForm(w) {
    formOpen = true;
    itemFormOpen = false;
    selected = w ? { tab: "wishlist", id: w.id } : null;
    // The encoder's new-item form is its home on this tab: no back button.
    setBackButton({ hidden: !w && role === "user" });
    detailPane.querySelector(".admin-detail-kind").textContent = w ? "Edit wishlist item" : "New wishlist item";
    const main = el("div", "admin-entry-main");
    main.append(
        el("span", "admin-entry-title", w ? w.name : "Add to the wishlist"),
        el("span", "admin-entry-meta", w
            ? "Change the details, then save."
            : "Something the team needs bought: what it is, its price, and where to get it. An admin marks it complete once it's bought."),
    );
    detailPane.querySelector(".admin-detail-title").replaceChildren(main);
    detailPane.querySelector(".admin-detail-body").replaceChildren(wishForm(w));
    overview.hidden = true;
    detailPane.hidden = false;
    mainArea.scrollTop = 0;
    if (!desktop.matches && w) detailPane.scrollIntoView({ block: "start" });
    markSelected();
}

function wishForm(w) {
    const form = el("form", "admin-install-form admin-wish-form");
    form.noValidate = true;
    const grid = el("div", "admin-install-grid");
    const field = (label, input, { wide, hint } = {}) => {
        const wrap = el("label", wide ? "admin-field admin-install-wide" : "admin-field");
        wrap.append(el("span", "admin-label", label), input);
        if (hint) wrap.append(el("span", "admin-serial-summary", hint));
        grid.append(wrap);
        return input;
    };
    const input = (type, value, attrs = {}) => {
        const node = el("input");
        node.type = type;
        node.value = value;
        Object.assign(node, attrs);
        return node;
    };

    const name = field("Item *", input("text", w ? w.name : "", { maxLength: 100, placeholder: "e.g. Crimping tool for MC4" }), { wide: true });
    const price = field("Price each (₱) *", input("number", w ? String(wishPrice(w)) : "", { min: 0, max: WISH_MAX_PRICE, step: 0.01, inputMode: "decimal", placeholder: "e.g. 1500" }));
    const qty = field("Quantity *", input("number", w ? String(wishQty(w)) : "1", { min: 1, max: WISH_MAX_QTY, step: 1, inputMode: "numeric" }));
    const totalLine = el("p", "admin-serial-summary admin-install-wide");
    grid.append(totalLine);
    const link = field("Link (where to buy)", input("url", w ? w.link || "" : "", { maxLength: 500, placeholder: "https://…" }), { wide: true });
    const note = field("Note", el("textarea"), { wide: true });
    note.rows = 3;
    note.maxLength = 1000;
    note.value = w ? w.note || "" : "";
    note.placeholder = "What it's for, which supplier, size or model… (optional)";

    const parsePrice = () => {
        const text = price.value.trim();
        const n = Number(text);
        return text && Number.isFinite(n) && n >= 0 && n <= WISH_MAX_PRICE ? Math.round(n * 100) / 100 : NaN;
    };
    const parseQty = () => {
        const n = Number(qty.value.trim());
        return Number.isInteger(n) && n >= 1 && n <= WISH_MAX_QTY ? n : NaN;
    };
    const showTotal = () => {
        const p = parsePrice();
        const q = parseQty();
        totalLine.textContent = Number.isNaN(p) || Number.isNaN(q) ? "" : `Total: ${peso(Math.round(p * q * 100) / 100)}`;
    };
    price.addEventListener("input", showTotal);
    qty.addEventListener("input", showTotal);
    showTotal();

    const actions = el("div", "admin-install-form-actions admin-inv-form-actions");
    const error = el("p", "admin-error admin-install-error");
    error.setAttribute("role", "alert");
    const submit = el("button", "admin-action admin-action-primary");
    submit.type = "submit";
    submit.append(el("span", "material-symbols-rounded", "save"), w ? "Save changes" : "Add to wishlist");
    const cancel = el("button", "admin-action");
    cancel.type = "button";
    cancel.textContent = w ? "Cancel" : "Clear";
    cancel.addEventListener("click", () => {
        if (w) showEntry("wishlist", w.id);
        else if (role === "user") showWishForm(null);
        else closeEntry();
    });
    actions.append(error, submit, cancel);
    form.append(grid, actions);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.textContent = "";
        const values = {
            name: name.value.trim(),
            price: parsePrice(),
            qty: parseQty(),
            link: link.value.trim(),
            note: note.value.trim(),
        };
        if (!values.name) { error.textContent = "Enter what the item is."; name.focus(); return; }
        if (Number.isNaN(values.price)) { error.textContent = "Enter the price in pesos (0 or more)."; price.focus(); return; }
        if (Number.isNaN(values.qty)) { error.textContent = `The quantity must be a whole number from 1 to ${WISH_MAX_QTY}.`; qty.focus(); return; }
        if (values.link && !/^https?:\/\/\S+$/i.test(values.link)) { error.textContent = "The link must start with https:// (or leave it blank)."; link.focus(); return; }
        submit.disabled = true;
        cancel.disabled = true;
        try {
            const ref = w ? firestore.doc(db, "wishlist", w.id) : firestore.doc(firestore.collection(db, "wishlist"));
            if (w) {
                await firestore.updateDoc(ref, { ...values, updatedAt: firestore.serverTimestamp(), updatedBy: currentEmail });
            } else {
                await firestore.setDoc(ref, {
                    ...values,
                    status: "open",
                    completedAt: null,
                    completedBy: "",
                    createdAt: firestore.serverTimestamp(),
                    createdBy: currentEmail,
                    updatedAt: firestore.serverTimestamp(),
                    updatedBy: currentEmail,
                });
            }
            formOpen = false;
            selected = { tab: "wishlist", id: ref.id };
            await loadSubmissions();
        } catch (err) {
            console.error("Admin: saving wishlist item failed", err);
            error.textContent = wishErrorMessage(err);
            submit.disabled = false;
            cancel.disabled = false;
        }
    });
    return form;
}

wishlistActions.querySelector(".admin-add-wish").addEventListener("click", () => showWishForm(null));


setupCollapsibles();


// ------------------------------------------------------------------- tabs

// The stage filter, rebuilt with the active tab's stages (hidden on tabs
// without a pipeline). Keeps the choice when the new tab has it.
function updateStatusFilter() {
    const pipeline = TABS[activeTab].pipeline;
    const wishlist = activeTab === "wishlist";
    statusFilter.hidden = !pipeline && !wishlist;
    if (!pipeline && !wishlist) return;
    const previous = statusFilter.value;
    const option = (value, label) => {
        const node = el("option", "", label);
        node.value = value;
        return node;
    };
    // The wishlist: open or completed.
    if (wishlist) {
        statusFilter.replaceChildren(option("all", "All items"), option("open", "Open"), option("completed", "Completed"));
        statusFilter.value = [...statusFilter.options].some((o) => o.value === previous) ? previous : "all";
        return;
    }
    statusFilter.replaceChildren(
        option("all", pipeline.all),
        option("open", "Open (not closed)"),
        ...pipeline.stages.map((stage) => option(stage.key, stage.label)),
        option("stale", `No contact ${STALE_WARN_HOURS}h+`),
    );
    statusFilter.value = [...statusFilter.options].some((o) => o.value === previous) ? previous : "all";
}

function selectTab(name) {
    const switching = Boolean(activeTab) && activeTab !== name;
    if (switching) {
        tabSearches[activeTab] = search.value;
        search.value = tabSearches[name] || "";
        tabOpenIds[activeTab] = selected && selected.tab === activeTab && !formOpen ? selected.id : null;
        parkedForms[activeTab] = parkForm();
    }
    activeTab = name;
    // Each page stays on its own page: what the pane showed for the last page
    // (an entry or a form) closes. Callers that open an entry do so after.
    if (switching && (selected || formOpen || itemFormOpen)) closeEntry();
    setView("list");
    listTitle.textContent = tabLabel(name);
    // Desktop admins: the right-hand pane shows "Select an entry" until one is
    // opened (the overview has its own item in the navigation).
    // Admins: each section is its own page, so the overview hides (phones too).
    if (role === "admin") {
        if (desktop.matches && name === "inventory" && !selected && (!formOpen || inventoryHomeShown())) showInventoryHome();
        else if (desktop.matches && inventoryHomeShown()) closeEntry();
        else if (!selected && !formOpen) overview.hidden = true;
    }
    // Phones: start the section at the top (also when an overview link opened it).
    if (!desktop.matches) window.scrollTo({ top: 0 });
    document.querySelectorAll(".admin-tab").forEach((t) => {
        const active = t.dataset.tab === name;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
    });
    const navGroup = navGroups.find((g) => g.querySelector(`.admin-tab[data-tab="${name}"]`));
    if (navGroup) setNavFolded(navGroup, false);
    document.querySelectorAll(".admin-list").forEach((list) => {
        list.hidden = list.dataset.list !== name;
    });
    markMenuTab();
    productFilter.hidden = name !== "waitlist";
    sourceFilter.hidden = name !== "visits";
    categoryFilter.hidden = name !== "inventory";
    // Add buttons only where this account can edit.
    installActions.hidden = name !== "installs" || !can("installs", "edit");
    checklistActions.hidden = name !== "checklists" || !can("checklists", "edit");
    addEntryActions.hidden = !["visits", "waitlist"].includes(name) || !can(name, "edit");
    addEntryActions.querySelector(".admin-add-entry-text").textContent = name === "waitlist" ? "Add sign-up" : "Add visit request";
    inventoryActions.hidden = name !== "inventory";
    inventoryActions.querySelector(".admin-add-item").hidden = !can("inventory", "edit");
    inventoryActions.querySelector(".admin-presets").hidden = !can("inventory", "edit");
    wishlistActions.hidden = name !== "wishlist";
    wishlistActions.querySelector(".admin-add-wish").hidden = !can("wishlist", "edit");
    accountsActions.hidden = name !== "accounts" || role !== "admin";
    markProfile();
    updateStatusFilter();
    renderList();
    // Back on a page: its parked form, else its own entry, if one was open
    // there (desktop).
    const reopen = switching && desktop.matches && tabOpenIds[name];
    if (switching && parkedForms[name]) {
        unparkForm(parkedForms[name]);
        parkedForms[name] = null;
    } else if (reopen && (data[name] || []).some((e) => e.id === reopen)) showEntry(name, reopen);
    // A user's right-hand pane follows the page: its home pane (e.g. "New
    // checklist"), unless an entry or a form is open.
    if (role === "user" && !selected && !formOpen && !itemFormOpen) showUserHome();
}

// The pane's form as it is now (its very nodes, so typed text, picked files
// and listeners stay), or null when no form is open. Checklists aren't
// parked: they have their own unsaved-changes check and state.
function parkForm() {
    if (!(formOpen || itemFormOpen) || detailPane.hidden || activeTab === "checklists") return null;
    return {
        kind: detailPane.querySelector(".admin-detail-kind").textContent,
        title: [...detailPane.querySelector(".admin-detail-title").childNodes],
        body: [...detailPane.querySelector(".admin-detail-body").childNodes],
        backHidden: detailPane.querySelector(".admin-back").hidden,
        selected, formOpen, itemFormOpen,
    };
}

function unparkForm(p) {
    detailPane.querySelector(".admin-detail-kind").textContent = p.kind;
    detailPane.querySelector(".admin-detail-title").replaceChildren(...p.title);
    detailPane.querySelector(".admin-detail-body").replaceChildren(...p.body);
    selected = p.selected;
    formOpen = p.formOpen;
    itemFormOpen = p.itemFormOpen;
    setBackButton({ hidden: p.backHidden });
    overview.hidden = true;
    detailPane.hidden = false;
    markSelected();
}

addEntryActions.querySelector(".admin-add-entry").addEventListener("click", () => {
    if (activeTab === "visits" || activeTab === "waitlist") showEditForm(activeTab, null);
});

checklistActions.querySelector(".admin-start-checklist").addEventListener("click", () => {
    if (activeTab === "checklists") showChecklistForm(null);
});

updateStatusFilter();

document.querySelectorAll(".admin-tab").forEach((tab) => {
    tab.addEventListener("click", () => (tab.dataset.tab === "quotation" ? showQuotationPage() : selectTab(tab.dataset.tab)));
});

search.addEventListener("input", renderList);
statusFilter.addEventListener("change", renderList);
sourceFilter.addEventListener("change", renderList);
