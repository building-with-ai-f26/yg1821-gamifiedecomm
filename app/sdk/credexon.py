"""Credexon League client API v1: single-file Python client (Python 3.9+, standard library only).

Download: https://credexon-league.onrender.com/sdk/credexon.py
Guide:    https://credexon-league.onrender.com/developers

SERVER-SIDE ONLY. An API key is your brand's full credential: keep it in an environment variable on your server and
never send it to a browser, a mobile app or a shared workspace. Start with a test key (crx_test_...): it checks your
requests and answers like a live key, but changes nothing.

    import os
    from credexon import CredexonClient, verify_webhook
    credexon = CredexonClient(api_key=os.environ["CREDEXON_API_KEY"])
    brand = credexon.brand()
    credexon.report_purchase(order_id="ORD-10045", product_id="echo-dot", external_id="cust-8812", amount=49.99)

Retries: 429 (rate limit), 502, 503 and 504 answers, timeouts and network errors are retried up to 3 times, waiting for
the Retry-After header when the server sends one (otherwise 1 s, 2 s, 4 s). A purchase is safe to retry: it counts once
per orderId + productId. A coupon redeem is safe to retry only WITH an order_id (the same order_id again answers
duplicate: true); without one, redeem_coupon retries only a 429 (refused before anything changed), because after a lost
answer a second try would get 409 "Coupon already used" for a redeem that worked.
Any other error raises CredexonError with .status (0 for network errors), .body and .retry_after.

Example: the endpoint for the embed's data-play-url-endpoint (standard library http.server, no framework). The widget
POSTs JSON {brand, contestId} to it from YOUR page with the shopper's own cookies; answer {"url": "<one-time link>"}.

    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    SITE = "https://www.your-store.com"                       # your own origin: no open CORS
    # The widget gives up after 8 s, so this client must answer well before that: one 5 s try, no retries.
    play_client = CredexonClient(api_key=os.environ["CREDEXON_API_KEY"], timeout=5, max_retries=0)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/credexon/play-url":
                return self.send_error(404)
            origin = self.headers.get("Origin")
            if (origin and origin != SITE) or not self.headers.get("Content-Type", "").startswith("application/json"):
                return self.send_error(403)                    # only your own pages, only JSON
            shopper = your_signed_in_shopper(self.headers)     # YOUR store's session (your cookie), never the body
            if not shopper or not shopper["email_verified"]:
                return self.send_error(401)
            try:
                link = play_client.shopper_link(shopper["email"], external_id=shopper["id"])
            except CredexonError:
                return self.send_error(502)                    # the widget then sends the shopper to normal sign-in
            body = json.dumps({"url": link["url"]}).encode()   # a fresh link per click: it works once, 15 minutes
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    ThreadingHTTPServer(("", 8080), Handler).serve_forever()

Example: a webhook receiver. Verify the RAW body (the exact bytes received), not re-serialised JSON:

    raw = self.rfile.read(int(self.headers["Content-Length"]))
    if not verify_webhook(os.environ["CREDEXON_WEBHOOK_SECRET"], raw, self.headers.get("X-Credexon-Signature")):
        return self.send_error(400)
    # answer 200 within 5 seconds, then handle json.loads(raw); events can repeat: skip an id you've handled
"""
import email.utils
import hashlib
import hmac
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterable, List, Optional, Union

VERSION = "1.0.0"
DEFAULT_BASE_URL = "https://credexon-league.onrender.com"
_RETRY_STATUS = {429, 502, 503, 504}
_KEY = re.compile(r"crx_[\w-]{20,}", re.ASCII)
_SIGNATURE = re.compile(r"t=([0-9]+),v1=([0-9a-f]{64})")


class CredexonError(Exception):
    def __init__(self, message: str, status: int = 0, body: Any = None, retry_after: Optional[int] = None, method: str = "", path: str = ""):
        super().__init__(message)
        self.status = status
        self.body = body
        self.retry_after = retry_after
        self.method = method
        self.path = path


def _retry_after_seconds(value: Optional[str]) -> Optional[float]:
    """Retry-After is seconds ("30") or an HTTP date. None when absent or unreadable."""
    if not value:
        return None
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        return max(0.0, email.utils.parsedate_to_datetime(value).timestamp() - time.time())
    except (TypeError, ValueError):
        return None


