// Event sign-up form (convention booth): name, mobile and email.
//
// Saves each sign-up to Firestore (collection: eventContacts) in the same
// Firebase project as the other forms. Security rules: /firestore.rules
// (isValidEventContact): the public may only submit. The admin page's Event
// Contacts tab lists them.
//
// ?event=<name> in the link is saved with each sign-up (and shown above the
// title), so one page serves every event. After a sign-up the thank-you screen
// resets itself for the next person after RESET_SECONDS, or at once with
// "Next person".
//
// Firebase settings come from ../firebase-config.js. The Firebase SDK is only
// downloaded when someone submits.

import { firebaseConfig } from "../firebase-config.js";
import { tidyName, tidyOnBlur } from "../text-format.js";

const FIREBASE_VERSION = "12.3.0";
const COLLECTION = "eventContacts";
const SUBMIT_TIMEOUT_MS = 20000;
const RESET_SECONDS = 8;

const isConfigured = Boolean(firebaseConfig && firebaseConfig.projectId && !firebaseConfig.projectId.startsWith("YOUR_"));

const form = document.querySelector(".visit-form");
const hero = document.querySelector(".visit-hero");
const success = document.querySelector(".visit-success");
const error = form.querySelector(".visit-error");
const button = form.querySelector(".visit-submit");
const consent = form.querySelector('[name="consent"]');
const nextButton = success.querySelector(".event-next");
const resetNote = success.querySelector(".event-reset-note");

// Names typed in ALL CAPS or all lowercase are tidied when the visitor leaves
// the field, e.g. "juan dela cruz" → "Juan Dela Cruz".
tidyOnBlur(form.querySelector('[name="name"]'), tidyName);

// Which event this is, from the link (shown above the title).
const eventName = String(new URLSearchParams(window.location.search).get("event") || "").trim().slice(0, 100);
if (eventName) {
    const label = document.querySelector(".event-name");
    label.textContent = eventName;
    label.hidden = false;
}


// -------------------------------------------------------------- validation

function setFieldError(field, message) {
    field.classList.toggle("visit-invalid", Boolean(message));
    field.querySelector(".visit-hint").textContent = message;
    return !message;
}

function validateField(input) {
    const field = input.closest(".visit-field");
    if (!field) return input.checkValidity();

    let message = "";
    if (input.validity.valueMissing) {
        message = "This field is required.";
    } else if (input.validity.typeMismatch && input.type === "email") {
        message = "Please enter a valid email address.";
    } else if (input.validity.patternMismatch && input.name === "phone") {
        message = "Please enter a valid mobile number.";
    } else if (!input.checkValidity()) {
        message = input.validationMessage;
    }
    return setFieldError(field, message);
}

function validateForm() {
    let firstInvalid = null;
    form.querySelectorAll(".visit-grid input").forEach((input) => {
        if (!validateField(input) && !firstInvalid) firstInvalid = input;
    });
    const consentOk = consent.checked;
    consent.closest(".visit-consent").classList.toggle("visit-invalid", !consentOk);
    if (!consentOk && !firstInvalid) firstInvalid = consent;
    if (firstInvalid) firstInvalid.focus();
    return !firstInvalid;
}

form.addEventListener("input", (e) => {
    const field = e.target.closest(".visit-field");
    if (field && field.classList.contains("visit-invalid")) validateField(e.target);
});

form.addEventListener("change", (e) => {
    if (e.target === consent) consent.closest(".visit-consent").classList.toggle("visit-invalid", !consent.checked);
});

form.querySelectorAll(".visit-grid input").forEach((input) => {
    input.addEventListener("blur", () => { if (input.value) validateField(input); });
});


// ------------------------------------------------------------------ submit

let firebasePromise = null;

function loadFirebase() {
    if (!firebasePromise) {
        const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
        firebasePromise = Promise.all([
            import(`${base}/firebase-app.js`),
            import(`${base}/firebase-firestore.js`),
        ]).then(([appSdk, firestore]) => {
            const app = appSdk.initializeApp(firebaseConfig);
            return { firestore, db: firestore.getFirestore(app) };
        }).catch((err) => {
            firebasePromise = null;
            throw err;
        });
    }
    return firebasePromise;
}

function showError(message) {
    error.textContent = message;
    error.hidden = false;
}

form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    if (!validateForm()) return;

    const data = new FormData(form);
    const value = (key) => String(data.get(key) || "").trim();
    const name = tidyName(value("name"));

    // Bots that fill the hidden trap field get a fake success.
    if (value("website")) {
        showSuccess(name);
        return;
    }

    if (!isConfigured) {
        console.warn("Event sign-up: Firebase isn't configured yet — see firebase-config.js");
        showError("Sign-up isn't available just yet. Please email us at inquiries@hphtechsolutions.com.");
        return;
    }

    button.disabled = true;
    button.textContent = "Sending…";

    try {
        const { firestore, db } = await loadFirebase();
        const write = firestore.addDoc(firestore.collection(db, COLLECTION), {
            name,
            phone: value("phone"),
            email: value("email"),
            event: eventName,
            consent: true,
            sourcePage: decodeURIComponent(window.location.pathname).slice(0, 300),
            status: "new",
            createdAt: firestore.serverTimestamp(),
        });
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), SUBMIT_TIMEOUT_MS));
        await Promise.race([write, timeout]);
        showSuccess(name);
    } catch (err) {
        console.error("Event sign-up: submission failed", err);
        showError("Sorry, we couldn't save your details. Please check the connection and try again.");
    } finally {
        button.disabled = false;
        button.textContent = "Send";
    }
});


// ------------------------------------------------- thank you, then reset

let countdown = null;

function showSuccess(name) {
    const first = String(name || "").split(/\s+/)[0];
    success.querySelector(".visit-success-title").textContent = first ? `Thank you, ${first}!` : "Thank you!";
    form.hidden = true;
    hero.hidden = true;
    success.hidden = false;
    window.scrollTo({ top: 0 });

    let left = RESET_SECONDS;
    resetNote.textContent = `Starting over in ${left} s`;
    clearInterval(countdown);
    countdown = setInterval(() => {
        left -= 1;
        if (left <= 0) reset();
        else resetNote.textContent = `Starting over in ${left} s`;
    }, 1000);
}

// A clean form for the next person at the booth.
function reset() {
    clearInterval(countdown);
    form.reset();
    form.querySelectorAll(".visit-invalid").forEach((el) => el.classList.remove("visit-invalid"));
    form.querySelectorAll(".visit-hint").forEach((el) => { el.textContent = ""; });
    error.hidden = true;
    success.hidden = true;
    hero.hidden = false;
    form.hidden = false;
    window.scrollTo({ top: 0 });
    form.querySelector('[name="name"]').focus({ preventScroll: true });
}

nextButton.addEventListener("click", reset);


// --------------------------------------------------------- logo = back

// The logo goes back to the page the visitor came from when it's on this site
// (e.g. the footer's Event Sign-up link); otherwise its link opens Home.
document.querySelector(".event-logo-link").addEventListener("click", (e) => {
    let fromHere = false;
    try {
        fromHere = Boolean(document.referrer) && new URL(document.referrer).origin === window.location.origin;
    } catch (err) {}
    if (fromHere && window.history.length > 1) {
        e.preventDefault();
        window.history.back();
    }
});
