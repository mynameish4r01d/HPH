/* ===== Tangee chat — HPH Renewable =====
   Set window.TANGEE_CONFIG before loading (all optional):
     endpoint, avatar (png), avatarVideo (webm), name, status, title, greeting, footer, fallback,
     chips: strings or { label, hint, prompt, icon } (icon: mail, clock, chat, bulb or spark),
     getToken: returns a sign-in token (or a promise of one).
   Shows a floating bubble. window.Tangee.mount(element, { header:false }) also puts the
   chat inside a page; both share one conversation. Tangee.reset() starts a new chat.
   Chats are saved by the server per signed-in user; Tangee.mountHistory(element) shows
   the list of past chats to reopen or delete. */
(function () {
  var cfg = Object.assign({
    endpoint: "", avatar: "", avatarVideo: "", name: "Tangee",
    status: "Online",
    title: "Hi, I'm Tangee",
    greeting: "How can I help today?",
    chips: [],
    footer: "Tangee is an AI and can make mistakes.",
    fallback: "I couldn't connect just now."
  }, window.TANGEE_CONFIG || {});
  var chips = cfg.chips.map(function (c) { return typeof c === "string" ? { label: c, prompt: c } : Object.assign({ prompt: c.label }, c); });

  var STORE = "tangee-chat-v2";
  var history = [], chatId = null;
  try { var st = JSON.parse(sessionStorage.getItem(STORE) || "{}"); history = st.messages || []; chatId = st.chatId || null; } catch (e) {}
  function save() { try { sessionStorage.setItem(STORE, JSON.stringify({ chatId: chatId, messages: history.slice(-100) })); } catch (e) {} }

  // ---- helpers ----
  function el(tag, cls, html) { var n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  var ICON = {
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    newchat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v4"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
    mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.5 7l8.5 6 8.5-6"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
    bulb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1.1 1.3 1.1 2.2h5c0-.9.5-1.7 1.1-2.2A6 6 0 0 0 12 3z"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3l2.2 6.3L20.5 12l-6.3 2.2L12 20.5l-2.2-6.3L3.5 12l6.3-2.7z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
    retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>'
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
  function excerpt(s) { return s.replace(/^> ?/gm, "").replace(/[*`#]/g, "").replace(/\s+/g, " ").trim().slice(0, 160); }

  // Small, safe Markdown: paragraphs, lists, ### headings, **bold**, `code`, links, emails.
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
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

  // Animated mascot where transparent WebM shows well (not Safari); still image elsewhere.
  var isSafari = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
  function mascot(animated) {
    var m = el("span", "tg-mascot");
    if (animated && cfg.avatarVideo && !isSafari)
      m.innerHTML = '<video src="' + esc(cfg.avatarVideo) + '" poster="' + esc(cfg.avatar) + '" autoplay muted loop playsinline aria-hidden="true"></video>';
    else if (cfg.avatar) m.innerHTML = '<img src="' + esc(cfg.avatar) + '" alt="">';
    return m;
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
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); });
  }

  function ask(text) {
    text = (text || "").trim(); if (!text || busy) return;
    busy = true; failed = null;
    var from = views.map(function (v) { return v.welcomeRect(); });   // big Tangee, if showing
    history.push({ role: "user", content: text }); save(); renderAll();
    views.forEach(function (v, i) { if (from[i]) v.fly(from[i]); });

    function done(reply, isErr) {
      busy = false;
      if (isErr) { history.pop(); save(); failed = { text: text, message: reply }; }
      else { history.push({ role: "assistant", content: reply }); save(); }
      renderAll();
    }
    api({ action: "chat", chatId: chatId, messages: history })
      .then(function (d) {
        if (!d.reply) return done(cfg.fallback, true);
        var isNew = d.chatId && d.chatId !== chatId;
        if (d.chatId) chatId = d.chatId;
        done(d.reply);
        if (isNew || d.chatId) historyChanged();
      })
      .catch(function () { done(cfg.fallback, true); });
  }

  // ---- saved chats ----
  var historyViews = [];
  function historyChanged() { historyViews.forEach(function (h) { h.refresh(); }); }
  function markActive() { historyViews.forEach(function (h) { h.markActive(); }); }
  function openChat(id) {
    if (busy || id === chatId) return Promise.resolve();
    return api({ action: "get", chatId: id }).then(function (d) {
      history = d.messages || []; chatId = d.id; failed = null; save(); renderAll(); markActive();
      views.forEach(function (v) { v.focus(); });
    });
  }
  function deleteChat(id) {
    return api({ action: "delete", chatId: id }).then(function () {
      if (id === chatId) reset(); else historyChanged();
    });
  }

  function reset() { if (busy) return; history = []; chatId = null; failed = null; save(); renderAll(); historyChanged(); views.forEach(function (v) { v.focus(); }); }

  // ---- one chat panel ----
  function createPanel(host, opts) {
    var panel = el("div", "tg-panel");
    panel.setAttribute("role", opts.dialog ? "dialog" : "region");
    panel.setAttribute("aria-label", "Chat with " + cfg.name);

    if (opts.header !== false) {
      var head = el("div", "tg-head");
      head.appendChild(mascot(false));
      head.appendChild(el("div", "tg-head-text", '<div class="tg-name">' + esc(cfg.name) + '</div><div class="tg-status">' + esc(cfg.status) + "</div>"));
      var nb = el("button", "tg-icon-btn", ICON.newchat); nb.type = "button"; nb.title = "New chat"; nb.setAttribute("aria-label", "New chat"); nb.onclick = reset;
      head.appendChild(nb);
      if (opts.onClose) { var cb = el("button", "tg-icon-btn", ICON.close); cb.type = "button"; cb.title = "Close"; cb.setAttribute("aria-label", "Close chat"); cb.onclick = opts.onClose; head.appendChild(cb); }
      panel.appendChild(head);
    }

    var body = el("div", "tg-body"), thread = el("div", "tg-thread");
    thread.setAttribute("aria-live", "polite");
    body.appendChild(thread); panel.appendChild(body);

    var dock = el("div", "tg-dock");
    var form = el("form", "tg-composer");
    var input = el("textarea", "tg-input"); input.rows = 1; input.placeholder = "Message " + cfg.name + "…"; input.setAttribute("aria-label", "Message");
    var send = el("button", "tg-send", ICON.send); send.type = "submit"; send.setAttribute("aria-label", "Send"); send.disabled = true;
    form.appendChild(input); form.appendChild(send);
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
    // Scrolls back to a message and tints it for a moment.
    function jumpTo(i) {
      var row = thread.querySelector('[data-i="' + i + '"]'); if (!row) return;
      var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      body.scrollTo({ top: body.scrollTop + row.getBoundingClientRect().top - body.getBoundingClientRect().top - 16, behavior: still ? "auto" : "smooth" });
      var md = row.querySelector(".tg-md"); md.classList.remove("tg-flash"); void md.offsetWidth; md.classList.add("tg-flash");
    }

    dock.appendChild(suggest);
    dock.appendChild(quoteBar);
    dock.appendChild(form);
    dock.appendChild(el("div", "tg-foot", esc(cfg.footer)));
    panel.appendChild(dock);
    host.appendChild(panel);

    function sync() { send.disabled = busy || !input.value.trim(); }
    input.addEventListener("input", function () { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 160) + "px"; sync(); });
    input.addEventListener("keydown", function (e) { if (e.key === "Escape" && quoting) { e.stopPropagation(); setQuote(null); return; } if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener("submit", function (e) { e.preventDefault(); var t = input.value; if (!t.trim() || busy) return; if (quoting) t = withQuote(quoting, t.trim()); setQuote(null); input.value = ""; input.style.height = ""; ask(t); });

    function botRow(inner) { var r = el("div", "tg-row bot"); r.appendChild(mascot(false)); var c = el("div", "tg-content"); c.appendChild(inner); r.appendChild(c); return r; }
    function actButton(icon, label, fn) { var b = el("button", "tg-act", icon + "<span>" + label + "</span>"); b.type = "button"; b.onclick = function () { fn(b); }; return b; }

    function render() {
      thread.innerHTML = "";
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
          if (q) {
            // The quoted message, above the text; clicking it goes back to the original.
            var from = i - 1;
            while (from >= 0 && !(history[from].role === "assistant" && quoteLines(history[from].content) === q.lines)) from--;
            var qb = el("button", "tg-quote", esc(excerpt(q.lines))); qb.type = "button"; qb.title = "Go to this message";
            if (from < 0) qb.disabled = true; else qb.onclick = function () { jumpTo(from); };
            bubble.insertBefore(qb, bubble.firstChild);
          }
          r.appendChild(bubble); thread.appendChild(r); return;
        }
        var wrap = el("div"); wrap.appendChild(el("div", "tg-md", markdown(h.content)));
        var acts = el("div", "tg-actions");
        acts.appendChild(actButton(ICON.copy, "Copy", function (b) {
          if (!navigator.clipboard) return;
          navigator.clipboard.writeText(h.content).then(function () { b.innerHTML = ICON.check + "<span>Copied</span>"; setTimeout(function () { b.innerHTML = ICON.copy + "<span>Copy</span>"; }, 1500); });
        }));
        acts.appendChild(actButton(ICON.reply, "Reply", function () { setQuote(h.content); input.focus(); }));
        wrap.appendChild(acts);
        var row = botRow(wrap); row.dataset.i = i; thread.appendChild(row);
      });
      if (failed && !busy) {
        var f = el("div"); f.appendChild(el("div", "tg-md tg-err", "<p>" + esc(failed.message) + "</p>"));
        var a = el("div", "tg-actions"); var t = failed.text;
        a.appendChild(actButton(ICON.retry, "Try again", function () { ask(t); }));
        f.appendChild(a); thread.appendChild(botRow(f));
      }
      if (busy) thread.appendChild(botRow(el("div", "tg-thinking", '<span class="tg-dots"><i></i><i></i><i></i></span>' + esc(cfg.name) + " is thinking…")));
      suggest.hidden = !!history.length || busy || !chips.length;
      sync();
      requestAnimationFrame(function () { body.scrollTop = history.length || busy ? body.scrollHeight : 0; });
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
    return { render: render, welcomeRect: welcomeRect, fly: fly, focus: function () { if (panel.offsetParent) input.focus(); } };
  }

  // ---- floating bubble ----
  var root = el("div", "tg-root");
  document.body.appendChild(root);
  var bubbleView = createPanel(root, { dialog: true, onClose: function () { close(); } });
  views.push(bubbleView);
  var hello = el("div", "tg-hello", "Need a hand? 👋"); root.appendChild(hello);
  var launcher = el("button", "tg-launcher"); launcher.type = "button";
  launcher.setAttribute("aria-label", "Open chat with " + cfg.name); launcher.setAttribute("aria-expanded", "false");
  launcher.appendChild(mascot(true)); launcher.appendChild(el("span", "tg-dot"));
  root.appendChild(launcher);
  function open() { root.classList.add("open"); launcher.setAttribute("aria-expanded", "true"); bubbleView.render(); setTimeout(bubbleView.focus, 150); }
  function close() { root.classList.remove("open"); launcher.setAttribute("aria-expanded", "false"); launcher.focus(); }
  launcher.onclick = function () { root.classList.contains("open") ? close() : open(); };
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && root.classList.contains("open")) close(); });
  bubbleView.render();

  try {
    if (!sessionStorage.getItem("tangee-hello")) {
      setTimeout(function () { hello.classList.add("show"); }, 2500);
      setTimeout(function () { hello.classList.remove("show"); }, 8000);
      sessionStorage.setItem("tangee-hello", "1");
    }
  } catch (e) {}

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
    var head = el("div", "tg-history-head", "<h2>Chats</h2>");
    var list = el("div", "tg-history-list");
    var note = el("div", "tg-history-note");
    wrap.appendChild(head); wrap.appendChild(note); wrap.appendChild(list); wrap.appendChild(nb);
    host.appendChild(wrap);
    var items = [];

    function draw() {
      list.innerHTML = "";
      var group = "";
      items.forEach(function (c) {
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
        row.appendChild(open); row.appendChild(del); list.appendChild(row);
      });
      markActive();
    }
    var view = {
      refresh: function () {
        api({ action: "list" }).then(function (d) {
          items = d.chats || []; note.textContent = items.length ? "" : "Your chats will show up here."; draw();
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
    historyViews.push(view); view.refresh();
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
    reset: reset,
    closeBubble: function () { if (root.classList.contains("open")) close(); }
  };
  document.dispatchEvent(new Event("tangee:ready"));
})();