def _clean(d: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


class CredexonClient:
    """api_key: crx_... (live) or crx_test_... (test). base_url: the site (a trailing /api/v1 is fine).
    timeout: seconds per try (default 10). max_retries: retries after the first try (0-3, default 3).
    max_wait: longest wait between tries in seconds (default 60); a longer Retry-After raises instead."""

    def __init__(self, api_key: str, base_url: str = DEFAULT_BASE_URL, timeout: float = 10.0, max_retries: int = 3, max_wait: float = 60.0):
        if not _KEY.fullmatch(str(api_key or "")):
            raise ValueError("api_key must be a Credexon API key (crx_... or crx_test_...)")
        self._api_key = api_key
        self.base_url = re.sub(r"/api/v1$", "", str(base_url).rstrip("/"))
        self.timeout = timeout
        self.max_retries = max(0, min(int(max_retries), 3))
        self.max_wait = max_wait

    def __repr__(self) -> str:  # never shows the key
        return "CredexonClient(base_url=%r)" % self.base_url

    def request(self, method: str, path: str, query: Optional[Dict[str, Any]] = None, body: Any = None, safe_to_retry: bool = True) -> Any:
        """Any /api/v1 call. path starts with "/brand". None values in query are left out.
        safe_to_retry=False retries only a 429 (refused before anything changed), never a timeout, network error or 5xx."""
        q = {k: str(v) for k, v in (query or {}).items() if v is not None and v != ""}
        url = self.base_url + "/api/v1" + path + ("?" + urllib.parse.urlencode(q) if q else "")
        headers = {"Authorization": "Bearer " + self._api_key, "Accept": "application/json", "User-Agent": "credexon-python/" + VERSION}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        attempt = 0
        while True:
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    text = res.read().decode("utf-8")
                    return json.loads(text) if text else None
            except urllib.error.HTTPError as e:
                text = e.read().decode("utf-8", "replace")
                try:
                    parsed = json.loads(text) if text else None
                except ValueError:
                    parsed = None
                wait = _retry_after_seconds(e.headers.get("Retry-After") if e.headers else None)
                if e.code in _RETRY_STATUS and (safe_to_retry or e.code == 429) and attempt < self.max_retries and (wait or 0) <= self.max_wait:
                    time.sleep(wait if wait is not None else 2 ** attempt)
                    attempt += 1
                    continue
                msg = parsed["error"] if isinstance(parsed, dict) and isinstance(parsed.get("error"), str) else (text[:200] or str(e.reason))
                raise CredexonError("Credexon %s %s failed (%d): %s" % (method, path, e.code, msg), status=e.code, body=parsed if parsed is not None else text,
                                    retry_after=None if wait is None else int(-(-wait // 1)), method=method, path=path) from None
            except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError) as e:
                if safe_to_retry and attempt < self.max_retries:
                    time.sleep(2 ** attempt)
                    attempt += 1
                    continue
                reason = getattr(e, "reason", e)
                raise CredexonError("Credexon %s %s network error or timeout: %s" % (method, path, reason), method=method, path=path) from None

    def brand(self) -> Dict[str, Any]:
        """GET /brand: your brand, look, currency and catalog."""
        return self.request("GET", "/brand")

    def sync_catalog(self, products: List[Dict[str, Any]]) -> Dict[str, Any]:
        """PUT /brand/catalog: replace the whole catalog (1-100 products: id, name, price, category, details, emoji, url)."""
        return self.request("PUT", "/brand/catalog", body={"products": products})

    def report_purchase(self, order_id: str, product_id: str, email: Optional[str] = None, player_id: Optional[str] = None,
                        external_id: Optional[str] = None, amount: Optional[float] = None, coupon_code: Optional[str] = None) -> Dict[str, Any]:
        """POST /brand/purchases: one order line, with ONE of player_id, external_id or email to find the shopper.

        Only the first one given is used (player_id, else external_id, else email), with no fallback. external_id matches
        only your players whose externalId you set, with a sign-in link or POST /brand/shoppers/context (shopper_link or
        update_shopper_context); otherwise send email.
        coupon_code takes only League CRX-/WIN- codes: any other code makes the whole call 404 and the line isn't recorded.
        """
        return self.request("POST", "/brand/purchases", body=_clean({"orderId": order_id, "productId": product_id, "email": email, "playerId": player_id,
                                                                     "externalId": external_id, "amount": amount, "couponCode": coupon_code}))

    def get_coupon(self, code: str) -> Dict[str, Any]:
        """GET /brand/coupons?code=: check a League coupon at checkout."""
        return self.request("GET", "/brand/coupons", query={"code": code})

    def redeem_coupon(self, code: str, order_id: Optional[str] = None, amount: Optional[float] = None) -> Dict[str, Any]:
        """POST /brand/coupons/redeem. The same order_id again answers duplicate: true. Send an order_id: without one a
        lost answer can't be retried safely, so only a 429 is retried and a timeout raises (check with get_coupon)."""
        return self.request("POST", "/brand/coupons/redeem", body=_clean({"code": code, "orderId": order_id, "amount": amount}),
                            safe_to_retry=bool(order_id))

    def events(self, after: Optional[int] = None, limit: Optional[int] = None, types: Union[None, str, Iterable[str]] = None) -> Dict[str, Any]:
        """GET /brand/events. Save `next` and pass it as `after` next time."""
        if types is not None and not isinstance(types, str):
            types = ",".join(types)
        return self.request("GET", "/brand/events", query={"after": after, "limit": limit, "types": types})

    def stats(self) -> Dict[str, Any]:
        """GET /brand/stats: totals for dashboards and invoices."""
        return self.request("GET", "/brand/stats")

    def shopper_link(self, email: str, external_id: Optional[str] = None, vendor_id: Optional[str] = None, admin_id: Optional[str] = None,
                     metadata: Optional[Dict[str, Union[str, int, float, bool]]] = None) -> Dict[str, Any]:
        """POST /brand/shoppers/token: one-time sign-in link -> {url, expiresAt, playerId}."""
        return self.request("POST", "/brand/shoppers/token", body=_clean({"email": email, "externalId": external_id, "vendorId": vendor_id,
                                                                          "adminId": admin_id, "metadata": metadata}))

    def sign_out_shopper(self, email: Optional[str] = None, external_id: Optional[str] = None, player_id: Optional[str] = None) -> Dict[str, Any]:
        """POST /brand/shoppers/signout: call when the shopper signs out of your store -> {ok, sessionsEnded, linksCancelled}.

        Give ONE of player_id, external_id or email (the first one given is used). Ends only the League sessions your
        sign-in links started, and cancels your unused links for them; someone who isn't your player gets 0.
        """
        return self.request("POST", "/brand/shoppers/signout", body=_clean({"playerId": player_id, "externalId": external_id, "email": email}))

    def update_shopper_context(self, player_id: Optional[str] = None, email: Optional[str] = None, external_id: Optional[str] = None,
                               vendor_id: Optional[str] = None, admin_id: Optional[str] = None,
                               metadata: Optional[Dict[str, Union[str, int, float, bool]]] = None) -> Dict[str, Any]:
        """POST /brand/shoppers/context: change your ids for one of your players -> {ok, player}.

        The player is named by player_id, else email, else external_id (given alone, external_id only names the player).
        Fields left out are kept; metadata is replaced as a whole ({} clears it). 404: not your player; 409: id taken.
        """
        return self.request("POST", "/brand/shoppers/context", body=_clean({"playerId": player_id, "email": email, "externalId": external_id,
                                                                            "vendorId": vendor_id, "adminId": admin_id, "metadata": metadata}))

    def find_player(self, player_id: Optional[str] = None, external_id: Optional[str] = None, email: Optional[str] = None) -> Dict[str, Any]:
        """GET /brand/players: one of your players (first of player_id, external_id, email given) -> the player object
        events carry, with your full context. Raises CredexonError with status 404 when they aren't one of your players."""
        return self.request("GET", "/brand/players", query={"playerId": player_id, "externalId": external_id, "email": email})

    def contests(self) -> Dict[str, Any]:
        """GET /brand/contests."""
        return self.request("GET", "/brand/contests")

    def leaderboard(self, contest_id: str, limit: Optional[int] = None) -> Dict[str, Any]:
        """GET /brand/leaderboard: standings of real players (limit 1-100, default 20)."""
        return self.request("GET", "/brand/leaderboard", query={"contestId": contest_id, "limit": limit})


def _bytes(v: Union[str, bytes, bytearray]) -> bytes:
    return v.encode("utf-8") if isinstance(v, str) else bytes(v)


def sign_webhook(secret: str, raw_body: Union[str, bytes], t: Optional[int] = None) -> str:
    """X-Credexon-Signature exactly as Credexon makes it: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">."""
    t = int(time.time()) if t is None else int(t)
    v1 = hmac.new(_bytes(secret), str(t).encode() + b"." + _bytes(raw_body), hashlib.sha256).hexdigest()
    return "t=%d,v1=%s" % (t, v1)


def verify_webhook(secret: str, raw_body: Union[str, bytes], signature_header: Optional[str], tolerance_sec: int = 300) -> bool:
    """True when the signature is valid and its timestamp is within tolerance_sec of now (rejects replays). Constant-time.
    raw_body: the exact bytes received (not re-serialised JSON)."""
    m = _SIGNATURE.fullmatch(signature_header or "")
    if not secret or raw_body is None or not m or abs(time.time() - int(m.group(1))) > tolerance_sec:
        return False
    want = sign_webhook(secret, raw_body, int(m.group(1))).split("v1=")[1]
    return hmac.compare_digest(want, m.group(2))
