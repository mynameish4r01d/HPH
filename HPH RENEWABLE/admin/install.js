// The admin page as an app (app.webmanifest): "Install" in Settings, and "Install the app"
// in the phone menu. Chrome and Edge hand over their own install prompt
// (beforeinstallprompt); elsewhere, iPhones and Safari included, only the browser's menu can
// install, so the button shows those steps. Hidden once it's running as the app.
//
// There's no service worker on purpose: the page needs Firebase to show anything, and
// a saved copy could leave people on an old version.
//
// Loaded without defer: the prompt can arrive before the page has finished loading.
(() => {
    let offer = null;
    let places = [];
    const isApp = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

    function steps() {
        const ua = navigator.userAgent;
        // iPads say they're Macs, but Macs have no touch screen.
        if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "Tap your browser's Share button, then “Add to Home Screen”.";
        if (/Android/.test(ua)) return "Open your browser's menu (⋮), then tap “Install app” or “Add to Home screen”.";
        if (/Chrome\/|Edg\//.test(ua)) return "Open your browser's menu (⋮) and look for “Install” under Save and share or Apps. If it's not there, the app may already be installed.";
        if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Firefox\//.test(ua)) return "In Safari's menu bar, choose File, then “Add to Dock”.";
        return "This browser can't install it. Open this page in Chrome or Edge, then try again.";
    }

    function refresh() {
        for (const { box } of places) box.hidden = isApp();
    }

    async function install(note) {
        if (!offer) {
            note.textContent = steps();
            return;
        }
        // Each prompt works once; the browser sends another if they change their mind.
        const prompt = offer;
        offer = null;
        note.textContent = "";
        try {
            await prompt.prompt();
            const { outcome } = await prompt.userChoice;
            if (outcome === "accepted") note.textContent = "Installed. Open HPH Admin from your apps.";
        } catch {
            note.textContent = steps();
        }
    }

    addEventListener("beforeinstallprompt", (e) => {
        e.preventDefault();
        offer = e;
    });

    addEventListener("DOMContentLoaded", () => {
        places = [...document.querySelectorAll("[data-install]")].map((box) => ({ box, note: box.querySelector(".admin-install-app-note") }));
        for (const { box, note } of places) box.querySelector("button").addEventListener("click", () => install(note));
        matchMedia("(display-mode: standalone)").addEventListener("change", refresh);
        refresh();
    });
})();
