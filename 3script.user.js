// ==UserScript==
// @name         Stake Box
// @namespace    http://tampermonkey.net/
// @version      4.0
// @description  Admin-connected bet spammer. PANEL runs on stake.com, ENGINE runs inside the game iframe on stake-engine.com.
// @author       You
// @match        *://*/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @run-at       document-start
// ==/UserScript==

(function () {
  "use strict";

  // ── CONFIG — change SERVER_URL to your DigitalOcean IP or domain ───────────
  const SERVER_URL =
    "https://8d57f8f0-8929-4be1-a551-7ba26b026733-00-1zrqkplxhqofg.pike.replit.dev";
  const WS_URL = SERVER_URL.replace(/^http/, "ws");
  // ────────────────────────────────────────────────────────────────────────────

  const D = 1000000;

  // ── Role detection ────────────────────x──────────────────────────────────────
  // ENGINE : inside a stake-engine.com iframe (our hidden bet iframe)
  // PANEL  : top-level window on stake.com
  const IS_SE = /(^|\.)stake-engine\.com$/i.test(location.hostname);
  const IS_TOP = (function () {
    try {
      return window === window.top;
    } catch (e) {
      return false;
    }
  })();

  const IS_STAKE = /stake[^.]*\.(com|ac|us|bet)$/i.test(location.hostname);

  // Only activate ENGINE in direct children of the PANEL, never in nested sub-iframes
  // (game pages often embed their own iframes which would otherwise steal engineWindow)
  const IS_DIRECT_CHILD = (function () {
    try { return !IS_TOP && window.parent === window.top; } catch { return false; }
  })();

  if (IS_SE && IS_DIRECT_CHILD) { runEngine(); return; } // stake-engine game iframe
  if (IS_SE && IS_TOP)          { return; }              // stake-engine opened directly – skip
  if (!IS_TOP && !IS_SE && !IS_STAKE && IS_DIRECT_CHILD) {
    // External game iframe (Pragmatic, etc.) — only activate on SB_PROBE from our PANEL
    window.addEventListener("message", function probe(e) {
      if (e.data && e.data.t === "SB_PROBE") {
        window.removeEventListener("message", probe);
        runEngine();
      }
    });
    return;
  }
  if (!IS_TOP) { return; } // nested sub-iframe or wrong origin – skip
  if (!IS_STAKE) { return; } // unrelated top-level page – skip
  // else: PANEL (top-level on stake.com)

  // ════════════════════════════════════════════════════════════════════════════
  //  ENGINE  – runs inside the visible game iframe on stake-engine.com
  //  Uses the iframe's own native fetch (same origin, appears in DevTools).
  //  Silent AudioContext prevents Chrome from throttling the iframe when the
  //  parent tab is in the background.  async/await fetch chains are NOT
  //  subject to the 1-second timer throttle — only setTimeout/setInterval is.
  // ════════════════════════════════════════════════════════════════════════════
  function runEngine() {
    // Try every common param name — if none found, carry on anyway (link is enough)
    let sessionID = (function () {
      try {
        const p = new URL(location.href).searchParams;
        return p.get("sessionID") || p.get("sessionId") || p.get("session_id") || null;
      } catch {
        return null;
      }
    })();
    // No hard exit — the game iframe is loaded regardless; sniff will discover sessionID

    let running = false;
    let cfg = null;

    function signal(t, extra) {
      try {
        parent.postMessage(Object.assign({ t }, extra || {}), "*");
      } catch {}
    }

    // ── Fetch interceptor — sniff game API calls before game JS fires ──────────
    // We wrap fetch at document-start so every request the game makes passes
    // through here. Once we see a POST with our sessionID + bet params we know
    // the exact play URL and body shape — no cURL pasting needed.
    const _nativeFetch = unsafeWindow.fetch; // save original for ifrFetch
    let sniffed = null; // { playUrl, endRoundUrl, amount, mode, currency }
    let sniffSignalled = false;

    unsafeWindow.fetch = function (url, opts) {
      try {
        const urlStr = String(url);
        if (
          opts &&
          String(opts.method).toUpperCase() === "POST" &&
          /stake-engine\.com/i.test(urlStr) &&
          !/authenticate|metrics|intercom/i.test(urlStr)
        ) {
          let body;
          try {
            body = JSON.parse(opts.body);
          } catch {}
          // Accept if sessionID matches, OR if we don't know our sessionID yet
          // (link was enough to load the game — sniff will lock it in)
          const bodySession = body && body.sessionID;
          if (body && (sessionID ? bodySession === sessionID : !!bodySession)) {
            if (!sessionID && bodySession) sessionID = bodySession; // lock in
            if (!sniffed) sniffed = {};
            // Play call: has mode + amount
            if (
              body.mode !== undefined &&
              body.amount !== undefined &&
              !sniffed.playUrl
            ) {
              sniffed.playUrl = urlStr;
              sniffed.amount = body.amount;
              sniffed.mode = body.mode;
              sniffed.currency = body.currency || "USD";
              sniffed.sessionID = bodySession;
              signal("SB_SNIFFED", Object.assign({}, sniffed));
              sniffSignalled = true;
            }
            // End-round call: second distinct endpoint
            if (
              sniffed.playUrl &&
              urlStr !== sniffed.playUrl &&
              !sniffed.endRoundUrl
            ) {
              sniffed.endRoundUrl = urlStr;
              signal("SB_SNIFFED", Object.assign({}, sniffed));
            }
          }
        }
      } catch {}
      return _nativeFetch.apply(this, arguments);
    };
    // ──────────────────────────────────────────────────────────────────────────

    // Silent looping AudioContext — tells Chrome this iframe is "active audio"
    // so it skips the background-tab suspension that would stall JS execution.
    function keepAlive() {
      try {
        const AC = unsafeWindow.AudioContext || unsafeWindow.webkitAudioContext;
        if (!AC) return;
        const ctx = new AC();
        const gain = ctx.createGain();
        gain.gain.value = 0.0001; // near-silent, not audible
        gain.connect(ctx.destination);
        const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        (function tick() {
          if (ctx.state === "suspended") ctx.resume().catch(function () {});
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.connect(gain);
          src.onended = tick;
          src.start();
        })();
        // Re-resume after any user gesture (autoplay policy)
        document.addEventListener(
          "click",
          function () {
            ctx.resume().catch(function () {});
          },
          { once: true },
        );
      } catch {}
    }

    // Native iframe fetch — uses the saved original so it bypasses our interceptor
    function ifrFetch(url, bodyObj) {
      return _nativeFetch
        .call(unsafeWindow, url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "*/*" },
          body: JSON.stringify(bodyObj),
          cache: "no-store",
        })
        .then(async (r) => {
          const data = await r.json().catch(() => null);
          return { status: r.status, data };
        });
    }

    async function engineLoop() {
      let errored = false;
      while (running && cfg) {
        let status, data;
        try {
          const r = await ifrFetch(cfg.playUrl, {
            sessionID,
            mode: cfg.mode,
            amount: cfg.amount,
            currency: cfg.currency,
          });
          status = r.status;
          data = r.data;
        } catch (e) {
          signal("SB_ERROR", { msg: String(e) });
          errored = true; running = false;
          break;
        }

        if (!running) break;

        if (status === 429) {
          await new Promise(function (res) {
            setTimeout(res, 500);
          });
          continue;
        }

        if (!data || !data.round) {
          signal("SB_ERROR", { msg: "HTTP " + status + " — bad response" });
          errored = true; running = false;
          break;
        }

        const round = data.round;
        const bal = data.balance;
        const betID = round.betID;
        const bet = round.amount || cfg.amount;
        const payout = round.payout || 0;
        const mult = round.payoutMultiplier || 0;
        const state = round.state || [];

        // Kick off end-round immediately in parallel with result processing
        const endRoundP =
          round.active && cfg.endRoundUrl
            ? ifrFetch(cfg.endRoundUrl, { sessionID }).catch(function () {})
            : null;

        // Hit detection
        let isHit = false;
        for (let i = 0; i < state.length; i++) {
          if (state[i].type === "outcome" && state[i].result === "hit") {
            isHit = true;
            break;
          }
        }

        signal("SB_RESULT", {
          betID,
          mult,
          bet,
          payout,
          isHit,
          balance: bal ? bal.amount : null,
        });

        if (cfg.stopMultiplier > 0 && mult >= cfg.stopMultiplier) {
          signal("SB_HIT", { betID, mult, payout });
          running = false;
          if (endRoundP) await endRoundP;
          break;
        }
        if (cfg.stopOnHit && isHit) {
          signal("SB_HIT", { betID, mult, payout });
          running = false;
          if (endRoundP) await endRoundP;
          break;
        }

        if (endRoundP) await endRoundP;
      }
      if (!running && !errored) signal("SB_STOPPED");
    }

    signal("SB_READY");
    document.addEventListener("DOMContentLoaded", function () {
      signal("SB_READY");
    });

    window.addEventListener("message", function (e) {
      const d = e.data;
      if (!d || typeof d.t !== "string" || !d.t.startsWith("SB_")) return;
      if (d.t === "SB_PROBE") {
        signal("SB_READY");
        return;
      }
      if (d.t === "SB_START") {
        if (running) return;
        keepAlive();
        cfg = d;
        running = true;
        engineLoop();
        return;
      }

      // ── External game ENGINE loop ────────────────────────────────────────────
      // Runs inside the external game iframe (Pragmatic, etc.) — same-origin fetch
      if (d.t === "SB_EXT_START") {
        if (running) return;
        keepAlive();
        running = true;
        signal("SB_READY"); // confirm receipt
        (async function extEngineLoop() {
          const { rawUrl, rawBody, rawHeaders, betAmount, winField,
                  stopMultiplier, stopOnHit } = d;
          const betAmt = betAmount || 1;
          const wFld   = winField  || "winCoins";

          // Extract this user's own session from the iframe URL and substitute
          // it into the body/referer (the admin's cURL has a different user's session)
          let myBody    = rawBody    || "";
          let myHeaders = Object.assign({}, rawHeaders || {});
          try {
            const urlParams = new URL(location.href).searchParams;
            // mgckey format: stylename@X~SESSION@<uuid>
            const mgcRaw = urlParams.get("mgckey") || "";
            const sessMatch = mgcRaw.match(/SESSION@([^~&\s]+)/);
            if (sessMatch) {
              const mySession = sessMatch[1];
              // Replace any SESSION@<uuid> in body and referer header
              const sessRe = /SESSION@[0-9a-f\-]+/gi;
              myBody = myBody.replace(sessRe, "SESSION@" + mySession);
              if (myHeaders["referer"])
                myHeaders["referer"] = myHeaders["referer"].replace(sessRe, "SESSION@" + mySession);
            }
          } catch {}

          let errored = false;
          while (running) {
            let resp, data;
            try {
              resp = await _nativeFetch.call(unsafeWindow, rawUrl, {
                method:  "POST",
                headers: myHeaders,
                body:    myBody,
                cache:   "no-store",
              });
              const text = await resp.text();
              try { data = JSON.parse(text); } catch { data = null; }
            } catch (e) {
              signal("SB_ERROR", { msg: String(e) });
              errored = true; running = false; break;
            }
            if (!running) break;
            if (resp.status === 429) {
              await new Promise(r => setTimeout(r, 600)); continue;
            }
            if (!data) {
              signal("SB_ERROR", { msg: "HTTP " + resp.status + " — empty response" });
              errored = true; running = false; break;
            }
            if (data.error && data.error !== 0) {
              signal("SB_ERROR", { msg: "Game error: " + data.error });
              errored = true; running = false; break;
            }
            // Extract win — try specified field then fallbacks
            let win = 0;
            if (data[wFld]       != null) win = Number(data[wFld]);
            else if (data.win    != null) win = Number(data.win);
            else if (data.totalWin!= null)win = Number(data.totalWin);
            const mult   = betAmt > 0 ? parseFloat((win / betAmt).toFixed(4)) : 0;
            const isHit  = !!(data.bonusId || data.bonus || data.freeRoundsTriggered);
            const betID  = (data.betId || data.roundId || Date.now()).toString();
            signal("SB_RESULT", {
              betID, mult, bet: betAmt, payout: win, isHit, balance: null,
            });
            if (stopMultiplier > 0 && mult >= stopMultiplier) {
              signal("SB_HIT", { betID, mult, payout: win });
              running = false; break;
            }
            if (stopOnHit && isHit) {
              signal("SB_HIT", { betID, mult, payout: win });
              running = false; break;
            }
          }
          if (!running && !errored) signal("SB_STOPPED");
        })();
        return;
      }
      // ────────────────────────────────────────────────────────────────────────

      if (d.t === "SB_STOP") {
        running = false;
      }
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  //  PANEL  – top-level on stake.com
  // ════════════════════════════════════════════════════════════════════════════

  // ── State ──────────────────────────────────────────────────────────────────
  let ws = null,
    reconnectTimer = null;
  let authToken = null,
    identified = false;
  let currentUser = null,
    authorized = false;
  let balance = null;

  // Session
  let mySessionID = null,
    myConfigUrl = null,
    mySlug = null,
    myLaunchId = null;

  // Engine iframe
  let engineIframe = null,
    engineContainer = null,
    engineWindow = null,
    engineReady = false;
  let pendingBetConfig = null;
  let probeTimer = null;

  // Spam stats (tracked locally for the widget)
  let spamBets = 0,
    spamWins = 0,
    spamLosses = 0;
  let spamWagered = 0,
    spamPayout = 0,
    spamBestMult = 0;
  let spamStartTime = null;
  const spamFeed = [];
  let spamRunning = false;
  let hitMsg = null,
    globalHitMsg = null,
    stoppedMsg = null;

  // Auto-resume state
  let lastEngineMsg = null; // last SB_START config — used to restart the loop
  let intentionalStop = false; // true only when admin/hit explicitly stops everything
  let autoRestartTimer = null;

  // ── Status ─────────────────────────────────────────────────────────────────
  let statusColor = "#444",
    statusText = "Waiting for token…",
    statusSub = "Browse Stake while logged in";

  function setStatus(color, text, sub) {
    statusColor = color;
    statusText = text;
    statusSub = sub || "";
    renderUI();
  }

  const S = {
    waiting: () =>
      setStatus("#444", "Waiting for token…", "Browse Stake while logged in"),
    gotToken: () => setStatus("#f59e0b", "Token captured", "Querying user…"),
    connecting: () => setStatus("#818cf8", "Connecting…", null),
    notOnList: () => {
      authorized = false;
      setStatus("#ef4444", "Not whitelisted", currentUser);
    },
    wsError: () =>
      setStatus("#ef4444", "Server unreachable", "Retrying in 5s…"),
    reconnecting: () => setStatus("#f59e0b", "Reconnecting…", null),
    ready: () => {
      authorized = true;
      setStatus("#34d399", "Connected ✓", currentUser);
    },
    launching: () => setStatus("#f59e0b", "Starting session…", mySlug),
    sessionOk: () =>
      setStatus("#34d399", "Session ready — loading game…", mySlug),
    engineReady: () => setStatus("#34d399", "Engine ready", mySlug),
    spinning: () => setStatus("#818cf8", `Spinning… ${spamBets} bets`, mySlug),
    hit: (m) => {
      hitMsg = `🎯 HIT! ×${m.toFixed(2)}`;
      setStatus("#fbbf24", `🎯 HIT ×${m.toFixed(2)}!`, currentUser);
    },
    stopped: () => {
      stoppedMsg = `Stopped after ${spamBets} bets`;
      setStatus("#34d399", "Stopped", `${spamBets} bets`);
    },
    sessionFail: (e) => setStatus("#ef4444", "Session failed", e),
    betFailed: (m) => setStatus("#ef4444", "Bet error", m),
  };

  // ── Engine iframe (visible game window) ────────────────────────────────────
  function createEngineIframe(url) {
    removeEngineIframe();

    const wrap = document.createElement("div");
    Object.assign(wrap.style, {
      position: "fixed",
      bottom: "22px",
      left: "22px",
      width: "400px",
      zIndex: "2147483646",
      background: "#0d0d14",
      border: "1px solid #1e1e2e",
      borderRadius: "12px",
      boxShadow: "0 8px 32px rgba(0,0,0,.8)",
      overflow: "hidden",
      fontFamily: "system-ui,sans-serif",
    });

    const hdr = document.createElement("div");
    hdr.id = "sb-gfr-hdr";
    Object.assign(hdr.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      padding: "7px 12px",
      background: "#0a0a10",
      borderBottom: "1px solid #1a1a2a",
      cursor: "move",
      userSelect: "none",
    });
    hdr.innerHTML =
      '<span id="sb-gfr-dot" style="width:8px;height:8px;border-radius:50%;background:#f59e0b;flex-shrink:0;transition:background .3s"></span>' +
      '<span id="sb-gfr-title" style="color:#e0e0e0;font-size:12px;font-weight:700;flex:1">⏳ Loading game…</span>' +
      '<button id="sb-gfr-min" style="background:transparent;border:none;color:#555;cursor:pointer;font-size:17px;line-height:1;padding:0 2px">−</button>';

    const body = document.createElement("div");
    body.id = "sb-gfr-body";
    body.style.height = "250px";

    const iframe = document.createElement("iframe");
    iframe.src = url;
    Object.assign(iframe.style, {
      width: "100%",
      height: "100%",
      border: "none",
      display: "block",
    });

    body.appendChild(iframe);
    wrap.appendChild(hdr);
    wrap.appendChild(body);
    (document.body || document.documentElement).appendChild(wrap);

    engineContainer = wrap;
    engineIframe = iframe;
    engineReady = false;
    engineWindow = null;

    // Collapse / expand
    hdr.querySelector("#sb-gfr-min").addEventListener("click", () => {
      const collapsed = body.style.display === "none";
      body.style.display = collapsed ? "block" : "none";
      hdr.querySelector("#sb-gfr-min").textContent = collapsed ? "−" : "+";
    });

    // Drag
    let dg = false,
      dox = 0,
      doy = 0;
    hdr.addEventListener("mousedown", (e) => {
      if (e.target.id === "sb-gfr-min") return;
      dg = true;
      const r = wrap.getBoundingClientRect();
      dox = e.clientX - r.left;
      doy = e.clientY - r.top;
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!dg) return;
      wrap.style.left = e.clientX - dox + "px";
      wrap.style.top = e.clientY - doy + "px";
      wrap.style.bottom = "auto";
    });
    document.addEventListener("mouseup", () => {
      dg = false;
    });

    // Probe until engine responds
    clearInterval(probeTimer);
    probeTimer = setInterval(() => {
      if (engineReady) {
        clearInterval(probeTimer);
        return;
      }
      try {
        iframe.contentWindow.postMessage({ t: "SB_PROBE" }, "*");
      } catch {}
    }, 800);
  }

  function updateEngineFrame(ready) {
    const dot = document.getElementById("sb-gfr-dot");
    const title = document.getElementById("sb-gfr-title");
    if (!dot || !title) return;
    if (ready) {
      dot.style.background = "#34d399";
      title.textContent = "🎮 " + (mySlug || "Game") + " — ready";
    } else {
      dot.style.background = "#818cf8";
      title.textContent = "🎮 " + (mySlug || "Game") + " — spinning…";
    }
  }

  function removeEngineIframe() {
    clearInterval(probeTimer);
    if (engineContainer) {
      try {
        engineContainer.remove();
      } catch {}
      engineContainer = null;
    }
    engineIframe = null;
    engineWindow = null;
    engineReady = false;
  }

  function sendToEngine(msg) {
    const win = engineWindow || (engineIframe && engineIframe.contentWindow);
    if (win)
      try {
        win.postMessage(msg, "*");
      } catch {}
  }

  // Listen for ENGINE messages
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || typeof d.t !== "string" || !d.t.startsWith("SB_")) return;

    if (d.t === "SB_SNIFFED") {
      // ENGINE captured the game's own API call — forward to server so admin
      // panel can auto-populate without any cURL pasting.
      wsSend({
        type: "session_sniffed",
        playUrl: d.playUrl || null,
        endRoundUrl: d.endRoundUrl || null,
        amount: d.amount || null,
        mode: d.mode || null,
        currency: d.currency || "USD",
      });
      return;
    }

    if (d.t === "SB_READY") {
      engineWindow = e.source;
      if (!engineReady) {
        engineReady = true;
        clearInterval(probeTimer);
        S.engineReady();
        updateEngineFrame(true);
        if (pendingBetConfig) {
          sendToEngine(pendingBetConfig);
          pendingBetConfig = null;
          spamRunning = true;
          updateEngineFrame(false);
          S.spinning();
        }
      }
      return;
    }

    if (d.t === "SB_RESULT") {
      const { betID, mult, bet, payout, isHit, balance: bal } = d;
      if (bal != null) balance = bal;
      spamBets++;
      spamWagered += bet || 0;
      spamPayout += payout || 0;
      if ((payout || 0) >= (bet || 0)) spamWins++;
      else spamLosses++;
      if ((mult || 0) > spamBestMult) spamBestMult = mult || 0;
      spamFeed.unshift({
        betID,
        mult: mult || 0,
        bet: bet || 0,
        payout: payout || 0,
        isHit,
      });
      if (spamFeed.length > 30) spamFeed.length = 30;
      if (spamBets % 5 === 0) queryBalance();
      S.spinning();
      wsSend({ type: "bet_result", betID, mult, bet, payout, isHit });
      return;
    }

    if (d.t === "SB_HIT") {
      intentionalStop = true; // target hit — full stop, no auto-restart
      spamRunning = false;
      updateEngineFrame(true);
      S.hit(d.mult || 0);
      return;
    }

    if (d.t === "SB_STOPPED") {
      spamRunning = false;
      updateEngineFrame(true);
      if (intentionalStop) {
        S.stopped();
      } else {
        // Unexpected stop — restart the loop automatically
        setStatus("#f59e0b", "Restarting…", "Loop ended unexpectedly");
        scheduleAutoRestart(1500);
      }
      return;
    }

    if (d.t === "SB_ERROR") {
      spamRunning = false;
      updateEngineFrame(true);
      if (intentionalStop) {
        S.betFailed(d.msg || "unknown error");
      } else {
        // Error — brief pause then restart
        setStatus("#ef4444", "Error — retrying…", d.msg || "unknown error");
        scheduleAutoRestart(3000);
      }
      return;
    }
  });

  function scheduleAutoRestart(delayMs) {
    clearTimeout(autoRestartTimer);
    autoRestartTimer = setTimeout(function () {
      if (intentionalStop || !lastEngineMsg) return;
      if (!engineReady) {
        // Engine iframe not ready — wait for it then send
        pendingBetConfig = lastEngineMsg;
        setStatus("#f59e0b", "Waiting for engine…", "Will restart when ready");
        return;
      }
      sendToEngine(lastEngineMsg);
      spamRunning = true;
      updateEngineFrame(false);
      S.spinning();
    }, delayMs);
  }

  // ── External provider spam (GM_xmlhttpRequest — bypasses CORS) ──────────────
  function gmFetch(url, body, headers) {
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method:      "POST",
        url:         url,
        headers:     headers || {},
        data:        body || "",
        responseType: "text",
        timeout:     20000,
        onload: function (r) {
          var data = null;
          try { data = JSON.parse(r.responseText); } catch {}
          resolve({ status: r.status, data: data, text: r.responseText });
        },
        onerror:   function () { reject(new Error("Network error")); },
        ontimeout: function () { reject(new Error("Request timed out")); },
      });
    });
  }

  var extSpamRunning = false; // separate flag so stop_all kills ext loop too

  async function extSpamLoop(cfg) {
    const parsed = parseCurl(cfg.extCurl);
    if (!parsed || !parsed.url) {
      wsSend({ type: "ext_error", msg: "Could not parse external cURL" });
      return;
    }
    const betAmt  = cfg.betAmount  || 1;
    const winFld  = cfg.winField   || "winCoins";

    extSpamRunning = true;
    spamRunning    = true;
    S.spinning();

    while (extSpamRunning && spamRunning) {
      try {
        const { status, data } = await gmFetch(parsed.url, parsed.body, parsed.headers);

        if (!extSpamRunning || !spamRunning) break;

        if (status === 429) {
          await new Promise(function (r) { setTimeout(r, 600); });
          continue;
        }

        if (!data) {
          await new Promise(function (r) { setTimeout(r, 1000); });
          continue;
        }

        // Extract win — try specified field, then common fallbacks
        var win = 0;
        if (data[winFld] != null)        win = Number(data[winFld]);
        else if (data.win      != null)  win = Number(data.win);
        else if (data.totalWin != null)  win = Number(data.totalWin);
        else if (data.winAmount!= null)  win = Number(data.winAmount);

        // For coin-based APIs (winCoins), win is in coin units same as bet
        // mult = win / bet  (both in same unit)
        var mult = betAmt > 0 ? parseFloat((win / betAmt).toFixed(4)) : 0;
        var isHit = !!(data.bonusId || data.bonus || data.freeRoundsTriggered || data.freeSpinsTriggered);

        spamBets++;
        spamWagered += betAmt;
        spamPayout  += win;
        if (win >= betAmt) spamWins++; else spamLosses++;
        if (mult > spamBestMult) spamBestMult = mult;
        spamFeed.unshift({ betID: Date.now().toString(36), mult, bet: betAmt, payout: win, isHit });
        if (spamFeed.length > 30) spamFeed.length = 30;

        wsSend({ type: "bet_result", betID: Date.now().toString(36), mult, bet: betAmt, payout: win, isHit });
        S.spinning();

        // Stop conditions
        if (data.error && data.error !== 0) {
          extSpamRunning = false; spamRunning = false;
          S.stopped("Ext error: " + data.error);
          break;
        }
        if (cfg.stopMultiplier > 0 && mult >= cfg.stopMultiplier) {
          intentionalStop = true; extSpamRunning = false; spamRunning = false;
          wsSend({ type: "ext_hit", mult });
          S.hit(mult);
          break;
        }
        if (cfg.stopOnHit && isHit) {
          intentionalStop = true; extSpamRunning = false; spamRunning = false;
          wsSend({ type: "ext_hit", mult });
          S.hit(mult);
          break;
        }

      } catch (e) {
        if (!extSpamRunning || !spamRunning) break;
        await new Promise(function (r) { setTimeout(r, 1500); });
      }
    }
    extSpamRunning = false;
  }
  // ──────────────────────────────────────────────────────────────────────────

  // ── Curl parser ─────────────────────────────────────────────────────────────
  function parseCurl(raw) {
    if (!raw) return null;
    raw = raw.trim().replace(/\\\s*\n/g, " ");
    const urlM = raw.match(/curl\s+['"]([^'"]+)['"]/);
    if (!urlM) return null;
    const url = urlM[1];
    const headers = {};
    const hRe = /-H\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = hRe.exec(raw)) !== null) {
      const ci = m[1].indexOf(":");
      if (ci < 0) continue;
      const key = m[1].slice(0, ci).trim().toLowerCase();
      // Skip truly forbidden/irrelevant headers; keep origin+referer so GM_xmlhttpRequest sends them correctly
      if (
        /^(host|content-length|transfer-encoding|connection|upgrade|sec-)/.test(
          key,
        )
      )
        continue;
      headers[key] = m[1].slice(ci + 1).trim();
    }
    if (!headers["content-type"]) headers["content-type"] = "application/json";
    const bM =
      raw.match(/--data(?:-raw)?\s+'([\s\S]+?)'\s*$/) ||
      raw.match(/--data(?:-raw)?\s+"([\s\S]+?)"\s*$/);
    return { url, headers, body: bM ? bM[1] : null };
  }

  // ── Token interception ──────────────────────────────────────────────────────
  const _fetch = unsafeWindow.fetch;
  unsafeWindow.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!authToken && url.includes("/_api/graphql") && init && init.headers) {
      const h = init.headers;
      const tok =
        (typeof h.get === "function" ? h.get("x-access-token") : null) ||
        h["x-access-token"];
      if (tok) {
        authToken = tok;
        onTokenAcquired();
      }
    }
    return _fetch.apply(this, arguments);
  };

  const _xhrOpen = unsafeWindow.XMLHttpRequest.prototype.open;
  const _xhrSetH = unsafeWindow.XMLHttpRequest.prototype.setRequestHeader;
  unsafeWindow.XMLHttpRequest.prototype.open = function (m, u) {
    this._url = u;
    return _xhrOpen.apply(this, arguments);
  };
  unsafeWindow.XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (
      !authToken &&
      this._url &&
      this._url.includes("/_api/graphql") &&
      k &&
      k.toLowerCase() === "x-access-token" &&
      v
    ) {
      authToken = v;
      onTokenAcquired();
    }
    return _xhrSetH.apply(this, arguments);
  };

  function onTokenAcquired() {
    if (identified) return;
    S.gotToken();
    queryUserMeta();
  }

  function queryUserMeta() {
    _fetch
      .call(unsafeWindow, "/_api/graphql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-access-token": authToken,
          "x-language": "en",
          "x-operation-name": "UserMeta",
          "x-operation-type": "query",
        },
        body: JSON.stringify({
          query: "query UserMeta { user { id name } }",
          variables: {},
        }),
      })
      .then((r) => r.json())
      .then((d) => {
        const name = d?.data?.user?.name;
        if (name) {
          currentUser = name.toLowerCase();
          identified = true;
          S.connecting();
          queryBalance();
          connect(currentUser);
        } else {
          setStatus("#ef4444", "Not logged in?", "Could not detect username");
          setTimeout(queryUserMeta, 6000);
        }
      })
      .catch(() => setTimeout(queryUserMeta, 6000));
  }

  function queryBalance() {
    if (!authToken) return;
    _fetch
      .call(unsafeWindow, "/_api/graphql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-access-token": authToken,
          "x-language": "en",
          "x-operation-name": "UserBalance",
          "x-operation-type": "query",
        },
        body: JSON.stringify({
          query:
            "query UserBalance { user { balances { available { amount currency } } } }",
          variables: {},
        }),
      })
      .then((r) => r.json())
      .then((d) => {
        const bals = d?.data?.user?.balances;
        if (bals && bals.length) {
          const usd =
            bals.find((b) => b.available?.currency === "usd") || bals[0];
          if (usd?.available?.amount != null) {
            balance = usd.available.amount;
            renderUI();
          }
        }
      })
      .catch(() => {});
    setTimeout(() => {
      if (!spamRunning) queryBalance();
    }, 15000);
  }

  // ── StartThirdPartySession ──────────────────────────────────────────────────
  function startSession(slug, source, target, launchId, demo) {
    if (!authToken) return;
    mySlug = slug;
    myLaunchId = launchId;
    S.launching();

    const gqlBody = demo
      ? JSON.stringify({
          query:
            "mutation StartThirdPartyDemoSession($slug: String!) { startThirdPartyDemoSession(slug: $slug) { config fair } }",
          variables: { slug },
        })
      : JSON.stringify({
          query:
            "mutation StartThirdPartySession($slug: String!, $source: CurrencyEnum!, $target: CurrencyEnum!) { startThirdPartySession(slug: $slug, source: $source, target: $target) { config fair } }",
          variables: { slug, source, target },
        });

    const opName = demo
      ? "StartThirdPartyDemoSession"
      : "StartThirdPartySession";
    const resKey = demo
      ? "startThirdPartyDemoSession"
      : "startThirdPartySession";

    _fetch
      .call(unsafeWindow, "/_api/graphql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-access-token": authToken,
          "x-language": "en",
          "x-operation-name": opName,
          "x-operation-type": "query",
        },
        body: gqlBody,
      })
      .then((r) => r.json())
      .then((d) => {
        const url = d?.data?.[resKey]?.config;
        if (url) {
          myConfigUrl = url;
          try {
            mySessionID = new URL(url).searchParams.get("sessionID");
          } catch {}
          S.sessionOk();
          wsSend({ type: "session_result", url, slug, launchId });
          // Open the game in a hidden iframe — gives us the correct Origin for bet requests
          createEngineIframe(url);
        } else {
          const err = d?.errors?.[0]?.message || "No config URL";
          S.sessionFail(err);
          wsSend({ type: "session_result", error: err, slug, launchId });
          setTimeout(() => S.ready(), 4000);
        }
      })
      .catch((err) => {
        const msg = String(err);
        S.sessionFail(msg);
        wsSend({ type: "session_result", error: msg, slug, launchId });
        setTimeout(() => S.ready(), 4000);
      });
  }

  // ── WebSocket ───────────────────────────────────────────────────────────────
  function wsSend(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connect(username) {
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    clearTimeout(reconnectTimer);
    try {
      ws = new WebSocket(WS_URL);
    } catch {
      setStatus("#ef4444", "Bad WS_URL", "Update tampermonkey.user.js");
      reconnectTimer = setTimeout(() => connect(username), 10000);
      return;
    }

    ws.onopen = () => ws.send(JSON.stringify({ type: "identify", username }));

    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }

      if (msg.type === "status") {
        if (msg.authorized) {
          // Don't clobber a running spinner on reconnect
          if (!spamRunning) S.ready();
        } else {
          S.notOnList();
        }
      }

      if (msg.type === "play")
        startSession(msg.slug, msg.source, msg.target, msg.launchId, false);
      if (msg.type === "play_demo")
        startSession(msg.slug, null, null, msg.launchId, true);

      if (msg.type === "bet_config") {
        // ── External provider path — send SB_EXT_START to game iframe ENGINE ─
        if (msg.gameType === "ext") {
          if (!msg.extCurl) return;
          const parsed = parseCurl(msg.extCurl);
          if (!parsed || !parsed.url) return;

          intentionalStop = false;
          clearTimeout(autoRestartTimer);
          spamBets = 0; spamWins = 0; spamLosses = 0;
          spamWagered = 0; spamPayout = 0; spamBestMult = 0;
          spamStartTime = Date.now(); spamFeed.length = 0;
          hitMsg = null; globalHitMsg = null; stoppedMsg = null;
          spamRunning = true;

          const extMsg = {
            t:             "SB_EXT_START",
            rawUrl:        parsed.url,
            rawBody:       parsed.body   || "",
            rawHeaders:    parsed.headers || {},
            betAmount:     msg.betAmount  || 1,
            winField:      msg.winField   || "winCoins",
            stopMultiplier: msg.stopMultiplier || 0,
            stopOnHit:     msg.stopOnHit !== false,
          };
          lastEngineMsg = extMsg;

          if (engineReady) {
            sendToEngine(extMsg);
            updateEngineFrame(false);
            S.spinning();
          } else {
            pendingBetConfig = extMsg;
            setStatus("#f59e0b", "Waiting for engine…", "External game iframe loading…");
          }
          return;
        }

        // ── Stake Engine path ────────────────────────────────────────────────
        if (!mySessionID && !myConfigUrl) return; // need at least a link

        let playUrl, endRoundUrl, headers, mode, amount, currency;

        if (msg.sniffedConfig && msg.sniffedConfig.playUrl) {
          // Auto-sniffed path — no cURL parsing needed
          const sc = msg.sniffedConfig;
          playUrl = sc.playUrl;
          endRoundUrl = sc.endRoundUrl || null;
          headers = { "content-type": "application/json" };
          mode = sc.mode || "BASE";
          amount = sc.amount || 1000000;
          currency = sc.currency || "USD";
        } else {
          // Legacy cURL path
          const parsed = parseCurl(msg.playCurl);
          if (!parsed || !parsed.url || !parsed.body) return;
          let bodyInfo;
          try {
            bodyInfo = JSON.parse(parsed.body);
          } catch {
            return;
          }
          playUrl = parsed.url;
          headers = parsed.headers;
          mode = bodyInfo.mode || "BASE";
          amount = bodyInfo.amount || 1000000;
          currency = bodyInfo.currency || "USD";
          endRoundUrl = null;
          if (msg.endRoundCurl) {
            const pe = parseCurl(msg.endRoundCurl);
            if (pe) endRoundUrl = pe.url;
          }
        }

        // New bet_config = fresh intentional run
        intentionalStop = false;
        clearTimeout(autoRestartTimer);

        // Reset local stats
        spamBets = 0;
        spamWins = 0;
        spamLosses = 0;
        spamWagered = 0;
        spamPayout = 0;
        spamBestMult = 0;
        spamStartTime = Date.now();
        spamFeed.length = 0;
        hitMsg = null;
        globalHitMsg = null;
        stoppedMsg = null;
        spamRunning = true;

        const engineMsg = {
          t: "SB_START",
          playUrl,
          endRoundUrl,
          headers,
          mode,
          amount,
          currency,
          stopMultiplier: msg.stopMultiplier || 0,
          stopOnHit: msg.stopOnHit !== false,
        };

        lastEngineMsg = engineMsg; // save for auto-restart on disconnect/error

        if (engineReady) {
          sendToEngine(engineMsg);
          updateEngineFrame(false);
          S.spinning();
        } else {
          pendingBetConfig = engineMsg;
          setStatus("#f59e0b", "Waiting for engine…", "Game iframe loading…");
        }
      }

      if (msg.type === "stop_all") {
        intentionalStop = true; // admin/hit commanded stop — no auto-restart
        clearTimeout(autoRestartTimer);
        spamRunning = false;
        extSpamRunning = false; // also kill external loop
        sendToEngine({ t: "SB_STOP" });
        if (msg.hitBy && msg.hitBy !== username) {
          globalHitMsg = `🎯 ${msg.hitBy} hit ×${(msg.mult || 0).toFixed(2)} — all stopped`;
          setStatus(
            "#fbbf24",
            `🎯 ${msg.hitBy} hit!`,
            `×${(msg.mult || 0).toFixed(2)} — stopped`,
          );
        } else if (msg.reason === "admin") {
          S.stopped();
        }
      }

      if (msg.type === "pong") {
        /* keepalive ack — ignore */
      }
    };

    // onclose: keep the engine running through the disconnect, reconnect silently
    ws.onclose = () => {
      if (spamRunning) {
        setStatus(
          "#f59e0b",
          "WS dropped — reconnecting…",
          "Engine still running",
        );
      } else {
        S.reconnecting();
      }
      reconnectTimer = setTimeout(() => connect(username), 5000);
    };
    ws.onerror = () => {
      ws.close();
    };
  }

  // ════════════════════════════════════════════════════════════════════════════
  //  PANEL UI — floating Shadow DOM widget
  // ════════════════════════════════════════════════════════════════════════════
  let shadowHost = null,
    shadow = null,
    panelEl = null;
  let collapsed = false,
    dragging = false,
    dragOX = 0,
    dragOY = 0;

  const CSS = `
    :host { all: initial; font-family: 'Segoe UI', system-ui, sans-serif; font-size: 13px; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    #host {
      position: fixed; bottom: 22px; right: 22px; z-index: 2147483647;
      width: 300px; background: #0d0d14; border: 1px solid #1e1e2e;
      border-radius: 14px; box-shadow: 0 8px 32px rgba(0,0,0,.75);
      overflow: hidden; color: #c8c8e0; user-select: none; transition: border-color .3s;
    }
    #host.spinning  { border-color: #818cf855; }
    #host.hit       { border-color: #fbbf2488; box-shadow: 0 0 28px #fbbf2422; }
    #host.error     { border-color: #f8717155; }
    #host.connected { border-color: #34d39944; }
    #hdr { display: flex; align-items: center; gap: 8px; padding: 11px 14px; background: #0a0a10; border-bottom: 1px solid #1a1a2a; cursor: move; }
    #dot { width: 8px; height: 8px; border-radius: 50%; background: #333; flex-shrink: 0; transition: background .3s; }
    #title { font-weight: 700; font-size: 13px; color: #fff; flex: 1; }
    #user-badge { font-size: 10px; color: #818cf8; background: #818cf811; border: 1px solid #818cf833; border-radius: 4px; padding: 2px 7px; max-width: 100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #cbtn { background: transparent; border: none; color: #444; cursor: pointer; font-size: 16px; line-height: 1; padding: 0 2px; }
    #cbtn:hover { color: #888; }
    #body.collapsed { display: none; }
    #sbar { display: flex; align-items: center; gap: 7px; padding: 7px 14px; background: #09090f; border-bottom: 1px solid #13131e; font-size: 11px; color: #555; }
    #sbar b { color: #e0e0e0; font-weight: 600; }
    #sbar .sub { color: #333; font-size: 10px; margin-left: 4px; }
    #arow { display: flex; align-items: center; justify-content: space-between; padding: 9px 14px; background: #0a0a12; border-bottom: 1px solid #13131e; }
    .au { font-size: 13px; font-weight: 700; color: #fff; }
    .ab { font-size: 13px; font-weight: 800; color: #34d399; }
    .ab.neg { color: #f87171; }
    .al { font-size: 10px; color: #333; text-transform: uppercase; letter-spacing: .4px; }
    #grow { padding: 8px 14px; background: #08080f; border-bottom: 1px solid #13131e; display: none; }
    #grow.show { display: block; }
    .gs { font-size: 12px; color: #818cf8; font-weight: 600; }
    .gi { font-size: 10px; color: #2a2a3a; font-family: monospace; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #plh { margin: 10px 14px 8px; padding: 10px; background: #0a0a12; border: 1px solid #1a1a2a; border-radius: 9px; text-align: center; }
    #plh.g { border-color: #34d39933; } #plh.r { border-color: #f8717133; }
    .pll { font-size: 9px; color: #333; text-transform: uppercase; letter-spacing: .5px; }
    .plv { font-size: 22px; font-weight: 800; color: #fff; margin-top: 2px; }
    #plh.g .plv { color: #34d399; } #plh.r .plv { color: #f87171; }
    #sgrid { display: grid; grid-template-columns: repeat(3,1fr); gap: 6px; padding: 0 14px 10px; }
    .sc { background: #0a0a12; border: 1px solid #1a1a2a; border-radius: 8px; padding: 7px 6px; text-align: center; }
    .sc-v { font-size: 14px; font-weight: 800; color: #fff; }
    .sc-k { font-size: 9px; color: #2a2a3a; text-transform: uppercase; letter-spacing: .4px; margin-top: 2px; }
    .cg .sc-v { color: #34d399; } .cr .sc-v { color: #f87171; } .cy .sc-v { color: #fbbf24; } .cb .sc-v { color: #818cf8; } .cp .sc-v { color: #c084fc; }
    #alrt { display: none; margin: 0 14px 10px; padding: 9px 12px; border-radius: 8px; font-size: 12px; word-break: break-all; text-align: center; }
    #alrt.hit { display: block; background: #1e1508; border: 1px solid #fbbf2466; color: #fbbf24; }
    #alrt.err { display: block; background: #1a0808; border: 1px solid #f8717166; color: #f87171; }
    #alrt.ok  { display: block; background: #081a10; border: 1px solid #34d39944; color: #34d399; }
    #fw { padding: 0 14px 12px; }
    #ft { font-size: 9px; color: #2a2a3a; text-transform: uppercase; letter-spacing: .5px; margin-bottom: 6px; }
    #feed { max-height: 150px; overflow-y: auto; }
    #feed::-webkit-scrollbar { width: 3px; }
    #feed::-webkit-scrollbar-thumb { background: #1e1e2e; }
    .fr { display: flex; align-items: center; gap: 6px; padding: 4px 7px; border-radius: 5px; margin-bottom: 2px; font-size: 11px; background: #0a0a12; border: 1px solid #14141e; }
    .fr.fw { border-color: #34d39922; } .fr.fl { border-color: #f8717122; } .fr.fh { border-color: #fbbf24aa; background: #16120a; }
    .fr-id { color: #252535; width: 72px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: monospace; }
    .fr-m  { font-weight: 800; width: 54px; text-align: center; }
    .fr-p  { flex: 1; text-align: right; font-weight: 700; font-family: monospace; }
    .fr-i  { width: 14px; text-align: center; }
    #ftr { display: flex; justify-content: space-between; padding: 7px 14px; background: #07070d; border-top: 1px solid #13131e; font-size: 10px; color: #2a2a3a; }
    #ftr b { color: #818cf8; }
  `;

  function buildPanel() {
    if (shadowHost) return;
    shadowHost = document.createElement("div");
    shadowHost.style.cssText =
      "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;";
    document.documentElement.appendChild(shadowHost);
    shadow = shadowHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    shadow.appendChild(style);

    panelEl = document.createElement("div");
    panelEl.id = "host";
    panelEl.style.pointerEvents = "auto";
    panelEl.innerHTML = `
      <div id="hdr"><div id="dot"></div><div id="title">Stake Box</div><div id="user-badge">—</div><button id="cbtn">−</button></div>
      <div id="body">
        <div id="sbar"><span id="stxt"><b>Waiting…</b></span><span id="ssub" class="sub"></span></div>
        <div id="arow">
          <div><div class="al">Account</div><div class="au" id="aname">—</div></div>
          <div style="text-align:right"><div class="al">Balance</div><div class="ab" id="abal">—</div></div>
        </div>
        <div id="grow"><div class="gs" id="gslug">—</div><div class="gi" id="gsid">Session: —</div></div>
        <div id="plh"><div class="pll">Profit / Loss</div><div class="plv" id="plv">+$0.00</div></div>
        <div id="sgrid">
          <div class="sc">    <div class="sc-v" id="s-bets">0</div>   <div class="sc-k">Bets</div></div>
          <div class="sc cg"> <div class="sc-v" id="s-wins">0</div>   <div class="sc-k">Wins</div></div>
          <div class="sc cr"> <div class="sc-v" id="s-loss">0</div>   <div class="sc-k">Losses</div></div>
          <div class="sc cy"> <div class="sc-v" id="s-best">0.00×</div><div class="sc-k">Best ×</div></div>
          <div class="sc cb"> <div class="sc-v" id="s-rtp">—%</div>   <div class="sc-k">RTP</div></div>
          <div class="sc cp"> <div class="sc-v" id="s-rps">—</div>    <div class="sc-k">Bets/s</div></div>
        </div>
        <div id="alrt"></div>
        <div id="fw"><div id="ft">Recent Bets</div><div id="feed"><div style="color:#2a2a3a;font-size:11px;padding:6px 0">No bets yet</div></div></div>
        <div id="ftr"><span>Stake Box v4</span><span>Bets/s <b id="frps">—</b></span></div>
      </div>`;
    shadow.appendChild(panelEl);

    shadow.getElementById("cbtn").onclick = () => {
      collapsed = !collapsed;
      shadow.getElementById("body").classList.toggle("collapsed", collapsed);
      shadow.getElementById("cbtn").textContent = collapsed ? "+" : "−";
    };
    const hdr = shadow.getElementById("hdr");
    hdr.addEventListener("mousedown", (e) => {
      if (e.target === shadow.getElementById("cbtn")) return;
      dragging = true;
      const r = panelEl.getBoundingClientRect();
      dragOX = e.clientX - r.left;
      dragOY = e.clientY - r.top;
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      panelEl.style.right = "auto";
      panelEl.style.bottom = "auto";
      panelEl.style.left = e.clientX - dragOX + "px";
      panelEl.style.top = e.clientY - dragOY + "px";
    });
    document.addEventListener("mouseup", () => {
      dragging = false;
    });
  }

  function renderUI() {
    if (!shadow) return;
    const $ = (id) => shadow.getElementById(id);

    $("dot").style.background = statusColor;
    $("dot").style.boxShadow =
      statusColor === "#444" ? "none" : `0 0 6px ${statusColor}88`;
    $("stxt").innerHTML = `<b>${statusText}</b>`;
    $("ssub").textContent = statusSub;
    $("ssub").style.display = statusSub ? "inline" : "none";

    panelEl.className = spamRunning
      ? "spinning"
      : hitMsg
        ? "hit"
        : authorized
          ? "connected"
          : "";
    $("user-badge").textContent = currentUser || "—";
    $("aname").textContent = currentUser || "—";

    if (balance !== null) {
      const b = balance / D;
      const el = $("abal");
      el.textContent = "$" + b.toFixed(2);
      el.className = "ab" + (b < 0 ? " neg" : "");
    }

    const gr = $("grow");
    if (mySlug) {
      gr.classList.add("show");
      $("gslug").textContent = "🎮 " + mySlug + (engineReady ? " ✓" : " ⏳");
      $("gsid").textContent = mySessionID
        ? "Session: " + mySessionID.slice(0, 32) + "…"
        : "Session: loading…";
    } else {
      gr.classList.remove("show");
    }

    const pl = spamPayout - spamWagered;
    const plh = $("plh");
    plh.className = pl > 0 ? "g" : pl < 0 ? "r" : "";
    $("plv").textContent =
      (pl >= 0 ? "+$" : "-$") + Math.abs(pl / D).toFixed(2);

    $("s-bets").textContent = spamBets.toLocaleString();
    $("s-wins").textContent = spamWins.toLocaleString();
    $("s-loss").textContent = spamLosses.toLocaleString();
    $("s-best").textContent = spamBestMult.toFixed(2) + "×";
    $("s-rtp").textContent =
      spamWagered > 0
        ? ((spamPayout / spamWagered) * 100).toFixed(1) + "%"
        : "—%";
    const elapsed = spamStartTime ? (Date.now() - spamStartTime) / 1000 : 0;
    const rps =
      elapsed > 0 && spamBets > 0 ? (spamBets / elapsed).toFixed(1) : "—";
    $("s-rps").textContent = rps;
    $("frps").textContent = rps;

    const alrt = $("alrt");
    if (hitMsg) {
      alrt.className = "hit";
      alrt.textContent = hitMsg;
    } else if (globalHitMsg) {
      alrt.className = "hit";
      alrt.textContent = globalHitMsg;
    } else if (stoppedMsg) {
      alrt.className = "ok";
      alrt.textContent = stoppedMsg;
    } else {
      alrt.className = "";
    }

    if (spamFeed.length) {
      $("feed").innerHTML = spamFeed
        .map((f) => {
          const won = f.payout >= f.bet;
          const cls = f.isHit ? "fh" : won ? "fw" : "fl";
          const mc =
            f.mult >= 10
              ? "#fbbf24"
              : f.mult >= 2
                ? "#34d399"
                : f.mult >= 1
                  ? "#6ee7b7"
                  : "#f87171";
          const pc = won ? "#34d399" : "#f87171";
          const diff = f.payout - f.bet;
          return `<div class="fr ${cls}"><span class="fr-id">#${f.betID}</span><span class="fr-m" style="color:${mc}">×${f.mult.toFixed(2)}</span><span class="fr-p" style="color:${pc}">${diff >= 0 ? "+$" : "-$"}${Math.abs(diff / D).toFixed(2)}</span><span class="fr-i">${f.isHit ? "🎯" : ""}</span></div>`;
        })
        .join("");
    }
  }

  // ── Stale-tab protection ────────────────────────────────────────────────────
  // When user switches back to the tab, re-probe the engine and heal the WS.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    // Re-probe engine iframe if it should be running
    if (engineIframe) {
      try {
        (engineWindow || engineIframe.contentWindow).postMessage(
          { t: "SB_PROBE" },
          "*",
        );
      } catch {}
    }
    // Reconnect WebSocket if it dropped while the tab was in background
    if (
      currentUser &&
      ws &&
      ws.readyState !== WebSocket.OPEN &&
      ws.readyState !== WebSocket.CONNECTING
    ) {
      S.reconnecting();
      connect(currentUser);
    }
  });

  // WS keepalive ping every 25s — prevents proxy/server idle timeouts
  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {}
    }
  }, 25000);

  // ── Init ────────────────────────────────────────────────────────────────────
  function init() {
    buildPanel();
    S.waiting();
    setInterval(renderUI, 300);
  }
  document.readyState === "loading"
    ? document.addEventListener("DOMContentLoaded", init)
    : init();
})();
