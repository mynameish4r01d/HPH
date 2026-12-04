/* ===== Tangee chat — HPH Renewable =====
   Set window.TANGEE_CONFIG before loading (all optional):
     endpoint, avatar (png), avatarVideo (webm), avatarVideoSafari (HEVC .mov), name, status, title, greeting, footer, fallback,
     chips: strings or { label, hint, prompt, icon } (icon: mail, clock, chat, bulb or spark),
     getToken: returns a sign-in token (or a promise of one).
   window.Tangee.mount(element) puts the chat inside a page. Tangee.reset() starts a new chat.
   Chats are saved by the server per signed-in user; Tangee.mountHistory(element) shows
   the list of past chats to reopen or delete. */
(function () {
  var cfg = Object.assign({
    endpoint: "", avatar: "", avatarVideo: "", avatarVideoSafari: "", name: "Tangee",
    status: "Online",
    title: "Hi, I'm Tangee",
    greeting: "How can I help today?",
    chips: [],
    footer: "Tangee is an AI and can make mistakes.",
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
  function el(tag, cls, html) { var n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // Google's Material Symbols (the page loads the font).
  function icon(name) { return '<span class="material-symbols-rounded tg-icon" aria-hidden="true">' + name + "</span>"; }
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
    stop: icon("stop"),
    back: icon("arrow_back"),
    edit: icon("edit"),
    box: icon("check_box_outline_blank"),
    boxOn: icon("check_box"),
    folder: icon("folder"),
    newfolder: icon("create_new_folder"),
    move: icon("drive_file_move"),
    book: icon("menu_book")
  };

  // Replying to an earlier message: the quote travels at the start of the message's
  // own text, so it's saved with the chat and Tangee knows which message is meant
  // (the server only sends the latest messages to the AI).
  var QUOTE_HEAD = "[Replying to your earlier message]", QUOTE_MAX = 1500;
  function quoteLines(content) { return content.slice(0, QUOTE_MAX).split("\n").map(function (l) { return "> " + l; }).join("\n"); }
  function withQuote(content, text) { return QUOTE_HEAD + "\n" + quoteLines(content) + "\n\n" + text; }
  function splitQuote(content) {
    if (content.indexOf(QUOTE_HEAD + "\n") !== 0) return null;
    var m = content.slice(QUOTE_HEAD.length + 1).match(/^((?:>[^\n]*\n)+)\n([\s\S]*)$/);
    return m ? { lines: m[1].slice(0, -1), text: m[2] } : null;
  }
  // Answers to Tangee's questions are sent as "question, new line, answer". Given the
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
  var DRAFT = /```\w*\n([\s\S]*?)(?:\n?```|$)/;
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
    if (animated && clip)
      m.innerHTML = '<video src="' + esc(clip) + '" poster="' + esc(cfg.avatar) + '" autoplay muted loop playsinline aria-hidden="true"></video>';
    else if (cfg.avatar) m.innerHTML = '<img src="' + esc(cfg.avatar) + '" alt="">';
    return m;
  }

  // Tapping Tangee makes him wiggle.
  function wiggle(e) {
    var spot = e.target.closest(".tg-top-face, .tg-mascot"); if (!spot) return;
    var m = spot.querySelector(".tg-mascot") || spot;
    if (!m.animate || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;
    m.style.transformOrigin = "50% 85%";
    m.animate([0, -14, 12, -9, 7, -4, 0].map(function (d) { return { transform: "rotate(" + d + "deg)" }; }), { duration: 650, easing: "ease-in-out" });
  }

  // ---- conversation (shared by every panel) ----
  var views = [], busy = false, failed = null;
  function renderAll() { views.forEach(function (v) { v.render(); }); }

  // Calls the Tangee server with the signed-in user's token.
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

  // ---- attached files (the server keeps them; limits match functions/tangee.js) ----
  var MAX_FILES = 5, MAX_FILE = 10 * 1024 * 1024, MAX_TEXT = 300 * 1024, PHOTO_EDGE = 2000;
  var fileUrls = {};   // file id -> promise of a local URL, so each is fetched once
  function fileUrl(f) {
    if (!fileUrls[f.id]) {
      fileUrls[f.id] = api({ action: "file", fileId: f.id }).then(function (d) {
        var bin = atob(d.data), bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return URL.createObjectURL(new Blob([bytes], { type: f.type }));
      });
      fileUrls[f.id].catch(function () { delete fileUrls[f.id]; });
    }
    return fileUrls[f.id];
  }
  function isImage(f) { return f.type.indexOf("image/") === 0; }
  // The type to send, or "" for files Tangee can't read.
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

  function ask(text, files) {
    text = (text || "").trim(); files = files || []; if ((!text && !files.length) || busy) return;
    busy = true; failed = null;
    var from = views.map(function (v) { return v.welcomeRect(); });   // big Tangee, if showing
    history.push(files.length ? { role: "user", content: text, files: files } : { role: "user", content: text }); save(); renderAll();
    views.forEach(function (v, i) { if (from[i]) v.fly(from[i]); });

    function done(reply, isErr, questions) {
      busy = false;
      if (isErr) { history.pop(); save(); failed = { text: text, files: files, message: reply }; }
      else { history.push(questions && questions.length ? { role: "assistant", content: reply, ask: questions } : { role: "assistant", content: reply }); save(); }
      renderAll();
    }
    api({ action: "chat", chatId: chatId, folderId: folderId, messages: history })
      .then(function (d) {
        if (!d.reply) return done(cfg.fallback, true);
        var isNew = d.chatId && d.chatId !== chatId;
        if (d.chatId) chatId = d.chatId;
        done(d.reply, false, d.ask);
        if (isNew || d.chatId) historyChanged();
      })
      .catch(function (e) { done((e && e.say) || cfg.fallback, true); });
  }

  // ---- saved chats ----
  var historyViews = [];
  function historyChanged() { historyViews.forEach(function (h) { h.refresh(); }); }
  function markActive() { historyViews.forEach(function (h) { h.markActive(); }); }
  function openChat(id) {
    if (busy || id === chatId) return Promise.resolve();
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

  function reset() { if (busy) return; history = []; chatId = null; folderId = inFolder; failed = null; save(); renderAll(); historyChanged(); views.forEach(function (v) { v.focus(); }); }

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
    d.innerHTML = "<form method=dialog><h2>" + (f ? "Folder knowledge" : "New folder") + "</h2>" +
      '<label>Name<input type="text" name="name" maxlength="60" placeholder="Client, project or topic" required></label>' +
      '<label>What should ' + esc(cfg.name) + ' know?<textarea name="notes" rows="6" maxlength="10000" placeholder="Background, decisions, preferences, how to write…"></textarea></label>' +
      '<div class="tg-folder-files"></div><button type="button" class="tg-folder-add">' + ICON.plus + "<span>Add files</span></button>" +
      '<input type="file" multiple hidden accept="image/*,application/pdf,.pdf,.txt,.csv,.tsv,.md,.json"><p class="tg-folder-note" role="status"></p>' +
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
        if (!type || (type === "text/plain" ? file.size > MAX_TEXT : type !== "image" && file.size > MAX_FILE)) { note.textContent = "Photos, PDFs (up to 10 MB), and text or CSV files (up to 300 KB) only."; return; }
        if (files.length + loading >= 10) { note.textContent = "Up to 10 files per folder."; return; }
        loading++; note.textContent = "Adding files…";
        (type === "image" ? shrink(file) : Promise.resolve(file)).then(function (blob) {
          return base64(blob).then(function (data) { return api({ action: "upload", name: file.name, type: type === "image" ? blob.type : type, data: data }); });
        }).then(function (r) { files.push(r.file); added.push(r.file); if (loading === 1) note.textContent = ""; }, function () { note.textContent = "Couldn't add " + file.name + "."; })
          .then(function () { loading--; draw(); });
      });
      picker.value = "";
    };
    // Uploads that didn't end up in the folder are removed.
    function tidy(keep) { added.forEach(function (x) { if (keep.indexOf(x) < 0) api({ action: "unfile", fileId: x.id }).catch(function () {}); }); }
    function shut() { d.close(); d.remove(); }
    function cancel() { if (loading) return; tidy([]); shut(); }
    q(".no").onclick = cancel; d.addEventListener("cancel", function (e) { e.preventDefault(); cancel(); });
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
    draw(); document.body.appendChild(d); d.showModal();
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
    // Tangee's picture and name, pinned over the top of the chat once it's scrolled.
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
    function say(text, hint) { captionText.textContent = text || hint; captionText.classList.toggle("hint", !text); }
    function showVoice() {
      var on = !!voice, writing = on && voice.state === "writing";
      panel.classList.toggle("tg-listening", on); form.classList.toggle("tg-writing", writing);
      plus.hidden = input.hidden = on; cancel.hidden = wave.hidden = !on;
      mic.innerHTML = on ? ICON.stop : ICON.mic; mic.disabled = on && voice.state !== "on";
      mic.title = on ? "Stop" : "Speak your message"; mic.setAttribute("aria-label", mic.title);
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
        input.dispatchEvent(new Event("input")); input.focus();
        if (thenSend && ready()) form.requestSubmit();
      }, function () {
        if (voice !== mine) return;
        voice = null; showVoice(); trayNote.textContent = "Couldn't turn that into text. Please try again.";
      });
    }
    function cancelVoice() { if (!voice) return; if (voice.rec) voice.rec.cancel(); voice = null; showVoice(); input.focus(); }
    mic.onclick = function () { voice ? endVoice(false) : startVoice(); };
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
        if (!type) { trayNote.textContent = "Tangee can read photos, PDFs, text and CSV files. Save Word or Excel files as PDF or CSV first."; return; }
        if (waiting.length >= MAX_FILES) { trayNote.textContent = "Up to " + MAX_FILES + " files per message."; return; }
        if (type === "text/plain" && file.size > MAX_TEXT) { trayNote.textContent = file.name + " is too long (300 KB at most)."; return; }
        if (type !== "image" && file.size > MAX_FILE) { trayNote.textContent = file.name + " is over 10 MB."; return; }
        var w = { name: file.name || "Photo", type: type === "image" ? "image/jpeg" : type };
        waiting.push(w);
        (type === "image" ? shrink(file) : Promise.resolve(file)).then(function (blob) {
          if (type === "image") { w.type = blob.type; w.url = URL.createObjectURL(blob); if (!w.gone) drawTray(); }
          return base64(blob);
        }).then(function (data) {
          return api({ action: "upload", name: w.name, type: w.type, data: data });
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
    // "Replying to Tangee", above the message box after pressing Reply.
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
    // Tangee's questions (the latest message's ask), one at a time in a pop-up above the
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
      q.files = q.files.concat(files || []).slice(0, MAX_FILES);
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
    dock.appendChild(el("div", "tg-foot", esc(cfg.footer)));
    panel.appendChild(dock);
    host.appendChild(panel);
    showVoice();

    function ready() { return !busy && waiting.every(function (w) { return w.file; }) && !!(input.value.trim() || waiting.length); }
    function sync() { send.disabled = voice ? voice.state !== "on" : !ready(); }
    input.addEventListener("input", function () { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 160) + "px"; sync(); });
    input.addEventListener("keydown", function (e) { if (e.key === "Escape" && quoting) { e.stopPropagation(); setQuote(null); return; } if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener("submit", function (e) { e.preventDefault(); if (voice) return endVoice(true); var t = input.value; if (!ready()) return;
      var files = waiting.map(function (w) { return w.file; }); waiting = []; trayNote.textContent = ""; drawTray();
      var toAsk = !quoting && asking();
      if (quoting) t = withQuote(quoting, t.trim()); setQuote(null); input.value = ""; input.style.height = "";
      if (toAsk) { answer(t.trim(), files); sync(); } else ask(t, files); });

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
        var parts = said.split(new RegExp(DRAFT.source, "g")), rest = h.content.slice(said.length);
        if (parts.length === 1) md.innerHTML = markdown(said);
        else parts.forEach(function (part, k) {
          if (!(k % 2)) { if (part.trim()) md.appendChild(el("div", null, markdown(part))); return; }
          md.appendChild(draftBox(part, function (t) {
            parts[k] = t;
            h.content = parts.map(function (p, n) { return n % 2 ? "```draft\n" + p + "\n```" : p; }).join("") + rest; save();
          }, function () { if (chatId && !busy) api({ action: "save", chatId: chatId, messages: history }).catch(function () {}); }));
        });
        var acts = el("div", "tg-actions");
        // A reply with a draft is copied from the draft's own box.
        if (!DRAFT.test(said)) acts.appendChild(actButton(ICON.copy, "Copy", function (b) { copy(b, h.content.replace(/\n\n\*\*Sources:\*\*\n[\s\S]*$/, "")); }));
        acts.appendChild(actButton(ICON.reply, "Reply", function () { setQuote(h.content); input.focus(); }));
        wrap.appendChild(acts);
        var row = botRow(wrap); row.dataset.i = i; thread.appendChild(row);
      });
      if (failed && !busy) {
        var f = el("div"); f.appendChild(el("div", "tg-md tg-err", "<p>" + esc(failed.message) + "</p>"));
        var a = el("div", "tg-actions"); var t = failed.text, tf = failed.files;
        a.appendChild(actButton(ICON.retry, "Try again", function () { ask(t, tf); }));
        f.appendChild(a); thread.appendChild(botRow(f));
      }
      if (busy) thread.appendChild(botRow(el("div", "tg-thinking", '<span class="tg-dots"><i></i><i></i><i></i></span>' + esc(cfg.name) + " is thinking…")));
      suggest.hidden = !!history.length || busy || !chips.length;
      drawAsk();
      Array.prototype.forEach.call(thread.querySelectorAll("textarea"), grow);
      sync();
      requestAnimationFrame(function () { body.scrollTop = history.length || busy ? body.scrollHeight : 0; syncTop(); });
    }
    // Starting a chat: the big Tangee on the welcome screen glides and shrinks into
    // the small Tangee beside the reply.
    function welcomeRect() {
      var m = thread.querySelector(".tg-welcome .tg-mascot");
      if (!m || !panel.offsetParent) return null;
      var r = m.getBoundingClientRect();
      return r.width ? r : null;
    }
    function fly(from) {
      if (!cfg.avatar || !document.body.animate) return;
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        var rows = thread.querySelectorAll(".tg-row.bot .tg-mascot");
        var target = rows[rows.length - 1];
        if (!target) return;
        var to = target.getBoundingClientRect();
        if (!to.width) return;
        var ghost = el("img", "tg-fly"); ghost.src = cfg.avatar; ghost.alt = "";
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
    return { render: render, place: place, welcomeRect: welcomeRect, fly: fly, focus: function () { if (panel.offsetParent) input.focus(); } };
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
    // New chat: a round + button floating at the bottom right of the list.
    var nb = el("button", "tg-history-new", ICON.plus); nb.type = "button"; nb.title = "New chat"; nb.setAttribute("aria-label", "New chat"); nb.onclick = reset;
    var head = el("div", "tg-history-head");
    var list = el("div", "tg-history-list");
    var note = el("div", "tg-history-note");
    wrap.appendChild(head); wrap.appendChild(note); wrap.appendChild(list); wrap.appendChild(nb);
    host.appendChild(wrap);
    var items = [];

    function headButton(html, label, fn) { var b = el("button", "tg-history-btn", html); b.type = "button"; b.title = label; b.setAttribute("aria-label", label); b.onclick = fn; return b; }
    // The list shows the chats with a Folders tab on top, all folders (browsing), or one folder.
    var browsing = false;
    function go(id) { enterFolder(id); draw(); }
    function edit(f) { editFolder(f, function (saved) { enterFolder(saved.id); view.refresh(); }); }
    function draw() {
      var f = folderOf(inFolder), all = browsing && !f, shown = all ? [] : items.filter(function (c) { return f ? c.folderId === f.id : !folderOf(c.folderId); });
      head.innerHTML = ""; list.innerHTML = "";
      if (f) head.appendChild(headButton(ICON.back, "All folders", function () { browsing = true; go(null); }));
      if (all) head.appendChild(headButton(ICON.back, "All chats", function () { browsing = false; draw(); }));
      head.appendChild(el("h2", null, esc(f ? f.name : all ? "Folders" : "Chats")));
      if (all) head.appendChild(headButton(ICON.newfolder, "New folder", function () { edit(null); }));
      function line(icon, text, small, fn) {
        var b = el("button", "tg-history-folder", icon + "<span>" + esc(text) + "</span><small>" + esc(small) + "</small>"); b.type = "button"; b.onclick = fn; list.appendChild(b);
      }
      if (f) line(ICON.book, "Knowledge", [f.notes && "Notes", f.files.length && f.files.length + (f.files.length > 1 ? " files" : " file")].filter(Boolean).join(", ") || "Add", function () { edit(f); });
      else if (!all) line(ICON.folder, "Folders", String(folders.length || ""), function () { browsing = true; draw(); });
      else folders.forEach(function (x) { line(ICON.folder, x.name, String(items.filter(function (c) { return c.folderId === x.id; }).length || ""), function () { go(x.id); }); });
      note.textContent = shown.length || (all && folders.length) ? "" : all ? "Keep related chats together. " + cfg.name + " uses a folder's notes and files in every chat inside it." : f ? "Chats you start here will use this folder's knowledge." : "Your chats will show up here.";
      var group = "";
      shown.forEach(function (c) {
        var g = dayGroup(c.updatedAt);
        if (g !== group) { group = g; list.appendChild(el("h3", "tg-history-label", g)); }
        var row = el("div", "tg-history-item"); row.dataset.id = c.id;
        var open = el("button", "tg-history-open", esc(c.title));
        open.type = "button"; open.title = c.title + (c.updatedAt ? "\n" + new Date(c.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
        open.onclick = function () { row.classList.add("loading"); openChat(c.id).catch(function () { note.textContent = "Couldn't open that chat."; }).then(function () { row.classList.remove("loading"); }); };
        var del = el("button", "tg-history-del", ICON.trash); del.type = "button"; del.title = "Delete chat"; del.setAttribute("aria-label", "Delete chat: " + c.title);
        del.onclick = function () {
          if (!window.confirm('Delete "' + c.title + '"? This can\'t be undone.')) return;
          deleteChat(c.id).catch(function () { note.textContent = "Couldn't delete that chat."; });
        };
        row.appendChild(open);
        if (folders.length) {   // a list of folders behind the icon
          var mv = el("label", "tg-history-del tg-history-move", ICON.move), sel = el("select"); mv.title = "Move to folder"; sel.setAttribute("aria-label", "Move to folder: " + c.title);
          [{ id: "", name: "No folder" }].concat(folders).forEach(function (x) { sel.appendChild(new Option(x.name, x.id)); });
          sel.value = f ? f.id : "";
          sel.onchange = function () {
            var to = sel.value || null;
            api({ action: "move", chatId: c.id, folderId: to }).then(function () {
              c.folderId = to; if (c.id === chatId) { folderId = to; save(); placeAll(); } draw();
            }, function () { draw(); note.textContent = "Couldn't move that chat."; });
          };
          mv.appendChild(sel); row.appendChild(mv);
        }
        row.appendChild(del); list.appendChild(row);
      });
      markActive();
    }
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

  // ---- embedded chat (e.g. the admin page's Tangee tab) ----
  window.Tangee = {
    mount: function (container, options) {
      if (container.__tangee) { container.__tangee.render(); return container.__tangee; }
      var wrap = el("div", "tg-embedded"); container.appendChild(wrap);
      var v = createPanel(wrap, Object.assign({ header: false }, options || {}));
      views.push(v); v.render(); container.__tangee = v;
      return v;
    },
    mountHistory: function (container) {
      if (container.__tangeeHistory) { container.__tangeeHistory.refresh(); return container.__tangeeHistory; }
      return (container.__tangeeHistory = createHistory(container));
    },
    openChat: openChat,
    // Call on sign-in (email) and sign-out (null): a different person never sees
    // or continues the previous person's open chat on a shared computer.
    setUser: function (email) {
      email = email ? String(email).toLowerCase() : null;
      if (email === owner) return;
      owner = email; history = []; chatId = null; folderId = inFolder = null; folders = []; failed = null; save();
      renderAll(); historyChanged();
      if (!email && window.Tangee.closeBubble) window.Tangee.closeBubble();
    },
    reset: reset
  };
  document.dispatchEvent(new Event("tangee:ready"));
})();
