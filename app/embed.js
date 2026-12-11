/* Credexon League embed (client API v1). Put this on any page of the brand's website:
 *   <div id="credexon-league"></div>
 *   <script src="https://credexon-league.onrender.com/embed.js" data-brand="nike" async></script>
 * Options:
 *   data-target              id of the box (default "credexon-league").
 *   data-play-url-endpoint   (recommended) a URL on YOUR site, same origin as this page (a path like "/credexon/play-url"
 *                            or a full URL; other origins are refused). When a shopper clicks Play, the widget opens a
 *                            League tab at once and this script POSTs JSON {brand, contestId} to the endpoint with the
 *                            shopper's own cookies. Your server checks its session, calls POST /api/v1/brand/shoppers/token
 *                            and answers JSON {"url": "<the link>"}; any error or no answer in 8 s sends the shopper to
 *                            the League's normal sign-in. Keep the endpoint same-origin only (no open CORS) and refuse
 *                            requests without a JSON Content-Type or from another Origin.
 *   data-play-url            (older) one sign-in link rendered into the page. Still works, but it is used once per page
 *                            load and never renewed; prefer data-play-url-endpoint.
 * JS: window.CredexonLeague.setPlayUrlProvider(fn) — fn({brand, contestId}) returns the link (or {url}) or a Promise of
 *   it; it is used instead of the endpoint. Pass null to remove it.
 * The link is never put in the widget's address; it goes to the widget only by postMessage to its exact origin, and only
 * a link to this League's /auth/verify page is accepted. The shopper still taps "Sign me in" once.
 * The widget shows the brand's live contests and leaderboards; "Play" opens the League in a new tab.
 * Every widget event is sent to the page as a "credexon:event" DOM event and, if Google Tag Manager is present,
 * pushed to window.dataLayer as credexon_<type> (ready, view, play_click). */
(function () {
  var s = document.currentScript;
  if (!s) return;
  var brand = s.getAttribute("data-brand") || "";
  var origin = new URL(s.src).origin;
  var box = document.getElementById(s.getAttribute("data-target") || "credexon-league");
  if (!box) { box = document.createElement("div"); s.parentNode.insertBefore(box, s); }
  var legacy = s.getAttribute("data-play-url") || "";
  var endpoint = "", ep = s.getAttribute("data-play-url-endpoint");
  if (ep) {
    try { var u = new URL(ep, location.href); if (u.origin === location.origin) endpoint = u.href; } catch (x) {}
    if (!endpoint && window.console) console.warn("Credexon League: data-play-url-endpoint must be on this site's own origin; ignored.");
  }
  var CL = window.CredexonLeague = window.CredexonLeague || {};
  CL._frames = CL._frames || [];
  if (!CL.setPlayUrlProvider) CL.setPlayUrlProvider = function (fn) {
    CL._provider = typeof fn === "function" ? fn : null;
    for (var i = 0; i < CL._frames.length; i++) CL._frames[i]();
  };
  var f = document.createElement("iframe");
  // ref: the site's name for UTM tags; origin: where the widget may send its messages (it checks this itself too).
  f.src = origin + "/embed/" + encodeURIComponent(brand) + "?ref=" + encodeURIComponent(location.hostname) + "&origin=" + encodeURIComponent(location.origin);
  f.title = "Credexon League";
  f.loading = "lazy";
  f.setAttribute("scrolling", "no");
  f.style.cssText = "width:100%;border:0;display:block;min-height:280px;background:transparent";
  box.appendChild(f);
  function post(m) { m.source = "credexon"; if (f.contentWindow) f.contentWindow.postMessage(m, origin); }
  function hasSource() { return Boolean(CL._provider || endpoint || legacy); }
  function tell() { post({ type: "config", signIn: hasSource() }); } // tells the widget whether Play can ask for a link
  CL._frames.push(tell);
  f.addEventListener("load", tell);
  function linkOf(v) { return typeof v === "string" ? v : v && typeof v.url === "string" ? v.url : ""; }
  function isSignInLink(v) { return typeof v === "string" && v.length < 1000 && v.indexOf(origin + "/auth/verify?token=") === 0; }
  function getLink(cid) {
    var ctx = { brand: brand, contestId: cid };
    if (typeof Promise === "undefined") return null;
    if (CL._provider) return Promise.resolve().then(function () { return CL._provider(ctx); }).then(linkOf);
    if (endpoint && window.fetch) {
      return fetch(endpoint, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(ctx) })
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
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.origin !== origin || e.source !== f.contentWindow || !d || d.source !== "credexon") return;
    if (d.type === "height") { var h = Number(d.height); if (h > 0 && h < 20000) f.style.height = h + "px"; return; }
    if (d.type === "play_request") { answer(d); return; }
    if (d.type === "ready") tell();
    try { window.dispatchEvent(new CustomEvent("credexon:event", { detail: d })); } catch (x) {}
    if (window.dataLayer && window.dataLayer.push) window.dataLayer.push({ event: "credexon_" + d.type, credexon: d });
  });
})();
