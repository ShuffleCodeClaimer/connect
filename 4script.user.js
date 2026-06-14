// ==UserScript==
// @name         Bet Spammer – Black Rift (Stake Engine)
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  Black Rift bet spammer. Fires rounds one at a time (wait for result → fire next instantly). Stops when result=hit is seen.
// @match        https://*.stake-engine.com/*
// @match        https://stake.com/*
// @match        https://*.stake.com/*
// @match        https://stake.ac/*
// @match        https://*.stake.ac/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      rgsd.stake-engine.com
// @connect      stake-engine.com
// @run-at       document-end
// ==/UserScript==

console.log('[BR-Spammer] Loaded on', location.href);

(function () {
  'use strict';

  // ─── Role detection ───────────────────────────────────────────────────────
  // ENGINE    : inside the stake-engine iframe (native fetch, CORS allowed)
  // PANEL     : on a parent casino page (UI only, talks to ENGINE via postMessage)
  // STANDALONE: stake-engine page opened directly (UI + engine in same frame)
  var IS_SE_ORIGIN = /(^|\.)stake-engine\.com$/i.test(location.hostname);
  var IS_TOP = (function () { try { return window === window.top; } catch (e) { return false; } })();
  var ROLE;
  if (IS_SE_ORIGIN && !IS_TOP)       ROLE = 'ENGINE';
  else if (!IS_SE_ORIGIN && IS_TOP)  ROLE = 'PANEL';
  else if (IS_SE_ORIGIN && IS_TOP)   ROLE = 'STANDALONE';
  else { console.log('[BR-Spammer] skip'); return; }
  var HAS_UI     = (ROLE !== 'ENGINE');
  var HAS_ENGINE = (ROLE !== 'PANEL');
  console.log('[BR-Spammer] role =', ROLE, '@', location.href);

  var childWin = null;

  // ─── State ────────────────────────────────────────────────────────────────
  var running      = false;
  var startTime    = 0;
  var totalBets    = 0;
  var totalWins    = 0;
  var totalLosses  = 0;
  var totalWagered = 0;
  var totalPayout  = 0;
  var bestMult     = 0;
  var rateLimited  = 0;
  var lastBalance  = null;
  var startBalance = null;
  var parsedPlay   = null;
  var playReqInfo  = null;
  var STOP_HIT     = true;
  var BET_INTERVAL = 250;   // ms between bets = 4/sec max
  var inFlight     = false; // true while a fetch is pending
  var roundTimer   = null;  // setInterval handle
  var feedBuf      = [];
  var uiTimer      = null;

  var CREDIT_DIVISOR = 1000000;

  // ─── Persist ──────────────────────────────────────────────────────────────
  function gset(k, v) { try { GM_setValue(k, v); } catch (e) {} }
  function gget(k, d) { try { return GM_getValue(k, d); } catch (e) { return d; } }

  // ─── Curl parser ──────────────────────────────────────────────────────────
  var SAFE_HEADER = /^(accept|accept-language|content-type|authorization|token|x-.+)$/i;

  function parseCurl(raw) {
    if (!raw) return null;
    raw = raw.trim().replace(/\\\s*\n/g, ' ');
    var urlM = raw.match(/curl\s+['"]([^'"]+)['"]/);
    if (!urlM) return null;
    var url = urlM[1];
    var headers = {};
    var hRe = /-H\s+['"]([^'"]+)['"]/g, m;
    while ((m = hRe.exec(raw)) !== null) {
      var ci = m[1].indexOf(':');
      if (ci < 0) continue;
      var hk = m[1].slice(0, ci).trim().toLowerCase();
      var hv = m[1].slice(ci + 1).trim();
      if (SAFE_HEADER.test(hk)) headers[hk] = hv;
    }
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    if (!headers['accept'])       headers['accept']       = 'application/json, text/plain, */*';
    var body = null;
    var bM = raw.match(/--data(?:-raw)?\s+'([\s\S]+?)'\s*$/)
           || raw.match(/--data(?:-raw)?\s+"([\s\S]+?)"\s*$/);
    if (bM) body = bM[1];
    return { url: url, headers: headers, body: body };
  }

  function extractReqInfo(bodyStr) {
    try {
      var obj = JSON.parse(bodyStr);
      if (!obj.sessionID) return null;
      return {
        sessionID: obj.sessionID,
        mode:      obj.mode   || 'expert_1',
        amount:    obj.amount || 1000000
      };
    } catch (e) { return null; }
  }

  function buildPlayBody() {
    return JSON.stringify({
      sessionID: playReqInfo.sessionID,
      mode:      playReqInfo.mode,
      amount:    playReqInfo.amount
    });
  }

  // ─── CSS ──────────────────────────────────────────────────────────────────
  var css = [
    '#__br_host__{position:fixed !important;bottom:16px !important;right:16px !important;z-index:2147483647 !important;font-family:Segoe UI,system-ui,sans-serif !important;display:block !important;}',
    '#__br__{background:#0f1117;border:1px solid #252836;border-radius:12px;width:340px;box-shadow:0 10px 32px #000b;color:#dde0f0;overflow:hidden;}',
    '#__br__.active{border-color:#4f7cff;}',
    '#__br__.hit{border-color:#ffd166 !important;box-shadow:0 0 24px #ffd16644;}',
    '#__br_hdr__{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:#151821;cursor:move;border-bottom:1px solid #1e2130;user-select:none;}',
    '.br-title{font-weight:700;font-size:.95rem;color:#fff;display:flex;align-items:center;gap:6px;}',
    '.br-title .br-badge{font-size:.65rem;background:#7c3aff22;color:#a87cff;border:1px solid #7c3aff44;border-radius:4px;padding:1px 6px;}',
    '.br-tabs{display:flex;gap:4px;}',
    '.br-tab{padding:4px 10px;border-radius:6px;font-size:.75rem;font-weight:600;cursor:pointer;border:1px solid transparent;color:#8b8fa8;}',
    '.br-tab.on{background:#7c3aff22;color:#a87cff;border-color:#7c3aff44;}',
    '.br-tab:hover:not(.on){background:#1e2130;color:#c0c4d8;}',
    '.br-body{padding:12px 14px;}',
    '.br-body.hidden{display:none;}',
    '.br-lbl{display:block;font-size:.7rem;font-weight:600;color:#636880;text-transform:uppercase;letter-spacing:.05em;margin:9px 0 4px;}',
    '.br-lbl:first-child{margin-top:0;}',
    '.br-hint{font-size:.7rem;color:#3a3f5a;margin-top:3px;}',
    '.br-inp{width:100%;background:#080a0f;border:1px solid #1e2130;border-radius:7px;color:#d4d8f0;font-size:.74rem;padding:6px 9px;outline:none;font-family:monospace;box-sizing:border-box;resize:vertical;}',
    '.br-inp:focus{border-color:#7c3aff66;}',
    'textarea.br-inp{min-height:90px;}',
    '.br-btns{display:flex;gap:8px;margin-top:10px;}',
    '.br-btn{flex:1;padding:9px;border:none;border-radius:8px;font-weight:700;font-size:.84rem;cursor:pointer;transition:opacity .12s;}',
    '.br-btn:hover{opacity:.8;}',
    '.br-btn:disabled{opacity:.3;cursor:default;}',
    '.br-start{background:#7c3aff22;color:#a87cff;border:1px solid #7c3aff44;}',
    '.br-stop{background:#ff4f4f22;color:#ff6b6b;border:1px solid #ff4f4f44;}',
    '.br-err{color:#ff6b6b;font-size:.76rem;margin-top:6px;display:none;}',
    '.br-topbar{display:flex;justify-content:space-between;font-size:.7rem;color:#636880;margin-bottom:8px;padding:5px 9px;background:#080a0f;border-radius:6px;border:1px solid #1a1c28;flex-wrap:wrap;gap:4px;}',
    '.br-topbar b{color:#a87cff;font-weight:700;font-size:.74rem;}',
    '.br-pl-hero{background:linear-gradient(135deg,#0a0d14 0%,#10141f 100%);border:1px solid #1e2130;border-radius:8px;padding:9px 12px;margin-bottom:6px;text-align:center;}',
    '.br-pl-hero.c-green{border-color:#4cff8a55;box-shadow:inset 0 0 24px #4cff8a11;}',
    '.br-pl-hero.c-red{border-color:#ff6b6b55;box-shadow:inset 0 0 24px #ff6b6b11;}',
    '.br-pl-hero .pl-lbl{font-size:.62rem;color:#636880;text-transform:uppercase;letter-spacing:.1em;font-weight:700;margin-bottom:2px;}',
    '.br-pl-hero .pl-val{font-size:1.4rem;font-weight:800;color:#fff;letter-spacing:-.02em;}',
    '.br-pl-hero.c-green .pl-val{color:#4cff8a;}',
    '.br-pl-hero.c-red .pl-val{color:#ff6b6b;}',
    '.br-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin-bottom:4px;}',
    '.br-card{background:#080a0f;border:1px solid #1e2130;border-radius:6px;padding:6px 7px;text-align:center;}',
    '.br-cv{font-size:.86rem;font-weight:800;color:#fff;letter-spacing:-.01em;}',
    '.br-ck{font-size:.58rem;color:#4a4f6a;text-transform:uppercase;letter-spacing:.05em;margin-top:2px;font-weight:600;}',
    '.c-blue .br-cv{color:#4f7cff;}.c-green .br-cv{color:#4cff8a;}.c-red .br-cv{color:#ff6b6b;}.c-gold .br-cv{color:#ffd166;}.c-purple .br-cv{color:#a87cff;}',
    '.br-alert{display:none;margin-top:10px;padding:9px 12px;background:#1a2a1a;border:1px solid #4cff8a44;border-radius:8px;font-size:.8rem;color:#4cff8a;word-break:break-all;}',
    '.br-alert.br-hit-alert{background:#2a220a;border-color:#ffd16688;color:#ffd166;}',
    '.br-alert.br-err-alert{background:#2a0f0f;border-color:#ff6b6b88;color:#ff8a8a;}',
    '#__br_feed__{max-height:190px;overflow-y:auto;margin-top:10px;scrollbar-width:thin;scrollbar-color:#252836 transparent;border-top:1px solid #1a1c28;padding-top:6px;}',
    '.fr{display:flex;align-items:center;padding:5px 9px;border-radius:6px;margin-bottom:3px;font-size:.74rem;background:#0c0e15;border:1px solid #1a1c28;gap:6px;}',
    '.fr.fw{border-color:#4cff8a33;}.fr.fl{border-color:#ff4f4f22;}.fr.fh{border-color:#ffd166aa;background:#221e0f;}',
    '.fr-id{color:#3a3f5a;width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:monospace;}',
    '.fr-m{font-weight:800;width:64px;text-align:center;font-size:.78rem;}',
    '.fr-p{width:90px;text-align:right;font-family:monospace;font-weight:700;}',
    '.fr-b{margin-left:auto;font-size:.74rem;min-width:24px;text-align:right;}'
  ].join('');

  // ─── UI ───────────────────────────────────────────────────────────────────
  var shadowHost = null, root = null, host = null, brp = null, hdr = null;
  var $ = function () { return null; };

  if (HAS_UI) {
    shadowHost = document.createElement('div');
    shadowHost.id = '__br_shadow_host__';
    shadowHost.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    document.documentElement.appendChild(shadowHost);
    root = shadowHost.attachShadow({ mode: 'open' });

    var hostResetCss =
      ':host{ font-family:"Segoe UI",system-ui,sans-serif !important;color:#dde0f0 !important;font-size:14px !important;line-height:normal !important;-webkit-text-fill-color:#dde0f0 !important;}' +
      '*{ box-sizing:border-box !important;}' +
      'span,div,p,b,button,input,textarea,select,option{color:inherit;font-family:inherit;}' +
      '#__br_host__{pointer-events:auto !important;visibility:visible !important;opacity:1 !important;}';

    var styleEl = document.createElement('style');
    styleEl.textContent = hostResetCss + css;
    root.appendChild(styleEl);

    host = document.createElement('div');
    host.id = '__br_host__';
    host.innerHTML =
      '<div id="__br__">' +
      '<div id="__br_hdr__">' +
        '<span class="br-title">🎯 Bet Spammer <span class="br-badge">BLACK RIFT</span></span>' +
        '<div class="br-tabs">' +
          '<div class="br-tab on" data-tab="set">Settings</div>' +
          '<div class="br-tab" data-tab="live">Live</div>' +
        '</div>' +
      '</div>' +

      '<div class="br-body" id="__tab_set__">' +
        '<span class="br-lbl">Play curl request</span>' +
        '<textarea class="br-inp" id="__br_play__" rows="7" placeholder="curl \'https://rgsd.stake-engine.com/wallet/play\' -H \'content-type: application/json\' ... --data-raw \'{&quot;sessionID&quot;:&quot;...&quot;,&quot;mode&quot;:&quot;expert_1&quot;,&quot;amount&quot;:1000000}\'"></textarea>' +
        '<p class="br-hint">⚡ Sequential mode — waits for each result before firing the next. Stops on <b>result=hit</b>.</p>' +
        '<div style="margin-top:9px;">' +
          '<span class="br-lbl">Stop on hit</span>' +
          '<select class="br-inp" id="__br_soh__"><option value="1">Yes</option><option value="0">No</option></select>' +
        '</div>' +
        '<div class="br-btns">' +
          '<button class="br-btn br-start" id="__br_go__">▶ Start</button>' +
          '<button class="br-btn br-stop" id="__br_halt__" disabled>■ Stop</button>' +
        '</div>' +
        '<div class="br-err" id="__br_err__"></div>' +
      '</div>' +

      '<div class="br-body hidden" id="__tab_live__">' +
        '<div class="br-topbar">' +
          '<span>RPS <b id="__br_rps__">—</b></span>' +
          '<span>Bets <b id="__br_bets__">0</b></span>' +
          '<span>429s <b id="__br_429__">0</b></span>' +
          '<span>Bal <b id="__br_bal__">—</b></span>' +
        '</div>' +
        '<div class="br-pl-hero" id="__br_plcard__">' +
          '<div class="pl-lbl">Profit / Loss</div>' +
          '<div class="pl-val" id="__br_pl__">+$0.00</div>' +
        '</div>' +
        '<div class="br-grid">' +
          '<div class="br-card c-green"><div class="br-cv" id="__br_wins__">0</div><div class="br-ck">Wins</div></div>' +
          '<div class="br-card c-red"><div class="br-cv" id="__br_loss__">0</div><div class="br-ck">Losses</div></div>' +
          '<div class="br-card c-gold"><div class="br-cv" id="__br_best__">0.00×</div><div class="br-ck">Best ×</div></div>' +
        '</div>' +
        '<div class="br-grid">' +
          '<div class="br-card c-blue"><div class="br-cv" id="__br_rtp__">—%</div><div class="br-ck">RTP</div></div>' +
          '<div class="br-card"><div class="br-cv" id="__br_wagered__">$0</div><div class="br-ck">Wagered</div></div>' +
          '<div class="br-card"><div class="br-cv" id="__br_won__">$0</div><div class="br-ck">Won</div></div>' +
        '</div>' +
        '<div class="br-alert" id="__br_alert__"></div>' +
        '<div id="__br_feed__"></div>' +
      '</div>' +
      '</div>';
    root.appendChild(host);

    $ = function (id) { return root.getElementById(id); };

    host.querySelectorAll('.br-tab').forEach(function (t) {
      t.onclick = function () {
        host.querySelectorAll('.br-tab').forEach(function (x) { x.classList.remove('on'); });
        t.classList.add('on');
        host.querySelectorAll('.br-body').forEach(function (x) { x.classList.add('hidden'); });
        $('__tab_' + t.dataset.tab + '__').classList.remove('hidden');
      };
    });

    brp = $('__br__');
    hdr = $('__br_hdr__');
    var drag = false, ox = 0, oy = 0;
    hdr.addEventListener('mousedown', function (e) {
      if (e.target.classList.contains('br-tab')) return;
      drag = true;
      ox = e.clientX - host.getBoundingClientRect().left;
      oy = e.clientY - host.getBoundingClientRect().top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!drag) return;
      host.style.right = 'auto'; host.style.bottom = 'auto';
      host.style.left = (e.clientX - ox) + 'px';
      host.style.top  = (e.clientY - oy) + 'px';
    });
    document.addEventListener('mouseup', function () { drag = false; });

    $('__br_play__').value = gget('br_play_blackrift', '');
    $('__br_soh__').value  = gget('br_soh_blackrift',  '1');

    $('__br_play__').oninput = function () { gset('br_play_blackrift', this.value); };
    $('__br_soh__').onchange = function () { gset('br_soh_blackrift',  this.value); };

    $('__br_go__').onclick   = startSpam;
    $('__br_halt__').onclick = function () { stopSpam(null); };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  function fmtNum(n) {
    var sign = n >= 0 ? '' : '-';
    var abs = Math.abs(n);
    if (abs >= 1e6) return sign + (abs / 1e6).toFixed(2) + 'M';
    if (abs >= 1e3) return sign + (abs / 1e3).toFixed(2) + 'K';
    return sign + abs.toFixed(2);
  }
  function fmtD(n)  { return '$' + fmtNum((n || 0) / CREDIT_DIVISOR); }
  function fmtSD(n) { return ((n || 0) >= 0 ? '+$' : '-$') + fmtNum(Math.abs((n || 0) / CREDIT_DIVISOR)); }

  function flushUI() {
    var elapsed = startTime ? (Date.now() - startTime) / 1000 || 0.001 : 0.001;
    $('__br_rps__').textContent     = (totalBets / elapsed).toFixed(1);
    $('__br_bets__').textContent    = totalBets.toLocaleString();
    $('__br_429__').textContent     = rateLimited.toLocaleString();
    $('__br_wins__').textContent    = totalWins.toLocaleString();
    $('__br_loss__').textContent    = totalLosses.toLocaleString();
    $('__br_best__').textContent    = bestMult.toFixed(2) + '×';
    $('__br_wagered__').textContent = fmtD(totalWagered);
    $('__br_won__').textContent     = fmtD(totalPayout);
    $('__br_bal__').textContent     = lastBalance != null ? fmtD(lastBalance) : '—';
    $('__br_rtp__').textContent     = totalWagered > 0
      ? (totalPayout / totalWagered * 100).toFixed(1) + '%' : '—%';
    var pl = totalPayout - totalWagered;
    $('__br_pl__').textContent   = fmtSD(pl);
    $('__br_plcard__').className = 'br-pl-hero ' + (pl >= 0 ? 'c-green' : 'c-red');

    if (feedBuf.length > 0) {
      var feed = $('__br_feed__');
      var pending = feedBuf.splice(0);
      var frag = document.createDocumentFragment();
      for (var i = 0; i < pending.length; i++) frag.appendChild(pending[i]);
      if (feed.firstChild) feed.insertBefore(frag, feed.firstChild);
      else feed.appendChild(frag);
      while (feed.childElementCount > 100) feed.removeChild(feed.lastChild);
    }
  }

  function makeFeedRow(betID, mult, bet, payout, isHit) {
    var won = payout >= bet;
    var row = document.createElement('div');
    row.className = 'fr ' + (isHit ? 'fh' : won ? 'fw' : 'fl');
    var mc = mult >= 10 ? '#ffd166' : mult >= 2 ? '#4cff8a' : mult >= 1 ? '#a0d8a0' : '#ff6b6b';
    var pc = won ? '#4cff8a' : '#ff6b6b';
    row.innerHTML =
      '<span class="fr-id">#' + betID + '</span>' +
      '<span class="fr-m" style="color:' + mc + '">×' + mult.toFixed(2) + '</span>' +
      '<span class="fr-p" style="color:' + pc + '">' + fmtSD(payout - bet) + '</span>' +
      '<span class="fr-b">' + (isHit ? '🎯' : '') + '</span>';
    return row;
  }

  // ─── Start / Stop ─────────────────────────────────────────────────────────
  function startSpam() {
    var errEl = $('__br_err__');
    errEl.style.display = 'none';

    parsedPlay = parseCurl($('__br_play__').value);
    if (!parsedPlay || !parsedPlay.url) {
      errEl.textContent = '✖ Cannot parse the curl. Check format.';
      errEl.style.display = 'block'; return;
    }
    if (!parsedPlay.body) {
      errEl.textContent = '✖ No --data-raw body found in curl.';
      errEl.style.display = 'block'; return;
    }
    playReqInfo = extractReqInfo(parsedPlay.body);
    if (!playReqInfo || !playReqInfo.sessionID) {
      errEl.textContent = '✖ Cannot find sessionID in body. Paste the full curl.';
      errEl.style.display = 'block'; return;
    }

    STOP_HIT = $('__br_soh__').value === '1';

    running      = true;
    startTime    = Date.now();
    totalBets    = 0; totalWins = 0; totalLosses = 0;
    totalWagered = 0; totalPayout = 0; bestMult = 0;
    rateLimited  = 0; feedBuf = [];
    lastBalance  = null; startBalance = null;

    $('__br_alert__').style.display = 'none';
    $('__br_feed__').innerHTML = '';
    $('__br_go__').disabled   = true;
    $('__br_halt__').disabled = false;
    brp.classList.remove('hit');
    brp.classList.add('active');

    host.querySelectorAll('.br-tab').forEach(function (x) { x.classList.remove('on'); });
    host.querySelector('[data-tab="live"]').classList.add('on');
    host.querySelectorAll('.br-body').forEach(function (x) { x.classList.add('hidden'); });
    $('__tab_live__').classList.remove('hidden');

    uiTimer = setInterval(flushUI, 80);

    if (ROLE === 'PANEL') {
      var payload = { t: 'BR_START', curl: $('__br_play__').value, stopOnHit: STOP_HIT };
      var attempts = 0;
      function tryStart() {
        if (!running) return;
        if (childWin) { sendToChild(payload); return; }
        sendToChild({ t: 'BR_PROBE' });
        if (++attempts > 12) {
          errEl.textContent = '✖ Engine iframe not found. Open the Black Rift game on this page first.';
          errEl.style.display = 'block';
          stopSpam(null); return;
        }
        setTimeout(tryStart, 250);
      }
      tryStart();
      return;
    }

    // STANDALONE / ENGINE: start the interval-based loop
    startRoundTimer();
  }

  function stopSpam(msg, isHit) {
    running = false;

    if (ROLE === 'ENGINE') {
      sendToParent(msg ? { t: 'BR_ERR', msg: msg } : { t: 'BR_STOPPED' });
      return;
    }

    clearInterval(uiTimer);
    clearInterval(roundTimer);
    inFlight = false;
    if (ROLE === 'PANEL') sendToChild({ t: 'BR_STOP' });
    flushUI();
    $('__br_go__').disabled   = false;
    $('__br_halt__').disabled = true;
    brp.classList.remove('active');
    if (msg) {
      var a = $('__br_alert__');
      var isErr = msg.charAt(0) === '✖';
      a.className = 'br-alert' + (isHit ? ' br-hit-alert' : isErr ? ' br-err-alert' : '');
      a.textContent = msg;
      a.style.display = 'block';
      if (isHit) brp.classList.add('hit');
    }
  }

  // ─── Network ──────────────────────────────────────────────────────────────
  var GMX = (typeof GM_xmlhttpRequest !== 'undefined') ? GM_xmlhttpRequest
          : (typeof GM !== 'undefined' && GM.xmlHttpRequest) ? GM.xmlHttpRequest
          : null;
  var USE_FETCH = IS_SE_ORIGIN || !GMX;
  if (HAS_ENGINE) console.log('[BR-Spammer] network:', USE_FETCH ? 'fetch' : 'GM_xmlhttpRequest');

  function timedFetch(url, headers, body) {
    if (!USE_FETCH && GMX) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () {
          if (done) return; done = true;
          resolve({ ok: false, status: 0, data: null, raw: 'timeout' });
        }, 10000);
        try {
          GMX({
            method: 'POST', url: url, headers: headers, data: body,
            timeout: 10000, anonymous: true,
            onload: function (r) {
              if (done) return; done = true; clearTimeout(timer);
              var data = null; try { data = JSON.parse(r.responseText || ''); } catch (e) {}
              resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, data: data, raw: r.responseText || '' });
            },
            onerror: function () {
              if (done) return; done = true; clearTimeout(timer);
              resolve({ ok: false, status: 0, data: null, raw: 'network error' });
            },
            ontimeout: function () {
              if (done) return; done = true; clearTimeout(timer);
              resolve({ ok: false, status: 0, data: null, raw: 'timeout' });
            }
          });
        } catch (e) {
          if (done) return; done = true; clearTimeout(timer);
          resolve({ ok: false, status: 0, data: null, raw: String(e && e.message || e) });
        }
      });
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 10000);
    return fetch(url, {
      method: 'POST', headers: headers, body: body,
      credentials: 'omit', cache: 'no-store', mode: 'cors', signal: ctrl.signal
    })
      .then(function (r) {
        clearTimeout(timer);
        return r.text().then(function (t) {
          var data = null; try { data = JSON.parse(t); } catch (e) {}
          return { ok: r.ok, status: r.status, data: data, raw: t };
        });
      })
      .catch(function (e) {
        clearTimeout(timer);
        return { ok: false, status: 0, data: null, raw: String(e && e.message || e) };
      });
  }

  function describeError(res) {
    if (!res) return 'no response';
    if (res.status === 0) return 'network/timeout (' + res.raw + ')';
    var msg = '';
    if (res.data) { msg = res.data.message || res.data.error || ''; }
    if (typeof msg === 'object') msg = JSON.stringify(msg);
    if (!msg) msg = (res.raw || '').slice(0, 200);
    return 'HTTP ' + res.status + (msg ? ' — ' + msg : '');
  }

  // ─── Sequential round loop ────────────────────────────────────────────────
  // setInterval ticks every BET_INTERVAL ms. Each tick fires a round only if
  // the previous one has fully returned — guarantees hard 4/sec ceiling.
  function startRoundTimer() {
    inFlight = false;
    roundTimer = setInterval(function () {
      if (!running) { clearInterval(roundTimer); return; }
      if (!inFlight) fireRound();
    }, BET_INTERVAL);
    fireRound(); // fire immediately on start, don't wait first tick
  }

  function fireRound() {
    if (!running || inFlight) return;
    inFlight = true;

    timedFetch(parsedPlay.url, parsedPlay.headers, buildPlayBody())
      .then(function (res) {
        inFlight = false;
        if (!running) return;

        // Rate limited — let the interval handle the retry timing
        if (res.status === 429) {
          rateLimited++;
          if (ROLE === 'ENGINE') sendToParent({ t: 'BR_429' });
          return;
        }

        // Active round still open — skip this tick, retry next interval
        if (res.data && res.data.error === 'ERR_VAL') {
          return;
        }

        if (!res.ok || !res.data || !res.data.round) {
          stopSpam('✖ Request failed — ' + describeError(res));
          return;
        }

        var round  = res.data.round;
        var bal    = res.data.balance;
        var betID  = round.betID  || '?';
        var bet    = round.amount || (playReqInfo && playReqInfo.amount) || 0;
        var payout = round.payout || 0;
        var mult   = round.payoutMultiplier || (bet > 0 ? payout / bet : 0);
        var state  = round.state || [];
        var balAmt = bal ? bal.amount : null;

        if (balAmt != null) lastBalance = balAmt;
        if (startBalance == null && balAmt != null) startBalance = balAmt;

        var isHit = false;
        for (var i = 0; i < state.length; i++) {
          if (state[i].type === 'outcome' && state[i].result === 'hit') { isHit = true; break; }
        }

        recordBet(betID, mult, bet, payout, isHit, balAmt);
      });
  }

  function recordBet(betID, mult, bet, payout, isHit, balance) {
    if (ROLE === 'ENGINE') {
      sendToParent({ t: 'BR_BET', betID: betID, mult: mult, bet: bet, payout: payout, balance: balance, isHit: isHit });
      if (isHit && STOP_HIT) {
        running = false;
        clearInterval(roundTimer);
        sendToParent({ t: 'BR_HIT', betID: betID, mult: mult, payout: payout });
        return;
      }
      return; // interval fires next round
    }

    totalBets++;
    totalWagered += bet;
    totalPayout  += payout;
    if (payout >= bet) totalWins++; else totalLosses++;
    if (mult > bestMult) bestMult = mult;

    feedBuf.unshift(makeFeedRow(betID, mult, bet, payout, isHit));
    if (feedBuf.length > 60) feedBuf.length = 60;

    if (isHit && STOP_HIT) {
      stopSpam('🎯 HIT! ×' + mult.toFixed(2) + '  —  Bet #' + betID + '  (Payout: ' + fmtD(payout) + ')', true);
      return;
    }
    // interval fires next round automatically
  }

  // ─── postMessage helpers ──────────────────────────────────────────────────
  function sendToParent(msg) { try { parent.postMessage(msg, '*'); } catch (e) {} }
  function sendToChild(msg) {
    if (childWin) { try { childWin.postMessage(msg, '*'); return true; } catch (e) {} }
    try { for (var i = 0; i < window.frames.length; i++) try { window.frames[i].postMessage(msg, '*'); } catch (_) {} }
    catch (e) {}
    return false;
  }

  // ─── ENGINE: listen for commands ──────────────────────────────────────────
  if (ROLE === 'ENGINE') {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || typeof d !== 'object' || !d.t || d.t.indexOf('BR_') !== 0) return;
      if (d.t === 'BR_PROBE') { sendToParent({ t: 'BR_READY' }); return; }
      if (d.t === 'BR_START') {
        if (running) return;
        parsedPlay = parseCurl(d.curl);
        if (!parsedPlay || !parsedPlay.url || !parsedPlay.body) {
          sendToParent({ t: 'BR_ERR', msg: '✖ Cannot parse curl in iframe.' }); return;
        }
        playReqInfo = extractReqInfo(parsedPlay.body);
        if (!playReqInfo || !playReqInfo.sessionID) {
          sendToParent({ t: 'BR_ERR', msg: '✖ No sessionID found in curl body.' }); return;
        }
        STOP_HIT = !!d.stopOnHit;
        running  = true;
        rateLimited = 0;
        startRoundTimer();
        return;
      }
      if (d.t === 'BR_STOP') { running = false; sendToParent({ t: 'BR_STOPPED' }); return; }
    });
    sendToParent({ t: 'BR_READY' });
  }

  // ─── PANEL: listen for engine events ─────────────────────────────────────
  if (ROLE === 'PANEL') {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (!d || typeof d !== 'object' || !d.t || d.t.indexOf('BR_') !== 0) return;
      if (d.t === 'BR_READY') { childWin = e.source; return; }
      if (!childWin && e.source && e.source !== window) childWin = e.source;
      if (d.t === 'BR_BET') {
        if (d.balance != null) lastBalance = d.balance;
        recordBet(d.betID, Number(d.mult) || 0, Number(d.bet) || 0, Number(d.payout) || 0, !!d.isHit, d.balance);
        return;
      }
      if (d.t === 'BR_429') { rateLimited++; return; }
      if (d.t === 'BR_ERR') { stopSpam(d.msg); return; }
      if (d.t === 'BR_HIT') {
        stopSpam('🎯 HIT! ×' + (Number(d.mult) || 0).toFixed(2) + '  —  Bet #' + d.betID + '  (Payout: ' + fmtD(Number(d.payout) || 0) + ')', true);
        return;
      }
      if (d.t === 'BR_STOPPED') { if (running) stopSpam(null); return; }
    });
    var probeTimer = setInterval(function () {
      if (childWin) { clearInterval(probeTimer); return; }
      sendToChild({ t: 'BR_PROBE' });
    }, 1000);
  }

})();
