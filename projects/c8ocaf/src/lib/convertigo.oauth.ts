/*
 * OAuth sign-in in a popup window (web), used by C8oRouter.openOAuthLogin.
 *
 * The callback page of the flow (lib_OAuth getToken.html, getTokenGoogle.html, getTokenLinkedIn.html) posts the answer
 * of the provider to the window that opened the popup. Each sign-in attempt waits for that answer with its own
 * 'message' listener, which:
 * - only accepts a message posted by the popup of this attempt, from the origin of its redirect URI, and, when the
 *   answer carries them, with the redirect_uri and the state of this attempt;
 * - is removed once the answer is accepted, when the popup is closed (the attempt is then rejected), or when a new
 *   attempt opens the same popup (the previous attempt is then rejected).
 * Whether the popup was closed is read only when the window that opened it gets the focus back (the user closed the
 * popup, or came back to the application): reading popup.closed while the popup shows the page of the provider made the
 * browser report a Cross-Origin-Opener-Policy violation in the console ("would block the window.closed call").
 * Popups are named after the host of the authorize URL, so attempts on different providers never share a window.
 *
 * This file has no import and only uses erasable TypeScript, so that its tests run it with Node directly.
 */

export const OAUTH_POPUP_FEATURES = "location=no, clearsessioncache=yes, clearcache=yes";
export const OAUTH_POPUP_CLOSED = "oAuth login cancelled: the sign-in window was closed";
export const OAUTH_POPUP_BLOCKED = "oAuth login error: the sign-in window could not be opened";
export const OAUTH_POPUP_REUSED = "oAuth login cancelled: a new sign-in was started in the same window";
export const OAUTH_BAD_REDIRECT = "oAuth login error: invalid redirect URI";

export interface OAuthPopupOptions {
    /** The popup window of this attempt. */
    popup: any;
    /** Its window name (oauthPopupName). */
    name: string;
    /** The redirect URI sent to the provider: the callback page posts the answer from its origin. */
    redirectUri: any;
    /** The state sent to the provider (oauthRequestState), null when none. */
    state?: string | null;
    /** The window that receives the answer (window by default). */
    host?: any;
    /** How long after this window gets the focus back the popup is checked for closing, in ms (500 by default). */
    checkDelay?: number;
    /** How long an answer is still awaited once the popup is closed, in ms (1000 by default). */
    closeDelay?: number;
}

/** Cancels the pending attempt of each popup name. */
const pendingByPopup: { [name: string]: (reason: string) => void } = {};

function parseUrl(value: any, base?: string): URL | null {
    try {
        return base ? new URL(String(value), base) : new URL(String(value));
    } catch (e) {
        return null;
    }
}

function isHttp(url: URL | null): boolean {
    return url !== null && (url.protocol === "https:" || url.protocol === "http:");
}

function decoded(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch (e) {
        return value;
    }
}

/** The window name of the popup of an authorize URL: one per provider host. */
export function oauthPopupName(authorizeUrl: any): string {
    const url = parseUrl(authorizeUrl);
    const host = isHttp(url) ? url!.host.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") : "";
    return host ? "cafLogin_" + host : "cafLogin";
}

/** The state parameter of an authorize URL, null when it has none. */
export function oauthRequestState(authorizeUrl: any): string | null {
    const url = parseUrl(authorizeUrl);
    return url ? url.searchParams.get("state") : null;
}

/**
 * Whether a message received by the opener is the answer of this attempt: posted by its popup, from the origin of its
 * redirect URI, holding an access_token (the callback pages set "none" for a code flow), and with the redirect_uri and
 * the state of this attempt when the answer carries them.
 */
