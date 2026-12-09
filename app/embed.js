/* Credexon League embed (client API v1). Put this on any page of the brand's website:
 *   <div id="credexon-league"></div>
 *   <script src="https://credexon-league.onrender.com/embed.js" data-brand="nike" async></script>
 * Options: data-target (id of the box, default "credexon-league"), data-play-url (a one-time sign-in link your server
 * got from POST /api/v1/brand/shoppers/token, so a signed-in shopper starts playing without signing in again).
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
  var q = "?ref=" + encodeURIComponent(location.hostname);
  var play = s.getAttribute("data-play-url");
  if (play) q += "&play=" + encodeURIComponent(play);
  var f = document.createElement("iframe");
  f.src = origin + "/embed/" + encodeURIComponent(brand) + q;
  f.title = "Credexon League";
  f.loading = "lazy";
  f.setAttribute("scrolling", "no");
  f.style.cssText = "width:100%;border:0;display:block;min-height:280px;background:transparent";
  box.appendChild(f);
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.origin !== origin || e.source !== f.contentWindow || !d || d.source !== "credexon") return;
    if (d.type === "height") { f.style.height = d.height + "px"; return; }
    try { window.dispatchEvent(new CustomEvent("credexon:event", { detail: d })); } catch (x) {}
    if (window.dataLayer && window.dataLayer.push) window.dataLayer.push({ event: "credexon_" + d.type, credexon: d });
  });
})();
