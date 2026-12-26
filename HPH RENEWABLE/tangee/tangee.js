/* ===== Tandem chat — HPH Renewable =====
   Set window.TANGEE_CONFIG before loading (all optional):
     endpoint, avatar (png), avatarStyle ("drawn", the default: drawn in code, eyes follow the
     pointer; "video": the rendered clip), avatarVideo (webm), avatarVideoSafari (HEVC .mov), name, status, title, greeting, footer, fallback,
     chips: strings or { label, hint, prompt, icon } (icon: mail, clock, chat, bulb or spark),
     getToken: returns a sign-in token (or a promise of one).
   window.Tandem.mount(element) puts the chat inside a page. Tandem.reset() starts a new chat.
   Chats are saved by the server per signed-in user; Tandem.mountHistory(element) shows
   the list of past chats to reopen or delete. */
(function () {
  var cfg = Object.assign({
    endpoint: "", avatar: "", avatarVideo: "", avatarVideoSafari: "", name: "Tandem",
    status: "Online",
    title: "Hi, I'm Tandem",
    greeting: "How can I help today?",
    chips: [],
    footer: "Tandem is an AI and can make mistakes.",
    fallback: "I couldn't connect just now."
  }, window.TANGEE_CONFIG || {});
  var chips = cfg.chips.map(function (c) { return typeof c === "string" ? { label: c, prompt: c } : Object.assign({ prompt: c.label }, c); });

  var STORE = "tangee-chat-v2";
  var history = [], chatId = null, owner = null;   // owner: the signed-in account this chat belongs to
  try { var st = JSON.parse(sessionStorage.getItem(STORE) || "{}"); history = st.messages || []; chatId = st.chatId || null; owner = st.owner || null; } catch (e) {}
  function save() { try { sessionStorage.setItem(STORE, JSON.stringify({ owner: owner, chatId: chatId, folderId: folderId, messages: history.slice(-100) })); } catch (e) {} }

  // Folders: the open chat's (folderId), the one open in the chat list (inFolder), and all of them.
  var folderId = null, inFolder = null, folders = [];
  try { folderId = inFolder = JSON.parse(sessionStorage.getItem(STORE) || "{}").folderId || null; } catch (e) {}
  function folderOf(id) { return folders.filter(function (f) { return f.id === id; })[0]; }

  // ---- helpers ----
  var QUOTATION = /\s*```quotation[ \t]*\n[\s\S]*?(?:\n?```|$)/;
  function el(tag, cls, html) { var n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // Google's Material Symbols (the page loads the font).
  function icon(name) { return '<span class="material-symbols-rounded tg-icon" aria-hidden="true">' + name + "</span>"; }
  // Model ids → the short name shown under a reply (as MODEL_NAMES in functions/tangee.js).
  var MODEL_TAGS = { "claude-haiku-5-5": "Haiku", "claude-sonnet-5-5": "Sonnet" };
  var ICON = {
    send: icon("arrow_upward"),
    close: icon("close"),
    newchat: icon("edit_square"),
    plus: icon("add"),
    file: icon("description"),
    copy: icon("content_copy"),
    reply: icon("reply"),
    check: icon("check"),
    mail: icon("mail"),
    clock: icon("schedule"),
    chat: icon("chat_bubble"),
    bulb: icon("lightbulb"),
    spark: icon("auto_awesome"),
    trash: icon("delete"),
    retry: icon("refresh"),
    mic: icon("mic"),
    listen: icon("volume_up"),
    stop: icon("stop"),
    stopSquare: icon("stop"),
    more: icon("more_horiz"),
    search: icon("search"),
    pin: icon("keep"),
    unpin: icon("keep_off"),
    rename: icon("edit"),
    back: icon("arrow_back"),
    edit: icon("edit"),
    box: icon("check_box_outline_blank"),
    boxOn: icon("check_box"),
    folder: icon("folder"),
    newfolder: icon("create_new_folder"),
    move: icon("drive_file_move"),
    book: icon("menu_book"),
    gear: icon("settings")
  };

  // ---- Tandem's colour ----
  // Every colour Harold rendered him in (~/Documents/Untangle/colors/). The choice is kept
  // per browser (localStorage) and set as --tg-skin / --tg-eye on the page, which every drawn
  // Tandem uses. White Tandem has dark eyes, like his render.
  var COLORS = [
    { id: "blue", name: "Blue", skin: "#0071FC", eye: "#fff" },
    { id: "orange", name: "Orange", skin: "#FF9900", eye: "#fff" },
    { id: "indigo", name: "Indigo", skin: "#4C00FF", eye: "#fff" },
    { id: "purple", name: "Purple", skin: "#A100FF", eye: "#fff" },
    { id: "red", name: "Red", skin: "#FF1E1E", eye: "#fff" },
    { id: "green", name: "Green", skin: "#00C853", eye: "#fff" },
    { id: "black", name: "Black", skin: "#000000", eye: "#fff" },
    { id: "white", name: "White", skin: "#FFFFFF", eye: "#111" }
  ];
  var COLOR_KEY = "tangee-color";
  function colorOf(id) { return COLORS.filter(function (c) { return c.id === id; })[0] || COLORS[0]; }
  function currentColor() { try { return colorOf(localStorage.getItem(COLOR_KEY)); } catch (e) { return COLORS[0]; } }
  function applyColor(c) {
    var r = document.documentElement;
    r.style.setProperty("--tg-skin", c.skin); r.style.setProperty("--tg-eye", c.eye); r.dataset.tangeeColor = c.id;
  }
  applyColor(currentColor());

  // Replying to an earlier message: the quote travels at the start of the message's
  // own text, so it's saved with the chat and Tandem knows which message is meant
  // (the server only sends the latest messages to the AI).
  var QUOTE_HEAD = "[Replying to your earlier message]", QUOTE_MAX = 1500;
  function quoteLines(content) { return content.replace(new RegExp(QUOTATION.source, "g"), "").slice(0, QUOTE_MAX).split("\n").map(function (l) { return "> " + l; }).join("\n"); }
  function withQuote(content, text) { return QUOTE_HEAD + "\n" + quoteLines(content) + "\n\n" + text; }
  function splitQuote(content) {
    if (content.indexOf(QUOTE_HEAD + "\n") !== 0) return null;
    var m = content.slice(QUOTE_HEAD.length + 1).match(/^((?:>[^\n]*\n)+)\n([\s\S]*)$/);
    return m ? { lines: m[1].slice(0, -1), text: m[2] } : null;
  }
  // Answers to Tandem's questions are sent as "question, new line, answer". Given the
  // questions, returns the answers, or null when the message is something else.
  function splitAnswers(content, questions) {
    var out = [], at = 0;
    for (var i = 0; i < questions.length; i++) {
      var head = questions[i].question + "\n", next = i + 1 < questions.length ? "\n\n" + questions[i + 1].question + "\n" : "";
      if (content.substr(at, head.length) !== head) return null;
      at += head.length;
      var end = next ? content.indexOf(next, at) : content.length;
      if (end < 0) return null;
      out.push(content.slice(at, end)); at = end + 2;
    }
    return out;
  }
  function excerpt(s) { return s.replace(/^> ?/gm, "").replace(/```\w*/g, "").replace(/[*`#]/g, "").replace(/\s+/g, " ").trim().slice(0, 160); }

  // Small, safe Markdown: paragraphs, lists, ### headings, **bold**, `code`, links, emails.
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<]+/g, function (all, label, url) { return '<a href="' + (url || all) + '" target="_blank" rel="noopener">' + (label || all) + "</a>"; })
      .replace(/(^|[\s(])([\w.+-]+@[\w-]+\.[\w.]+)/g, '$1<a href="mailto:$2">$2</a>');
  }
  function markdown(text) {
    var lines = esc(text).split("\n"), out = [], list = null, para = [];
    function flushPara() { if (para.length) { out.push("<p>" + para.map(inline).join("<br>") + "</p>"); para = []; } }
    function flushList() { if (list) { out.push("<" + list.type + ">" + list.items.map(function (i) { return "<li>" + inline(i) + "</li>"; }).join("") + "</" + list.type + ">"); list = null; } }
    lines.forEach(function (line) {
      var m;
      if (!line.trim()) { flushPara(); flushList(); }
      else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) { flushPara(); if (!list || list.type !== "ul") { flushList(); list = { type: "ul", items: [] }; } list.items.push(m[1]); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushPara(); if (!list || list.type !== "ol") { flushList(); list = { type: "ol", items: [] }; } list.items.push(m[1]); }
      else if ((m = line.match(/^#{1,4}\s+(.*)$/))) { flushPara(); flushList(); out.push("<h4>" + inline(m[1]) + "</h4>"); }
      else if ((m = line.match(/^(Subject:)(.*)$/i))) { flushPara(); flushList(); out.push('<p><span class="tg-subject">' + m[1] + "</span>" + inline(m[2]) + "</p>"); }
      else { flushList(); para.push(line); }
    });
    flushPara(); flushList();
    return out.join("");
  }

  // Drafts (emails, messages) come as ```draft blocks and show as boxes to edit and copy.
  // Every fenced block, with its kind: split() gives text, kind, body, text, kind, body… text.
  var BLOCK = /```(\w*)[ \t]*\n([\s\S]*?)(?:\n?```|$)/;
  // Records come as ```record blocks, one "type id" per line ("visit abc123"), and
  // show as cards drawn by the admin page (cfg.renderRecord: window.tangeeRecord in
  // admin.js) from the record as it has it loaded, so they always match the page.
  var RECORD = /```record[ \t]*\n([\s\S]*?)(?:\n?```|$)/;
  var MAX_CARDS = 6;
  function recordCards(body) {
    var box = el("div", "tg-records"), n = 0;
    body.split("\n").forEach(function (line) {
      var m = line.match(/^\s*([a-z]+)\s+#?([A-Za-z0-9_-]+)\s*$/i);
      if (!m || n >= MAX_CARDS) return;
      n++;
      var card = cfg.renderRecord ? cfg.renderRecord(m[1].toLowerCase(), m[2]) : null;
      if (card) { box.appendChild(card); return; }
      var ready = !cfg.recordsReady || cfg.recordsReady();
      box.appendChild(el("div", ready ? "tg-record-missing" : "tg-record-missing tg-record-wait",
        esc(ready ? "Couldn\u2019t show this record. It may have been deleted, or your account can\u2019t open its page." : "Loading the record\u2026")));
    });
    return box;
  }
  // A quotation he made comes as a ```quotation block (JSON, from functions/quotation.js) and
  // shows as a card with the finished PDF (cfg.renderQuotation: window.tangeeQuotation in admin.js).
  function quotationBox(body) {
    var card = cfg.renderQuotation ? cfg.renderQuotation(body, function (id) { return fileUrl({ id: id, type: "application/pdf" }); }) : null;
    return card || el("div", "tg-record-missing", "Couldn\u2019t show this quotation. Your account may not have the Quotation Template page.");
  }
  function noRecords(text) { return text.replace(new RegExp(RECORD.source, "g"), "").replace(new RegExp(QUOTATION.source, "g"), "").replace(/\n{3,}/g, "\n\n").trim(); }
  function copy(b, text) {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(function () { b.innerHTML = ICON.check + "<span>Copied</span>"; setTimeout(function () { b.innerHTML = ICON.copy + "<span>Copy</span>"; }, 1500); });
  }
  function grow(t) { if (!t.offsetParent) return; t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; }
  // text: the draft; onEdit(text) as it's typed in, onDone() when they leave it.
  function draftBox(text, onEdit, onDone) {
    var m = text.match(/^\s*Subject:[ \t]*(.*)\n*/i), box = el("div", "tg-draft"), subject;
    function copier(get) { var b = el("button", "tg-act", ICON.copy + "<span>Copy</span>"); b.type = "button"; b.onclick = function () { copy(b, get()); }; return b; }
    function edited() { onEdit(((subject ? "Subject: " + subject.value + "\n\n" : "") + body.value).replace(/```/g, "")); }
    var body = el("textarea"); body.rows = 1; body.value = (m ? text.slice(m[0].length) : text).trim(); body.setAttribute("aria-label", m ? "Email" : "Draft");
    if (m) {
      var top = el("div", "tg-draft-row"); subject = el("input"); subject.type = "text"; subject.value = m[1].trim(); subject.setAttribute("aria-label", "Subject");
      top.appendChild(subject); top.appendChild(copier(function () { return subject.value; })); box.appendChild(top);
      subject.oninput = edited; subject.onchange = onDone;
    }
    body.oninput = function () { grow(body); edited(); }; body.onchange = onDone;
    box.appendChild(body);
    var foot = el("div", "tg-draft-foot", "<span>Click the text to edit</span>"); foot.appendChild(copier(function () { return body.value; })); box.appendChild(foot);
    return box;
  }

  // Animated mascot: transparent WebM, or HEVC on Safari and every iPhone browser, which
  // show WebM with a black background.
  var isWebKit = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Android/.test(navigator.userAgent);
  var clip = isWebKit ? cfg.avatarVideoSafari : cfg.avatarVideo;
  function mascot(animated) {
    var m = el("span", "tg-mascot");
    if (cfg.avatarStyle !== "video") return drawnMascot(m, animated);
    if (animated && clip)
      m.innerHTML = '<video src="' + esc(clip) + '" poster="' + esc(cfg.avatar) + '" autoplay muted loop playsinline aria-hidden="true"></video>';
    else if (cfg.avatar) m.innerHTML = '<img src="' + esc(cfg.avatar) + '" alt="">';
    return m;
  }

  // ---- drawn Tandem: the 3D model, turning to follow the pointer ----
  // Tandem is the rounded cone from Harold's Blender file (~/Documents/Untangle/untangle_mascot_idle.blend),
  // in Blender units at frame 1: PROFILE is the body's side (radius, height pairs) spun around its upright
  // axis, EYE_OPEN / EYE_CLOSED / EYE_HAPPY are the eyes' outlines (the Basis, Closed and Happy shape keys)
  // and EYE_AT places each eye on the body (a 3 × 4 matrix, rows). Each frame the model is tipped (pitch:
  // toward you to look down, away to look up), then turned (yaw), as Blender's XYZ rotation does, and seen
  // through the render's camera (85 mm lens on a 36 mm sensor, 8.2 m in front, 1.02 m up) in the PNG's
  // 512 × 512 box, so at rest he matches element1.png (the rendered PNG) to a pixel or two. The body is drawn as the
  // outline around all its points (the cone is convex, so that's its exact silhouette), and the eyes slide
  // over the surface toward where he's looking, as in the render's idle loop. He blinks, breathes and looks
  // around on his own when the pointer is still; with reduced motion he only turns to follow the pointer.
  var PROFILE = [0.6856,0,0.8942,0.002,0.9548,0.008,1.001,0.021,1.044,0.04,1.0823,0.065,1.1151,0.094,1.1413,0.127,1.1602,0.163,1.1713,0.201,1.1743,0.23,1.1726,0.26,1.1664,0.288,1.1578,0.311,1.1401,0.343,1.0987,0.415,0.6202,1.223,0.4259,1.549,0.385,1.618,0.3622,1.655,0.3469,1.675,0.3254,1.698,0.3014,1.72,0.275,1.741,0.2465,1.759,0.2161,1.775,0.1839,1.789,0.1504,1.801,0.1157,1.811,0.0801,1.818,0.0441,1.822,0,1.824];
  var EYE_OPEN = "-0.1,-0.105,-0.1,-0.096,-0.1,-0.087,-0.1,-0.079,-0.1,-0.07,-0.1,-0.061,-0.1,-0.052,-0.1,-0.044,-0.1,-0.035,-0.1,-0.026,-0.1,-0.018,-0.1,-0.009,-0.1,0,-0.1,0.009,-0.1,0.018,-0.1,0.026,-0.1,0.035,-0.1,0.044,-0.1,0.052,-0.1,0.061,-0.1,0.07,-0.1,0.079,-0.1,0.087,-0.1,0.096,-0.1,0.105,-0.097,0.127,-0.09,0.148,-0.078,0.167,-0.062,0.183,-0.043,0.195,-0.022,0.202,-0,0.205,0.022,0.202,0.043,0.195,0.062,0.183,0.078,0.167,0.09,0.148,0.097,0.127,0.1,0.105,0.1,0.096,0.1,0.087,0.1,0.079,0.1,0.07,0.1,0.061,0.1,0.052,0.1,0.044,0.1,0.035,0.1,0.026,0.1,0.018,0.1,0.009,0.1,0,0.1,-0.009,0.1,-0.018,0.1,-0.026,0.1,-0.035,0.1,-0.044,0.1,-0.052,0.1,-0.061,0.1,-0.07,0.1,-0.079,0.1,-0.087,0.1,-0.096,0.1,-0.105,0.097,-0.127,0.09,-0.148,0.078,-0.167,0.062,-0.183,0.043,-0.195,0.022,-0.202,0,-0.205,-0.022,-0.202,-0.043,-0.195,-0.062,-0.183,-0.078,-0.167,-0.09,-0.148,-0.097,-0.127";
  var EYE_CLOSED = "-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.095,-0.158,-0.092,-0.136,-0.085,-0.116,-0.074,-0.099,-0.059,-0.084,-0.041,-0.072,-0.021,-0.065,-0,-0.063,0.021,-0.065,0.041,-0.072,0.059,-0.084,0.074,-0.099,0.085,-0.116,0.092,-0.136,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.095,-0.158,0.092,-0.179,0.085,-0.199,0.074,-0.216,0.059,-0.231,0.041,-0.243,0.021,-0.25,0,-0.252,-0.021,-0.25,-0.041,-0.243,-0.059,-0.231,-0.074,-0.216,-0.085,-0.199,-0.092,-0.179";
  var EYE_HAPPY = "-0.115,-0.01,-0.108,-0.002,-0.1,0.005,-0.091,0.012,-0.082,0.018,-0.073,0.024,-0.063,0.028,-0.053,0.033,-0.043,0.036,-0.032,0.039,-0.022,0.041,-0.011,0.042,0,0.042,0.011,0.042,0.022,0.041,0.032,0.039,0.043,0.036,0.053,0.033,0.063,0.028,0.073,0.024,0.082,0.018,0.091,0.012,0.1,0.005,0.108,-0.002,0.115,-0.01,0.12,-0.018,0.124,-0.026,0.126,-0.036,0.125,-0.045,0.122,-0.054,0.118,-0.062,0.111,-0.069,0.103,-0.075,0.095,-0.078,0.086,-0.08,0.076,-0.079,0.067,-0.076,0.059,-0.072,0.052,-0.066,0.049,-0.062,0.045,-0.059,0.041,-0.056,0.037,-0.053,0.033,-0.05,0.029,-0.048,0.024,-0.046,0.019,-0.045,0.015,-0.044,0.01,-0.043,0.005,-0.042,0,-0.042,-0.005,-0.042,-0.01,-0.043,-0.015,-0.044,-0.019,-0.045,-0.024,-0.046,-0.029,-0.048,-0.033,-0.05,-0.037,-0.053,-0.041,-0.056,-0.045,-0.059,-0.049,-0.062,-0.052,-0.066,-0.059,-0.072,-0.067,-0.076,-0.076,-0.079,-0.086,-0.08,-0.095,-0.078,-0.103,-0.075,-0.111,-0.069,-0.118,-0.062,-0.122,-0.054,-0.125,-0.045,-0.126,-0.036,-0.124,-0.026,-0.12,-0.018";
  var EYE_AT = [[0.9518,-0.1582,-0.2629,-0.3021,-0.1332,0.5589,-0.8185,-0.9406,0.2764,0.814,0.5108,0.6165],
    [0.9278,-0.2299,0.2939,0.3134,0.3697,0.459,-0.8079,-0.8615,0.0509,0.8582,0.5108,0.7362]];
  var CAM_Y = -8.2, CAM_Z = 1.02, FOCAL = 85 / 36 * 512;
  // How far he turns (radians): side to side, tipping down and up, and how far his eyes slide around
  // the cone (radians) and up or down it (Blender units, along its side, SLOPE: radius change per unit up).
  var TURN = 0.38, TIP_DOWN = 0.3, TIP_UP = 0.2, SLIDE = 0.2, RISE = 0.12, SLOPE = -0.592;
  var IDLE_MS = 3500, BREATH_MS = 3800;
  var stillMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
  var faces = [], pointer = null, pointerAt = 0, looping = false, rings = {};
  function nums(s) { return s.split(",").map(Number); }
  var eyeShapes = [nums(EYE_OPEN), nums(EYE_CLOSED), nums(EYE_HAPPY)];

  // The body's points: every PROFILE row around n angles (fewer for the small Tandems).
  function ring(n) {
    if (rings[n]) return rings[n];
    var p = [];
    for (var i = 0; i < PROFILE.length; i += 2)
      for (var j = 0; j < n; j++) {
        var a = 2 * Math.PI * j / n;
        p.push(PROFILE[i] * Math.cos(a), PROFILE[i] * Math.sin(a), PROFILE[i + 1]);
      }
    return (rings[n] = p);
  }

  // Outline around a set of screen points (x, y pairs): Andrew's monotone chain.
  function outline(xy) {
    var idx = [], n = xy.length / 2, i;
    for (i = 0; i < n; i++) idx.push(i);
    idx.sort(function (a, b) { return xy[2 * a] - xy[2 * b] || xy[2 * a + 1] - xy[2 * b + 1]; });
    function turn(o, a, b) {
      return (xy[2 * a] - xy[2 * o]) * (xy[2 * b + 1] - xy[2 * o + 1]) - (xy[2 * a + 1] - xy[2 * o + 1]) * (xy[2 * b] - xy[2 * o]);
    }
    var lo = [], up = [];
    for (i = 0; i < n; i++) { while (lo.length > 1 && turn(lo[lo.length - 2], lo[lo.length - 1], idx[i]) <= 0) lo.pop(); lo.push(idx[i]); }
    for (i = n - 1; i >= 0; i--) { while (up.length > 1 && turn(up[up.length - 2], up[up.length - 1], idx[i]) <= 0) up.pop(); up.push(idx[i]); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }
  function pathOf(xy, order) {
    var s = "";
    for (var i = 0; i < order.length; i++) s += (i ? "L" : "M") + xy[2 * order[i]].toFixed(1) + " " + xy[2 * order[i] + 1].toFixed(1);
    return s + "Z";
  }

  function drawnMascot(m, animated) {
    m.classList.add("tg-drawn");
    m.innerHTML = '<svg viewBox="0 0 512 512" aria-hidden="true" focusable="false"><path class="tg-skin"/>' +
      '<path class="tg-eye"/><path class="tg-eye"/></svg>';
    var eyes = m.querySelectorAll(".tg-eye");
    var f = { m: m, skin: m.querySelector(".tg-skin"), eyes: [eyes[0], eyes[1]], lively: animated,
      x: 0, y: 0, tx: 0, ty: 0, wander: 0, blink: 0, happy: 0, happyUntil: 0, key: "", n: 0,
      phase: Math.random() * 6, blinkAt: performance.now() + 1500 + Math.random() * 3000 };
    m._tangee = f; faces.push(f); pose(f, performance.now());
    if (!looping) { looping = true; requestAnimationFrame(tick); }
    return m;
  }

  // Draws one face at its current turn (f.x, f.y: −1…1, right and down positive), blink and happiness.
  function pose(f, now) {
    var calm = stillMotion && stillMotion.matches;
    var breath = calm || !f.lively ? 0 : Math.sin(2 * Math.PI * now / BREATH_MS + f.phase);
    var lid = f.happy ? 0 : Math.max(f.blink, f.y > 0 ? 0.35 * f.y : 0);   // lids drop a little looking down
    var key = [f.x, f.y, breath, lid, f.happy, f.n].map(function (v) { return v.toFixed(3); }).join();
    if (key === f.key) return;
    f.key = key;
    var yaw = f.x * TURN, tip = f.y * (f.y > 0 ? TIP_DOWN : TIP_UP);
    var cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(tip), sp = Math.sin(tip);
    var wide = 1 - 0.008 * breath, tall = 1 + 0.016 * breath;   // the render's breathing: taller and thinner
    // Body-space point → screen (x, y) pushed onto out.
    function see(x, y, z, out) {
      x *= wide; y *= wide; z *= tall;
      var y1 = y * cp - z * sp, z1 = y * sp + z * cp;
      var x2 = x * cy - y1 * sy, y2 = x * sy + y1 * cy, d = y2 - CAM_Y;
      out.push(256 + FOCAL * x2 / d, 256 - FOCAL * (z1 - CAM_Z) / d);
    }
    var pts = ring(f.n || 64), xy = [], i;
    for (i = 0; i < pts.length; i += 3) see(pts[i], pts[i + 1], pts[i + 2], xy);
    f.skin.setAttribute("d", pathOf(xy, outline(xy)));
    // Eyes: blend the shape keys, place each on the body, then slide it around and along the cone.
    var o = eyeShapes[0], c = eyeShapes[1], h = eyeShapes[2], shape = [];
    for (i = 0; i < o.length; i++) shape.push(o[i] + lid * (c[i] - o[i]) + f.happy * (h[i] - o[i]));
    var turnBy = f.x * SLIDE, ct = Math.cos(turnBy), st = Math.sin(turnBy), rise = -f.y * RISE;
    EYE_AT.forEach(function (M, e) {
      var rho = Math.hypot(M[3], M[7]), grow = (rho + SLOPE * rise) / rho, out = [], order = [];
      for (var k = 0; k < shape.length; k += 2) {
        var u = shape[k], v = shape[k + 1];
        var x = (M[0] * u + M[1] * v + M[3]) * grow, y = (M[4] * u + M[5] * v + M[7]) * grow, z = M[8] * u + M[9] * v + M[11] + rise;
        see(x * ct - y * st, x * st + y * ct, z, out);
        order.push(k / 2);
      }
      f.eyes[e].setAttribute("d", pathOf(out, order));
    });
  }

  function tick(now) {
    faces = faces.filter(function (f) { return f.m.isConnected; });
    if (!faces.length) { looping = false; return; }
    var calm = stillMotion && stillMotion.matches;
    var idle = !pointer || now - pointerAt > IDLE_MS;
    faces.forEach(function (f) {
      var r = f.m.getBoundingClientRect();
      if (!r.width || r.bottom < 0 || r.top > innerHeight) return;   // hidden or off screen
      f.n = r.width > 60 ? 64 : 32;
      if (!idle) {
        // Look from his eyes' spot on screen toward the pointer, fully turned 2.5 faces away.
        var ex = r.left + r.width / 2, ey = r.top + r.height * 0.62;
        var dx = pointer.x - ex, dy = pointer.y - ey, d = Math.hypot(dx, dy) || 1;
        var reach = Math.max(140, r.width * 2.5), k = Math.min(1, d / reach) / d;
        f.tx = dx * k; f.ty = Math.max(-1, Math.min(1, dy * k * 1.2));
      } else if (calm) { f.tx = f.ty = 0; }
      else if (now > f.wander) {
        // Nobody's pointing: glance around now and then, mostly back at you.
        var spots = [[0, 0], [0, 0], [-0.8, 0.1], [0.8, 0.1], [-0.4, -0.6], [0.5, -0.5], [0.3, 0.7], [-0.3, 0.6]];
        var s = spots[Math.floor(Math.random() * spots.length)];
        f.tx = s[0]; f.ty = s[1]; f.wander = now + 1200 + Math.random() * 1800;
      }
      var dt = Math.min(0.1, (now - (f.last || now)) / 1000), ease = calm ? 1 : Math.min(1, dt * 8);
      f.last = now;
      f.x += (f.tx - f.x) * ease; f.y += (f.ty - f.y) * ease;
      // Blinks timed like the render's: shut in 67 ms, held 67 ms, open in 133 ms; now and then twice.
      if (!calm && now > f.blinkAt) {
        var t = now - f.blinkAt;
        f.blink = t < 67 ? t / 67 : t < 133 ? 1 : t < 267 ? 1 - (t - 133) / 133 : 0;
        if (t >= 267) f.blinkAt = now + (Math.random() < 0.2 ? 120 : 2500 + Math.random() * 3500);
      } else f.blink = 0;
      var joy = now < f.happyUntil ? 1 : 0;
      f.happy = calm ? joy : f.happy + (joy - f.happy) * Math.min(1, dt * 14);
      if (Math.abs(f.happy - joy) < 0.01) f.happy = joy;
      pose(f, now);
    });
    requestAnimationFrame(tick);
  }

  function track(e) { pointer = { x: e.clientX, y: e.clientY }; pointerAt = performance.now(); }
  document.addEventListener("pointermove", track, { passive: true });
  document.addEventListener("pointerdown", track, { passive: true });
  document.documentElement.addEventListener("pointerleave", function () { pointer = null; });

  // While typing in the message box he watches the text cursor, as if it were the pointer
  // (so after IDLE_MS without typing he glances around again).
  var MIRROR = ["boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth",
    "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "fontFamily", "fontSize", "fontWeight", "fontStyle",
    "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent", "tabSize"];
  function caretPoint(ta) {
    var cs = getComputedStyle(ta), div = document.createElement("div"), span = document.createElement("span");
    MIRROR.forEach(function (p) { div.style[p] = cs[p]; });
    div.style.cssText += ";position:absolute;visibility:hidden;top:0;left:-9999px;white-space:pre-wrap;overflow-wrap:break-word;overflow:hidden";
    var at = ta.selectionEnd == null ? ta.value.length : ta.selectionEnd;
    div.textContent = ta.value.slice(0, at);
    span.textContent = ta.value.slice(at) || ".";
    div.appendChild(span); document.body.appendChild(div);
    var r = ta.getBoundingClientRect();
    var p = { x: r.left + ta.clientLeft + span.offsetLeft - ta.scrollLeft,
              y: r.top + ta.clientTop + span.offsetTop - ta.scrollTop + span.offsetHeight / 2 };
    div.remove();
    return p;
  }
  function followCaret(e) {
    var ta = e.target;
    if (!ta || !ta.classList || !ta.classList.contains("tg-input")) return;
    pointer = caretPoint(ta); pointerAt = performance.now();
  }
  ["input", "keyup", "focusin"].forEach(function (t) { document.addEventListener(t, followCaret, true); });

  // Tapping Tandem makes him wiggle.
  function wiggle(e) {
    var spot = e.target.closest(".tg-top-face, .tg-mascot"); if (!spot) return;
    var m = spot.querySelector(".tg-mascot") || spot;
    if (m._tangee) m._tangee.happyUntil = performance.now() + 1100;   // ^^ eyes while he wiggles
    if (!m.animate || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;
    m.style.transformOrigin = "50% 85%";   // his feet, so squashes and landings happen on the ground
    var pick; do { pick = Math.floor(Math.random() * TAPS.length); } while (TAPS.length > 1 && pick === lastTap);
    lastTap = pick;
    if (m._tap) m._tap.cancel();   // a quick second tap starts the next one straight away
    var t = TAPS[pick];
    m._tap = m.animate(t.frames, { duration: t.ms, easing: t.easing || "ease-in-out" });
  }
  // What he does when tapped: a different one each time, never the same twice in a row.
  // Moves are in % of his own size, so the small and big Tandems move alike.
  function tf(x, y, sx, sy, r) { return { transform: "translate(" + x + "%," + y + "%) scale(" + sx + "," + sy + ") rotate(" + r + "deg)" }; }
  var TAPS = [
    { name: "wiggle", ms: 650, frames: [0, -14, 12, -9, 7, -4, 0].map(function (d) { return tf(0, 0, 1, 1, d); }) },
    { name: "squish", ms: 700, easing: "cubic-bezier(.3,.7,.4,1)", frames: [tf(0, 0, 1, 1, 0), tf(0, 0, 1.3, 0.62, 0), tf(0, 0, 0.86, 1.18, 0), tf(0, 0, 1.08, 0.94, 0), tf(0, 0, 0.98, 1.02, 0), tf(0, 0, 1, 1, 0)] },
    { name: "jump", ms: 850, frames: [
      Object.assign(tf(0, 0, 1, 1, 0), { offset: 0 }), Object.assign(tf(0, 0, 1.18, 0.8, 0), { offset: 0.16 }),
      Object.assign(tf(0, -42, 0.9, 1.14, 0), { offset: 0.45, easing: "ease-in" }), Object.assign(tf(0, 0, 1.2, 0.82, 0), { offset: 0.72 }),
      Object.assign(tf(0, 0, 0.96, 1.04, 0), { offset: 0.86 }), Object.assign(tf(0, 0, 1, 1, 0), { offset: 1 })] },
    { name: "flip", ms: 950, frames: [
      Object.assign(tf(0, 0, 1, 1, 0), { offset: 0 }), Object.assign(tf(0, 0, 1.15, 0.82, 0), { offset: 0.14 }),
      Object.assign(tf(0, -48, 1, 1, 180), { offset: 0.48 }), Object.assign(tf(0, 0, 1, 1, 360), { offset: 0.8 }),
      Object.assign(tf(0, 0, 1.14, 0.86, 360), { offset: 0.9 }), Object.assign(tf(0, 0, 1, 1, 360), { offset: 1 })] },
    { name: "hops", ms: 900, frames: [tf(0, 0, 1, 1, 0), tf(0, -16, 0.95, 1.05, 0), tf(0, 0, 1.08, 0.93, 0), tf(0, -12, 0.96, 1.04, 0), tf(0, 0, 1.06, 0.95, 0), tf(0, -6, 0.98, 1.02, 0), tf(0, 0, 1, 1, 0)] },
    { name: "shiver", ms: 600, easing: "linear", frames: [0, -6, 6, -6, 6, -5, 5, -3, 3, 0].map(function (x) { return tf(x, 0, 1, 1, 0); }) },
    { name: "boing", ms: 750, easing: "cubic-bezier(.3,1.6,.5,1)", frames: [tf(0, 0, 1, 1, 0), tf(0, 0, 1.28, 1.28, 0), tf(0, 0, 0.92, 0.92, 0), tf(0, 0, 1, 1, 0)] },
    { name: "peek", ms: 1000, frames: [tf(0, 0, 1, 1, 0), tf(-14, 0, 1, 1, -12), tf(-14, 0, 1, 1, -12), tf(14, 0, 1, 1, 12), tf(14, 0, 1, 1, 12), tf(0, 0, 1, 1, 0)] },
    { name: "dizzy", ms: 1100, frames: [0, 1, 2, 3, 4, 5, 6, 7, 8].map(function (i) { var a = i / 8 * 4 * Math.PI, k = 1 - i / 8; return tf(Math.sin(a) * 8 * k, Math.cos(a) * 4 * k - 4 * k, 1, 1, Math.sin(a) * 10 * k); }) }
  ];
  var lastTap = -1;

  // ---- conversation (shared by every panel) ----
  var views = [], busy = false, failed = null;
  // While he works: what he's doing ("Looking up visit requests…"), and how to stop him.
  var step = "", stopper = null;
  function renderAll() { views.forEach(function (v) { v.render(); }); if (typeof markSpeaking === "function") markSpeaking(); }
  // The admin page's lists have loaded: redraw any record card that was waiting for them.
  document.addEventListener("tangee:records", function () { if (document.querySelector(".tg-record-wait")) renderAll(); });

  // A chat question, streamed: the server sends { step } lines while Tandem works, then
  // { result } or { error, status }. onStep gets each step's words; `signal` stops it.
  // An older server that answers with plain JSON still works.
  function apiStream(payload, onStep, signal) {
    if (!cfg.endpoint) return Promise.reject(new Error("no endpoint"));
    return Promise.resolve(cfg.getToken ? cfg.getToken() : null)
      .then(function (token) {
        var headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = "Bearer " + token;
        return fetch(cfg.endpoint, { method: "POST", headers: headers, body: JSON.stringify(Object.assign({ stream: true }, payload)), signal: signal });
      })
      .then(function (r) {
        var fail = function (status, said) { var e = new Error(status); if (status === 422) e.say = said; throw e; };
        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) { fail(r.status, d.error); });
        if (!/ndjson/.test(r.headers.get("Content-Type") || "") || !r.body || !r.body.getReader) return r.json();
        var reader = r.body.getReader(), decoder = new TextDecoder(), buffer = "", result = null;
        function line(text) {
          if (!text.trim()) return;
          var d = JSON.parse(text);
          if (d.step) onStep(d.step);
          else if (d.error) fail(d.status || 500, d.error);
          else if (d.result) result = d.result;
        }
        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.done) { line(buffer); if (!result) fail(502); return result; }
            buffer += decoder.decode(chunk.value, { stream: true });
            var lines = buffer.split("\n"); buffer = lines.pop();
            lines.forEach(line);
            return pump();
          });
        }
        return pump();
      });
  }

  // Calls the Tandem server with the signed-in user's token.
  function api(payload) {
    if (!cfg.endpoint) return Promise.reject(new Error("no endpoint"));
    return Promise.resolve(cfg.getToken ? cfg.getToken() : null)
      .then(function (token) {
        var headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = "Bearer " + token;
        return fetch(cfg.endpoint, { method: "POST", headers: headers, body: JSON.stringify(payload) });
      })
      .then(function (r) {
        if (r.ok) return r.json();
        // 422: something the person can fix, in words (e.g. an unreadable file).
        return r.json().catch(function () { return {}; }).then(function (d) { var e = new Error(r.status); if (r.status === 422) e.say = d.error; throw e; });
      });
  }

  // ---- attached files (the server keeps them) ----
  // No limit on how many or how big (2026-12-10, at the owner's request). Files go up and
  // come back in PART_SIZE pieces, because a request or reply can't be over 32 MB; keep it
  // in step with functions/tangee.js.
  var PART_SIZE = 8 * 1024 * 1024, PHOTO_EDGE = 2000;
  function uploadFile(blob, name, type) {
    var parts = Math.max(1, Math.ceil(blob.size / PART_SIZE));
    function send(n, id) {
      return base64(blob.slice(n * PART_SIZE, (n + 1) * PART_SIZE)).then(function (data) {
        return api(parts === 1 ? { action: "upload", name: name, type: type, data: data }
          : { action: "upload", name: name, type: type, data: data, part: n, parts: parts, id: id });
      }).then(function (r) { return r.file ? r : send(n + 1, r.id); });
    }
    return send(0);
  }
  var fileUrls = {};   // file id -> promise of a local URL, so each is fetched once
  function fileUrl(f) {
    if (!fileUrls[f.id]) {
      var pieces = [];
      var get = function (n) {
        return api({ action: "file", fileId: f.id, part: n }).then(function (d) {
          var bin = atob(d.data), bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          pieces.push(bytes);
          return n + 1 < (d.parts || 1) ? get(n + 1) : null;
        });
      };
      fileUrls[f.id] = get(0).then(function () {
        return URL.createObjectURL(new Blob(pieces, { type: f.type }));
      });
      fileUrls[f.id].catch(function () { delete fileUrls[f.id]; });
    }
    return fileUrls[f.id];
  }
  function isImage(f) { return f.type.indexOf("image/") === 0; }
  // The type to send, or "" for files Tandem can't read.
  function fileType(file) {
    var ext = (file.name.match(/\.([^.]+)$/) || [])[1]; ext = (ext || "").toLowerCase();
    if (file.type.indexOf("image/") === 0 || /^(heic|heif)$/.test(ext)) return "image";
    if (file.type === "application/pdf" || ext === "pdf") return "application/pdf";
    if (/^(txt|csv|tsv|md|json)$/.test(ext) || file.type === "text/plain") return "text/plain";
    return "";
  }
  // Photos become a JPEG of at most PHOTO_EDGE, unless they're already small.
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("image")); };
      img.onload = function () {
        URL.revokeObjectURL(url);
        var k = Math.min(1, PHOTO_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
        if (k === 1 && file.size < 1.5 * 1024 * 1024 && /^image\/(jpeg|png|webp|gif)$/.test(file.type)) return resolve(file);
        var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
        var g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(function (b) { b ? resolve(b) : reject(new Error("image")); }, "image/jpeg", 0.88);
      };
      img.src = url;
    });
  }
  function base64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result.slice(r.result.indexOf(",") + 1)); };
      r.onerror = reject; r.readAsDataURL(blob);
    });
  }
  // A file as a thumbnail (images) or a named card.
  function fileCard(f, url) {
    var image = isImage(f);
    var b = el("button", "tg-file" + (image ? " image" : ""), image ? "" : ICON.file + "<span>" + esc(f.name) + "</span>");
    b.type = "button"; b.title = f.name; b.setAttribute("aria-label", "Open " + f.name);
    if (image && (url || f.id)) (url ? Promise.resolve(url) : fileUrl(f)).then(function (u) { var i = el("img"); i.alt = ""; i.src = u; b.appendChild(i); }).catch(function () { b.classList.remove("image"); b.innerHTML = ICON.file + "<span>" + esc(f.name) + "</span>"; });
    b.onclick = function () {
      if (!f.id) return;
      var w = window.open("", "_blank");   // opened now, or the browser blocks it
      fileUrl(f).then(function (u) { if (w) w.location = u; }).catch(function () { if (w) w.close(); });
    };
    return b;
  }

  // ---- Tandem's voice (ElevenLabs, the "speak" action in functions/tangee.js) ----
  // A reply to a message spoken with the mic is read aloud (if Voice replies is on in
  // Settings), and every reply has Listen. One shared <audio> is unlocked during a tap
  // (unlockVoice), because Safari and iPhones only play sound started by one.
  var VOICE_KEY = "tangee-voice-replies";
  function voiceReplies() { try { return localStorage.getItem(VOICE_KEY) !== "off"; } catch (e) { return true; } }
  var player = new Audio(), unlocked = false, speaking = null;   // speaking: { content, playing, out }
  // ElevenLabs' free voice samples (Settings) come from their site, and a cross-site sound sent
  // through the loudness meter below plays silent, so they get a player of their own.
  var samplePlayer = new Audio();
  var spokenUrls = {};   // reply text -> promise of an audio URL, so a replay isn't paid for twice
  var SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
  function unlockVoice() {
    if (talkCtx && talkCtx.state !== "running") talkCtx.resume().catch(function () {});
    if (unlocked) return; unlocked = true;
    meterVoice();
    [player, samplePlayer].forEach(function (a) { a.src = SILENCE; var p = a.play(); if (p) p.catch(function () {}); });
  }

  // ---- Tandem bounces with his voice ----
  // The reply's audio goes through a loudness meter (Web Audio), and each frame while he talks
  // his picture at the top of the chat rises and squashes a little with how loud he is
  // (--tg-talk, 0 to 1, on the panel; the movement itself is in tangee.css). Loud syllables
  // lift him, pauses let him settle. Made during a tap (unlockVoice), which iPhones need.
  var talkCtx = null, talkMeter = null, talkData = null, talkFrame = 0, talkLevel = 0, talkPeak = 0.08;
  function meterVoice() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (talkCtx || !AC) return;
    try {
      talkCtx = new AC();
      var src = talkCtx.createMediaElementSource(player);
      talkMeter = talkCtx.createAnalyser(); talkMeter.fftSize = 1024; talkMeter.smoothingTimeConstant = 0;
      src.connect(talkMeter); talkMeter.connect(talkCtx.destination);
      talkData = new Float32Array(talkMeter.fftSize);
      talkCtx.resume().catch(function () {});
    } catch (e) { talkCtx = talkMeter = null; }   // no meter: he keeps a gentle steady bob instead
  }
  function talkTick() {
    talkFrame = 0;
    var on = document.querySelector(".tg-panel.tg-speaking");
    if (!on || !talkMeter) { setTalk(0); talkLevel = 0; return; }
    talkMeter.getFloatTimeDomainData(talkData);
    var sum = 0; for (var i = 0; i < talkData.length; i++) sum += talkData[i] * talkData[i];
    var rms = Math.sqrt(sum / talkData.length);
    talkPeak = Math.max(rms, talkPeak * 0.997, 0.03);               // follows how loud this voice is
    var target = Math.max(0, Math.min(1, (rms / talkPeak - 0.25) / 0.75));
    talkLevel += (target - talkLevel) * (target > talkLevel ? 0.55 : 0.18);   // quick to rise, softer to settle
    setTalk(talkLevel);
    talkFrame = requestAnimationFrame(talkTick);
  }
  function setTalk(v) { document.querySelectorAll(".tg-panel").forEach(function (p) { p.style.setProperty("--tg-talk", v.toFixed(3)); }); }
  function startTalk() {
    if (talkFrame || !talkMeter || (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)) return;
    talkFrame = requestAnimationFrame(talkTick);
  }
  // One request to the "speak" action: the whole text (a try-out) or one part of a reply.
  // Resolves to { url, parts } (url null when there's nothing to say).
  function fetchSpeech(content, settings, part) {
    var body = { action: "speak", text: content };
    if (settings) body.settings = settings;
    if (part != null) body.part = part;
    return Promise.resolve(cfg.getToken ? cfg.getToken() : null).then(function (token) {
      var headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = "Bearer " + token;
      return fetch(cfg.endpoint, { method: "POST", headers: headers, body: JSON.stringify(body) });
    }).then(function (r) {
      if (r.status === 204) return { url: null, parts: 0 };
      if (!r.ok) throw new Error(r.status);
      var parts = parseInt(r.headers.get("X-Speech-Parts"), 10) || 1;
      return r.blob().then(function (b) { return { url: URL.createObjectURL(b), parts: parts }; });
    });
  }
  // A reply is spoken in parts (functions/tangee.js splits it): the first is asked for at once
  // and plays as soon as it arrives, while the rest are made meanwhile. Resolves to a list of
  // promises of audio URLs, in order. Kept per reply, so Listen again doesn't pay twice.
  function speechList(content) {
    if (!spokenUrls[content]) {
      spokenUrls[content] = fetchSpeech(content, null, 0).then(function (first) {
        if (!first.url) return [];
        var list = [Promise.resolve(first.url)];
        for (var k = 1; k < first.parts; k++) list.push(fetchSpeech(content, null, k).then(function (x) { return x.url; }));
        list.forEach(function (p) { p.catch(function () {}); });
        return list;
      });
      spokenUrls[content].catch(function () { delete spokenUrls[content]; });
    }
    return spokenUrls[content];
  }
  // A try-out of unsaved settings, kept per combination so going back to one doesn't pay again.
  function trySpeech(text, st) {
    var key = "try|" + text + "|" + [st.voiceId, st.model, st.stability, st.similarity, st.style, st.speed].join("|");
    if (!spokenUrls[key]) {
      spokenUrls[key] = fetchSpeech(text, { voiceId: st.voiceId, voiceName: st.voiceName, model: st.model, stability: st.stability, similarity: st.similarity, style: st.style, speed: st.speed })
        .then(function (x) { return x.url ? [Promise.resolve(x.url)] : []; });
      spokenUrls[key].catch(function () { delete spokenUrls[key]; });
    }
    return spokenUrls[key];
  }
  // The voice changed (Settings): replies are spoken afresh in the new one.
  function forgetSpeech() {
    Object.keys(spokenUrls).forEach(function (k) {
      spokenUrls[k].then(function (list) {
        list.forEach(function (p) { p.then(function (u) { if (u) URL.revokeObjectURL(u); }, function () {}); });
      }, function () {});
    });
    spokenUrls = {};
  }
  function markSpeaking() {
    // While a reply is being spoken, Tandem's picture drops down at the top of the chat and
    // bobs as he talks (.tg-speaking in tangee.css). Not for Settings' samples and try-outs.
    var talking = !!speaking && speaking.playing && !/^voice-/.test(speaking.content);
    // Only in a chat long enough to scroll; in a short one it would cover the first messages.
    document.querySelectorAll(".tg-panel").forEach(function (p) {
      var b = p.querySelector(".tg-body");
      p.classList.toggle("tg-speaking", talking && !!b && b.scrollHeight > b.clientHeight + 24);
      p.classList.toggle("tg-metered", !!talkMeter);
    });
    if (talking) startTalk();
    document.querySelectorAll(".tg-listen").forEach(function (b) {
      var on = !!speaking && speaking.content === b._content;
      b.classList.toggle("on", on);
      b.innerHTML = (on ? ICON.stopSquare : b._icon || ICON.listen) + "<span>" + (on ? (speaking.playing ? "Stop" : "Loading…") : b._label || "Listen") + "</span>";
      b.setAttribute("aria-pressed", String(on));
    });
  }
  function stopSpeaking() {
    if (!speaking) return;
    speaking = null; player.pause(); samplePlayer.pause(); markSpeaking();
  }
  // opts.settings: an owner trying unsaved voice settings (not kept); opts.src: a ready
  // sound to play, such as an ElevenLabs voice's free sample. `content` names what plays.
  function speakReply(content, opts) {
    stopSpeaking(); unlockVoice(); opts = opts || {};
    if (!cfg.endpoint || !content) return;
    var out = opts.src ? samplePlayer : player;
    var mine = speaking = { content: content, playing: false, out: out }; markSpeaking();
    (opts.src ? Promise.resolve([Promise.resolve(opts.src)]) : opts.settings ? trySpeech(opts.text || content, opts.settings) : speechList(content)).then(function (list) {
      if (speaking !== mine) return;
      if (!list.length) return stopSpeaking();
      var k = 0;
      // Plays the parts one after another; each is usually ready before the one before ends.
      mine.next = function () {
        if (speaking !== mine) return;
        if (k >= list.length) return stopSpeaking();
        list[k++].then(function (url) {
          if (speaking !== mine) return;
          if (!url) return mine.next();
          out.src = url;
          if (talkCtx && talkCtx.state !== "running" && out === player) talkCtx.resume().catch(function () {});
          return out.play().then(function () { if (speaking === mine && !mine.playing) { mine.playing = true; markSpeaking(); } });
        }).catch(function () { if (speaking === mine) stopSpeaking(); });
      };
      mine.next();
    }).catch(function () { if (speaking === mine) stopSpeaking(); });
  }
  [player, samplePlayer].forEach(function (a) {
    a.onended = function () { if (speaking && speaking.out === a && speaking.playing && speaking.next) speaking.next(); };
    a.onerror = function () { if (speaking && speaking.out === a && speaking.playing) stopSpeaking(); };
    // He keeps talking when another admin page or browser tab is opened (2026-12-09,
    // at the owner's request); Stop on the reply, a new message or another chat stops him.
  });

  function ask(text, files, spoken) {
    text = (text || "").trim(); files = files || []; if ((!text && !files.length) || busy) return;
    stopSpeaking();
    busy = true; failed = null;
    var from = views.map(function (v) { return v.welcomeRect(); });   // big Tandem, if showing
    history.push(files.length ? { role: "user", content: text, files: files } : { role: "user", content: text }); save(); renderAll();
    views.forEach(function (v, i) { if (from[i]) v.fly(from[i]); });

    function done(reply, isErr, questions, meta) {
      busy = false; step = ""; stopper = null;
      if (isErr) { history.pop(); save(); failed = { text: text, files: files, message: reply }; }
      else {
        var m = questions && questions.length ? { role: "assistant", content: reply, ask: questions } : { role: "assistant", content: reply };
        // Which model answered and how hard it thought (Settings → Thinking), kept with the reply.
        if (meta && meta.model) { m.model = meta.model; m.effort = meta.effort; }
        history.push(m); save();
      }
      renderAll();
    }
    var control = window.AbortController ? new AbortController() : null;
    step = "";
    // Stop: the question is taken back (nothing was saved) and put back in the message box.
    stopper = function () {
      if (control) control.abort();
      busy = false; step = ""; stopper = null;
      history.pop(); save(); renderAll();
      views.forEach(function (v, i) { if (i === 0) v.putBack(text, files); });
    };
    var aloud = !!spoken && voiceReplies();   // he's told the reply will be heard, so he talks rather than lists
    apiStream({ action: "chat", chatId: chatId, folderId: folderId, messages: history, spoken: aloud }, function (s) {
      if (!busy) return;
      step = s;
      document.querySelectorAll(".tg-thinking-text").forEach(function (n) { n.textContent = s; });
    }, control && control.signal)
      .then(function (d) {
        if (!busy) return;   // stopped meanwhile
        if (!d.reply) return done(cfg.fallback, true);
        var isNew = d.chatId && d.chatId !== chatId;
        if (d.chatId) chatId = d.chatId;
        // He changed the to-do list or calendar: the admin page reloads them (planner.js).
        if (d.changed && d.changed.length) document.dispatchEvent(new CustomEvent("tangee:changed", { detail: d.changed }));
        done(d.reply, false, d.ask, d);
        if (aloud) speakReply(d.reply);   // spoken to, so he answers out loud
        if (isNew || d.chatId) historyChanged();
      })
      .catch(function (e) {
        if (!busy || (e && e.name === "AbortError")) return;   // stopped
        done((e && e.say) || cfg.fallback, true);
      });
  }
  function stopAsking() { if (stopper) stopper(); }

  // ---- saved chats ----
  var historyViews = [];
  function historyChanged() { historyViews.forEach(function (h) { h.refresh(); }); }
  function markActive() { historyViews.forEach(function (h) { h.markActive(); }); }
  function openChat(id) {
    if (busy || id === chatId) return Promise.resolve();
    stopSpeaking();
    return api({ action: "get", chatId: id }).then(function (d) {
      history = d.messages || []; chatId = d.id; folderId = d.folderId || null; failed = null; save(); renderAll(); markActive();
      views.forEach(function (v) { v.focus(); });
    });
  }
  function deleteChat(id) {
    return api({ action: "delete", chatId: id }).then(function () {
      if (id === chatId) reset(); else historyChanged();
    });
  }

  function reset() { closeLook(); if (busy) return; stopSpeaking(); history = []; chatId = null; folderId = inFolder; failed = null; save(); renderAll(); historyChanged(); views.forEach(function (v) { v.focus(); }); }

  // Opens a folder in the chat list (null: out of it). A chat not started yet follows along.
  function enterFolder(id) {
    inFolder = id;
    if (!history.length && !chatId) { folderId = id; save(); }
    placeAll();
  }
  function placeAll() { views.forEach(function (v) { v.place(); }); }

  // A folder's name and knowledge (notes and files), in a pop-up. f: null for a new one.
  function editFolder(f, done) {
    var d = el("dialog", "tg-folder"), files = f ? f.files.slice() : [], added = [], loading = 0;
    // Flat: a title row with a close button, fields with only a line under
    // them, files as a plain list, and the buttons in a footer (tangee.css).
    d.setAttribute("aria-label", f ? "Folder knowledge" : "New folder");
    d.innerHTML = "<form method=dialog>" +
      '<div class="tg-folder-head"><h2>' + (f ? "Folder knowledge" : "New folder") + '</h2><button type="button" class="tg-icon-btn tg-folder-x" title="Close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="tg-folder-body">' +
      '<label class="tg-folder-field"><span>Name</span><input type="text" name="name" maxlength="60" placeholder="Client, project or topic" required></label>' +
      '<label class="tg-folder-field"><span>What should ' + esc(cfg.name) + ' know?</span><textarea name="notes" rows="5" maxlength="10000" placeholder="Background, decisions, preferences, how to write…"></textarea></label>' +
      '<div class="tg-folder-field"><span>Files</span><div class="tg-folder-files"></div>' +
      '<button type="button" class="tg-folder-add">' + ICON.plus + "<span>Add files</span></button>" +
      '<input type="file" multiple hidden accept="image/*,application/pdf,.pdf,.txt,.csv,.tsv,.md,.json"><p class="tg-folder-note" role="status"></p></div>' +
      "</div>" +
      '<div class="tg-folder-foot">' + (f ? '<button type="button" class="del">Delete folder</button>' : "") + '<span></span><button type="button" class="no">Cancel</button><button type="submit" class="yes">Save</button></div></form>';
    function q(s) { return d.querySelector(s); }
    var form = q("form"), list = q(".tg-folder-files"), picker = q("[type=file]"), note = q(".tg-folder-note");
    form.name.value = f ? f.name : ""; form.notes.value = f ? f.notes : "";
    function draw() {
      list.innerHTML = "";
      files.forEach(function (x) {
        var r = el("div", null, ICON.file + "<span>" + esc(x.name) + "</span>"), b = el("button", "tg-icon-btn", ICON.close);
        b.type = "button"; b.title = "Remove"; b.setAttribute("aria-label", "Remove " + x.name);
        b.onclick = function () { files.splice(files.indexOf(x), 1); draw(); }; r.appendChild(b); list.appendChild(r);
      });
      q(".yes").disabled = loading > 0;
    }
    q(".tg-folder-add").onclick = function () { picker.click(); };
    picker.onchange = function () {
      note.textContent = "";
      Array.prototype.forEach.call(picker.files, function (file) {
        var type = fileType(file);
        if (!type) { note.textContent = "Photos, PDFs, and text or CSV files only."; return; }
        loading++; note.textContent = "Adding files…";
        (type === "image" ? shrink(file) : Promise.resolve(file)).then(function (blob) {
          return uploadFile(blob, file.name, type === "image" ? blob.type : type);
        }).then(function (r) { files.push(r.file); added.push(r.file); if (loading === 1) note.textContent = ""; }, function () { note.textContent = "Couldn't add " + file.name + "."; })
          .then(function () { loading--; draw(); });
      });
      picker.value = "";
    };
    // Uploads that didn't end up in the folder are removed.
    function tidy(keep) { added.forEach(function (x) { if (keep.indexOf(x) < 0) api({ action: "unfile", fileId: x.id }).catch(function () {}); }); }
    function shut() { d.close(); d.remove(); }
    function cancel() { if (loading) return; tidy([]); shut(); }
    q(".no").onclick = cancel; q(".tg-folder-x").onclick = cancel; d.addEventListener("cancel", function (e) { e.preventDefault(); cancel(); });
    if (f) q(".del").onclick = function () {
      if (!window.confirm('Delete the folder "' + f.name + '" and its notes and files? Its chats are kept.')) return;
      api({ action: "deleteFolder", folderId: f.id }).then(function () {
        tidy([]); shut(); if (folderId === f.id) folderId = null; enterFolder(null); save(); historyChanged();
      }, function () { note.textContent = "Couldn't delete the folder. Please try again."; });
    };
    form.onsubmit = function (e) {
      e.preventDefault(); q(".yes").disabled = true;
      api({ action: "saveFolder", folderId: f && f.id, name: form.name.value, notes: form.notes.value, files: files }).then(function (r) { tidy(files); shut(); done(r.folder); },
        function () { q(".yes").disabled = false; note.textContent = "Couldn't save the folder. Please try again."; });
    };
    draw(); document.body.appendChild(d); d.showModal(); form.name.focus();
  }

  // ---- voice to text ----
  // Records the microphone until stop(). The server turns the sound into words: phrase by
  // phrase while the person speaks (onText), then the whole recording once for accuracy.
  var VOICE_RATE = 16000, VOICE_MAX = 180;   // seconds; MAX_AUDIO in functions/tangee.js fits this
  var canRecord = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioWorkletNode);
  var TAP = "registerProcessor('tg-tap',class extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(2048);this.n=0}" +
    "process(i){const c=i[0][0];if(c)for(let k=0;k<c.length;k++){this.b[this.n++]=c[k];if(this.n===2048){this.port.postMessage(this.b.slice());this.n=0}}return true}})";
  // Sound chunks as a 16 kHz mono WAV.
  function wav(chunks, rate) {
    var len = chunks.length * 2048, step = rate / VOICE_RATE, n = Math.floor(len / step);
    var v = new DataView(new ArrayBuffer(44 + n * 2));
    function str(at, s) { for (var i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); }
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, VOICE_RATE, true); v.setUint32(28, VOICE_RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
    for (var i = 0; i < n; i++) {
      var a = Math.floor(i * step), b = Math.max(a + 1, Math.min(len, Math.floor((i + 1) * step))), sum = 0;
      for (var k = a; k < b; k++) sum += chunks[k >> 11][k & 2047];
      v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sum / (b - a))) * 32767, true);
    }
    return new Blob([v.buffer], { type: "audio/wav" });
  }
  function words(chunks, rate) {
    return base64(wav(chunks, rate)).then(function (data) { return api({ action: "transcribe", data: data }); }).then(function (d) { return d.text || ""; });
  }
  // Resolves to { levels, stop(), cancel() }; onFull is called at VOICE_MAX.
  function record(onText, onFull) {
    var ctx = new (window.AudioContext || window.webkitAudioContext)();   // made during the tap, or iPhones keep it silent
    ctx.resume();
    var stream, node, timer, over = false, inFlight = false, fails = 0;
    var chunks = [], levels = [], peak = 0.02, quiet = 0, any = false;
    var parts = [{ from: 0, to: null, sent: 0, spoke: false, text: "" }];   // phrases, split at pauses
    function secs(n) { return n * 2048 / ctx.sampleRate; }
    function heard() { return parts.map(function (p) { return p.text; }).filter(Boolean).join(" "); }
    function close() {
      over = true; clearInterval(timer);
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      if (node) node.port.onmessage = null;
      if (ctx.state !== "closed") ctx.close();
    }
    function take(e) {
      var c = e.data, sum = 0; for (var i = 0; i < c.length; i++) sum += c[i] * c[i];
      var level = Math.sqrt(sum / c.length), p = parts[parts.length - 1];
      chunks.push(c); levels.push(level);
      peak = Math.max(level, peak * 0.997);
      if (level > Math.max(0.006, peak * 0.2)) { quiet = 0; p.spoke = any = true; } else quiet++;
      var long = secs(chunks.length - p.from);
      if (p.spoke && ((secs(quiet) > 0.7 && long > 2) || long > 15)) {
        p.to = chunks.length; parts.push({ from: p.to, to: null, sent: p.to, spoke: false, text: "" });
      } else if (!p.spoke && long > 1) p.from = p.sent = chunks.length - 5;   // skip silence before a phrase
      if (secs(chunks.length) >= VOICE_MAX) onFull();
    }
    function live() {
      if (inFlight || over || fails > 2) return;
      var p = parts.find(function (q) { return q.spoke && (q.to ? q.sent < q.to : secs(chunks.length - q.sent) > 1.2); });
      if (!p) return;
      var end = p.to || chunks.length; inFlight = true;
      words(chunks.slice(p.from, end), ctx.sampleRate).then(function (t) {
        fails = 0; p.text = t; p.sent = end; if (!over) onText(heard());
      }, function () { fails++; }).then(function () { inFlight = false; });
    }
    var url = URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }));
    return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(function (s) { stream = s; return ctx.audioWorklet.addModule(url); })
      .then(function () {
        node = new AudioWorkletNode(ctx, "tg-tap"); node.port.onmessage = take;
        var mute = ctx.createGain(); mute.gain.value = 0;
        ctx.createMediaStreamSource(stream).connect(node); node.connect(mute); mute.connect(ctx.destination);
        timer = setInterval(live, 300);
        return {
          levels: levels,
          cancel: close,
          stop: function () {
            var rate = ctx.sampleRate; close();
            if (!any) return Promise.resolve("");
            return words(chunks, rate).catch(function (e) { if (heard()) return heard(); throw e; });
          }
        };
      })
      .catch(function (e) { close(); throw e; })
      .finally(function () { URL.revokeObjectURL(url); });
  }

  // ---- one chat panel ----
  function createPanel(host, opts) {
    var panel = el("div", "tg-panel");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Chat with " + cfg.name);
    panel.addEventListener("click", wiggle);

    if (opts.header !== false) {
      var head = el("div", "tg-head");
      head.appendChild(mascot(false));
      head.appendChild(el("div", "tg-head-text", '<div class="tg-name">' + esc(cfg.name) + '</div><div class="tg-status">' + esc(cfg.status) + "</div>"));
      var nb = el("button", "tg-icon-btn", ICON.newchat); nb.type = "button"; nb.title = "New chat"; nb.setAttribute("aria-label", "New chat"); nb.onclick = reset;
      head.appendChild(nb);
      panel.appendChild(head);
    }

    var body = el("div", "tg-body"), thread = el("div", "tg-thread");
    thread.setAttribute("aria-live", "polite");
    // Tandem's picture and name, pinned over the top of the chat once it's scrolled.
    var top = el("div", "tg-top"), topIn = el("div", "tg-top-in"), face = el("span", "tg-top-face");
    top.setAttribute("aria-hidden", "true");
    face.appendChild(mascot(true)); topIn.appendChild(face); topIn.appendChild(el("span", "tg-top-name", esc(cfg.name)));
    top.appendChild(topIn); panel.appendChild(top);
    var clipEl = face.querySelector("video");
    function syncTop() {
      var on = !thread.classList.contains("tg-empty") && body.scrollTop > 24;
      top.classList.toggle("on", on);
      // Only plays while it shows.
      if (clipEl && on && clipEl.paused) { var p = clipEl.play(); if (p) p.catch(function () {}); }
      else if (clipEl && !on) clipEl.pause();
    }
    body.addEventListener("scroll", syncTop, { passive: true });
    body.appendChild(thread); panel.appendChild(body);

    var dock = el("div", "tg-dock");
    var form = el("form", "tg-composer");
    var input = el("textarea", "tg-input"); input.rows = 1; input.placeholder = "Message " + cfg.name + "…"; input.setAttribute("aria-label", "Message");
    var send = el("button", "tg-send", ICON.send); send.type = "submit"; send.setAttribute("aria-label", "Send"); send.disabled = true;
    var plus = el("button", "tg-attach", ICON.plus); plus.type = "button"; plus.title = "Attach photos or files"; plus.setAttribute("aria-label", "Attach photos or files");
    var picker = el("input"); picker.type = "file"; picker.multiple = true; picker.hidden = true;
    picker.accept = "image/*,application/pdf,.pdf,.txt,.csv,.tsv,.md,.json";
    plus.onclick = function () { picker.click(); };
    picker.addEventListener("change", function () { addFiles(picker.files); picker.value = ""; });
    // Voice to text: the mic beside Send. While listening, a waveform takes the message
    // box's place and the words show above it (caption).
    var mic = el("button", "tg-attach tg-mic", ICON.mic); mic.type = "button"; mic.hidden = !canRecord;
    var cancel = el("button", "tg-attach", ICON.close); cancel.type = "button"; cancel.title = "Cancel"; cancel.setAttribute("aria-label", "Cancel recording"); cancel.hidden = true;
    var wave = el("canvas", "tg-wave"); wave.hidden = true; wave.setAttribute("aria-hidden", "true");
    var caption = el("div", "tg-caption"), captionText = el("div", "tg-caption-text"); caption.appendChild(captionText);
    var voice = null;   // { rec, state: "starting" | "on" | "writing" }
    var spokenDraft = false;   // the message box holds words from the mic, so the reply is read aloud
    function say(text, hint) { captionText.textContent = text || hint; captionText.classList.toggle("hint", !text); }
    function showVoice() {
      var on = !!voice, writing = on && voice.state === "writing";
      panel.classList.toggle("tg-listening", on); form.classList.toggle("tg-writing", writing);
      plus.hidden = input.hidden = on; cancel.hidden = wave.hidden = !on;
      mic.innerHTML = on ? ICON.stop : ICON.mic; mic.disabled = on && voice.state !== "on";
      mic.title = on ? "Stop and send" : "Speak your message"; mic.setAttribute("aria-label", mic.title);
      sync();
    }
    function drawWave() {
      if (!voice) return;
      if (voice.state === "on" && !panel.offsetParent) return endVoice(false);   // left the page
      requestAnimationFrame(drawWave);
      var w = wave.clientWidth, h = wave.clientHeight, k = window.devicePixelRatio || 1, g = wave.getContext("2d");
      if (!w || !voice.rec) return;
      if (wave.width !== Math.round(w * k)) { wave.width = Math.round(w * k); wave.height = Math.round(h * k); }
      g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, h);
      g.fillStyle = getComputedStyle(wave).color;
      var l = voice.rec.levels, n = Math.floor(w / 5);
      for (var i = 0; i < n; i++) {
        var v = l[l.length - n + i] || 0, bar = Math.max(3, Math.min(1, Math.sqrt(v) * 1.6) * h);
        g.globalAlpha = v ? 1 : 0.3; g.fillRect(i * 5 + 1, (h - bar) / 2, 3, bar);
      }
    }
    function startVoice() {
      if (voice) return;
      stopSpeaking();
      var mine = voice = { state: "starting" }; trayNote.textContent = "";
      say("", "Listening…"); showVoice(); drawWave();
      record(function (t) { if (voice === mine) say(t, "Listening…"); }, function () { endVoice(false); }).then(function (rec) {
        if (voice !== mine) return rec.cancel();
        mine.rec = rec; mine.state = "on"; showVoice();
        mic.focus();   // so Escape cancels and Enter stops
      }, function (e) {
        if (voice !== mine) return;
        voice = null; showVoice();
        trayNote.textContent = e && e.name === "NotAllowedError" ? "Allow the microphone in your browser to speak to " + cfg.name + "." : "Couldn't use the microphone.";
      });
    }
    function endVoice(thenSend) {
      var mine = voice; if (!mine || mine.state !== "on") return;
      mine.state = "writing"; showVoice();
      mine.rec.stop().then(function (t) {
        if (voice !== mine) return;
        voice = null; showVoice();
        if (!t) { trayNote.textContent = "Didn't catch that. Please try again."; return; }
        input.value = (input.value.trim() ? input.value.replace(/\s+$/, "") + " " : "") + t;
        spokenDraft = true;
        input.dispatchEvent(new Event("input")); input.focus();
        if (thenSend && ready()) form.requestSubmit();
      }, function () {
        if (voice !== mine) return;
        voice = null; showVoice(); trayNote.textContent = "Couldn't turn that into text. Please try again.";
      });
    }
    function cancelVoice() { if (!voice) return; if (voice.rec) voice.rec.cancel(); voice = null; showVoice(); input.focus(); }
    // Stopping (the button, or Enter while it has focus) sends what was said straight away;
    // × cancels. Hitting the 3-minute limit or leaving the page only fills the message box.
    mic.onclick = function () { unlockVoice(); voice ? endVoice(true) : startVoice(); };
    cancel.onclick = cancelVoice;
    panel.addEventListener("keydown", function (e) { if (e.key !== "Escape") return; if (voice) { e.stopPropagation(); cancelVoice(); } else if (!quoting && asking()) { e.stopPropagation(); closeAsk(); } });
    form.appendChild(plus); form.appendChild(cancel); form.appendChild(picker); form.appendChild(input); form.appendChild(wave); form.appendChild(mic); form.appendChild(send);

    // Files waiting to be sent, above the message box. Each uploads as soon as it's added.
    var waiting = [];
    var tray = el("div", "tg-files tg-tray"), trayNote = el("div", "tg-tray-note"); tray.hidden = true;
    trayNote.setAttribute("role", "status");
    function drawTray() {
      tray.innerHTML = ""; tray.hidden = !waiting.length;
      waiting.forEach(function (w) {
        var item = el("div", "tg-tray-item" + (w.file ? "" : " loading"));
        item.appendChild(fileCard(w.file || { name: w.name, type: w.type }, w.url));
        var x = el("button", "tg-tray-x", ICON.close); x.type = "button"; x.title = "Remove"; x.setAttribute("aria-label", "Remove " + w.name);
        x.onclick = function () { drop(w); input.focus(); };
        item.appendChild(x); tray.appendChild(item);
      });
      sync();
    }
    function drop(w) {
      w.gone = true; waiting = waiting.filter(function (o) { return o !== w; }); drawTray();
      if (w.file) api({ action: "unfile", fileId: w.file.id }).catch(function () {});
    }
    function addFiles(list) {
      trayNote.textContent = "";
      Array.prototype.forEach.call(list, function (file) {
        var type = fileType(file);
        if (!type) { trayNote.textContent = "Tandem can read photos, PDFs, text and CSV files. Save Word or Excel files as PDF or CSV first."; return; }
        var w = { name: file.name || "Photo", type: type === "image" ? "image/jpeg" : type };
        waiting.push(w);
        (type === "image" ? shrink(file) : Promise.resolve(file)).then(function (blob) {
          if (type === "image") { w.type = blob.type; w.url = URL.createObjectURL(blob); if (!w.gone) drawTray(); }
          return uploadFile(blob, w.name, w.type);
        }).then(function (d) {
          if (w.gone) { api({ action: "unfile", fileId: d.file.id }).catch(function () {}); return; }
          w.file = d.file; if (w.url) fileUrls[d.file.id] = Promise.resolve(w.url);
          drawTray();
        }).catch(function (e) {
          if (w.gone) return;
          drop(w);
          trayNote.textContent = e && e.message === "image" ? "Couldn't open " + w.name + ". Try a JPEG or PNG." : "Couldn't attach " + w.name + ". Please try again.";
        });
      });
      drawTray(); input.focus();
    }
    // Dragging files anywhere onto the chat, or pasting a screenshot.
    function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0; }
    ["dragenter", "dragover"].forEach(function (t) {
      panel.addEventListener(t, function (e) { if (!hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "copy"; panel.classList.add("tg-dropping"); });
    });
    panel.addEventListener("dragleave", function (e) { if (!panel.contains(e.relatedTarget)) panel.classList.remove("tg-dropping"); });
    panel.addEventListener("drop", function (e) { if (!hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); panel.classList.remove("tg-dropping"); addFiles(e.dataTransfer.files); });
    input.addEventListener("paste", function (e) { var f = e.clipboardData && e.clipboardData.files; if (f && f.length) { e.preventDefault(); addFiles(f); } });
    panel.appendChild(el("div", "tg-drop", "<span>Drop files to attach</span>"));
    // Suggested requests: plain text, one per line, just above the message box
    // while the chat is empty.
    var suggest = el("div", "tg-suggest");
    suggest.setAttribute("aria-label", "Suggestions");
    chips.forEach(function (c) {
      var b = el("button", "tg-suggestion",
        '<span class="tg-suggestion-icon" aria-hidden="true">' + (ICON[c.icon] || ICON.spark) + '</span><span>' + esc(c.label) + "</span>");
      b.type = "button";
      if (c.hint) b.title = c.hint;
      b.onclick = function () { ask(c.prompt); }; suggest.appendChild(b);
    });
    // "Replying to Tandem", above the message box after pressing Reply.
    var quoting = null;
    var quoteBar = el("div", "tg-quoting"); quoteBar.hidden = true;
    var quoteText = el("div", "tg-quoting-text");
    var quoteX = el("button", "tg-icon-btn", ICON.close); quoteX.type = "button"; quoteX.title = "Cancel reply"; quoteX.setAttribute("aria-label", "Cancel reply");
    quoteX.onclick = function () { setQuote(null); input.focus(); };
    quoteBar.appendChild(quoteText); quoteBar.appendChild(quoteX);
    function setQuote(content) {
      quoting = content; quoteBar.hidden = !content;
      quoteText.innerHTML = content ? "<strong>Replying to " + esc(cfg.name) + "</strong><span>" + esc(excerpt(content)) + "</span>" : "";
    }
    // Tandem's questions (the latest message's ask), one at a time in a pop-up above the
    // message box. Tapping a choice answers; so does typing in "Other" or the message box.
    var askBox = el("div", "tg-ask"), quiz = null; askBox.hidden = true;
    askBox.setAttribute("role", "group"); askBox.setAttribute("aria-label", cfg.name + " has a question");
    function asking() {
      var h = history[history.length - 1];
      if (busy || failed || !h || !h.ask || !h.ask.length) return null;
      if (!quiz || quiz.msg !== h) quiz = { msg: h, answers: [], picked: [], other: "", files: [], off: false };
      return quiz.off ? null : quiz;
    }
    function closeAsk() { quiz.off = true; render(); input.focus(); }
    function answer(text, files) {
      var all = quiz.msg.ask, q = quiz;
      q.files = q.files.concat(files || []);
      q.answers.push(q.picked.concat(text || []).join(", ") || "See attached"); q.picked = []; q.other = "";
      if (q.answers.length < all.length) { drawAsk(); if (!all[q.answers.length].options.length) askBox.querySelector(".tg-ask-other").focus(); return; }
      ask(all.map(function (a, i) { return a.question + "\n" + q.answers[i]; }).join("\n\n"), q.files);
    }
    function drawAsk() {
      var s = asking(); askBox.hidden = !s; askBox.innerHTML = "";
      if (!s) return;
      var n = s.answers.length, all = s.msg.ask, q = all[n];
      function small(icon, label, fn) { var b = el("button", "tg-icon-btn", icon); b.type = "button"; b.title = label; b.setAttribute("aria-label", label); b.onclick = fn; return b; }
      var head = el("div", "tg-ask-head");
      if (n) head.appendChild(small(ICON.back, "Previous question", function () { s.answers.pop(); s.picked = []; s.other = ""; drawAsk(); }));
      head.appendChild(el("div", "tg-ask-q", esc(q.question)));
      if (all.length > 1) head.appendChild(el("span", "tg-ask-n", (n + 1) + " of " + all.length));
      head.appendChild(small(ICON.close, "Close", closeAsk));
      askBox.appendChild(head);
      q.options.forEach(function (o, i) {
        var on = s.picked.indexOf(o.label) >= 0;
        var b = el("button", "tg-ask-opt" + (on ? " on" : ""), '<span class="tg-ask-key">' + (q.multi ? (on ? ICON.boxOn : ICON.box) : i + 1) + "</span><span><span>" + esc(o.label) + "</span>" + (o.detail ? "<small>" + esc(o.detail) + "</small>" : "") + "</span>");
        b.type = "button"; if (q.multi) b.setAttribute("aria-pressed", String(on));
        b.onclick = function () {
          if (!q.multi) return answer(o.label);
          s.picked = on ? s.picked.filter(function (l) { return l !== o.label; }) : s.picked.concat(o.label);
          drawAsk(); askBox.querySelectorAll("button.tg-ask-opt")[i].focus();
        };
        askBox.appendChild(b);
      });
      // Always there: their own answer.
      var own = el("label", "tg-ask-opt", '<span class="tg-ask-key">' + ICON.edit + "</span>"), other = el("input", "tg-ask-other");
      other.type = "text"; other.value = s.other; other.placeholder = q.options.length ? "Other (type your answer)" : "Type your answer"; other.setAttribute("enterkeyhint", "send");
      own.appendChild(other); askBox.appendChild(own);
      var foot = el("div", "tg-ask-foot");
      var skip = el("button", "tg-act", "Skip"); skip.type = "button"; skip.onclick = function () { s.picked = []; answer("Skipped"); }; foot.appendChild(skip);
      var go = el("button", "tg-ask-go", n + 1 < all.length ? "Next" : "Send"); go.type = "button"; foot.appendChild(go);
      function canGo() { go.disabled = !(s.picked.length || s.other.trim()); go.hidden = go.disabled && !q.multi; }
      go.onclick = function () { answer(s.other.trim()); };
      other.oninput = function () { s.other = other.value; canGo(); };
      other.onkeydown = function (e) { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); if (!go.disabled) go.onclick(); } };
      canGo(); askBox.appendChild(foot);
    }
    // Scrolls back to a message and tints it for a moment.
    function jumpTo(i) {
      var row = thread.querySelector('[data-i="' + i + '"]'); if (!row) return;
      var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      body.scrollTo({ top: body.scrollTop + row.getBoundingClientRect().top - body.getBoundingClientRect().top - 150, behavior: still ? "auto" : "smooth" });
      var md = row.querySelector(".tg-md"); md.classList.remove("tg-flash"); void md.offsetWidth; md.classList.add("tg-flash");
    }

    dock.appendChild(suggest);
    dock.appendChild(caption);
    dock.appendChild(askBox);
    dock.appendChild(quoteBar);
    dock.appendChild(tray); dock.appendChild(trayNote);
    dock.appendChild(form);
    if (cfg.endpoint) { dock.appendChild(brainBar()); input.addEventListener("focus", loadBrain); }   // retried if it loaded before sign-in
    dock.appendChild(el("div", "tg-foot", esc(cfg.footer)));
    panel.appendChild(dock);
    host.appendChild(panel);
    showVoice();

    function ready() { return !busy && waiting.every(function (w) { return w.file; }) && !!(input.value.trim() || waiting.length); }
    function sync() {
      // While he works, Send is Stop.
      var stopping = busy && !voice;
      send.classList.toggle("tg-stop", stopping);
      send.innerHTML = stopping ? ICON.stopSquare : ICON.send;
      send.setAttribute("aria-label", stopping ? "Stop" : "Send"); send.title = stopping ? "Stop" : "";
      send.disabled = stopping ? false : voice ? voice.state !== "on" : !ready();
    }
    input.addEventListener("input", function () { if (!input.value.trim()) spokenDraft = false; input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 160) + "px"; sync(); });
    input.addEventListener("keydown", function (e) { if (e.key === "Escape" && quoting) { e.stopPropagation(); setQuote(null); return; } if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!busy) form.requestSubmit(); } });
    form.addEventListener("submit", function (e) { e.preventDefault(); unlockVoice(); if (voice) return endVoice(true); if (busy) return stopAsking(); var t = input.value; if (!ready()) return;
      var files = waiting.map(function (w) { return w.file; }); waiting = []; trayNote.textContent = ""; drawTray();
      var toAsk = !quoting && asking();
      if (quoting) t = withQuote(quoting, t.trim()); setQuote(null); input.value = ""; input.style.height = "";
      var spoken = spokenDraft; spokenDraft = false;
      if (toAsk) { answer(t.trim(), files); sync(); } else ask(t, files, spoken); });

    function botRow(inner) { var r = el("div", "tg-row bot"); r.appendChild(mascot(false)); var c = el("div", "tg-content"); c.appendChild(inner); r.appendChild(c); return r; }
    function actButton(icon, label, fn) { var b = el("button", "tg-act", icon + "<span>" + label + "</span>"); b.type = "button"; b.onclick = function () { fn(b); }; return b; }

    function place() { var f = folderOf(folderId); input.placeholder = "Message " + cfg.name + (f ? " in " + f.name : "") + "…"; }
    function render() {
      place(); thread.innerHTML = "";
      // Another chat was opened: drop a reply to a message that isn't in it.
      if (quoting && !history.some(function (h) { return h.content === quoting; })) setQuote(null);
      var empty = !history.length && !busy && !failed;
      thread.classList.toggle("tg-empty", empty);
      if (empty) {
        var w = el("div", "tg-welcome");
        w.appendChild(mascot(true));
        w.appendChild(el("h2", null, esc(cfg.title)));
        w.appendChild(el("p", null, esc(cfg.greeting)));
        thread.appendChild(w);
      }
      history.forEach(function (h, i) {
        if (h.role === "user") {
          var r = el("div", "tg-row user"), q = splitQuote(h.content);
          var bubble = el("div", "tg-bubble", esc(q ? q.text : h.content));
          var asked = i && history[i - 1].ask, replies = asked && splitAnswers(h.content, asked);
          if (replies) {
            bubble.classList.add("tg-qa");
            bubble.innerHTML = replies.map(function (a, k) { return "<div><small>" + esc(asked[k].question) + "</small>" + (a === "Skipped" ? '<span class="skipped">Skipped</span>' : esc(a)) + "</div>"; }).join("");
          }
          if (q) {
            // The quoted message, above the text; clicking it goes back to the original.
            var from = i - 1;
            while (from >= 0 && !(history[from].role === "assistant" && quoteLines(history[from].content) === q.lines)) from--;
            var qb = el("button", "tg-quote", esc(excerpt(q.lines))); qb.type = "button"; qb.title = "Go to this message";
            if (from < 0) qb.disabled = true; else qb.onclick = function () { jumpTo(from); };
            bubble.insertBefore(qb, bubble.firstChild);
          }
          var side = el("div", "tg-sent");
          if (h.files && h.files.length) {
            var fs = el("div", "tg-files"); h.files.forEach(function (f) { fs.appendChild(fileCard(f)); }); side.appendChild(fs);
          }
          if (h.content) side.appendChild(bubble);
          r.appendChild(side); thread.appendChild(r); return;
        }
        var said = h.content;
        var after = history[i + 1];
        if (h.ask && (after ? splitAnswers(after.content, h.ask) : asking())) {   // the pop-up, or the answer below, has the questions
          var qs = h.ask.map(function (a) { return a.question; }).join("\n\n");
          if (said.slice(-qs.length) === qs) said = said.slice(0, -qs.length).trim();
          if (!said) return;
        }
        var wrap = el("div"), md = el("div", "tg-md"); wrap.appendChild(md);
        // Text and drafts in turn: even parts are text, odd ones drafts.
        // Text, drafts and record cards in turn (BLOCK: text, kind, body, text…).
        var parts = said.split(new RegExp(BLOCK.source, "g")), rest = h.content.slice(said.length);
        var hasDraft = parts.some(function (p, k) { return k % 3 === 1 && p !== "record" && p !== "quotation"; });
        function rebuild() {
          return parts.map(function (p, n) {
            if (n % 3 === 0) return p;
            if (n % 3 === 1) return "";
            return "```" + (parts[n - 1] === "record" || parts[n - 1] === "quotation" ? parts[n - 1] : "draft") + "\n" + p + "\n```";
          }).join("") + rest;
        }
        if (parts.length === 1) md.innerHTML = markdown(said);
        else parts.forEach(function (part, k) {
          if (k % 3 === 0) { if (part.trim()) md.appendChild(el("div", null, markdown(part))); return; }
          if (k % 3 === 1) return;
          if (parts[k - 1] === "record") { md.appendChild(recordCards(part)); return; }
          if (parts[k - 1] === "quotation") { md.appendChild(quotationBox(part)); return; }
          md.appendChild(draftBox(part, function (t) {
            parts[k] = t;
            h.content = rebuild(); save();
          }, function () { if (chatId && !busy) api({ action: "save", chatId: chatId, messages: history }).catch(function () {}); }));
        });
        var acts = el("div", "tg-actions");
        // A reply with a draft is copied from the draft's own box.
        if (!hasDraft) acts.appendChild(actButton(ICON.copy, "Copy", function (b) { copy(b, noRecords(h.content.replace(/\n\n\*\*Sources:\*\*\n[\s\S]*$/, ""))); }));
        acts.appendChild(actButton(ICON.reply, "Reply", function () { setQuote(h.content); input.focus(); }));
        if (cfg.endpoint) {
          var lb = actButton(ICON.listen, "Listen", function () { speaking && speaking.content === h.content ? stopSpeaking() : speakReply(h.content); });
          lb.classList.add("tg-listen"); lb._content = h.content; acts.appendChild(lb);
        }
        // Which model answered (Auto picks Haiku or Sonnet), in small grey type.
        if (MODEL_TAGS[h.model]) {
          var tag = el("span", "tg-model-tag", MODEL_TAGS[h.model]);
          tag.title = "Answered by " + MODEL_TAGS[h.model] + (h.effort ? ", " + h.effort + " effort" : "");
          acts.appendChild(tag);
        }
        wrap.appendChild(acts);
        var row = botRow(wrap); row.dataset.i = i; thread.appendChild(row);
      });
      if (failed && !busy) {
        var f = el("div"); f.appendChild(el("div", "tg-md tg-err", "<p>" + esc(failed.message) + "</p>"));
        var a = el("div", "tg-actions"); var t = failed.text, tf = failed.files;
        a.appendChild(actButton(ICON.retry, "Try again", function () { ask(t, tf); }));
        f.appendChild(a); thread.appendChild(botRow(f));
      }
      if (busy) thread.appendChild(botRow(el("div", "tg-thinking", '<span class="tg-dots"><i></i><i></i><i></i></span><span class="tg-thinking-text" role="status">' + esc(step || cfg.name + " is thinking…") + "</span>")));
      suggest.hidden = !!history.length || busy || !chips.length;
      drawAsk();
      Array.prototype.forEach.call(thread.querySelectorAll("textarea"), grow);
      sync();
      requestAnimationFrame(function () { body.scrollTop = history.length || busy ? body.scrollHeight : 0; syncTop(); });
    }
    // Starting a chat: the big Tandem on the welcome screen glides and shrinks into
    // the small Tandem beside the reply.
    function welcomeRect() {
      var m = thread.querySelector(".tg-welcome .tg-mascot");
      if (!m || !panel.offsetParent) return null;
      var r = m.getBoundingClientRect();
      return r.width ? r : null;
    }
    function fly(from) {
      var drawn = cfg.avatarStyle !== "video";
      if ((!drawn && !cfg.avatar) || !document.body.animate) return;
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        var rows = thread.querySelectorAll(".tg-row.bot .tg-mascot");
        var target = rows[rows.length - 1];
        if (!target) return;
        var to = target.getBoundingClientRect();
        if (!to.width) return;
        var ghost;
        if (drawn) { ghost = target.cloneNode(true); ghost.className = "tg-fly"; ghost.style.visibility = ""; }
        else { ghost = el("img", "tg-fly"); ghost.src = cfg.avatar; ghost.alt = ""; }
        ghost.style.left = to.left + "px"; ghost.style.top = to.top + "px";
        ghost.style.width = to.width + "px"; ghost.style.height = to.height + "px";
        document.body.appendChild(ghost);
        target.style.visibility = "hidden";
        var dx = from.left - to.left, dy = from.top - to.top, k = from.width / to.width;
        var a = ghost.animate([
          { transform: "translate(" + dx + "px," + dy + "px) scale(" + k + ")" },
          { transform: "translate(" + dx * 0.35 + "px," + (dy * 0.35 - 6) + "px) scale(" + (1 + (k - 1) * 0.3) + ")", offset: 0.55 },
          { transform: "translate(0,0) scale(1)" }
        ], { duration: 650, easing: "cubic-bezier(.3,.7,.2,1)" });
        function finish() { target.style.visibility = ""; ghost.remove(); }
        a.onfinish = finish; a.oncancel = finish;
      }); });
    }
    // After Stop: the question goes back in the message box (and its files in the tray), to edit and send again.
    function putBack(text, files) {
      var q = splitQuote(text || "");
      input.value = q ? q.text : text || "";
      if (q) { var from = history.filter(function (h) { return h.role === "assistant" && quoteLines(h.content) === q.lines; }).pop(); if (from) setQuote(from.content); }
      (files || []).forEach(function (f) { waiting.push({ file: f, name: f.name, type: f.type }); });
      drawTray(); input.dispatchEvent(new Event("input"));
      // Grey, not an error (any later note replaces it).
      trayNote.innerHTML = '<span class="tg-tray-quiet">Stopped. Your message is back in the box.</span>';
      if (panel.offsetParent) input.focus();
    }
    return { render: render, place: place, welcomeRect: welcomeRect, fly: fly, putBack: putBack, focus: function () { if (panel.offsetParent) input.focus(); } };
  }

  // ---- list of saved chats ----
  // Which heading a chat goes under, by calendar day.
  function dayGroup(ms) {
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var day = new Date(ms || 0); day.setHours(0, 0, 0, 0);
    var n = Math.round((today - day) / 86400000);
    return n <= 0 ? "Today" : n === 1 ? "Yesterday" : n <= 7 ? "Previous 7 days" : "Older";
  }
  function createHistory(host) {
    var wrap = el("div", "tg-history");
    var head = el("div", "tg-history-head");
    var list = el("div", "tg-history-list");
    var note = el("div", "tg-history-note");
    // Settings: a gear at the bottom right of the list opens Tandem's colour page.
    var gear = el("button", "tg-history-gear", ICON.gear); gear.type = "button"; gear.title = "Settings"; gear.setAttribute("aria-label", "Settings"); gear.onclick = openLook;
    // Search (on the Chats list): titles match at once, then the server looks inside the messages.
    var searchBox = el("div", "tg-history-search"), searchInput = el("input"), searchClear = el("button", "tg-history-search-x", ICON.close);
    searchInput.type = "search"; searchInput.placeholder = "Search chats"; searchInput.setAttribute("aria-label", "Search chats"); searchInput.setAttribute("enterkeyhint", "search");
    searchClear.type = "button"; searchClear.title = "Clear"; searchClear.setAttribute("aria-label", "Clear search"); searchClear.hidden = true;
    searchBox.appendChild(el("span", null, ICON.search)); searchBox.appendChild(searchInput); searchBox.appendChild(searchClear);
    wrap.appendChild(head); wrap.appendChild(searchBox); wrap.appendChild(note); wrap.appendChild(list); wrap.appendChild(gear);
    host.appendChild(wrap);
    var items = [];
    var query = "", found = null, searchTimer = 0, searchSeq = 0;
    function searchWords() { return query.toLowerCase().split(/\s+/).filter(Boolean); }
    function setQuery(q) {
      query = q; found = null; searchClear.hidden = !q; clearTimeout(searchTimer);
      var mine = ++searchSeq;
      if (q.trim().length >= 2) searchTimer = setTimeout(function () {
        api({ action: "search", query: q }).then(function (d) { if (mine === searchSeq) { found = d.chats || []; draw(); } }, function () { if (mine === searchSeq) { found = []; draw(); } });
      }, 300);
      draw();
    }
    searchInput.addEventListener("input", function () { setQuery(searchInput.value); });
    searchInput.addEventListener("keydown", function (e) { if (e.key === "Escape" && searchInput.value) { e.stopPropagation(); searchInput.value = ""; setQuery(""); } });
    searchClear.onclick = function () { searchInput.value = ""; setQuery(""); searchInput.focus(); };

    // Each chat's ⋯ menu: Rename, Pin to top / Unpin, Move to folder, Delete.
    var menu = null;
    function outside(e) { if (menu && !menu.contains(e.target) && !e.target.closest(".tg-history-more")) closeMenu(); }
    function closeMenu() {
      if (!menu) return;
      if (menu._button) menu._button.setAttribute("aria-expanded", "false");
      menu.remove(); menu = null;
      document.removeEventListener("pointerdown", outside, true);
    }
    function menuItem(html, label, fn, cls) {
      var b = el("button", "tg-history-menu-item" + (cls ? " " + cls : ""), html + "<span>" + esc(label) + "</span>");
      b.type = "button"; b.setAttribute("role", "menuitem"); b.onclick = fn; menu.appendChild(b); return b;
    }
    function openMenu(c, button) {
      var again = menu && menu._chat === c.id; closeMenu(); if (again) return;
      menu = el("div", "tg-history-menu"); menu._chat = c.id; menu._button = button; button.setAttribute("aria-expanded", "true"); menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", "Chat: " + c.title);
      menuItem(ICON.rename, "Rename", function () { closeMenu(); rename(c); });
      menuItem(c.pinned ? ICON.unpin : ICON.pin, c.pinned ? "Unpin" : "Pin to top", function () { closeMenu(); setPinned(c, !c.pinned); });
      if (folders.length) menuItem(ICON.move, "Move to folder", function () { moveMenu(c); });
      menuItem(ICON.trash, "Delete", function () {
        closeMenu();
        if (!window.confirm('Delete "' + c.title + '"? This can\'t be undone.')) return;
        deleteChat(c.id).catch(function () { note.textContent = "Couldn't delete that chat."; });
      }, "danger");
      menu.addEventListener("keydown", function (e) {
        var all = Array.prototype.slice.call(menu.querySelectorAll("button")), i = all.indexOf(document.activeElement);
        if (e.key === "Escape") { e.stopPropagation(); closeMenu(); button.focus(); }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length].focus(); }
      });
      wrap.appendChild(menu);
      // Under the ⋯ button, or above it when there's no room below.
      var b = button.getBoundingClientRect(), w = wrap.getBoundingClientRect();
      menu.style.right = Math.max(4, w.right - b.right) + "px";
      var top = b.bottom - w.top + 4;
      menu.style.top = (top + menu.offsetHeight > w.height - 8 ? Math.max(4, b.top - w.top - menu.offsetHeight - 4) : top) + "px";
      document.addEventListener("pointerdown", outside, true);
      menu.querySelector("button").focus();
    }
    function moveMenu(c) {
      menu.innerHTML = "";
      menu.appendChild(el("div", "tg-history-menu-title", "Move to"));
      [{ id: null, name: "No folder" }].concat(folders).forEach(function (x) {
        var here = (c.folderId || null) === x.id;
        menuItem(here ? ICON.check : ICON.folder, x.name, function () {
          closeMenu();
          if (here) return;
          api({ action: "move", chatId: c.id, folderId: x.id }).then(function () {
            c.folderId = x.id; if (c.id === chatId) { folderId = x.id; save(); placeAll(); } draw();
          }, function () { note.textContent = "Couldn't move that chat."; });
        }, here ? "on" : "");
      });
      menu.querySelector("button").focus();
    }
    function setPinned(c, on) {
      c.pinned = on; draw();
      api({ action: "update", chatId: c.id, pinned: on }).catch(function () { c.pinned = !on; draw(); note.textContent = "Couldn't " + (on ? "pin" : "unpin") + " that chat."; });
    }
    // Renaming happens in the row: Enter or leaving the box saves, Escape cancels.
    function rename(c) {
      var row = list.querySelector('.tg-history-item[data-id="' + c.id + '"]');
      if (!row) return;
      var box = el("input", "tg-history-rename"); box.value = c.title; box.maxLength = 80; box.setAttribute("aria-label", "Chat name");
      row.classList.add("renaming"); row.innerHTML = ""; row.appendChild(box); box.focus(); box.select();
      var done = false;
      function finish(keep) {
        if (done) return; done = true;
        var t = box.value.replace(/\s+/g, " ").trim();
        if (!keep || !t || t === c.title) return draw();
        var before = c.title; c.title = t; draw();
        api({ action: "update", chatId: c.id, title: t }).catch(function () { c.title = before; draw(); note.textContent = "Couldn't rename that chat."; });
      }
      box.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        else if (e.key === "Escape") { e.stopPropagation(); finish(false); }
      });
      box.addEventListener("blur", function () { finish(true); });
    }
    // One chat in the list (and in search results, with where it matched).
    function chatRow(c, snippet) {
      var row = el("div", "tg-history-item" + (c.pinned ? " pinned" : "")); row.dataset.id = c.id;
      var open = el("button", "tg-history-open" + (snippet ? " has-snippet" : ""), (c.pinned ? '<span class="tg-history-pin">' + ICON.pin + "</span>" : "") + '<span class="tg-history-title">' + esc(c.title) + "</span>" + (snippet ? '<small class="tg-history-snippet">' + esc(snippet) + "</small>" : ""));
      open.type = "button"; open.title = c.title + (c.updatedAt ? "\n" + new Date(c.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
      open.onclick = function () { closeLook(); row.classList.add("loading"); openChat(c.id).catch(function () { note.textContent = "Couldn't open that chat."; }).then(function () { row.classList.remove("loading"); }); };
      var more = el("button", "tg-history-del tg-history-more", ICON.more); more.type = "button"; more.title = "More";
      more.setAttribute("aria-label", "More for " + c.title); more.setAttribute("aria-haspopup", "menu");
      more.onclick = function (e) { e.stopPropagation(); openMenu(c, more); };
      row.appendChild(open); row.appendChild(more);
      return row;
    }

    function headButton(html, label, fn) { var b = el("button", "tg-history-btn", html); b.type = "button"; b.title = label; b.setAttribute("aria-label", label); b.onclick = fn; return b; }
    // The list shows the chats with a Folders tab on top, all folders (browsing), or one folder.
    var browsing = false;
    function go(id) { enterFolder(id); draw(); }
    function edit(f) { editFolder(f, function (saved) { enterFolder(saved.id); view.refresh(); }); }
    // Moving between Chats (level 0), Folders (1) and a folder (2) slides the
    // list like a phone app: going deeper, the old list slides off to the left
    // as the new one comes in from the right; going back, the other way. The
    // direction comes from the level, so every way of moving slides the same.
    var level = null;
    function slideFrom(dir) {
      if (!dir || !wrap.animate || (stillMotion && stillMotion.matches) || !wrap.offsetWidth) return;
      var ghost = el("div", "tg-history-ghost");
      ghost.setAttribute("aria-hidden", "true"); ghost.inert = true;
      [head, note, list].forEach(function (n) { ghost.appendChild(n.cloneNode(true)); });
      wrap.insertBefore(ghost, gear);
      ghost.lastChild.scrollTop = list.scrollTop;
      return ghost;
    }
    function slideIn(ghost, dir) {
      if (!ghost) return;
      var timing = { duration: 320, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };
      wrap.classList.add("tg-sliding");
      list.scrollTop = 0;
      var out = ghost.animate([{ transform: "translateX(0)", opacity: 1 }, { transform: "translateX(" + (-dir * 100) + "%)", opacity: 0.3 }], timing);
      [head, note, list].forEach(function (n) { n.animate([{ transform: "translateX(" + (dir * 100) + "%)" }, { transform: "translateX(0)" }], timing); });
      out.onfinish = out.oncancel = function () { ghost.remove(); if (!wrap.querySelector(".tg-history-ghost")) wrap.classList.remove("tg-sliding"); };
    }
    function draw() {
      var f = folderOf(inFolder), all = browsing && !f, shown = all ? [] : items.filter(function (c) { return f ? c.folderId === f.id : !folderOf(c.folderId); });
      var now = f ? 2 : all ? 1 : 0, dir = level === null || now === level ? 0 : now > level ? 1 : -1;
      level = now;
      // A slide already under way finishes at once before the next starts.
      Array.prototype.forEach.call(wrap.querySelectorAll(".tg-history-ghost"), function (g) { g.getAnimations().forEach(function (a) { a.finish(); }); });
      var ghost = slideFrom(dir);
      closeMenu();
      head.innerHTML = ""; list.innerHTML = "";
      searchBox.hidden = !!(f || all);
      var searching = !f && !all && query.trim();
      if (f) head.appendChild(headButton(ICON.back, "All folders", function () { browsing = true; go(null); }));
      if (all) head.appendChild(headButton(ICON.back, "All chats", function () { browsing = false; draw(); }));
      head.appendChild(el("h2", null, esc(f ? f.name : all ? "Folders" : "Chats")));
      function line(icon, text, small, fn, cls) {
        var b = el("button", "tg-history-folder" + (cls ? " " + cls : ""), icon + "<span>" + esc(text) + "</span><small>" + esc(small) + "</small>"); b.type = "button"; b.onclick = fn; list.appendChild(b);
      }
      if (searching) {
        // Titles that match show at once; the server's results (inside the messages too) replace them.
        var words = searchWords();
        var hits = found || items.filter(function (c) { var t = c.title.toLowerCase(); return words.every(function (w) { return t.includes(w); }); });
        note.textContent = hits.length ? "" : found ? 'No chats match "' + query.trim() + '".' : "Searching…";
        if (hits.length) list.appendChild(el("h3", "tg-history-label", found ? "Results" : "Titles"));
        hits.forEach(function (c) { var mine = items.filter(function (x) { return x.id === c.id; })[0]; list.appendChild(chatRow(mine || c, c.snippet)); });
        markActive();
        slideIn(ghost, dir);
        return;
      }
      // New Folder: a row on top of the folders, like New Chat on top of the chats.
      if (all) line(ICON.newfolder, "New Folder", "", function () { edit(null); }, "tg-history-newfolder");
      // New Chat: a row like the Folders one, on top (inside a folder, the new chat goes in it).
      if (!all) line(ICON.newchat, "New Chat", "", reset, "tg-history-new");
      if (f) line(ICON.book, "Knowledge", [f.notes && "Notes", f.files.length && f.files.length + (f.files.length > 1 ? " files" : " file")].filter(Boolean).join(", ") || "Add", function () { edit(f); });
      else if (!all) line(ICON.folder, "Folders", String(folders.length || ""), function () { browsing = true; draw(); });
      else folders.forEach(function (x) { line(ICON.folder, x.name, String(items.filter(function (c) { return c.folderId === x.id; }).length || ""), function () { go(x.id); }); });
      note.textContent = shown.length || (all && folders.length) ? "" : all ? "Keep related chats together. " + cfg.name + " uses a folder's notes and files in every chat inside it." : f ? "Chats you start here will use this folder's knowledge." : "Your chats will show up here.";
      var group = "";
      // Pinned chats first, under their own heading; the rest by day.
      shown = shown.filter(function (c) { return c.pinned; }).concat(shown.filter(function (c) { return !c.pinned; }));
      shown.forEach(function (c) {
        var g = c.pinned ? "Pinned" : dayGroup(c.updatedAt);
        if (g !== group) { group = g; list.appendChild(el("h3", "tg-history-label", g)); }
        list.appendChild(chatRow(c));
      });
      markActive();
      slideIn(ghost, dir);
    }
    list.addEventListener("scroll", closeMenu, { passive: true });
    var view = {
      refresh: function () {
        api({ action: "list" }).then(function (d) {
          items = d.chats || []; folders = d.folders || []; if (!folderOf(inFolder)) inFolder = null; draw(); placeAll();
        }).catch(function () { note.textContent = "Chat history isn't available right now."; });
      },
      markActive: function () {
        Array.prototype.forEach.call(list.querySelectorAll(".tg-history-item"), function (r) {
          var on = r.dataset.id === chatId;
          r.classList.toggle("active", on);
          r.querySelector(".tg-history-open").setAttribute("aria-current", String(on));
        });
      }
    };
    draw(); note.textContent = ""; historyViews.push(view); view.refresh();
    return view;
  }

  // ---- settings page: Tandem's colour ----
  // Opens over each embedded chat (the Tandem page's chat column): a big Tandem in the chosen
  // colour and a box per colour to pick from. Back, New Chat or opening a chat closes it.
  var embeds = [];
  function closeLook() {
    embeds.forEach(function (w) { var p = w.querySelector(".tg-page"); if (p) p.remove(); });
    document.querySelectorAll(".tg-history-gear").forEach(function (g) { g.classList.remove("on"); g.setAttribute("aria-pressed", "false"); });
  }
  function openLook() {
    if (!embeds.length) return;
    closeLook();
    document.querySelectorAll(".tg-history-gear").forEach(function (g) { g.classList.add("on"); g.setAttribute("aria-pressed", "true"); });
    embeds.forEach(function (w) {
      var page = el("section", "tg-page"); page.setAttribute("aria-label", cfg.name + " settings");
      var top = el("div", "tg-page-head");
      var back = el("button", "tg-history-btn", ICON.back); back.type = "button"; back.title = "Back to chat"; back.setAttribute("aria-label", "Back to chat"); back.onclick = closeLook;
      top.appendChild(back); top.appendChild(el("h2", null, "Settings")); page.appendChild(top);
      var inner = el("div", "tg-page-in");
      var hero = mascot(true); hero.classList.add("tg-page-mascot"); hero.addEventListener("click", wiggle); inner.appendChild(hero);
      inner.appendChild(el("h3", null, esc(cfg.name) + "\u2019s color"));
      var name = el("p", "tg-page-sub"); inner.appendChild(name);
      var grid = el("div", "tg-swatches"); grid.setAttribute("role", "radiogroup"); grid.setAttribute("aria-label", cfg.name + "\u2019s color");
      function mark() {
        var c = currentColor(); name.textContent = c.name;
        Array.prototype.forEach.call(grid.children, function (b) { var on = b.dataset.id === c.id; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); });
      }
      COLORS.forEach(function (c) {
        var b = el("button", "tg-swatch", ICON.check); b.type = "button"; b.dataset.id = c.id; b.title = c.name;
        b.setAttribute("role", "radio"); b.setAttribute("aria-label", c.name);
        b.style.setProperty("--sw", c.skin); b.style.setProperty("--sw-ink", c.eye);
        b.onclick = function () {
          try { localStorage.setItem(COLOR_KEY, c.id); } catch (e) {}
          applyColor(c);
          document.querySelectorAll(".tg-page").forEach(function (p) { if (p._mark) p._mark(); });
        };
        grid.appendChild(b);
      });
      inner.appendChild(grid); page.appendChild(inner); page._mark = mark; mark();
      inner.appendChild(voiceBox());
      if (cfg.isOwner && cfg.isOwner()) inner.appendChild(costsBox());
      // Sections the page adds (cfg.settingsSections: [{ title, body, open }]), each
      // folding like Voice; the admin page puts the Tandem connector and the
      // Overview summary switch here (2026-12-21).
      (cfg.settingsSections ? cfg.settingsSections() || [] : []).forEach(function (spec) { inner.appendChild(extraBox(spec)); });
      inner.appendChild(chatsBox());
      w.appendChild(page);
    });
  }

  // Settings → Voice. "Speak replies" is per browser (Listen still works when it's off).
  // The voice itself is one for the whole team, saved on the server (the "voice" and
  // "saveVoice" actions in functions/tangee.js); only owners see the controls to change it.
  var VOICE_SAMPLE = "Hi, I'm Tandem from HPH Renewable. A 2 kilowatt system starts at 130,000 pesos, and I'd be happy to book a site visit for you this week.";
  var VOICE_SLIDERS = [
    { key: "stability", name: "Steadiness", lo: 0, hi: 1, step: 0.05, low: "More expressive", high: "Steadier" },
    { key: "similarity", name: "Clarity", lo: 0, hi: 1, step: 0.05, low: "Looser", high: "Closer to the voice" },
    { key: "style", name: "Style", lo: 0, hi: 1, step: 0.05, low: "Neutral", high: "More character" },
    { key: "speed", name: "Speed", lo: 0.7, hi: 1.2, step: 0.05, low: "Slower", high: "Faster" }
  ];
  var VOICE_SHORT = "Hi, I'm Tandem from HPH Renewable. How can I help you today?";   // the live preview's line
  var LIVE_KEY = "tangee-voice-live", LIVE_MS = 600;
  // Always on while the switch is hidden (a saved "off" would otherwise stick with no way back).
  // With the switch: try { return localStorage.getItem(LIVE_KEY) !== "off"; } catch (e) { return true; }
  function liveOn() { return true; }
  var VOICE_DEFAULTS = { stability: 0.4, similarity: 0.8, style: 0.2, speed: 1, model: "natural" };   // as in functions/tangee.js
  var voiceInfo = null;   // { settings, voices, voicesError }, kept for the visit
  function voiceBox() {
    var box = el("section", "tg-voice-set"); box.setAttribute("aria-label", "Voice");
    var vhead = el("div", "tg-costs-head", "<h3>Voice</h3>"); box.appendChild(vhead);
    foldable(box, vhead, false);   // starts folded
    var row = el("label", "tg-voice-row");
    row.appendChild(el("span", null, "<span class=\"tg-voice-name\">Speak replies</span><small>When you talk to " + esc(cfg.name) + " with the mic, he answers out loud.</small>"));
    var box2 = el("input"); box2.type = "checkbox"; box2.className = "tg-switch"; box2.checked = voiceReplies();
    box2.onchange = function () {
      try { localStorage.setItem(VOICE_KEY, box2.checked ? "on" : "off"); } catch (e) {}
      if (!box2.checked) stopSpeaking();
    };
    row.appendChild(box2); box.appendChild(row);
    var detail = el("div", "tg-voice-detail"); box.appendChild(detail);
    detail.appendChild(el("p", "tg-costs-note", "Loading…"));
    // Each account has its own voice, so it's asked for every time Settings opens.
    api({ action: "voice" }).then(function (d) { voiceInfo = d; return d; })
      .then(function (d) { detail.textContent = ""; voiceEditor(detail, d); },
        function () { detail.textContent = ""; detail.appendChild(el("p", "tg-costs-note", "Couldn\u2019t load the voice settings just now.")); });
    return box;
  }
  function voiceEditor(host, d) {
    var saved = d.settings, draft = Object.assign({}, saved), voices = d.voices || [];
    function changed() { return ["voiceId", "model", "stability", "similarity", "style", "speed"].some(function (k) { return draft[k] !== saved[k]; }); }
    function field(name, hint) {
      var f = el("div", "tg-voice-field");
      f.appendChild(el("div", "tg-voice-field-head", "<span class=\"tg-voice-name\">" + esc(name) + "</span>" + (hint ? "<small>" + esc(hint) + "</small>" : "")));
      host.appendChild(f); return f;
    }

    // Which voice: filter by where it comes from (your ElevenLabs voices or their public
    // library), gender and accent, then pick one. A typed voice ID when they can't be listed.
    var vf = field(cfg.name + "\u2019s voice", "Your own " + cfg.name + ": only you hear this voice.");
    var filters = el("div", "tg-voice-filters"), pick = el("div", "tg-voice-pick"), listNote = el("p", "tg-costs-note tg-voice-list-note");
    vf.appendChild(filters); vf.appendChild(pick); vf.appendChild(listNote);
    var current = { id: saved.voiceId, name: saved.voiceName || saved.voiceId, about: "", preview: "", gender: "", accent: "" };
    var mine = voices.slice(), shown = [], from = "mine", gender = "", accent = "", lib = { voices: [], hasMore: false, page: 0, busy: false, key: "" };
    function fsel(label, opts) {
      var x = el("select", "tg-voice-select tg-voice-filter"); x.setAttribute("aria-label", label);
      opts.forEach(function (o) { var op = el("option"); op.value = o[0]; op.textContent = o[1]; x.appendChild(op); });
      filters.appendChild(x); return x;
    }
    var srcSel = fsel("Voices from", [["mine", "Your voices"], ["library", "Voice Library"]]);
    var genderSel = fsel("Gender", [["", "Male & female"], ["male", "Male"], ["female", "Female"]]);
    var accentSel = fsel("Accent", [["", "Any accent"]]);
    function title(w) { return w.replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }
    function accentsFor() {
      if (from === "library") return LIBRARY_ACCENTS;
      var seen = {}; mine.forEach(function (v) { if (v.accent) seen[v.accent] = 1; }); return Object.keys(seen).sort();
    }
    function fillAccents() {
      var keep = accent; accentSel.length = 1;
      accentsFor().forEach(function (a) { var op = el("option"); op.value = a; op.textContent = title(a); accentSel.appendChild(op); });
      accent = accentsFor().indexOf(keep) >= 0 ? keep : ""; accentSel.value = accent;
    }
    var sel = el("select", "tg-voice-select"); sel.setAttribute("aria-label", cfg.name + "\u2019s voice");
    var sample = settingsButton(icon("play_arrow"), "Sample", function () {
      var v = picked();
      if (speaking && speaking.content === "voice-sample") return stopSpeaking();
      if (v && v.preview) speakReply("voice-sample", { src: v.preview });
    });
    sample.classList.add("tg-listen"); sample._content = "voice-sample"; sample._label = "Sample"; sample._icon = icon("play_arrow"); sample.title = "ElevenLabs\u2019 own sample (free)";
    var more = el("button", "tg-voice-btn quiet tg-voice-more", "More voices"); more.type = "button"; more.hidden = true;
    pick.appendChild(sel); pick.appendChild(sample);
    function picked() { return shown.concat([current]).filter(function (x) { return x.id === draft.voiceId; })[0]; }
    function drawList() {
      shown = from === "library" ? lib.voices : mine.filter(function (v) { return (!gender || v.gender === gender) && (!accent || v.accent === accent); });
      sel.textContent = "";
      // The chosen voice stays in the list (marked) even when the filters leave it out.
      var outside = !shown.some(function (v) { return v.id === draft.voiceId; });
      var list = outside ? [picked() || current].concat(shown) : shown;
      list.forEach(function (v, k) {
        var o = el("option"); o.value = v.id; o.textContent = v.name + (outside && !k ? " (current)" : "") + (v.about ? " \u2014 " + v.about : ""); sel.appendChild(o);
      });
      sel.value = draft.voiceId;
      sample.hidden = !(picked() && picked().preview);
      more.hidden = !(from === "library" && lib.hasMore);
      listNote.textContent = from === "library" && lib.busy ? "Searching the Voice Library\u2026"
        : from === "library" && lib.error ? (lib.error === "permission" ? "The ElevenLabs key can\u2019t search the Voice Library. Give it Voices \u2192 Read access." : "Couldn\u2019t reach the Voice Library just now.")
        : !shown.length ? "No voices match. Try another accent or gender."
        : from === "library" ? "Library voices are added to your ElevenLabs account when you save. Play the sample to hear one."
        : "";
      if (saveB) sync();   // not yet built on the first draw
    }
    function search(page) {
      var key = gender + "|" + accent;
      if (!page) { lib = { voices: [], hasMore: false, page: 0, busy: true, key: key }; }
      lib.busy = true; drawList();
      api({ action: "libraryVoices", gender: gender, accent: accent, page: page || 0 }).then(function (r) {
        if (lib.key !== key) return;
        lib.busy = false; lib.error = r.voicesError || ""; lib.page = page || 0; lib.hasMore = !!r.hasMore;
        var have = {}; lib.voices.forEach(function (v) { have[v.id] = 1; });
        lib.voices = lib.voices.concat((r.voices || []).filter(function (v) { return !have[v.id]; }));
        drawList();
      }, function () { if (lib.key !== key) return; lib.busy = false; lib.error = "unavailable"; drawList(); });
    }
    function refilter() { if (from === "library") search(0); else drawList(); }
    srcSel.onchange = function () { from = srcSel.value; fillAccents(); refilter(); };
    genderSel.onchange = function () { gender = genderSel.value; refilter(); };
    accentSel.onchange = function () { accent = accentSel.value; refilter(); };
    more.onclick = function () { search(lib.page + 1); };
    sel.onchange = function () {
      var v = shown.concat([current]).filter(function (x) { return x.id === sel.value; })[0];
      draft.voiceId = sel.value; draft.voiceName = v ? v.name : "";
      draft.libraryOwner = v && v.owner && !mine.some(function (m) { return m.id === v.id; }) ? v.owner : "";
      if (v) current = v;
      drawList(); livePreview();
    };
    vf.appendChild(more);
    if (!mine.length) {
      // The account's voices couldn't be listed: start on the library, or type an ID.
      var idIn = el("input", "tg-voice-id"); idIn.type = "text"; idIn.placeholder = "Or paste a voice ID"; idIn.spellcheck = false; idIn.setAttribute("aria-label", "Voice ID");
      idIn.oninput = function () { var id = idIn.value.trim(); if (!id) return; draft.voiceId = id; draft.voiceName = ""; draft.libraryOwner = ""; current = { id: id, name: id, about: "", preview: "" }; drawList(); };
      vf.appendChild(idIn);
      if (d.voicesError === "permission") vf.appendChild(el("p", "tg-costs-note", "To list your voices and search the library here, give the ElevenLabs key Voices \u2192 Read access."));
    }
    if (d.stock) vf.appendChild(el("p", "tg-costs-note", d.voicesError === "permission"
      ? "Showing ElevenLabs\u2019 standard voices. To see your own voices and search the Voice Library, give the ElevenLabs key Voices \u2192 Read access."
      : "Showing ElevenLabs\u2019 standard voices, because your own couldn\u2019t be loaded just now."));
    fillAccents(); drawList();

    // Natural or Fast model.
    var mf = field("Quality", null), seg = el("div", "tg-voice-seg"); seg.setAttribute("role", "radiogroup"); seg.setAttribute("aria-label", "Quality");
    [["natural", "Natural", "Most lifelike"], ["fast", "Fast", "Starts sooner, costs less"]].forEach(function (m) {
      var b = el("button", null, "<span>" + m[1] + "</span><small>" + m[2] + "</small>"); b.type = "button"; b.dataset.model = m[0]; b.setAttribute("role", "radio");
      b.onclick = function () { if (draft.model === m[0]) return; draft.model = m[0]; sync(); livePreview(); };
      seg.appendChild(b);
    });
    mf.appendChild(seg);

    // How he speaks.
    var inputs = {};
    VOICE_SLIDERS.forEach(function (sl) {
      var f = field(sl.name, null), r = el("input", "tg-voice-range");
      r.type = "range"; r.min = sl.lo; r.max = sl.hi; r.step = sl.step; r.value = draft[sl.key]; r.setAttribute("aria-label", sl.name);
      var out = el("span", "tg-voice-out"); f.firstChild.appendChild(out);
      r.oninput = function () { draft[sl.key] = Math.round(parseFloat(r.value) * 100) / 100; sync(); };
      r.onchange = livePreview;   // on letting go (or each arrow-key step)
      f.appendChild(r); f.appendChild(el("div", "tg-voice-ends", "<span>" + esc(sl.low) + "</span><span>" + esc(sl.high) + "</span>"));
      inputs[sl.key] = { r: r, out: out, sl: sl };
    });

    // Play as I adjust: a short line in the new settings, a moment after each change
    // (a slider let go, quality, a voice picked). Each new combination costs a few credits.
    var liveRow = el("label", "tg-voice-row");
    liveRow.appendChild(el("span", null, "<span class=\"tg-voice-name\">Play as I adjust</span><small>Hear a short line after each change. Uses a few ElevenLabs credits each time.</small>"));
    var liveSw = el("input"); liveSw.type = "checkbox"; liveSw.className = "tg-switch"; liveSw.checked = liveOn();
    liveSw.onchange = function () { try { localStorage.setItem(LIVE_KEY, liveSw.checked ? "on" : "off"); } catch (e) {} if (!liveSw.checked) { clearTimeout(liveTimer); stopSpeaking(); } };
    liveRow.appendChild(liveSw);
    // Hidden for now (2026-12-09, at the owner's request): the preview is always on. To bring
    // the switch back, append liveRow to host again and restore liveOn() below.
    // host.appendChild(liveRow);
    var liveTimer = null;
    function livePreview() {
      if (!liveOn()) return;
      clearTimeout(liveTimer);
      liveTimer = setTimeout(function () {
        if (!host.isConnected) return;
        if (draft.libraryOwner) {   // not on the account yet: its free sample instead
          var v = picked(); if (v && v.preview) speakReply("voice-sample", { src: v.preview });
          return;
        }
        if (!VOICE_ID.test(draft.voiceId)) return;
        speakReply("voice-try", { text: VOICE_SHORT, settings: draft });
      }, LIVE_MS);
    }

    // Try (unsaved), Reset, Save.
    var bar = el("div", "tg-voice-bar"), note = el("p", "tg-costs-note tg-voice-status");
    var reset = el("button", "tg-voice-btn quiet", "Reset to defaults"); reset.type = "button";
    var tryIt = settingsButton(ICON.listen, "Try it", function () {
      if (speaking && speaking.content === "voice-try") return stopSpeaking();
      if (!VOICE_ID.test(draft.voiceId)) { note.textContent = "That voice ID doesn\u2019t look right."; return; }
      if (draft.libraryOwner) { note.textContent = "Save to add this library voice, then Try it with your settings. Sample plays it for free now."; return; }
      note.textContent = "";
      speakReply("voice-try", { text: VOICE_SAMPLE, settings: draft });
    });
    tryIt.classList.add("tg-listen", "tg-voice-btn"); tryIt._content = "voice-try"; tryIt._label = "Try it"; tryIt.title = "Hear a sample with these settings (uses a few ElevenLabs credits)";
    var saveB = el("button", "tg-voice-btn primary", "Save"); saveB.type = "button";
    reset.onclick = function () { Object.assign(draft, VOICE_DEFAULTS); sync(); livePreview(); };
    saveB.onclick = function () {
      if (!VOICE_ID.test(draft.voiceId)) { note.textContent = "That voice ID doesn\u2019t look right."; return; }
      saveB.disabled = true; note.textContent = "Saving\u2026";
      api({ action: "saveVoice", settings: draft }).then(function (r) {
        var lv = draft.libraryOwner && shown.filter(function (x) { return x.id === draft.voiceId; })[0];
        if (lv) { lv = Object.assign({}, lv, { id: r.settings.voiceId }); delete lv.owner; mine.push(lv); voiceInfo.voices = mine; }   // now one of yours
        saved = r.settings; draft = Object.assign({}, saved); voiceInfo.settings = saved;
        forgetSpeech(); note.textContent = "Saved. " + cfg.name + " speaks to you in this voice now."; sync();
      }, function (e) { note.textContent = (e && e.say) || "Couldn\u2019t save. Please try again."; sync(); });
    };
    bar.appendChild(reset); bar.appendChild(tryIt); bar.appendChild(saveB);
    host.appendChild(bar); host.appendChild(note);

    function sync() {
      Array.prototype.forEach.call(seg.children, function (b) { var on = b.dataset.model === draft.model; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); });
      Object.keys(inputs).forEach(function (k) { var x = inputs[k]; x.r.value = draft[k]; x.out.textContent = k === "speed" ? draft[k].toFixed(2) + "\u00d7" : Math.round(draft[k] * 100) + "%"; });
      saveB.disabled = !changed();
      if (changed() && /^Saved/.test(note.textContent)) note.textContent = "";
    }
    sync(); markSpeaking();
  }
  var VOICE_ID = /^[A-Za-z0-9]{10,40}$/;   // as in functions/tangee.js
  // A Settings section that folds to its heading (Voice starts folded, API costs open).
  // The heading and an arrow at the far right of the head both fold it (call it after anything
  // else goes in the head, so the arrow is last). Opening and closing slide and fade (FOLD_MS).
  var FOLD_MS = 280;
  function foldable(box, head, open) {
    var h = head.querySelector("h3"), b = el("button", "tg-fold", "<span>" + h.innerHTML + "</span>");
    b.type = "button"; h.textContent = ""; h.appendChild(b);
    var arrow = el("button", "tg-fold-arrow", icon("expand_more")); arrow.type = "button";
    head.appendChild(arrow);
    var anim = null;
    function set(on, animate) {
      if (anim) anim.finish();   // a click mid-slide: finish the last one first
      var label = (on ? "Fold " : "Open ") + h.textContent;
      b.setAttribute("aria-expanded", String(on)); arrow.setAttribute("aria-expanded", String(on));
      arrow.title = label; arrow.setAttribute("aria-label", label);
      var still = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!animate || still || !box.isConnected || !box.animate) { box.classList.toggle("tg-folded", !on); return; }
      // Measure both heights, then slide between them; closing folds once the slide ends.
      var from = box.offsetHeight;
      box.classList.toggle("tg-folded", !on); var to = box.offsetHeight;
      if (!on) box.classList.remove("tg-folded");
      var parts = Array.prototype.filter.call(box.children, function (c) { return c !== head; });
      box.style.overflow = "hidden";
      anim = box.animate([{ height: from + "px" }, { height: to + "px" }], { duration: FOLD_MS, easing: "cubic-bezier(.2,.7,.2,1)" });
      parts.forEach(function (c) { c.animate([{ opacity: on ? 0 : 1 }, { opacity: on ? 1 : 0 }], { duration: on ? FOLD_MS : FOLD_MS * 0.6, easing: "ease", fill: "forwards" }); });
      anim.onfinish = anim.oncancel = function () {
        anim = null; box.style.overflow = "";
        if (!on) box.classList.add("tg-folded");
        parts.forEach(function (c) { c.getAnimations().forEach(function (a) { a.cancel(); }); });
      };
    }
    b.onclick = arrow.onclick = function () { set(box.classList.contains("tg-folded"), true); };
    set(open, false);
  }
  // Model and effort, under the message box (2026-12-10, at the owner's request; first
  // built in Settings): saved per account (the "brain" and "saveBrain" actions in
  // functions/tangee.js), as soon as a choice changes. Auto sends light messages to Haiku
  // and heavier ones to Sonnet. One setting for every Tandem view on the page (brainSels).
  var BRAIN_CHOICES = {
    model: [["auto", "Auto", "Quick questions go to Haiku, drafts and bigger jobs to Sonnet. Cheapest."], ["haiku", "Haiku", "Always the quick, low-cost model."], ["sonnet", "Sonnet", "Always the stronger model. Costs about 20 times more than Haiku."]],
    effort: [["low", "Low effort", "Fastest and cheapest. Fine for most questions and drafts."], ["medium", "Medium effort", "Thinks a bit more before answering."], ["high", "High effort", "For tricky work. Slower, and costs noticeably more."]]
  };
  var brain = null, brainLoading = null, brainSels = [];
  function loadBrain() {
    if (brain || brainLoading || !cfg.endpoint) return;
    brainLoading = api({ action: "brain" }).then(function (d) { brain = d.settings; syncBrain(); }, function () {})
      .then(function () { brainLoading = null; });
  }
  function hintOf(key, value) { var c = BRAIN_CHOICES[key].filter(function (x) { return x[0] === value; })[0]; return c ? c[1] + ": " + c[2] : ""; }
  function syncBrain() {
    brainSels.forEach(function (x) {
      x.sel.disabled = !brain;
      if (brain) { x.sel.value = brain[x.key]; x.sel.title = hintOf(x.key, brain[x.key]); }
    });
  }
  function brainBar() {
    var bar = el("div", "tg-brain");
    ["model", "effort"].forEach(function (key) {
      var sel = el("select", "tg-brain-select"); sel.disabled = true;
      sel.setAttribute("aria-label", key === "model" ? "Model" : "Effort");
      BRAIN_CHOICES[key].forEach(function (c) { var o = el("option"); o.value = c[0]; o.textContent = c[1]; sel.appendChild(o); });
      sel.onchange = function () {
        if (!brain) return;
        var before = brain, next = Object.assign({}, brain); next[key] = sel.value;
        brain = next; syncBrain();
        var change = {}; change[key] = sel.value;   // only this one (the server merges)
        api({ action: "saveBrain", settings: change }).then(function (d) { brain = d.settings; syncBrain(); },
          function () { brain = before; syncBrain(); });
      };
      brainSels.push({ key: key, sel: sel }); bar.appendChild(sel);
    });
    syncBrain(); loadBrain();
    return bar;
  }

  function extraBox(spec) {
    var box = el("section", "tg-voice-set tg-extra-set"); box.setAttribute("aria-label", spec.title);
    var head = el("div", "tg-costs-head", "<h3>" + esc(spec.title) + "</h3>"); box.appendChild(head);
    box.appendChild(spec.body);
    foldable(box, head, Boolean(spec.open));
    return box;
  }

  // Settings → Chats: delete all of this person's chats, after "Are you sure?" (the
  // "deleteAllChats" action; folders and their files stay).
  function chatsBox() {
    var box = el("section", "tg-voice-set tg-chats-set"); box.setAttribute("aria-label", "Chats");
    box.appendChild(el("div", "tg-costs-head", "<h3>Chats</h3>"));
    var row = el("div", "tg-voice-row static");
    row.appendChild(el("span", null, "<span class=\"tg-voice-name\">Delete chats</span><small>Removes all your chats with " + esc(cfg.name) + " and the files you sent in them. Your folders stay.</small>"));
    var b = el("button", "tg-voice-btn tg-danger-btn", "Delete chats"); b.type = "button";
    b.onclick = function () { confirmDeleteChats(); };
    row.appendChild(b); box.appendChild(row);
    return box;
  }
  function confirmDeleteChats() {
    var d = el("dialog", "tg-folder tg-confirm");
    d.setAttribute("aria-label", "Delete all chats");
    d.innerHTML = "<form method=dialog>" +
      '<div class="tg-folder-head"><h2>Delete all chats?</h2><button type="button" class="tg-icon-btn tg-folder-x" title="Close" aria-label="Close">' + ICON.close + "</button></div>" +
      '<div class="tg-folder-body"><p class="tg-confirm-text">Are you sure you want to delete all your chats with ' + esc(cfg.name) + "? The files you sent in them are deleted too. Your folders and their knowledge stay. This can\u2019t be undone.</p>" +
      '<p class="tg-folder-note" role="status"></p></div>' +
      '<div class="tg-folder-foot"><span></span><button type="button" class="no">Cancel</button><button type="submit" class="yes tg-danger">Delete chats</button></div></form>';
    function q(x) { return d.querySelector(x); }
    var busyNow = false;
    function shut() { if (busyNow) return; d.close(); d.remove(); }
    q(".no").onclick = shut; q(".tg-folder-x").onclick = shut;
    d.addEventListener("cancel", function (e) { e.preventDefault(); shut(); });
    q("form").onsubmit = function (e) {
      e.preventDefault(); if (busyNow) return;
      busyNow = true; q(".yes").disabled = q(".no").disabled = true; q(".tg-folder-note").textContent = "Deleting\u2026";
      api({ action: "deleteAllChats" }).then(function () {
        busyNow = false; shut();
        stopSpeaking(); if (busy) stopAsking(); history = []; chatId = null; failed = null; save();
        closeLook(); renderAll(); historyChanged();
      }, function () {
        busyNow = false; q(".yes").disabled = q(".no").disabled = false;
        q(".tg-folder-note").textContent = "Couldn\u2019t delete your chats. Please try again.";
      });
    };
    document.body.appendChild(d); d.showModal(); q(".no").focus();
  }

  // Accents to search the Voice Library by (ElevenLabs' own accent labels).
  var LIBRARY_ACCENTS = ["american", "british", "australian", "filipino", "indian", "irish", "scottish", "canadian", "south african", "new zealand", "singaporean", "malaysian", "standard"];
  function settingsButton(ic, label, fn) { var b = el("button", "tg-act", ic + "<span>" + label + "</span>"); b.type = "button"; b.onclick = function () { fn(b); }; return b; }

  // ---- API costs (owners only): what Anthropic and OpenAI bill, from their own reports
  // (the "usage" action, functions/usage.js). Kept for the visit; Refresh asks again.
  var costs = null, costsLoading = null;
  var COST_PARTS = { tokens: "Chat and summaries", web_search: "Web searches", code_execution: "Code execution", session_usage: "Sessions", other: "Other" };
  function usd(n) { return "$" + (n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function loadCosts(refresh) {
    if (costsLoading) return costsLoading;
    costsLoading = api({ action: "usage", refresh: !!refresh })
      .then(function (d) { costs = d; return d; })
      .finally(function () { costsLoading = null; });
    return costsLoading;
  }
  function costsBox() {
    var box = el("section", "tg-costs"); box.setAttribute("aria-label", "API costs");
    var head = el("div", "tg-costs-head");
    head.appendChild(el("h3", null, "API costs"));
    var again = el("button", "tg-costs-refresh", icon("refresh")); again.type = "button"; again.title = "Refresh"; again.setAttribute("aria-label", "Refresh costs");
    head.appendChild(again); box.appendChild(head);
    foldable(box, head, true);   // starts open; refresh on the left, the arrow on the right
    var body = el("div", "tg-costs-body"); box.appendChild(body);
    function draw() {
      body.textContent = "";
      if (!costs) { body.appendChild(el("p", "tg-costs-note")).textContent = "Loading…"; return; }
      body.appendChild(costRow("Claude", "Anthropic · chat, summaries, web", costs.claude, COST_PARTS));
      body.appendChild(costRow("OpenAI", "Voice to text", costs.openai, null));
      body.appendChild(creditRow("ElevenLabs", "Tandem’s voice replies", costs.elevenlabs));
      var note = el("p", "tg-costs-note");
      var when = new Date(costs.at);
      note.textContent = "From each company’s billing, for their whole account. Claude and OpenAI in USD; ElevenLabs in plan credits. Anthropic’s figures can be up to a day behind. Checked " +
        when.toLocaleString("en-PH", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ".";
      body.appendChild(note);
    }
    function fetchNow(refresh) {
      again.disabled = true; box.classList.add("busy");
      loadCosts(refresh).then(draw, function () {
        body.textContent = "";
        body.appendChild(el("p", "tg-costs-note")).textContent = "Couldn’t load the costs just now. Try Refresh.";
      }).then(function () { again.disabled = false; box.classList.remove("busy"); });
    }
    again.onclick = function () { fetchNow(true); };
    draw();
    if (!costs) fetchNow(false);
    return box;
  }
  // ElevenLabs bills a plan with monthly credits, not per-use dollars: credits
  // used of the plan's limit, a meter, credits per day and per voice quality.
  var VOICE_MODELS = { eleven_multilingual_v2: "Natural voice", eleven_flash_v2_5: "Fast voice", eleven_turbo_v2_5: "Turbo voice", eleven_v3: "Eleven v3" };
  function credits(n) { return Math.round(n || 0).toLocaleString("en-US"); }
  function shortDate(iso) { return new Date(iso).toLocaleDateString("en-PH", { month: "short", day: "numeric" }); }
  function creditRow(name, what, d) {
    var row = el("div", "tg-cost");
    var top = el("div", "tg-cost-top");
    var left = el("div"); left.appendChild(el("p", "tg-cost-name")).textContent = name; left.appendChild(el("p", "tg-cost-what")).textContent = what;
    top.appendChild(left);
    if (!d || d.error) {
      row.appendChild(top);
      row.appendChild(el("p", "tg-cost-error")).textContent = (d && d.error) || "No figures.";
      return row;
    }
    var right = el("div", "tg-cost-sum");
    right.appendChild(el("p", "tg-cost-total")).textContent = credits(d.used);
    var sub = "of " + credits(d.limit) + " credits";
    if (d.tier) sub += " · " + d.tier.charAt(0).toUpperCase() + d.tier.slice(1).replace(/_/g, " ") + " plan";
    right.appendChild(el("p", "tg-cost-what")).textContent = sub;
    top.appendChild(right); row.appendChild(top);

    // How much of the plan's allowance is gone.
    if (d.limit) {
      var share = Math.min(1, d.used / d.limit);
      var meter = el("div", "tg-credit-meter"); meter.setAttribute("role", "img");
      meter.setAttribute("aria-label", Math.round(share * 100) + "% of this period’s credits used");
      var fill = el("span"); fill.style.width = (share * 100).toFixed(1) + "%";
      if (share >= 0.9) meter.classList.add("tg-credit-high");
      meter.appendChild(fill); row.appendChild(meter);
      var line = Math.round(share * 100) + "% used";
      if (d.resetsAt) line += " · resets " + shortDate(d.resetsAt);
      row.appendChild(el("p", "tg-cost-what tg-credit-line")).textContent = line;
    }
    var money = [];
    if (d.overageUsd > 0) money.push("Overage so far " + usd(d.overageUsd));
    if (d.nextInvoiceUsd != null) money.push("Next invoice " + usd(d.nextInvoiceUsd) + (d.nextInvoiceAt ? " on " + shortDate(d.nextInvoiceAt) : ""));
    if (money.length) row.appendChild(el("p", "tg-cost-what tg-credit-line")).textContent = money.join(" · ");

    var days = d.days || [], max = Math.max.apply(null, days.map(function (x) { return x.credits; }).concat([0]));
    if (days.length && max) {
      var bars = el("div", "tg-cost-bars"); bars.setAttribute("role", "img");
      bars.setAttribute("aria-label", name + " credits per day this month");
      days.forEach(function (x) {
        var b = el("span"); b.style.height = Math.max(x.credits ? 4 : 1, Math.round(x.credits / max * 100)) + "%";
        b.title = new Date(x.date + "T00:00:00Z").toLocaleDateString("en-PH", { month: "short", day: "numeric", timeZone: "UTC" }) + ": " + credits(x.credits) + " credits";
        bars.appendChild(b);
      });
      row.appendChild(bars);
    }
    var parts = Object.keys(d.parts || {}).filter(function (k) { return d.parts[k]; }).sort(function (a, b) { return d.parts[b] - d.parts[a]; });
    if (parts.length) {
      var list = el("ul", "tg-cost-parts");
      parts.forEach(function (k) {
        var li = el("li");
        li.appendChild(el("span")).textContent = VOICE_MODELS[k] || k;
        li.appendChild(el("span")).textContent = credits(d.parts[k]) + " credits";
        list.appendChild(li);
      });
      row.appendChild(list);
    }
    if (d.daysError) row.appendChild(el("p", "tg-cost-error")).textContent = d.daysError;
    return row;
  }
  function costRow(name, what, d, labels) {
    var row = el("div", "tg-cost");
    var top = el("div", "tg-cost-top");
    var left = el("div"); left.appendChild(el("p", "tg-cost-name")).textContent = name; left.appendChild(el("p", "tg-cost-what")).textContent = what;
    top.appendChild(left);
    if (!d || d.error) {
      row.appendChild(top);
      row.appendChild(el("p", "tg-cost-error")).textContent = (d && d.error) || "No figures.";
      return row;
    }
    var right = el("div", "tg-cost-sum");
    right.appendChild(el("p", "tg-cost-total")).textContent = usd(d.thisMonth);
    right.appendChild(el("p", "tg-cost-what")).textContent = "This month · last month " + usd(d.lastMonth);
    top.appendChild(right); row.appendChild(top);
    // One bar per day this month (UTC), tallest = the most expensive day.
    var days = d.days || [], max = Math.max.apply(null, days.map(function (x) { return x.usd; }).concat([0]));
    if (days.length) {
      var bars = el("div", "tg-cost-bars"); bars.setAttribute("role", "img");
      bars.setAttribute("aria-label", name + " cost per day this month");
      days.forEach(function (x) {
        var b = el("span"); b.style.height = max ? Math.max(x.usd ? 4 : 1, Math.round(x.usd / max * 100)) + "%" : "1px";
        b.title = new Date(x.date + "T00:00:00Z").toLocaleDateString("en-PH", { month: "short", day: "numeric", timeZone: "UTC" }) + ": " + usd(x.usd);
        bars.appendChild(b);
      });
      row.appendChild(bars);
    }
    var parts = Object.keys(d.parts || {}).sort(function (a, b) { return d.parts[b] - d.parts[a]; });
    if (parts.length) {
      var list = el("ul", "tg-cost-parts");
      parts.forEach(function (k) {
        var li = el("li");
        li.appendChild(el("span")).textContent = (labels && labels[k]) || k;
        li.appendChild(el("span")).textContent = usd(d.parts[k]);
        list.appendChild(li);
      });
      row.appendChild(list);
    }
    return row;
  }

  // ---- embedded chat (e.g. the admin page's Tandem tab) ----
  window.Tandem = {
    mount: function (container, options) {
      if (container.__tangee) { container.__tangee.render(); return container.__tangee; }
      var wrap = el("div", "tg-embedded"); container.appendChild(wrap); embeds.push(wrap);
      var v = createPanel(wrap, Object.assign({ header: false }, options || {}));
      views.push(v); v.render(); container.__tangee = v;
      return v;
    },
    mountHistory: function (container) {
      if (container.__tangeeHistory) { container.__tangeeHistory.refresh(); return container.__tangeeHistory; }
      return (container.__tangeeHistory = createHistory(container));
    },
    openChat: openChat,
    openSettings: openLook,
    // A live Tandem (follows the pointer, blinks, wiggles when tapped) for other parts of
    // the admin page, e.g. the Overview's summary card.
    mascot: function () { return mascot(true); },
    // Call on sign-in (email) and sign-out (null): a different person never sees
    // or continues the previous person's open chat on a shared computer.
    setUser: function (email) {
      email = email ? String(email).toLowerCase() : null;
      if (email === owner) return;
      owner = email; costs = null; history = []; chatId = null; folderId = inFolder = null; folders = []; failed = null; save();
      renderAll(); historyChanged();
      if (!email && window.Tandem.closeBubble) window.Tandem.closeBubble();
    },
    reset: reset
  };
  document.dispatchEvent(new Event("tangee:ready"));
})();
