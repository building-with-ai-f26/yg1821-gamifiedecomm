// TypeScript types for credexon.mjs, the Credexon League client API v1 starter client (Node 18+, server-side only).
// Download: https://credexon-league.onrender.com/sdk/credexon.d.ts · Guide: https://credexon-league.onrender.com/developers
// Save it as credexon.d.mts next to credexon.mjs (the download already has that name). TypeScript looks only for
// credexon.d.mts when you import "./credexon.mjs", never credexon.d.ts. Then:
//   import { CredexonClient, verifyWebhook, type CredexonEvent } from "./credexon.mjs";
// The shapes follow https://credexon-league.onrender.com/openapi.json. New fields may be added within v1 (never removed
// or renamed), so read only what you need and ignore the rest.

export declare const VERSION: string;
export declare const DEFAULT_BASE_URL: string;

/** Your own ids, as sent: up to 80 of A-Z a-z 0-9 _ . : @ - (whole numbers are taken as text). */
export type ExternalId = string | number;
/** Up to 10 fields: names up to 40 of A-Z a-z 0-9 _ . -; values text (up to 200), a number or true/false. {} clears it. */
export type Metadata = Record<string, string | number | boolean>;

export interface CredexonClientOptions {
  /** crx_… (live) or crx_test_… (test: answers like live, changes nothing, sends no events). Server-side only. */
  apiKey: string;
  /** The site, e.g. https://credexon-league.onrender.com (a trailing /api/v1 is fine). */
  baseUrl?: string;
  /** Per try, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Retries after the first try, 0 to 3. Default 3. */
  maxRetries?: number;
  /** Longest wait between tries, in milliseconds (default 60000); a longer Retry-After throws instead. */
  maxWaitMs?: number;
  /** A fetch to use instead of the global one (for tests or proxies). */
  fetch?: typeof globalThis.fetch;
}

export interface CredexonErrorDetails {
  status?: number;
  body?: unknown;
  retryAfter?: number | null;
  method?: string;
  path?: string;
}

/** Thrown for any answer that isn't 2xx after retries, and for timeouts and network errors (status 0). */
export declare class CredexonError extends Error {
  constructor(message: string, details?: CredexonErrorDetails);
  name: "CredexonError";
  /** HTTP status; 0 for a timeout or network error. */
  status: number;
  /** The parsed JSON answer ({ error: "…" }), or its text when it wasn't JSON, or null. */
  body: unknown;
  /** Seconds from the Retry-After header, or null. */
  retryAfter: number | null;
  method: string;
  path: string;
}

// ---------- Objects ----------

export interface Product {
  /** Your SKU or product id: 1 to 40 of A-Z a-z 0-9 _ . - (longer or other characters answer 400, never shortened). */
  id: string;
  /** Up to 60 characters. */
  name: string;
  /** In your brand's currency. */
  price: number;
  /** Up to 30 characters. */
  category?: string;
  /** Up to 400 characters; facts the AI quiz may ask about. */
  details?: string;
  emoji?: string;
  /** https link to the product in your store. */
  url?: string;
}

export interface Brand {
  id: string;
  name: string;
  /** Your own id for this brand (vendor id), set by Credexon staff; also brandExternalId on every event. */
  externalId: string | null;
  currency: string;
  symbol: string;
  market: string;
  timeZone: string;
  /** The brand look (colours as hex, mode, fonts, shapes). */
  theme: Record<string, string>;
  /** true once the brand has a live key: the League then stops offering tap-to-claim purchases and referrals. */
  storeConnected: boolean;
  paused: boolean;
  /** true: purchases are recorded but earn no points, contests are free to enter, and games of chance are off. */
  pilotSafe: boolean;
  products: Product[];
  /** Number of contests. */
  contests: number;
  [field: string]: unknown;
}

/** One of your players as your brand sees them now, with your current ids for them. */
export interface Player {
  /** plr_…: stable for your brand only, different for every other brand. */
  id: string;
  email: string;
  /** The name other players see ("Player 12345" until they pick one). */
  name: string;
  /** Whether they said yes to marketing emails from your brand. Send marketing only when true; check before each send. */
  marketingConsent: boolean;
  externalId: string | null;
  vendorId: string | null;
  /** Free text for your own use: not linked to League admin accounts. */
  adminId: string | null;
  metadata: Metadata;
}

/** Your ids for the shopper as they were when an event happened. */
export interface Context {
  externalId: string | null;
  vendorId: string | null;
  adminId: string | null;
  metadata: Metadata;
}

