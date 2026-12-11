/* Credexon League embed (client API v1). Put this on any page of the brand's website:
 *   <div id="credexon-league"></div>
 *   <script src="https://credexon-league.onrender.com/embed.js" data-brand="nike" async></script>
 * Options:
 *   data-target              id of the box (default "credexon-league"). If there is no such box: a script inside <body>
 *                            puts the widget just before itself; a script in <head> waits for the page, looks again,
 *                            and otherwise adds the widget at the end of <body> (it never goes into <head>).
 *   data-play-url-endpoint   (recommended) a URL on YOUR site, same origin as this page (a path like "/credexon/play-url"
 *                            or a full URL; other origins are refused). When a shopper clicks Play, the widget opens a
 *                            League tab at once and this script POSTs JSON {brand, contestId} to the endpoint with the
 *                            shopper's own cookies. Your server checks its session, calls POST /api/v1/brand/shoppers/token
 *                            and answers JSON {"url": "<the link>"}; any error or no answer in 8 s sends the shopper to
 *                            the League's normal sign-in. Keep the endpoint same-origin only (no open CORS) and refuse
 *                            requests without a JSON Content-Type or from another Origin.
 *   data-play-url            (older) one sign-in link rendered into the page. Still works, but it is used once per page
 *                            load and never renewed; prefer data-play-url-endpoint.
 *   data-open                "tab" (default) opens the League in a new tab on Play; "popup" opens it in a centred
 *                            window about 480x800 (phones open it as a tab), or in a tab if the browser blocks the popup.
 *                            Play while the popup is open reuses that window by name (brought to the front, or sent to
 *                            the Games screen by "Play games"). The sign-in link reaches it the same way in both modes.
 *                            The League is never shown inside this page.
 * Look and layout (each value is checked here and again inside the widget; anything else is ignored with a warning):
 *   data-mode                "auto" (default: the brand's own look from admin → Brand look, background included),
 *                            "light" or "dark" (built-in light or dark cards on a transparent background, keeping the
 *                            brand's accent and button colours, fonts and shapes), to match your page.
 *   data-layout              "full" (default) or "compact": the contest cards only (no title, description or games
 *                            card), smaller and tighter, for sidebars and product pages.
 *   data-contest             a contest id (letters, digits, - and _): show only that contest. When it isn't live the
 *                            widget says so and links to the League.
 *   data-rows                leaderboard rows per contest, a whole number from 3 to 20 (default 3).
 *   The "Rules" and "Powered by Credexon League" links always show.
 * JS: window.CredexonLeague.setPlayUrlProvider(fn) — fn({brand, contestId}) returns the link (or {url}) or a Promise of
 *   it; it is used instead of the endpoint. Pass null to remove it.
 * Single-page apps (React, Vue, Next.js...): load this script WITHOUT data-brand (it then only sets up the API), and
 *   var w = CredexonLeague.mount(el, options)   el: an element or its id. options mirror the data- attributes:
 *       { brand: "nike", playUrlEndpoint: "/credexon/play-url", playUrl: "<older one-time link>", open: "popup",
 *         mode: "dark", layout: "compact", contest: "<contest id>", rows: 5,
 *         getPlayUrl: function ({brand, contestId}) { return link or {url} or a Promise of it } }  (this widget only)
 *   var off = w.on("play_click", function (d) {...})   event types: ready, view, play_click, play_open, play_close, or
 *                                                       "*" for all; off() stops.
 *   w.update({ brand: "apple" })                         changes options (a new brand reloads the widget).
 *   w.destroy()                                          removes the widget and its listener; call it when the view goes.
 *   An app's own code often runs BEFORE this script has loaded (async tags, next/script), so never call the bare
 *   global: wait for it with loadCredexon() (copy it from docs/demo/embed-spa.html; it adds this script if needed and
 *   resolves with window.CredexonLeague once it has loaded), then mount:
 *   React:   useEffect(() => { let w, gone = false;
 *              loadCredexon().then((CL) => { if (!gone) w = CL.mount(ref.current, { brand: "nike" }); });
 *              return () => { gone = true; if (w) w.destroy(); }; }, []);
 *   Vue 3:   let w = null, gone = false;
 *            onMounted(async () => { const CL = await loadCredexon(); if (!gone) w = CL.mount(box.value, { brand: "nike" }); });
 *            onBeforeUnmount(() => { gone = true; if (w) w.destroy(); });
 *   Next.js: the React code in a "use client" component. With <Script src=".../embed.js" /> from next/script, mount
 *            through loadCredexon() (it waits for that script) or from the Script's onReady callback, never straight
 *            from useEffect: next/script adds the script after hydration, usually after useEffect has run.
 *   Full copy-paste examples and a test page: docs/demo/embed-spa.html.
 *   Mounting again into the same element replaces its widget; loading this script twice reuses the first copy.
 * The link is never put in the widget's address; it goes to the widget only by postMessage to its exact origin, and only
 * a link to this League's /auth/verify page is accepted. The shopper taps "Sign me in" once the first time; no tap
 * while already signed in to that League as the same shopper.
 * The widget shows the brand's live contests and leaderboards; "Play" opens the League in a new tab (or popup).
 * Play on a contest opens the League on that contest (/b/<brand>#contest=<id>, also after "Sign me in" while the contest
 * is live; the League checks the id is one of the brand's); "Play games" opens its Games screen (#games).
 * Every widget event goes to on() listeners, to the page as a "credexon:event" DOM event and, if Google Tag Manager is
 * present, to window.dataLayer as credexon_<type> (ready, view, play_click, play_open, play_close). play_open {mode:
 * "tab" or "popup", contestId} is sent when Play opens the League (mode "tab" when a blocked popup fell back to a
 * tab); play_close {mode: "popup"} when that popup is closed (checked once a second; a tab's closing isn't reported).
 * Each widget accepts messages only from its own iframe. */