export function isOAuthAnswer(event: any, popup: any, redirect: URL, state: string | null): boolean {
    if (!event || !popup || event.source !== popup || event.origin !== redirect.origin) {
        return false;
    }
    const data = event.data;
    if (data === null || typeof data !== "object" || data.access_token === undefined || data.access_token === null) {
        return false;
    }
    if (data.redirect_uri !== undefined && data.redirect_uri !== null) {
        const answered = parseUrl(data.redirect_uri);
        if (answered === null || answered.origin !== redirect.origin || answered.pathname !== redirect.pathname) {
            return false;
        }
    }
    if (state !== null && data.state !== undefined && data.state !== null) {
        if (typeof data.state !== "string" || (data.state !== state && decoded(data.state) !== state)) {
            return false;
        }
    }
    return true;
}

/**
 * Waits for the answer of the provider posted by the callback page in the popup of this attempt. Resolves the answer;
 * rejects when the popup is missing, the redirect URI is invalid, the popup is closed without an answer, or a new
 * attempt opens the same popup. The listener is removed in every case.
 */
export function waitOAuthAnswer(options: OAuthPopupOptions): Promise<any> {
    return new Promise((resolve, reject) => {
        const host = options.host || window;
        const popup = options.popup;
        const name = String(options.name);
        const parsed = parseUrl(options.redirectUri, host.location && host.location.href ? String(host.location.href) : undefined);
        if (!popup) {
            reject(OAUTH_POPUP_BLOCKED);
            return;
        }
        if (parsed === null || !isHttp(parsed)) {
            try {
                popup.close();
            } catch (e) {
                // already closed
            }
            reject(OAUTH_BAD_REDIRECT);
            return;
        }
        const redirect: URL = parsed;
        const state =options.state === undefined || options.state === null ? null : String(options.state);
        const checkDelay = options.checkDelay !== undefined && options.checkDelay >= 0 ? options.checkDelay : 500;
        const closeDelay = options.closeDelay !== undefined && options.closeDelay >= 0 ? options.closeDelay : 1000;
        let done = false;
        let checker: any = null;
        let closer: any = null;
        const page = host.document;

        const finish = () => {
            done = true;
            host.removeEventListener("message", onMessage);
            host.removeEventListener("focus", onFocus);
            if (page && typeof page.removeEventListener === "function") {
                page.removeEventListener("visibilitychange", onVisible);
            }
            if (checker !== null) {
                clearTimeout(checker);
                checker = null;
            }
            if (closer !== null) {
                clearTimeout(closer);
                closer = null;
            }
            if (pendingByPopup[name] === cancel) {
                delete pendingByPopup[name];
            }
        };
        const cancel = (reason: string) => {
            if (!done) {
                finish();
                reject(reason);
            }
        };
        const onMessage = (event: any) => {
            if (!done && isOAuthAnswer(event, popup, redirect, state)) {
                finish();
                resolve(event.data);
            }
        };
        // this window has the focus back: a moment later, the popup is looked at once
        const onFocus = () => {
            if (done || closer !== null) {
                return;
            }
            if (checker !== null) {
                clearTimeout(checker);
            }
            checker = setTimeout(() => {
                checker = null;
                let closed = false;
                try {
                    closed = popup.closed === true;
                } catch (e) {
                    closed = false;
                }
                if (closed && !done && closer === null) {
                    // the answer may still be on its way when the callback page closes the popup
                    closer = setTimeout(() => cancel(OAUTH_POPUP_CLOSED), closeDelay);
                }
            }, checkDelay);
        };
        const onVisible = () => {
            if (page.visibilityState !== "hidden") {
                onFocus();
            }
        };

        // a new attempt that opens the same popup ends the previous one: both would otherwise accept its answer
        const previous = pendingByPopup[name];
        if (previous) {
            previous(OAUTH_POPUP_REUSED);
        }
        pendingByPopup[name] = cancel;
        host.addEventListener("message", onMessage);
        host.addEventListener("focus", onFocus);
        if (page && typeof page.addEventListener === "function") {
            page.addEventListener("visibilitychange", onVisible);
        }
    });
}