export interface Coupon {
  code: string;
  valid: boolean;
  /** Only on a goodie prize: something you send to the winner. Never valid at checkout. */
  kind?: "goodie";
  status: "issued" | "used";
  source: "shop" | "prize" | "game";
  reward: string;
  coins: number;
  issuedAt: number;
  usedAt: number | null;
  orderId: string | null;
  player: Player | null;
  /** On redeem: true when it was already redeemed on this same orderId (a safe retry). */
  duplicate?: boolean;
  /** Present (true) on answers to a test key. */
  test?: boolean;
}

export interface Prize {
  /** Ranks up to and including this one win this prize. */
  upTo: number;
  coins: number;
  note?: string;
  /** What the reward in note is: a code used at your store, or something you send. */
  kind?: "coupon" | "goodie";
}

export interface Contest {
  id: string;
  name: string;
  status: "live" | "ended";
  startsAt: number | null;
  endsAt: number | null;
  /** Real players who joined. */
  players: number;
  prizes: Prize[];
  /** Points per action (review, purchase, ad, streak, …); 0 or missing = not scored. */
  scoring: Record<string, number>;
  /** Ended contests only. */
  winners?: { rank: number; name: string; coins: number; reward: string; kind?: "coupon" | "goodie" | null }[];
}

export interface LeaderboardRow {
  /** null for a player with 0 points (a rank needs at least 1 point). */
  rank: number | null;
  name: string;
  points: number;
  /** The prize this rank would win now, or null. */
  prize: { coins: number; note: string } | null;
}

export type EventType =
  | "player.registered"
  | "player.marketing"
  | "contest.joined"
  | "quiz.completed"
  | "points.earned"
  | "action.done"
  | "ad.watched"
  | "streak.checkin"
  | "coupon.issued"
  | "prize.won"
  | "coupon.used"
  | "purchase.recorded"
  | "contest.ended"
  | "game.played"
  | "webhook.test";

/** An event from GET /brand/events or a webhook body. */
export interface CredexonEvent {
  /** evt_<seq>; evt_test_… for webhook.test. */
  id: string;
  /** Only ever goes up. null only on webhook.test (webhook only, never retried): don't dedupe or sort that one by seq. */
  seq: number | null;
  /** New types may be added: ignore ones you don't know. */
  type: EventType | (string & {});
  /** Unix milliseconds. */
  created: number;
  brandId: string;
  /** Your vendor id for the brand, or null. */
  brandExternalId: string | null;
  /** null for events without a player (contest.ended, webhook.test). */
  player: Player | null;
  /** null when no sign-in or context update had sent any. */
  context: Context | null;
  /** Depends on the type: see the guide's "Event types". */
  data: Record<string, unknown>;
}

// ---------- Requests and answers ----------

export interface CatalogResult { ok: true; products: number; test?: boolean }

/** One paid order line. Name the shopper with ONE of playerId, externalId or email: only the first present is used
 *  (in that order), with no fallback. */
export interface PurchaseLine {
  orderId: string;
  /** An id from your synced catalog (404 otherwise). */
  productId: string;
  email?: string;
  /** Matches only your players whose externalId you set, with a sign-in link or POST /brand/shoppers/context. */
  externalId?: ExternalId;
  /** plr_… (from a URL it is editable by the shopper: prefer email or externalId). */
  playerId?: string;
  /** The line's value after discounts, in your currency. */
  amount?: number;
  /** Only League CRX-/WIN- codes of your brand: any other code makes the whole call 404. */
  couponCode?: string;
}

export interface PurchaseResult {
  ok: true;
  /** true when this order line was already reported: nothing changed. */
  duplicate: boolean;
  /** true when one of your brand's players matched. */
  player: boolean;
  credited: { contestId: string; points: number }[];
  /** Present when couponCode was sent; { code, error } when it couldn't be redeemed (still a 200). */
  coupon?: Coupon | { code: string; error: string };
  test?: boolean;
}

export interface RedeemRequest {
  code: string;
  /** Always send one: the same orderId again answers duplicate: true. */
  orderId?: string;
  amount?: number;
}

export interface EventsQuery {
  /** The `next` you saved last time (default 0). */
  after?: number;
  /** 1 to 500 (default 100). */
  limit?: number;
  /** Only these types (an array or comma-separated text). */
  types?: EventType[] | string[] | string;
}

export interface EventsPage {
  events: CredexonEvent[];
  /** Pass as `after` next time. */
  next: number;
  hasMore: boolean;
  oldestAvailable: number | null;
}

export interface Stats {
  currency: string;
  players: number;
  contests: number;
  liveContests: number;
  joins: number;
  couponsIssued: number;
  couponsUsed: number;
  /** How many of couponsIssued are your own discount codes: only your store sees when those are used. */
  couponsOwn: number;
  couponOrders: number;
  couponSales: number;
  purchases: number;
  purchaseValue: number;
}

