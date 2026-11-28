// Battery Simulator (HPH Renewable)
// Pick a battery type and size (4 kWh batteries, 4–20 kWh; or 7.5 kWh batteries,
// 7.5–45 kWh: see FAMILIES) and the appliances to keep running; it shows how long
// a full battery lasts.
//
// Model (same assumptions as the Brownout Backup Simulator, without solar):
// 90% of the battery is usable, 95% efficiency from the battery to the home,
// everything picked runs the whole time, in STEP_H steps. An inverter aircon
// draws its cool-down power for COOL_H, then its holding power; a non-inverter
// one runs at its rated power, then at NON_INVERTER_DUTY of it.
//
// Two modes (state.mode), from the data sheets' two AC ports:
// - "outage": the grid is down and the battery runs the home alone. Over the
//   battery's limit (limit(), from FAMILIES) at any moment, it switches off.
// - "grid": the grid is up and the battery powers the home first, up to the same
//   limit; anything over it comes from the grid, which never switches off. It also
//   shows the grid power the battery replaces at RATE.
(function () {
    "use strict";

    // Two battery types (state.family, the "4 kWh / 7.5 kWh batteries" switch), shown
    // without product names at the owner's request:
    // - "4": the MSU4000 Elite (4 kWh built in) plus 0–4 B4000 Elite; 2,500 W out on both
    //   AC ports, ≤10 ms switch-over (TSUN data sheet).
    // - "7.5": the SigenStor Neo with Sigen Battery 8.0 modules (7.52 kWh, shown as 7.5),
    //   1–6 per controller. Each module gives up to 4,800 W and the 12 kW controller caps
    //   it at 12,000 W, so the limit grows with the first batteries; 0 ms switch-over
    //   (Sigenergy data sheets).
    const FAMILIES = {
        "4":   { unit: 4,    shown: 4,   sizes: 5, maxW: () => 2500, switchMs: "≤10" },
        "7.5": { unit: 7.52, shown: 7.5, sizes: 6, maxW: (n) => Math.min(12000, 4800 * n), switchMs: "0" },
    };
    const RATE = 16;             // ₱ per kWh from the grid, the Savings Calculator's default
    const USABLE = 0.9;
    const EFFICIENCY = 0.95;
    const STEP_H = 1 / 12;       // 5 minutes
    const MAX_H = 72;            // shown as "over 3 days" past this
    const COOL_H = 0.5;          // inverter aircon cool-down
    const NON_INVERTER_DUTY = 0.9;

    // Aircon sizes: inverter cool-down and holding power, non-inverter rated power (W).
    const AIRCON = {
        "0.75": { label: "0.75 HP", cool: 700, hold: 380, rated: 650 },
        "1.0":  { label: "1 HP",    cool: 900, hold: 500, rated: 850 },
        "1.5":  { label: "1.5 HP",  cool: 1300, hold: 750, rated: 1250 },
        "2.0":  { label: "2 HP",    cool: 1800, hold: 1000, rated: 1700 },
        "2.5":  { label: "2.5 HP",  cool: 2200, hold: 1250, rated: 2100 },
    };
    const TV = {
        "32": { label: "32-inch", watts: 50 },
        "43": { label: "43-inch", watts: 75 },
        "55": { label: "55-inch", watts: 110 },
        "65": { label: "65-inch", watts: 150 },
    };

    // Appliances, in groups. watts is running power; the fridge's is an average,
    // because its compressor switches on and off.
    const GROUPS = [
        { name: "Cooling", items: [
            { id: "aircon", name: "Air conditioner", icon: "ac_unit", max: 4, kind: "aircon" },
            { id: "fan", name: "Electric fan", icon: "mode_fan", watts: 55, max: 6 },
        ] },
        { name: "Living room", items: [
            { id: "tv", name: "Television", icon: "tv", max: 4, kind: "tv" },
            { id: "lights", name: "LED bulb", icon: "lightbulb", watts: 10, max: 20 },
            { id: "console", name: "Game console", icon: "stadia_controller", watts: 150, max: 2 },
        ] },
        { name: "Kitchen", items: [
            { id: "fridge", name: "Refrigerator (inverter)", icon: "kitchen", watts: 70, max: 2 },
            { id: "freezer", name: "Chest freezer", icon: "ac_unit", watts: 90, max: 2 },
        ] },
        { name: "Work and connectivity", items: [
            { id: "router", name: "Wi-Fi router", icon: "router", watts: 15, max: 2 },
            { id: "phone", name: "Phone charger", icon: "smartphone", watts: 10, max: 6 },
            { id: "laptop", name: "Laptop", icon: "laptop_mac", watts: 60, max: 4 },
            { id: "pc", name: "Desktop computer", icon: "desktop_windows", watts: 150, max: 3 },
            { id: "cctv", name: "CCTV system", icon: "videocam", watts: 30, max: 2 },
        ] },
    ];
    const ITEMS = GROUPS.flatMap((g) => g.items);

    const PRESETS = {
        essentials: { label: "Essentials", qty: { lights: 6, fan: 2, router: 1, phone: 2, fridge: 1 } },
        evening:    { label: "Evening at home", qty: { lights: 6, fan: 2, router: 1, phone: 2, fridge: 1, tv: 1 }, tvSize: "43" },
        aircon:     { label: "Aircon night", qty: { lights: 2, router: 1, phone: 2, fridge: 1, aircon: 1 }, acSize: "1.0", acType: "inverter" },
        wfh:        { label: "Work from home", qty: { lights: 4, fan: 2, router: 1, phone: 2, fridge: 1, laptop: 2, pc: 1 } },
    };

    const state = {
        extra: 1,                                  // 8 kWh to start
        qty: Object.fromEntries(ITEMS.map((a) => [a.id, 0])),
        acSize: "1.0",
        acType: "inverter",
        tvSize: "43",
        preset: "evening",
        mode: /[?&]mode=grid/.test(location.search) ? "grid" : "outage",
        family: "4",
    };
    Object.assign(state.qty, PRESETS.evening.qty);

    const $ = (sel, root = document) => root.querySelector(sel);
    const out = (key, text) => document.querySelectorAll(`[data-out="${key}"]`).forEach((el) => { el.textContent = text; });
    const num = (n, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const NS = "http://www.w3.org/2000/svg";
    function el(name, attrs, text) {
        const node = document.createElementNS(NS, name);
        for (const k in attrs) node.setAttribute(k, attrs[k]);
        if (text != null) node.textContent = text;
        return node;
    }
    function h(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    // ---------------------------------------------------------------- model

    const fam = () => FAMILIES[state.family];
    const maxExtra = () => fam().sizes - 1;
    const kwhFor = (extra) => fam().unit * (1 + extra);            // real capacity, for the model
    const fmtKwh = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
    const kwhLabel = (extra) => fmtKwh(fam().shown * (1 + extra)); // what the page shows
    const unitLabel = () => fmtKwh(fam().shown);
    const limitFor = (extra) => fam().maxW(extra + 1);             // most it can power at once
    const limit = () => limitFor(state.extra);
    // Shown without product names, at the owner's request ("4 kWh battery").
    const WORDS = ["one", "two", "three", "four", "five", "six"];
    const sizeName = (extra) => (extra ? `${WORDS[extra]} ${unitLabel()} kWh batteries` : `one ${unitLabel()} kWh battery`);

    // Watts of one appliance at time t (hours into the brownout).
    function wattsOf(a, t) {
        if (a.kind === "aircon") {
            const ac = AIRCON[state.acSize];
            if (state.acType === "inverter") return t < COOL_H ? ac.cool : ac.hold;
            return t < COOL_H ? ac.rated : ac.rated * NON_INVERTER_DUTY;
        }
        if (a.kind === "tv") return TV[state.tvSize].watts;
        return a.watts;
    }
    const loadAt = (t) => ITEMS.reduce((sum, a) => sum + state.qty[a.id] * wattsOf(a, t), 0);
    const peakLoad = () => loadAt(0);              // cool-down is the highest draw
    const steadyLoad = () => loadAt(COOL_H + 1);
    // Only an outage switches off over the limit; on the grid, the grid covers the rest.
    const isOver = (extra = state.extra) => state.mode === "outage" && peakLoad() > limitFor(extra);

    // The highest draw with some settings changed (for the over-limit suggestion).
    function peakWith(change) {
        const saved = { acSize: state.acSize, aircon: state.qty.aircon };
        if (change.acSize) state.acSize = change.acSize;
        if (change.aircon != null) state.qty.aircon = change.aircon;
        const p = peakLoad();
        state.acSize = saved.acSize;
        state.qty.aircon = saved.aircon;
        return p;
    }
    // A way back under the limit: a bigger size where that raises the limit (7.5 kWh
    // batteries), fewer aircons, a smaller one, or less of everything else.
    function fitHint() {
        const MAX_W = limit();
        const n = state.qty.aircon;
        let bigger = "";
        for (let x = state.extra + 1; x <= maxExtra(); x++) {
            if (peakLoad() <= limitFor(x)) { bigger = `pick ${kwhLabel(x)} kWh, which can power up to ${num(limitFor(x))} W`; break; }
        }
        if (n > 0) {
            const tips = bigger ? [bigger] : [];
            for (let k = n - 1; k >= 1; k--) {
                if (peakWith({ aircon: k }) <= MAX_W) { tips.push(`run ${k} aircon${k > 1 ? "s" : ""} instead of ${n}`); break; }
            }
            const sizes = Object.keys(AIRCON);
            for (let i = sizes.indexOf(state.acSize) - 1; i >= 0; i--) {
                if (peakWith({ acSize: sizes[i] }) <= MAX_W) { tips.push(`use ${n > 1 ? `${AIRCON[sizes[i]].label} aircons` : `a ${AIRCON[sizes[i]].label} aircon`}`); break; }
            }
            if (tips.length) return `To fit, ${tips.join(", or ")}.`;
            if (peakWith({ aircon: 0 }) <= MAX_W) return "To fit, turn the aircon off during the brownout.";
        }
        if (bigger) return `To fit, ${bigger}, or keep fewer appliances running at once.`;
        return "To fit, keep fewer appliances running at once.";
    }

    // Hours until the battery is empty (capped at MAX_H), with a sample every step.
    // In grid mode the battery gives at most its limit and gridWh adds up the rest.
    function simulate(extra) {
        const capWh = kwhFor(extra) * 1000 * USABLE;
        let e = capWh, t = 0, gridWh = 0;
        const pts = [[0, 1]];
        if (loadAt(0) <= 0) return { hours: Infinity, pts: [[0, 1], [MAX_H, 1]], gridWh: 0 };
        while (t < MAX_H) {
            const load = loadAt(t + STEP_H / 2);
            const fromBattery = state.mode === "grid" ? Math.min(load, limitFor(extra)) : load;
            const need = (fromBattery / EFFICIENCY) * STEP_H;
            const part = need >= e ? e / need : 1;
            gridWh += (load - fromBattery) * STEP_H * part;
            if (part < 1) {
                t += part * STEP_H;
                pts.push([t, 0]);
                return { hours: t, pts, gridWh };
            }
            e -= need;
            t += STEP_H;
            pts.push([t, e / capWh]);
        }
        return { hours: Infinity, pts, gridWh };
    }

    function fmtHours(hours, short) {
        if (!isFinite(hours) || hours >= MAX_H) return short ? "3 days +" : "Over 3 days";
        const mins = Math.round(hours * 60);
        if (mins < 60) return `${mins} min`;
        const d = Math.floor(mins / 1440), hr = Math.floor((mins % 1440) / 60), m = mins % 60;
        if (short) return d ? `${d} d ${hr} h` : `${num(hours, 1)} h`;
        if (d) return hr ? `${d} ${d === 1 ? "day" : "days"} ${hr} h` : `${d} ${d === 1 ? "day" : "days"}`;
        return m ? `${hr} h ${m} min` : `${hr} h`;
    }
    // The big figure, with the units set smaller.
    function setBig(node, hours) {
        node.replaceChildren();
        const text = fmtHours(hours);
        text.split(" ").forEach((part) => {
            if (/^\d/.test(part)) node.append(part);
            else node.append(h("small", null, part));
        });
    }

    // ----------------------------------------------------------------- build

    // Mode: power outage or grid-tie (two radio buttons in the page, .bs-mode).
    const modeBtns = [...document.querySelectorAll(".bs-mode[data-mode]")];
    modeBtns.forEach((b, i) => {
        b.addEventListener("click", () => { state.mode = b.dataset.mode; update(); });
        b.addEventListener("keydown", (e) => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!step) return;
            e.preventDefault();
            const next = modeBtns[(i + step + modeBtns.length) % modeBtns.length];
            state.mode = next.dataset.mode;
            update();
            next.focus();
        });
    });

    // Battery type switch (.bs-family buttons in the page). Switching keeps the size
    // closest in kWh to the one picked before.
    const familyBtns = [...document.querySelectorAll(".bs-family [data-family]")];
    function setFamily(key) {
        if (key === state.family) return;
        const before = fam().shown * (state.extra + 1);
        state.family = key;
        let best = 0;
        for (let x = 1; x <= maxExtra(); x++) {
            if (Math.abs(fam().shown * (x + 1) - before) < Math.abs(fam().shown * (best + 1) - before)) best = x;
        }
        state.extra = best;
        buildSizes();
        update();
    }
    familyBtns.forEach((b, i) => {
        b.addEventListener("click", () => setFamily(b.dataset.family));
        b.addEventListener("keydown", (e) => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!step) return;
            e.preventDefault();
            const next = familyBtns[(i + step + familyBtns.length) % familyBtns.length];
            setFamily(next.dataset.family);
            next.focus();
        });
    });

    // Size tiles and the results card's compare bars, rebuilt when the type changes.
    const sizesBox = $("[data-sizes]");
    const sizeBtns = [];
    const compareBox = $("[data-compare]");
    const bars = [];
    function buildSizes() {
    sizesBox.replaceChildren();
    sizeBtns.length = 0;
    sizesBox.style.setProperty("--cols", fam().sizes);
    sizesBox.dataset.cols = fam().sizes;
    // In the 4 kWh type the head unit is itself the first battery; in the 7.5 kWh type
    // the controller sits on top of the batteries.
    const firstIsHead = state.family === "4";
    for (let extra = 0; extra <= maxExtra(); extra++) {
        const b = h("button", "bs-size");
        b.type = "button";
        b.setAttribute("role", "radio");
        const glyph = h("span", "bs-glyph");
        glyph.setAttribute("aria-hidden", "true");
        glyph.append(h("i", "head"));
        for (let i = 0; i < extra + (firstIsHead ? 0 : 1); i++) glyph.append(h("i"));
        const kwh = h("span", "bs-size-kwh", kwhLabel(extra));
        kwh.append(h("small", null, "kWh"));
        b.append(glyph, kwh, h("span", "bs-size-name", extra ? `${extra + 1} × ${unitLabel()} kWh batteries` : `${unitLabel()} kWh battery`));
        b.setAttribute("aria-label", `${kwhLabel(extra)} kWh, ${sizeName(extra)}`);
        b.addEventListener("click", () => { state.extra = extra; update(); });
        b.addEventListener("keydown", (e) => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!step) return;
            e.preventDefault();
            state.extra = Math.min(maxExtra(), Math.max(0, state.extra + step));
            update();
            sizeBtns[state.extra].focus();
        });
        sizeBtns.push(b);
        sizesBox.append(b);
    }

    compareBox.replaceChildren();
    bars.length = 0;
    for (let extra = 0; extra <= maxExtra(); extra++) {
        const b = h("button", "bs-bar");
        b.type = "button";
        const track = h("span", "bs-bar-track");
        const fill = h("span", "bs-bar-fill");
        track.append(fill);
        const val = h("span", "bs-bar-val");
        b.append(h("span", null, `${kwhLabel(extra)} kWh`), track, val);
        b.addEventListener("click", () => { state.extra = extra; update(); });
        bars.push({ b, fill, val });
        compareBox.append(b);
    }
    }
    buildSizes();

    const presetBox = $("[data-presets]");
    const presetBtns = {};
    Object.entries(PRESETS).forEach(([key, p]) => {
        const b = h("button", "bs-preset", p.label);
        b.type = "button";
        b.addEventListener("click", () => {
            ITEMS.forEach((a) => { state.qty[a.id] = p.qty[a.id] || 0; });
            if (p.acSize) state.acSize = p.acSize;
            if (p.acType) state.acType = p.acType;
            if (p.tvSize) state.tvSize = p.tvSize;
            state.preset = key;
            update();
        });
        presetBtns[key] = b;
        presetBox.append(b);
    });
    // "Clear all": every appliance back to 0 (disabled while they already are).
    const clearBtn = h("button", "bs-preset bs-clear");
    clearBtn.type = "button";
    clearBtn.append(h("span", "material-symbols-rounded", "restart_alt"), "Clear all");
    clearBtn.querySelector("span").setAttribute("aria-hidden", "true");
    clearBtn.addEventListener("click", () => {
        ITEMS.forEach((a) => { state.qty[a.id] = 0; });
        state.preset = null;
        update();
    });
    presetBox.append(clearBtn);

    function select(options, value, label, onChange) {
        const s = h("select", "bs-select");
        s.setAttribute("aria-label", label);
        Object.entries(options).forEach(([v, text]) => {
            const o = h("option", null, text);
            o.value = v;
            s.append(o);
        });
        s.value = value;
        s.addEventListener("change", () => { onChange(s.value); state.preset = null; update(); });
        return s;
    }

    const rows = {};
    const appBox = $("[data-appliances]");
    GROUPS.forEach((g) => {
        appBox.append(h("p", "bs-group", g.name));
        const ul = h("ul", "bs-list");
        g.items.forEach((a) => {
            const li = h("li", "bs-row");
            const icon = h("span", "bs-icon material-symbols-rounded", a.icon);
            icon.setAttribute("aria-hidden", "true");
            const text = h("div");
            const watts = h("span", "bs-watts");
            text.append(h("span", "bs-name", a.name), watts);

            const opts = h("div", "bs-opts");
            if (a.kind === "aircon") {
                opts.append(
                    select(Object.fromEntries(Object.entries(AIRCON).map(([k, v]) => [k, v.label])), state.acSize, "Aircon size", (v) => { state.acSize = v; }),
                    select({ inverter: "Inverter", standard: "Non-inverter" }, state.acType, "Aircon type", (v) => { state.acType = v; }),
                );
            } else if (a.kind === "tv") {
                opts.append(select(Object.fromEntries(Object.entries(TV).map(([k, v]) => [k, v.label])), state.tvSize, "TV size", (v) => { state.tvSize = v; }));
            }

            const stepper = h("div", "bs-stepper");
            const minus = h("button", "material-symbols-rounded", "remove");
            const plus = h("button", "material-symbols-rounded", "add");
            const count = h("output");
            minus.type = plus.type = "button";
            minus.setAttribute("aria-label", `Fewer: ${a.name}`);
            plus.setAttribute("aria-label", `More: ${a.name}`);
            const change = (d) => {
                state.qty[a.id] = Math.min(a.max, Math.max(0, state.qty[a.id] + d));
                state.preset = null;
                update();
            };
            minus.addEventListener("click", () => change(-1));
            plus.addEventListener("click", () => change(1));
            stepper.append(minus, count, plus);

            li.append(icon, text);
            if (opts.childElementCount) li.append(opts);
            li.append(stepper);
            if (!opts.childElementCount) li.classList.add("bs-row-plain");
            ul.append(li);
            rows[a.id] = { li, watts, minus, plus, count, opts };
        });
        appBox.append(ul);
    });

    // ----------------------------------------------------------------- chart

    const svg = $("[data-chart]");
    let lastResult = null;
    function niceMax(hours) {
        const steps = [1, 2, 3, 4, 6, 8, 12, 16, 24, 36, 48, 72];
        return steps.find((s) => s >= hours * 1.12) || MAX_H;
    }
    function drawChart(result, animate) {
        const w = svg.clientWidth || 480;
        const hgt = svg.clientHeight || 210;
        const small = w < 420;
        const top = 18, bottom = hgt - 40, x0 = 2, x1 = w - 46;
        svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
        svg.replaceChildren();

        const defs = el("defs", {});
        const grad = el("linearGradient", { id: "bs-fill", x1: 0, y1: 0, x2: 0, y2: 1 });
        grad.append(el("stop", { offset: "0", "stop-color": "#2F8CFF", "stop-opacity": "0.35" }),
                    el("stop", { offset: "1", "stop-color": "#2F8CFF", "stop-opacity": "0" }));
        defs.append(grad);
        svg.append(defs);

        const over = isOver();
        const hours = result.hours;
        const span = over ? 4 : niceMax(isFinite(hours) ? hours : MAX_H);
        const xAt = (t) => x0 + Math.min(1, t / span) * (x1 - x0);
        const yAt = (f) => bottom - f * (bottom - top);

        [[1, "100%"], [0.5, "50%"], [0, "0%"]].forEach(([f, label]) => {
            svg.append(el("line", { x1: x0, x2: x1, y1: yAt(f), y2: yAt(f), stroke: "#1F1F1F", "stroke-width": 1 }));
            svg.append(el("text", { x: w, y: yAt(f) + 4, "text-anchor": "end", fill: "#8A8A8A", "font-size": 12 }, label));
        });
        const tickEvery = span <= 4 ? 1 : span <= 8 ? 2 : span <= 16 ? 4 : span <= 24 ? 6 : span <= 48 ? 12 : 24;
        for (let t = 0; t <= span + 1e-9; t += tickEvery) {
            svg.append(el("circle", { cx: xAt(t), cy: bottom + 14, r: 1.8, fill: "#6B6B6B" }));
            svg.append(el("text", { x: xAt(t), y: bottom + 34, "text-anchor": t ? "middle" : "start", fill: "#8A8A8A", "font-size": small ? 11 : 12 }, t ? `${t} h` : "0"));
        }

        if (over) {
            svg.append(el("text", { x: (x0 + x1) / 2, y: (top + bottom) / 2 + 6, "text-anchor": "middle", fill: "#FF453A", "font-size": 16, "font-weight": 500 }, `Over the ${num(limit())} W limit${state.family === "4" ? " on every battery size" : ""}`));
            return;
        }

        const pts = result.pts.filter((p, i, arr) => p[0] <= span || i === arr.length - 1).map(([t, f]) => [Math.min(t, span), f]);
        const line = pts.map(([t, f], i) => `${i ? "L" : "M"}${xAt(t).toFixed(1)} ${yAt(f).toFixed(1)}`).join(" ");
        const [tEnd, fEnd] = pts[pts.length - 1];
        const xEnd = xAt(tEnd), yEnd = yAt(fEnd);
        const area = el("path", { class: "bs-area", d: `${line} L${xEnd} ${bottom} L${xAt(0)} ${bottom} Z`, fill: "url(#bs-fill)" });
        const path = el("path", { class: "bs-line", d: line, fill: "none", stroke: "#2F8CFF", "stroke-width": 3, "stroke-linecap": "round", "stroke-linejoin": "round", pathLength: 1, "stroke-dasharray": 1 });

        const end = el("g", { class: "bs-end" });
        end.append(el("circle", { cx: xEnd, cy: yEnd, r: 6, fill: "#FFFFFF" }));
        const flip = xEnd > x1 - 120;
        end.append(el("text", { x: flip ? xEnd - 14 : xEnd + 14, y: yEnd - 14, "text-anchor": flip ? "end" : "start", fill: "#FFFFFF", "font-size": small ? 16 : 20, "font-weight": 500 }, fmtHours(hours, true)));

        svg.append(area, path, end);
        if (animate && !reduced) [area, path, end].forEach((n) => n.classList.add("draw"));
    }

    // ----------------------------------------------------------------- update

    const resultsBox = $("[data-results]");
    const meter = $("[data-meter]");
    const dock = $("[data-dock]");
    let lastKey = "";

    function update() {
        const peak = peakLoad();
        const steady = steadyLoad();
        const grid = state.mode === "grid";
        const over = isOver();
        const MAX_W = limit();
        const topUp = grid && peak > MAX_W;    // the grid adds what the battery can't
        const results = Array.from({ length: fam().sizes }, (_, x) => simulate(x));
        const result = results[state.extra];
        const kwh = kwhFor(state.extra);
        const shown = kwhLabel(state.extra);

        modeBtns.forEach((b) => {
            const on = b.dataset.mode === state.mode;
            b.setAttribute("aria-checked", String(on));
            b.tabIndex = on ? 0 : -1;
        });
        document.body.dataset.mode = state.mode;
        familyBtns.forEach((b) => {
            const on = b.dataset.family === state.family;
            b.setAttribute("aria-checked", String(on));
            b.tabIndex = on ? 0 : -1;
        });
        out("size-sub", state.family === "4"
            ? "Start with one 4 kWh battery and stack up to four more, 4 kWh each, for 20 kWh. More batteries make it last longer, but every size can power up to 2,500 W at once."
            : "Start with one 7.5 kWh battery and stack up to six, for 45 kWh. Each battery adds up to 4,800 W of power, up to 12,000 W in all, and it switches to backup in 0\u00a0ms.");
        out("mode-outage-desc", `The grid is down. The battery runs your home on its own, up to ${num(MAX_W)} W at once.`);
        out("mode-grid-desc", `The grid is on. The battery powers your home first, up to ${num(MAX_W)} W, and the grid covers the rest.`);
        sizeBtns.forEach((b, i) => b.setAttribute("aria-checked", String(i === state.extra)));
        sizeBtns.forEach((b, i) => { b.tabIndex = i === state.extra ? 0 : -1; });
        clearBtn.disabled = ITEMS.every((a) => state.qty[a.id] === 0);
        Object.entries(presetBtns).forEach(([k, b]) => {
            b.classList.toggle("on", k === state.preset);
            b.setAttribute("aria-pressed", String(k === state.preset));
        });

        ITEMS.forEach((a) => {
            const r = rows[a.id];
            const q = state.qty[a.id];
            r.count.textContent = q;
            r.minus.disabled = q <= 0;
            r.plus.disabled = q >= a.max;
            r.li.classList.toggle("on", q > 0);
            if (a.kind === "aircon") {
                const ac = AIRCON[state.acSize];
                r.watts.textContent = state.acType === "inverter"
                    ? `${num(ac.cool)} W while cooling the room, then about ${num(ac.hold)} W`
                    : `About ${num(ac.rated)} W, most of the time`;
            } else if (a.kind === "tv") {
                r.watts.textContent = `${TV[state.tvSize].watts} W`;
            } else {
                r.watts.textContent = a.id === "fridge" || a.id === "freezer" ? `About ${a.watts} W on average` : `${a.watts} W`;
            }
        });

        // Results card
        const big = $('[data-out="value"]');
        resultsBox.classList.toggle("over", over);
        if (over) {
            out("label", "Over the backup limit");
            big.textContent = `${num(peak)} W`;
            out("sub", state.family === "4"
                ? `That's ${num(peak - MAX_W)} W more than the 2,500 W the battery can power at once, so it would switch off. More batteries make it last longer but don't raise this limit, which is the same for every size. ${fitHint()}`
                : `That's ${num(peak - MAX_W)} W more than the ${num(MAX_W)} W that ${shown} kWh can power at once, so it would switch off. Each 7.5 kWh battery adds up to 4,800 W of power, up to 12,000 W in all. ${fitHint()}`);
        } else if (peak <= 0) {
            out("label", grid ? "The battery runs your home for" : "Your home stays powered for");
            big.textContent = "—";
            out("sub", "Add the appliances you'd keep running to see how long the battery lasts.");
        } else {
            setBig(big, result.hours);
            let sub;
            if (grid) {
                out("label", "The battery runs your home for");
                sub = `On ${shown} kWh, from a full battery, before your home goes back to grid power.`;
                if (topUp) {
                    const rest = steady > MAX_W && steady < peak
                        ? `the other ${num(peak - MAX_W)} W at first and ${num(Math.round(steady - MAX_W))} W after the aircon cools the room`
                        : `the other ${num(peak - MAX_W)} W${steady <= MAX_W ? " while the aircon cools the room" : ""}`;
                    sub += ` The battery gives up to ${num(MAX_W)} W, and the grid adds ${rest}, so nothing switches off.`;
                }
                else sub += " The grid is still there if you need more.";
            } else {
                out("label", "Your home stays powered for");
                const next = state.extra < maxExtra() ? results[state.extra + 1].hours : null;
                sub = `On ${shown} kWh (${sizeName(state.extra)}), from a full battery.`;
                if (next != null && isFinite(result.hours) && result.hours < MAX_H) {
                    sub += ` Another ${unitLabel()} kWh battery makes it ${fmtHours(next).replace("Over", "over")}.`;
                }
            }
            out("sub", sub);
        }

        out("peak", `${num(peak)} W`);
        out("limit-text", grid ? ` of ${num(MAX_W)} W the battery can give` : ` of ${num(MAX_W)} W backup output`);
        const share = peak / MAX_W;
        meter.querySelector("span").style.width = `${Math.min(100, share * 100)}%`;
        meter.classList.toggle("warn", !over && share > 0.8);
        meter.classList.toggle("over", over);
        out("load-state", over ? "Too much"
            : topUp ? "Grid covers the rest"
            : share > 0.8 ? "Close to the limit"
            : peak ? (grid ? "All from the battery" : "Within limit") : "");
        // Third fact: switch-over time in an outage; the grid power a full battery replaces on the grid.
        if (grid) {
            const fromBattery = isFinite(result.hours) && result.hours < MAX_H ? kwh * USABLE * EFFICIENCY : null;
            out("fact-label", "Grid power replaced");
            out("fact-value", fromBattery == null || peak <= 0 ? "—" : `₱${num(Math.round(fromBattery * RATE))}`);
            out("fact-unit", "");
        } else {
            out("fact-label", "Switch-over");
            out("fact-value", fam().switchMs);
            out("fact-unit", "ms");
        }
        out("avg", num(Math.round(steady)));
        out("usable", num(kwh * USABLE, 1));

        // Each size is checked against its own limit (they differ for 7.5 kWh batteries).
        const capped = (r) => (isFinite(r.hours) ? Math.min(r.hours, MAX_H) : MAX_H);
        const fits = results.map((r, i) => !isOver(i));
        const longest = Math.max(1e-9, ...results.filter((r, i) => fits[i]).map(capped));
        bars.forEach(({ b, fill, val }, i) => {
            const r = results[i];
            b.classList.toggle("on", i === state.extra);
            b.setAttribute("aria-pressed", String(i === state.extra));
            fill.style.width = !fits[i] || peak <= 0 ? "0%" : `${(capped(r) / longest) * 100}%`;
            val.textContent = !fits[i] ? (state.family === "4" ? "—" : "Over limit") : peak <= 0 ? "" : fmtHours(r.hours, true);
            b.setAttribute("aria-label", `${kwhLabel(i)} kWh: ${!fits[i] ? "over the backup limit" : fmtHours(r.hours)}`);
        });

        out("compare-title", !fits.some(Boolean)
            ? (state.family === "4" ? "Every size has the same 2,500 W limit" : "Over the limit on every size")
            : "Same appliances, every size");
        out("dock-label", `${shown} kWh battery · ${grid ? "grid-tie" : "power outage"}`);
        $('[data-out="dock-value"]').textContent = over ? "Over the backup limit" : peak <= 0 ? "Add appliances" : fmtHours(result.hours);
        dock.classList.toggle("over", over);

        // Redraw the chart; animate only when something actually changed.
        const key = JSON.stringify(state);
        drawChart(result, key !== lastKey && lastKey !== "");
        lastKey = key;
        lastResult = result;
    }

    new ResizeObserver(() => { if (lastResult) drawChart(lastResult, false); }).observe(svg);

    // Phones: show the summary bar while the controls are on screen and the results card isn't.
    let controlsIn = false, resultsIn = false;
    const syncDock = () => dock.classList.toggle("show", controlsIn && !resultsIn);
    new IntersectionObserver(([e]) => { controlsIn = e.isIntersecting; syncDock(); }, { rootMargin: "0px 0px -30% 0px" }).observe($(".bs-controls"));
    new IntersectionObserver(([e]) => { resultsIn = e.isIntersecting; syncDock(); }, { threshold: 0.15 }).observe(resultsBox);
    dock.addEventListener("click", () => resultsBox.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" }));

    update();
})();