(function () {
  var s = document.currentScript;
  var CL = window.CredexonLeague = window.CredexonLeague || {};
  if (!CL.mount) {
    if (!s || !s.src) { if (window.console) console.warn("Credexon League: load embed.js with a plain <script src> tag."); return; }
    setUp(CL, new URL(s.src).origin);
  }
  if (s && s.src && s.hasAttribute("data-brand") && CL._auto) CL._auto(s);

  function setUp(CL, scriptOrigin) {
    CL.version = 2;
    CL._origin = scriptOrigin;
    CL._frames = CL._frames || []; // one "tell" function per widget (setPlayUrlProvider re-tells them all)
    CL._mounted = CL._mounted || [];
    if (!CL.setPlayUrlProvider) CL.setPlayUrlProvider = function (fn) {
      CL._provider = typeof fn === "function" ? fn : null;
      for (var i = 0; i < CL._frames.length; i++) CL._frames[i]();
    };
    // Options and the data- attribute each one comes from. New options are added here, checked in clean() and, if the
    // widget page needs them, put in frameUrl() (the widget checks them again: its address can be written by anyone).
    var ATTRS = { brand: "data-brand", playUrlEndpoint: "data-play-url-endpoint", playUrl: "data-play-url", open: "data-open",
      mode: "data-mode", layout: "data-layout", contest: "data-contest", rows: "data-rows" };
    var CHOICES = { mode: ["auto", "light", "dark"], layout: ["full", "compact"] }; // the first one is the default
    var JS_ONLY = { getPlayUrl: 1 };
    function warn(m) { if (window.console) console.warn("Credexon League: " + m); }
    function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
    // Whitelist every option: anything unknown or of the wrong type is dropped.
    function clean(r) {
      var o = { brand: "", playUrlEndpoint: "", playUrl: "", getPlayUrl: null, open: "tab", mode: "auto", layout: "full", contest: "", rows: 3 };
      if (typeof r.brand === "string" && /^[a-z0-9-]{1,80}$/.test(r.brand)) o.brand = r.brand;
      else warn("a brand id is needed (data-brand or options.brand), like \"nike\".");
      if (typeof r.playUrl === "string") o.playUrl = r.playUrl;
      if (typeof r.getPlayUrl === "function") o.getPlayUrl = r.getPlayUrl;
      var op = r.open == null ? "" : String(r.open).replace(/^\s+|\s+$/g, "").toLowerCase();
      if (op === "popup") o.open = "popup";
      else if (op && op !== "tab") warn("data-open (open) must be \"tab\" or \"popup\"; using \"tab\".");
      for (var c in CHOICES) {
        var v = r[c] == null ? "" : String(r[c]).replace(/^\s+|\s+$/g, "").toLowerCase();
        if (CHOICES[c].indexOf(v) >= 0) o[c] = v;
        else if (v) warn(ATTRS[c] + " (" + c + ") must be \"" + CHOICES[c].join("\", \"") + "\"; using \"" + CHOICES[c][0] + "\".");
      }
      var ct = r.contest == null ? "" : String(r.contest).replace(/^\s+|\s+$/g, "");
      if (/^[A-Za-z0-9_-]{1,64}$/.test(ct)) o.contest = ct;
      else if (ct) warn("data-contest (contest) must be a contest id (letters, digits, - and _); showing every contest.");
      var rw = r.rows == null ? "" : String(r.rows).replace(/^\s+|\s+$/g, "");
      if (/^\d{1,2}$/.test(rw) && +rw >= 3 && +rw <= 20) o.rows = +rw;
      else if (rw) warn("data-rows (rows) must be a whole number from 3 to 20; using 3.");
      if (r.playUrlEndpoint) {
        try { var u = new URL(String(r.playUrlEndpoint), location.href); if (u.origin === location.origin) o.playUrlEndpoint = u.href; } catch (x) {}
        if (!o.playUrlEndpoint) warn("data-play-url-endpoint (playUrlEndpoint) must be on this site's own origin; ignored.");
      }
      return o;
    }
    // Replacing a widget keeps its box in the page, even one a <script data-brand> tag made (the new widget goes in it).
    function unmount(el) { for (var i = CL._mounted.length - 1; i >= 0; i--) if (CL._mounted[i].el === el) CL._mounted[i].stop(true); }
    function mountedOn(el) { for (var i = 0; i < CL._mounted.length; i++) if (CL._mounted[i].el === el) return true; return false; }

    // made: true/false for a <script data-brand> widget (true = this script made the box), undefined for mount().
    function mountAt(el, options, origin, made) {
      var off = function () {};
      var inert = { destroy: off, on: function () { return off; }, update: function () { return inert; } };
      if (typeof el === "string") el = document.getElementById(el);
      if (!el || el.nodeType !== 1) { warn("mount() needs an element or the id of one."); return inert; }
      unmount(el); // one widget per box
      var raw = {}, o, f = null, src = "", legacy = "", listeners = [], gone = false, handle;
      function set(n) {
        for (var k in n) if (has(n, k) && (has(ATTRS, k) || has(JS_ONLY, k))) raw[k] = n[k];
        o = clean(raw);
        if (has(n, "playUrl")) legacy = o.playUrl;
      }
      function post(m) { m.source = "credexon"; if (f && f.contentWindow) f.contentWindow.postMessage(m, origin); }
      function hasSource() { return Boolean(o.getPlayUrl || CL._provider || o.playUrlEndpoint || legacy); }
      function tell() { post({ type: "config", signIn: hasSource() }); } // tells the widget whether Play can ask for a link
      // ref: the site's name for UTM tags; origin: where the widget may send its messages (it checks this itself too);
      // open=popup only when asked (the widget treats anything else as a tab); look and layout only when not the default.
      function frameUrl() {
        return origin + "/embed/" + encodeURIComponent(o.brand) + "?ref=" + encodeURIComponent(location.hostname) + "&origin=" + encodeURIComponent(location.origin) +
          (o.open === "popup" ? "&open=popup" : "") + (o.mode !== "auto" ? "&mode=" + o.mode : "") + (o.layout !== "full" ? "&layout=" + o.layout : "") +
          (o.contest ? "&contest=" + encodeURIComponent(o.contest) : "") + (o.rows !== 3 ? "&rows=" + o.rows : "");
      }
      function render() {
        if (!o.brand) { drop(); return; }
        var want = frameUrl();
        if (f && want === src) { tell(); return; }
        var minH = o.layout === "compact" ? "140px" : "280px"; // until the widget says its height
        if (!f) {
          f = document.createElement("iframe");
          f.title = "Credexon League";
          f.loading = "lazy";
          f.setAttribute("scrolling", "no");
          f.style.cssText = "width:100%;border:0;display:block;min-height:" + minH + ";background:transparent";
          f.addEventListener("load", tell);
          f.src = src = want;
          el.appendChild(f);
        } else { f.style.height = ""; f.style.minHeight = minH; f.src = src = want; } // the new widget says its own height
      }
      function drop() { if (f && f.parentNode) f.parentNode.removeChild(f); f = null; src = ""; }
      function linkOf(v) { return typeof v === "string" ? v : v && typeof v.url === "string" ? v.url : ""; }
      function isSignInLink(v) { return typeof v === "string" && v.length < 1000 && v.indexOf(origin + "/auth/verify?token=") === 0; }
      function getLink(cid) {
        var ctx = { brand: o.brand, contestId: cid }, fn = o.getPlayUrl || CL._provider;
        if (typeof Promise === "undefined") return null;
        if (fn) return Promise.resolve().then(function () { return fn(ctx); }).then(linkOf);
        if (o.playUrlEndpoint && window.fetch) {
          return fetch(o.playUrlEndpoint, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(ctx) })
            .then(function (r) { if (!r.ok) throw new Error("endpoint " + r.status); return r.json(); }).then(linkOf);
        }
        if (legacy) { var once = legacy; legacy = ""; tell(); return Promise.resolve(once); } // one-time link: use it once
        return null;
      }
      function answer(d) {
        var rid = String(d.rid || "").replace(/[^\w-]/g, "").slice(0, 40);
        var cid = String(d.contestId || "").replace(/[^\w-]/g, "").slice(0, 64);
        function fail() { post({ type: "play_url", rid: rid, url: "" }); }
        var p = null;
        try { p = getLink(cid); } catch (x) {}
        if (!p) return fail();
        p.then(function (v) { if (isSignInLink(v)) post({ type: "play_url", rid: rid, url: v }); else fail(); }, fail);
      }
      function emit(d) {
        var type = String(d.type || "").replace(/[^\w-]/g, "").slice(0, 40), list = listeners.slice();
        for (var i = 0; i < list.length; i++) {
          if (list[i].type !== type && list[i].type !== "*") continue;
          try { list[i].fn(d); } catch (x) { if (window.console) console.error(x); }
        }
        try { window.dispatchEvent(new CustomEvent("credexon:event", { detail: d })); } catch (x) {}
        if (window.dataLayer && window.dataLayer.push) window.dataLayer.push({ event: "credexon_" + type, credexon: d });
      }
      function onMessage(e) {
        var d = e.data;
        // Only this widget's own iframe, from the League's origin (other widgets on the page have their own listener).
        if (!f || e.origin !== origin || e.source !== f.contentWindow || !d || d.source !== "credexon") return;
        if (d.type === "height") { var h = Number(d.height); if (h > 0 && h < 20000) f.style.height = h + "px"; return; }
        if (d.type === "play_request") { answer(d); return; }
        if (d.type === "ready") tell();
        emit(d);
      }
      handle = {
        on: function (type, fn) {
          if (gone || typeof type !== "string" || typeof fn !== "function") return off;
          var l = { type: type, fn: fn };
          listeners.push(l);
          return function () { for (var i = listeners.length - 1; i >= 0; i--) if (listeners[i] === l) listeners.splice(i, 1); };
        },
        update: function (n) { if (!gone && n && typeof n === "object") { set(n); render(); } return handle; },
        destroy: function () { stop(false); }
      };
      function stop(keepBox) {
        if (gone) return;
        gone = true; listeners = [];
        window.removeEventListener("message", onMessage);
        drop();
        for (var i = CL._frames.length - 1; i >= 0; i--) if (CL._frames[i] === tell) CL._frames.splice(i, 1);
        for (var j = CL._mounted.length - 1; j >= 0; j--) if (CL._mounted[j].handle === handle) CL._mounted.splice(j, 1);
        if (made && !keepBox && el.parentNode) el.parentNode.removeChild(el); // a box this script made itself
      }
      set(options && typeof options === "object" ? options : {});
      CL._frames.push(tell);
      CL._mounted.push({ el: el, handle: handle, stop: stop, auto: typeof made === "boolean" }); // auto: from a <script data-brand> tag
      window.addEventListener("message", onMessage);
      render();
      return handle;
    }

    CL.mount = function (el, options) { return mountAt(el, options, CL._origin); };
    // The <script data-brand> tag: mount into its box, as before.
    CL._auto = function (s) {
      var origin = new URL(s.src).origin, opts = {}, id = s.getAttribute("data-target") || "credexon-league";
      for (var k in ATTRS) if (s.hasAttribute(ATTRS[k])) opts[k] = s.getAttribute(ATTRS[k]);
      // A single-page app that swapped the page without destroy(): drop script-made widgets whose box has left the page.
      for (var i = CL._mounted.length - 1; i >= 0; i--) {
        var m = CL._mounted[i];
        if (m.auto && !document.documentElement.contains(m.el)) m.handle.destroy();
      }
      function go(box, made) { if (!mountedOn(box)) mountAt(box, opts, origin, made); } // loaded twice: keep the first
      var box = document.getElementById(id);
      if (box) return go(box, false);
      if (document.body && s.parentNode && document.body.contains(s)) {
        box = document.createElement("div"); box.id = id; s.parentNode.insertBefore(box, s); return go(box, true);
      }
      function place() {
        var b = document.getElementById(id);
        if (b) return go(b, false);
        if (!document.body) return warn("no element with id \"" + id + "\" and no <body> to put the widget in.");
        b = document.createElement("div"); b.id = id; document.body.appendChild(b); go(b, true);
      }
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", place); else place();
    };
  }
})();
