// TypeScript types for the Credexon League embed, https://credexon-league.onrender.com/embed.js (window.CredexonLeague).
// Download: https://credexon-league.onrender.com/sdk/embed.d.ts · Guide: https://credexon-league.onrender.com/developers#embed
// Add this file to your front-end project (for example types/credexon-embed.d.ts, included by your tsconfig). It
// declares the global window.CredexonLeague and exports the types, e.g. for a loader:
//   import type { CredexonLeagueApi } from "./types/credexon-embed";
//   export function loadCredexon(): Promise<CredexonLeagueApi> { … }   // see the guide's "React, Vue, Next.js"
// Your app's code often runs before an async embed.js has loaded, so wait for it (loadCredexon()) instead of calling
// the bare global.

/** What the widget asks a sign-in link for. contestId is "games" for the "Play games" button. */
export interface PlayUrlRequest {
  brand: string;
  contestId: string;
}

/** A sign-in link from POST /api/v1/brand/shoppers/token, made by YOUR server at click time. Only a link to this
 *  League's /auth/verify?token= page is used; anything else (or an error) sends the shopper to the normal sign-in. */
export type PlayUrlAnswer = string | { url: string } | null | undefined;

/** Called on Play: return the link, {url}, or a Promise of either. The widget gives up after 8 seconds. */
export type PlayUrlProvider = (request: PlayUrlRequest) => PlayUrlAnswer | Promise<PlayUrlAnswer>;

/** Options for mount() and update(). Each value is checked; anything else is ignored with a console warning. */
export interface MountOptions {
  /** Required. Your brand id, like "amazon" (a-z, 0-9 and -). */
  brand: string;
  /** A path or URL on this page's own origin that answers {"url"} (other origins are ignored). Recommended for SSO. */
  playUrlEndpoint?: string;
  /** Older: one sign-in link rendered into the page, used once per page load. Prefer playUrlEndpoint. */
  playUrl?: string;
  /** A sign-in link function for this widget only (used instead of playUrlEndpoint and setPlayUrlProvider's). */
  getPlayUrl?: PlayUrlProvider;
  /** "tab" (default) or "popup" (a centred window about 480x800; phones and blocked popups open a tab). */
  open?: "tab" | "popup";
  /** "auto" (default: your brand look), "light" or "dark". */
  mode?: "auto" | "light" | "dark";
  /** "full" (default) or "compact" (the contest cards only). */
  layout?: "full" | "compact";
  /** One contest id (letters, digits, - and _): show only that contest. */
  contest?: string;
  /** Leaderboard rows per contest, a whole number from 3 to 20 (default 3). */
  rows?: number | string;
}

/** The script tag's data- attributes: the same options, plus data-target (the box's id, default "credexon-league").
 *  mount() takes the element itself instead of a target. getPlayUrl can't be an attribute. */
export interface ScriptTagOptions extends Omit<MountOptions, "getPlayUrl"> {
  target?: string;
}

export type WidgetEventType = "ready" | "view" | "play_click" | "play_open" | "play_close";

/** Every widget event has these. Events carry no player data. */
export interface WidgetEventBase<T extends WidgetEventType = WidgetEventType> {
  type: T;
  brand: string;
  source: "credexon";
}

export interface WidgetEventMap {
  /** Contests loaded. contests: the number live. */
  ready: WidgetEventBase<"ready"> & { contests: number };
  /** The widget was shown. */
  view: WidgetEventBase<"view">;
  /** A shopper clicked Play; contestId is "games" for Play games. */
  play_click: WidgetEventBase<"play_click"> & { contestId: string };
  /** Play opened your League; mode "tab" also when a blocked popup fell back to a tab. */
  play_open: WidgetEventBase<"play_open"> & { mode: "tab" | "popup"; contestId: string };
  /** The popup was closed (a tab's closing isn't reported). */
  play_close: WidgetEventBase<"play_close"> & { mode: "popup" };
}

export type WidgetEvent = WidgetEventMap[WidgetEventType];

/** Returned by mount(). */
export interface WidgetHandle {
  /** Listen to one event, or "*" for all. Returns a function that stops listening. */
  on<K extends WidgetEventType>(type: K, listener: (event: WidgetEventMap[K]) => void): () => void;
  on(type: "*", listener: (event: WidgetEvent) => void): () => void;
  /** Change options (a new brand, open, mode, layout, contest or rows reloads the widget). Returns the same handle. */
  update(options: Partial<MountOptions>): WidgetHandle;
  /** Remove the widget and its listener. Call it when the view goes away. */
  destroy(): void;
}

export interface CredexonLeagueApi {
  /** Put a widget in el (an element or its id). Mounting again into the same element replaces its widget. A missing
   *  element gives a handle that does nothing (with a console warning). */
  mount(el: Element | string, options: MountOptions): WidgetHandle;
  /** One sign-in link function for every widget on the page; null removes it. */
  setPlayUrlProvider(provider: PlayUrlProvider | null): void;
  /** The embed script's version. */
  readonly version: number;
}

declare global {
  interface Window {
    /** Set once embed.js has loaded (it may be missing before then). */
    CredexonLeague?: CredexonLeagueApi;
  }
  interface WindowEventMap {
    /** Every widget event, as a DOM event on window. */
    "credexon:event": CustomEvent<WidgetEvent>;
  }
}
