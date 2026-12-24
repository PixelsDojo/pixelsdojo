// Pixels Dojo — Pixin Companion Widget
(function () {
  'use strict';

  var RATE_KEY = 'px_widget_reqs';
  var OPEN_KEY = 'px_widget_open'; // sessionStorage: '1' = open, '0' = closed
  var SID_KEY  = 'px_sid';         // sessionStorage: session id for topic memory
  var HIST_KEY = 'px_chat_history';
  var VERB_KEY = 'px_chat_verbosity';
  var HIST_MAX = 12;
  var RATE_MAX = 20;
  var RATE_WIN = 3600000; // 1 hour
  var ASK_TIMEOUT_MS = 25000;

  // Personal question detection → redirect to play.pixels.xyz companion
  var PERSONAL_RE = /\b(?:my\s+(?:energy|level|skill|inventory|coins?|pixels?|items?|land|farm|plot|timer|quest|faction|guild|wallet|task|goal|house|chest|storage)|what\s+(?:do|can|should|am)\s+i|i\s+(?:have|am|'m)\b|show\s+my|check\s+my|how\s+(?:many|much)\s+(?:do|have|am)\s+i|when\s+(?:will|can)\s+i)\b/i;

  function clientRateLimitOk() {
    try {
      var now = Date.now();
      var stored = JSON.parse(localStorage.getItem(RATE_KEY) || '[]');
      var recent = stored.filter(function (t) { return (now - t) < RATE_WIN; });
      if (recent.length >= RATE_MAX) return false;
      recent.push(now);
      localStorage.setItem(RATE_KEY, JSON.stringify(recent));
      return true;
    } catch (e) {
      return true;
    }
  }

  function getSessionId() {
    try {
      var id = sessionStorage.getItem(SID_KEY);
      if (!id) {
        id = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
        sessionStorage.setItem(SID_KEY, id);
      }
      return id;
    } catch (e) {
      return '';
    }
  }

  var CSS = '\
:root{--px-bg:#0a0e1a;--px-bg2:#0f1628;--px-card:#131c35;--px-border:#1e2a4a;--px-purple:#8500ff;--px-purple2:#6a00cc;--px-yellow:#edff84;--px-green:#41e114;--px-text:#e8e9f0;--px-muted:#8b8fa8}\
.px-widget{position:fixed;bottom:20px;right:20px;z-index:400;font-family:system-ui,-apple-system,sans-serif}\
.px-toggle{width:72px;height:72px;border-radius:50%;background:linear-gradient(135deg,var(--px-purple) 0%,var(--px-purple2) 100%);border:3px solid var(--px-yellow);box-shadow:0 4px 20px rgba(133,0,255,.4);cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;overflow:hidden;transition:transform .3s,box-shadow .3s;animation:px-pulse 2.5s infinite}\
.px-toggle:hover{transform:scale(1.08);box-shadow:0 6px 28px rgba(133,0,255,.6)}\
@keyframes px-pulse{0%,100%{box-shadow:0 4px 20px rgba(133,0,255,.4)}50%{box-shadow:0 4px 28px rgba(133,0,255,.65)}}\
.px-sprite{width:48px;height:64px;image-rendering:pixelated;background-image:url(/images/pixin-idle.png);background-size:96px 64px;background-repeat:no-repeat;animation:px-idle 2000ms steps(1) infinite;flex-shrink:0}\
@keyframes px-idle{0%{background-position:0 0}50%,100%{background-position:-48px 0}}\
.px-window{position:fixed;bottom:104px;right:20px;width:360px;max-width:calc(100vw - 32px);height:480px;max-height:calc(100vh - 180px);background:var(--px-bg2);border-radius:16px;border:2px solid var(--px-purple);box-shadow:0 8px 40px rgba(0,0,0,.6);display:none;flex-direction:column;overflow:hidden}\
.px-window::after{content:"";position:absolute;bottom:-12px;right:22px;width:0;height:0;border-left:10px solid transparent;border-right:10px solid transparent;border-top:12px solid var(--px-purple)}\
.px-window.open{display:flex;animation:px-slideup .25s ease-out}\
@keyframes px-slideup{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}\
.px-header{background:linear-gradient(90deg,var(--px-purple) 0%,var(--px-purple2) 100%);padding:11px 14px;display:flex;align-items:center;gap:10px;border-bottom:2px solid var(--px-yellow);flex-shrink:0}\
.px-hsprite{width:30px;height:40px;image-rendering:pixelated;background-image:url(/images/pixin-idle.png);background-size:60px 40px;background-repeat:no-repeat;background-position:0 0;flex-shrink:0}\
.px-htitle{flex:1;color:var(--px-yellow);font-weight:700;font-size:14px}\
.px-hclose,.px-hclear{background:none;border:none;color:white;cursor:pointer;padding:0;display:flex;align-items:center;justify-content:center;border-radius:50%;transition:background .2s;flex-shrink:0}\
.px-hclose{font-size:22px;width:28px;height:28px}\
.px-hclear{font-size:11px;width:auto;height:24px;padding:0 8px;border-radius:10px;border:1px solid rgba(255,255,255,.35);color:var(--px-yellow)}\
.px-verb{display:flex;gap:4px;padding:6px 10px 0;background:var(--px-bg);flex-shrink:0}\
.px-vbtn{flex:1;background:rgba(133,0,255,.12);border:1px solid var(--px-border);color:var(--px-muted);border-radius:8px;padding:4px 0;font-size:11px;cursor:pointer}\
.px-vbtn.on{border-color:var(--px-yellow);color:var(--px-yellow);background:rgba(133,0,255,.28)}\
.px-hclose:hover,.px-hclear:hover{background:rgba(255,255,255,.2)}\
.px-messages{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;background:var(--px-bg2);scrollbar-width:thin;scrollbar-color:var(--px-purple) var(--px-bg)}\
.px-messages::-webkit-scrollbar{width:5px}.px-messages::-webkit-scrollbar-track{background:var(--px-bg)}.px-messages::-webkit-scrollbar-thumb{background:var(--px-purple);border-radius:3px}\
.px-row{display:flex;gap:7px;animation:px-fadein .22s ease-out}\
@keyframes px-fadein{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:translateY(0)}}\
.px-row-user{justify-content:flex-end}\
.px-bubble{max-width:82%;padding:9px 13px;border-radius:14px;font-size:14px;line-height:1.55;color:var(--px-text);word-break:break-word}\
.px-row-user .px-bubble{background:var(--px-green);color:#0a0e1a;border-radius:14px 14px 4px 14px}\
.px-row-bot .px-bubble{background:var(--px-card);border:1px solid rgba(133,0,255,.3);border-radius:14px 14px 14px 4px}\
.px-bavatar{width:26px;height:34px;image-rendering:pixelated;background-image:url(/images/pixin-idle.png);background-size:52px 34px;background-repeat:no-repeat;background-position:0 0;flex-shrink:0;align-self:flex-end}\
.px-dots{display:flex;gap:5px;padding:10px 12px}\
.px-dots span{width:7px;height:7px;background:var(--px-purple);border-radius:50%;animation:px-typing 1.2s infinite}\
.px-dots span:nth-child(2){animation-delay:.2s}.px-dots span:nth-child(3){animation-delay:.4s}\
@keyframes px-typing{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-7px)}}\
.px-footer{padding:11px 13px;background:var(--px-bg);border-top:1px solid var(--px-border);flex-shrink:0}\
.px-irow{display:flex;gap:7px;align-items:flex-end}\
.px-input{flex:1;padding:9px 13px;background:var(--px-bg2);border:2px solid var(--px-green);border-radius:20px;color:var(--px-text);font-size:14px;font-family:inherit;resize:none;max-height:88px;line-height:1.4;overflow-y:auto}\
.px-input:focus{outline:none;border-color:var(--px-purple);box-shadow:0 0 0 3px rgba(133,0,255,.18)}\
.px-input::placeholder{color:var(--px-muted)}\
.px-sendbtn,.px-stopbtn{width:40px;height:40px;border:none;border-radius:50%;cursor:pointer;font-size:17px;display:flex;align-items:center;justify-content:center;transition:transform .2s,opacity .2s;flex-shrink:0}\
.px-sendbtn{background:linear-gradient(135deg,var(--px-purple),var(--px-purple2));color:white}\
.px-sendbtn:hover:not(:disabled){transform:scale(1.1)}.px-sendbtn:disabled{opacity:.4;cursor:not-allowed}\
.px-stopbtn{background:#c0392b;color:white;display:none}.px-stopbtn.vis{display:flex}.px-stopbtn:hover{transform:scale(1.1)}\
.px-welcome{text-align:center;padding:6px 4px;color:var(--px-muted)}\
.px-welcome strong{display:block;color:var(--px-yellow);font-size:14px;margin-bottom:5px}\
.px-welcome p{font-size:13px;margin-bottom:11px}\
.px-qbtns{display:flex;flex-direction:column;gap:6px}\
.px-qbtn{background:rgba(133,0,255,.15);border:1px solid var(--px-purple);color:var(--px-green);padding:8px 11px;border-radius:8px;cursor:pointer;font-size:12px;text-align:left;transition:background .2s,border-color .2s}\
.px-qbtn:hover{background:rgba(133,0,255,.35);border-color:var(--px-yellow);color:white}\
.px-links{margin-top:6px;display:flex;flex-wrap:wrap;gap:5px}\
.px-link{font-size:11px;color:var(--px-green);border:1px solid rgba(65,225,20,.35);border-radius:10px;padding:2px 8px;text-decoration:none;background:rgba(65,225,20,.07);display:inline-block;transition:background .15s}\
.px-link:hover{background:rgba(65,225,20,.18);border-color:var(--px-green)}\
@media(max-width:480px){.px-window{width:calc(100vw - 20px);right:10px;bottom:92px;height:calc(100svh - 180px);max-height:calc(100svh - 180px)}.px-toggle{width:56px;height:56px}}';

  function PixinWidget() {
    this.open = false;
    this.abort = null;
    this._inject();
    this._bind();
    this._welcome();
    this._restoreState();
  }

  PixinWidget.prototype._inject = function () {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.className = 'px-widget';
    wrap.innerHTML =
      '<button class="px-toggle" id="px-toggle" aria-label="Open Pixin companion">' +
        '<div class="px-sprite" aria-hidden="true"></div>' +
      '</button>' +
      '<div class="px-window" id="px-window" role="dialog" aria-label="Pixin companion">' +
        '<div class="px-header">' +
          '<div class="px-hsprite" aria-hidden="true"></div>' +
          '<div class="px-htitle">Pixin</div>' +
          '<button class="px-hclear" id="px-clear" aria-label="Clear chat">Clear</button>' +
          '<button class="px-hclose" id="px-close" aria-label="Close">\xd7</button>' +
        '</div>' +
        '<div class="px-messages" id="px-messages"></div>' +
        '<div class="px-verb" id="px-verb" role="group" aria-label="Chat style">' +
          '<button type="button" class="px-vbtn" data-v="quiet">Quiet</button>' +
          '<button type="button" class="px-vbtn" data-v="normal">Normal</button>' +
          '<button type="button" class="px-vbtn" data-v="chatty">Chatty</button>' +
        '</div>' +
        '<div class="px-footer">' +
          '<div class="px-irow">' +
            '<textarea class="px-input" id="px-input" placeholder="Ask me about Pixels Online…" rows="1" aria-label="Your question"></textarea>' +
            '<button class="px-stopbtn" id="px-stop" aria-label="Stop">■</button>' +
            '<button class="px-sendbtn" id="px-send" aria-label="Send">►</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);

    this.$toggle = document.getElementById('px-toggle');
    this.$window = document.getElementById('px-window');
    this.$close  = document.getElementById('px-close');
    this.$clear  = document.getElementById('px-clear');
    this.$msgs   = document.getElementById('px-messages');
    this.$input  = document.getElementById('px-input');
    this.$send   = document.getElementById('px-send');
    this.$stop   = document.getElementById('px-stop');
    this.$verb   = document.getElementById('px-verb');
    this._syncVerbButtons();
  };

  PixinWidget.prototype._bind = function () {
    var self = this;
    this.$toggle.addEventListener('click', function () { self._setOpen(!self.open); });
    this.$close.addEventListener('click',  function () { self._setOpen(false); });
    if (this.$clear) this.$clear.addEventListener('click', function () { self._clearChat(); });
    if (this.$verb) this.$verb.addEventListener('click', function (e) {
      var btn = e.target;
      if (!btn || !btn.getAttribute) return;
      var v = btn.getAttribute('data-v');
      if (v) self._setVerbosity(v);
    });
    this.$send.addEventListener('click',   function () { self._submit(); });
    this.$stop.addEventListener('click',   function () { self._stopReq(); });
    this.$input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); self._submit(); }
    });
    this.$input.addEventListener('input', function () {
      self.$input.style.height = 'auto';
      self.$input.style.height = Math.min(self.$input.scrollHeight, 88) + 'px';
    });
  };

  PixinWidget.prototype._welcome = function () {
    var self = this;
    this.$msgs.innerHTML =
      '<div class="px-welcome">' +
        '<strong>Konichiwa! I am Pixin.</strong>' +
        '<p>Ask me about Pixels Online &mdash; crafting, farming, earning, and more!</p>' +
        '<div class="px-qbtns">' +
          '<button class="px-qbtn" data-q="How do I earn PIXEL tokens?">💰 How do I earn $PIXEL tokens?</button>' +
          '<button class="px-qbtn" data-q="What is Hearth Hall?">🏗️ What is Hearth Hall?</button>' +
          '<button class="px-qbtn" data-q="How do Merchant Boat Contracts work?">⛵ How do Merchant Boat Contracts work?</button>' +
        '</div>' +
      '</div>';
    this.$msgs.querySelectorAll('.px-qbtn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        self.$input.value = btn.getAttribute('data-q');
        self._submit();
      });
    });
  };

  PixinWidget.prototype._setOpen = function (val) {
    this.open = val;
    try { sessionStorage.setItem(OPEN_KEY, val ? '1' : '0'); } catch(e) {}
    if (val) {
      this.$window.classList.add('open');
      this.$input.focus();
    } else {
      this.$window.classList.remove('open');
    }
  };

  PixinWidget.prototype._getVerbosity = function () {
    try {
      var v = localStorage.getItem(VERB_KEY);
      if (v === 'quiet' || v === 'chatty' || v === 'normal') return v;
    } catch (e) {}
    return 'normal';
  };

  PixinWidget.prototype._setVerbosity = function (v) {
    var next = (v === 'quiet' || v === 'chatty' || v === 'normal') ? v : 'normal';
    try { localStorage.setItem(VERB_KEY, next); } catch (e) {}
    this._syncVerbButtons();
  };

  PixinWidget.prototype._syncVerbButtons = function () {
    if (!this.$verb) return;
    var cur = this._getVerbosity();
    var btns = this.$verb.querySelectorAll('.px-vbtn');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute('data-v') === cur) btns[i].classList.add('on');
      else btns[i].classList.remove('on');
    }
  };

  PixinWidget.prototype._loadHistory = function () {
    try {
      var raw = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (e) {
      return [];
    }
  };

  PixinWidget.prototype._saveHistory = function (turns) {
    try {
      localStorage.setItem(HIST_KEY, JSON.stringify((turns || []).slice(-HIST_MAX)));
    } catch (e) {}
  };

  PixinWidget.prototype._pushHistory = function (role, content) {
    var turns = this._loadHistory();
    turns.push({ role: role, content: String(content || '').slice(0, 400) });
    this._saveHistory(turns);
  };

  PixinWidget.prototype._clearChat = function () {
    this._saveHistory([]);
    this._welcome();
  };

  PixinWidget.prototype._restoreHistory = function () {
    var turns = this._loadHistory();
    if (!turns.length) return;
    var welcome = this.$msgs.querySelector('.px-welcome');
    if (welcome) welcome.remove();
    for (var i = 0; i < turns.length; i++) {
      var t = turns[i];
      if (!t || typeof t.content !== 'string') continue;
      this._addMsg(t.role === 'user' ? 'user' : 'bot', t.content);
    }
  };

  PixinWidget.prototype._restoreState = function () {
    this._restoreHistory();
    try {
      if (sessionStorage.getItem(OPEN_KEY) === '1') { this._setOpen(true); }
    } catch(e) {}
  };

  PixinWidget.prototype._stopReq = function () {
    if (this.abort) { this.abort.abort(); this.abort = null; }
  };

  PixinWidget.prototype._setBusy = function (busy) {
    this.$send.disabled  = busy;
    this.$input.disabled = busy;
    if (busy) {
      this.$stop.classList.add('vis');
    } else {
      this.$stop.classList.remove('vis');
      this.$input.disabled = false;
      this.$input.focus();
    }
  };

  PixinWidget.prototype._submit = function () {
    var self = this;
    var q = this.$input.value.trim();
    if (!q || this.$send.disabled) return;

    // Remove welcome on first message
    var welcome = this.$msgs.querySelector('.px-welcome');
    if (welcome) welcome.remove();

    this._addMsg('user', q);
    this._pushHistory('user', q);
    this.$input.value = '';
    this.$input.style.height = 'auto';

    // Client-side rate limit
    if (!clientRateLimitOk()) {
      this._addMsg('bot', 'Pixin needs a rest — come back later! You can ask again in about an hour.');
      return;
    }

    // Personal question → companion redirect
    if (PERSONAL_RE.test(q)) {
      this._addMsg('bot', 'That needs the in-game companion — it can see your Taskboard and storage. Get it free here: https://www.pixelsdojo.xyz/companion');
      return;
    }

    this._setBusy(true);
    this._showTyping();

    this.abort = new AbortController();
    var timedOut = false;
    var timeoutId = setTimeout(function () {
      timedOut = true;
      if (self.abort) self.abort.abort();
    }, ASK_TIMEOUT_MS);

    var history = this._loadHistory().slice(0, -1);

    fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q, sessionId: getSessionId(), history: history, verbosity: this._getVerbosity() }),
      signal: this.abort.signal,
    })
    .then(function (resp) {
      self._hideTyping();
      if (resp.status === 429) {
        var limited = 'Pixin needs a rest — come back later!';
        self._addMsg('bot', limited);
        self._pushHistory('assistant', limited);
        return;
      }
      return resp.json().then(function (data) {
        var ans = data.answer || 'Hmm, no answer came through — please try again.';
        self._addMsg('bot', ans, data.links);
        self._pushHistory('assistant', ans);
      });
    })
    .catch(function (err) {
      self._hideTyping();
      if (err.name === 'AbortError') {
        self._addMsg('bot', timedOut
          ? 'Pixin took too long to think that one through. Please try again in a moment!'
          : 'Stopped.');
      } else {
        self._addMsg('bot', 'Hmm, I could not reach my knowledge base right now. Please try again in a moment!');
      }
    })
    .finally(function () {
      clearTimeout(timeoutId);
    })
    .finally(function () {
      self.abort = null;
      self._setBusy(false);
    });
  };

  PixinWidget.prototype._addMsg = function (type, text, links) {
    var row = document.createElement('div');
    row.className = 'px-row px-row-' + type;
    var bubble = document.createElement('div');
    bubble.className = 'px-bubble';
    bubble.innerHTML = this._fmt(text);
    if (type === 'bot' && links && links.length) {
      var linksDiv = document.createElement('div');
      linksDiv.className = 'px-links';
      links.forEach(function (l) {
        var a = document.createElement('a');
        a.className = 'px-link';
        a.href = l.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = l.title;
        linksDiv.appendChild(a);
      });
      bubble.appendChild(linksDiv);
    }
    if (type === 'bot') {
      var av = document.createElement('div');
      av.className = 'px-bavatar';
      av.setAttribute('aria-hidden', 'true');
      row.appendChild(av);
    }
    row.appendChild(bubble);
    this.$msgs.appendChild(row);
    this.$msgs.scrollTop = this.$msgs.scrollHeight;
  };

  PixinWidget.prototype._showTyping = function () {
    var row = document.createElement('div');
    row.id = 'px-typing';
    row.className = 'px-row px-row-bot';
    var av = document.createElement('div');
    av.className = 'px-bavatar';
    av.setAttribute('aria-hidden', 'true');
    var bubble = document.createElement('div');
    bubble.className = 'px-bubble';
    bubble.innerHTML = '<div class="px-dots"><span></span><span></span><span></span></div><div style="font-size:11px;color:var(--px-muted);margin-top:4px;">Pixin is thinking…</div>';
    row.appendChild(av);
    row.appendChild(bubble);
    this.$msgs.appendChild(row);
    this.$msgs.scrollTop = this.$msgs.scrollHeight;
  };

  PixinWidget.prototype._hideTyping = function () {
    var el = document.getElementById('px-typing');
    if (el) el.remove();
  };

  PixinWidget.prototype._fmt = function (text) {
    return String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
  };

  function init() {
    window.pixinWidget = new PixinWidget();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