export interface ShopperLinkRequest {
  /** The shopper's email, verified by your store. Staff and brand admin emails answer 403. */
  email: string;
  /** Unique among your players (409 if another has it). */
  externalId?: ExternalId;
  vendorId?: ExternalId;
  /** Free text for your own use: not linked to League admin accounts. */
  adminId?: ExternalId;
  metadata?: Metadata;
}

export interface ShopperLinkResult {
  /** Live key: a one-time /auth/verify link (15 minutes). Test key: your League page, not a sign-in link. */
  url: string;
  expiresAt: number;
  /** plr_… when the shopper already plays at your brand, else null. */
  playerId: string | null;
  test?: boolean;
}

/** Names one of your players: only the first one sent is used (playerId, externalId, email), with no fallback. */
export interface ShopperRef {
  playerId?: string;
  externalId?: ExternalId;
  email?: string;
}

export interface SignOutResult { ok: true; sessionsEnded: number; linksCancelled: number; test?: boolean }

/** Named by playerId, else email, else externalId (an externalId sent alone only names the player). Fields left out
 *  are kept; metadata is replaced as a whole. */
export interface ContextUpdate {
  playerId?: string;
  email?: string;
  externalId?: ExternalId;
  vendorId?: ExternalId;
  /** Free text for your own use: not linked to League admin accounts. */
  adminId?: ExternalId;
  metadata?: Metadata;
}

export interface ContextResult { ok: true; player: Player; test?: boolean }

export interface ContestsResult { contests: Contest[] }

export interface LeaderboardResult { contest: Contest; leaderboard: LeaderboardRow[] }

export interface RequestOptions {
  /** Undefined, null and "" values are left out. */
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  /** false: retry only a 429 (refused before anything changed), never a timeout, network error or 5xx. Default true. */
  safeToRetry?: boolean;
}

// ---------- Client ----------

export declare class CredexonClient {
  constructor(options: CredexonClientOptions);
  readonly apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  maxRetries: number;
  maxWaitMs: number;
  fetch: typeof globalThis.fetch;

  /** Any /api/v1 call. path starts with "/brand". */
  request<T = unknown>(method: "GET" | "POST" | "PUT", path: string, options?: RequestOptions): Promise<T>;
  /** GET /brand: your brand, look, currency and catalog. */
  brand(): Promise<Brand>;
  /** PUT /brand/catalog: replace the whole catalog (1–100 products). */
  syncCatalog(products: Product[]): Promise<CatalogResult>;
  /** POST /brand/purchases: one order line. */
  reportPurchase(line: PurchaseLine): Promise<PurchaseResult>;
  /** GET /brand/coupons?code=: check a League coupon at checkout. */
  getCoupon(code: string): Promise<Coupon>;
  /** POST /brand/coupons/redeem. 409 (CredexonError) = used on another order. */
  redeemCoupon(request: RedeemRequest): Promise<Coupon>;
  /** GET /brand/events: oldest first, after a cursor. */
  events(query?: EventsQuery): Promise<EventsPage>;
  /** GET /brand/stats. */
  stats(): Promise<Stats>;
  /** POST /brand/shoppers/token: a one-time sign-in link (a string is taken as the email). */
  shopperLink(shopper: ShopperLinkRequest | string): Promise<ShopperLinkResult>;
  /** POST /brand/shoppers/signout: ends the League sessions your sign-in links started (a string is taken as the email). */
  signOutShopper(shopper: ShopperRef | string): Promise<SignOutResult>;
  /** POST /brand/shoppers/context: change your ids and metadata for one of your players. */
  updateShopperContext(update: ContextUpdate): Promise<ContextResult>;
  /** GET /brand/players: one of your players. 404 (CredexonError) when they aren't one of yours. */
  findPlayer(ref: ShopperRef): Promise<Player>;
  /** GET /brand/contests. */
  contests(): Promise<ContestsResult>;
  /** GET /brand/leaderboard: standings of real players (limit 1–100, default 20). */
  leaderboard(contestId: string, options?: { limit?: number }): Promise<LeaderboardResult>;
}

// ---------- Webhooks ----------

/** X-Credexon-Signature value: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with your whsec_ secret>. */
export declare function signWebhook(secret: string, rawBody: string | Uint8Array, t?: number): string;
/** true when the signature is valid and its timestamp is within toleranceSec (default 300) of now. Constant-time.
 *  rawBody: the exact bytes received, not re-serialised JSON. */
export declare function verifyWebhook(secret: string, rawBody: string | Uint8Array, signatureHeader: string | string[] | null | undefined, toleranceSec?: number): boolean;
