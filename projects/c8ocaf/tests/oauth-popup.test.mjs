// Tests of the OAuth popup sign-in (src/lib/convertigo.oauth.ts), run with Node directly:
//   npm run test:oauth
// The browser is simulated: the host window keeps its 'message' and 'focus' listeners, popups are reused by name like
// window.open does, closing a popup gives the focus back to the host, and the callback page of a popup posts its answer
// with a given origin. Each read of popup.closed is counted: the browser reports a Cross-Origin-Opener-Policy violation
// for a read while the popup shows the page of a provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    OAUTH_BAD_REDIRECT,
    OAUTH_POPUP_BLOCKED,
    OAUTH_POPUP_CLOSED,
    OAUTH_POPUP_REUSED,
    isOAuthAnswer,
    oauthPopupName,
    oauthRequestState,
    waitOAuthAnswer,
} from "../src/lib/convertigo.oauth.ts";

const APP = "https://forms.example.com";
const CLOUD = "https://c8ocloud.convertigo.net";
const CALLBACK = {
    microsoft: CLOUD + "/convertigo/projects/lib_OAuth/getToken.html",
    google: CLOUD + "/convertigo/projects/lib_OAuth/getTokenGoogle.html",
    linkedin: CLOUD + "/convertigo/projects/lib_OAuth/getTokenLinkedIn.html",
};
// authorize URLs as the OAuthLoginAction of the Mobile Builder template builds them, with the redirect_uri added
const AUTHORIZE = {
    microsoft: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=ms&response_type=id_token+token" +
        "&scope=openid&response_mode=fragment&state=12345&nonce=678910&redirect_uri=" + CALLBACK.microsoft,
    google: "https://accounts.google.com/o/oauth2/v2/auth?client_id=gg&response_type=code&scope=openid email" +
        "&state=c8ocsrf&nonce=1&redirect_uri=" + CALLBACK.google,
    linkedin: "https://www.linkedin.com/oauth/v2/authorization?client_id=li&response_type=code&scope=r_liteprofile" +
        "&state=c8ocsrf&redirect_uri=" + CALLBACK.linkedin,
};
// answers posted by the lib_OAuth callback pages
const ANSWER = {
    microsoft: () => ({ access_token: "ms-token", id_token: "ms-id", token_type: "Bearer", state: "12345" }),
    google: (code = "google-code") => ({ code, state: "c8ocsrf", access_token: "none", redirect_uri: CALLBACK.google }),
    linkedin: (code = "linkedin-code") => ({ code, state: "c8ocsrf", access_token: "none", redirect_uri: CALLBACK.linkedin }),
};
const FAST = { checkDelay: 2, closeDelay: 5 };

class FakeHost {
    constructor() {
        this.location = { href: APP + "/convertigo/projects/C8Oforms/DisplayObjects/mobile/" };
        this.listeners = new Set();
        this.focusListeners = new Set();
        this.popups = new Map();
    }
    addEventListener(type, listener) {
        if (type === "message") this.listeners.add(listener);
        if (type === "focus") this.focusListeners.add(listener);
    }
    removeEventListener(type, listener) {
        if (type === "message") this.listeners.delete(listener);
        if (type === "focus") this.focusListeners.delete(listener);
    }
    focus() {
        for (const listener of [...this.focusListeners]) listener({ type: "focus" });
    }
    // window.open(url, name): a window of that name still open is reused; closing it gives the focus back here
    open(url, name) {
        let popup = this.popups.get(name);
        if (!popup || popup.isClosed) {
            const host = this;
            popup = {
                name, isClosed: false, reads: 0,
                get closed() { this.reads++; return this.isClosed; },
                close() { this.isClosed = true; host.focus(); },
            };
            this.popups.set(name, popup);
        }
        popup.url = url;
        return popup;
    }
    // what the browser does for opener.postMessage(data, '*') from a page of that origin in that window
    post(source, origin, data) {
        for (const listener of [...this.listeners]) listener({ type: "message", source, origin, data });
    }
}

// what C8oRouter.openOAuthLogin does for a web sign-in attempt
function attempt(host, provider, options = {}) {
    const url = AUTHORIZE[provider];
    const name = oauthPopupName(url);
    const popup = host.open(url, name);
    const promise = waitOAuthAnswer({ popup, name, redirectUri: CALLBACK[provider], state: oauthRequestState(url), host, ...FAST, ...options });
    const result = { popup, settled: false, value: undefined, error: undefined };
    result.done = promise.then(
        (value) => Object.assign(result, { settled: true, value }),
        (error) => Object.assign(result, { settled: true, error }),
    );
    return result;
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("popups are named per provider host", () => {
    const names = Object.values(AUTHORIZE).map(oauthPopupName);
    assert.deepEqual(names, ["cafLogin_login_microsoftonline_com", "cafLogin_accounts_google_com", "cafLogin_www_linkedin_com"]);
    assert.equal(oauthPopupName("https://sso.example.com:8443/realms/x/protocol/openid-connect/auth?client_id=a"), "cafLogin_sso_example_com_8443");
    assert.equal(oauthPopupName("not a url"), "cafLogin");
    assert.equal(oauthPopupName("javascript:alert(1)"), "cafLogin");
});

test("the state of an authorize URL is read from its query", () => {
    assert.equal(oauthRequestState(AUTHORIZE.microsoft), "12345");
    assert.equal(oauthRequestState(AUTHORIZE.google), "c8ocsrf");
    assert.equal(oauthRequestState("https://idp.example.com/auth?client_id=a"), null);
    assert.equal(oauthRequestState("not a url"), null);
});

test("the answer of the popup is resolved and its listener removed", async () => {
    const host = new FakeHost();
    const linkedin = attempt(host, "linkedin");
    assert.equal(host.listeners.size, 1);
    host.post(linkedin.popup, CLOUD, ANSWER.linkedin());
    await linkedin.done;
    assert.deepEqual(linkedin.value, ANSWER.linkedin());
    assert.equal(host.listeners.size, 0);
    // a second answer finds no listener
    host.post(linkedin.popup, CLOUD, ANSWER.linkedin("again"));
    assert.equal(host.listeners.size, 0);
});

test("Google, Microsoft, Google then LinkedIn: the LinkedIn code reaches only the LinkedIn attempt", async () => {
    const host = new FakeHost();
    const google1 = attempt(host, "google");
    const microsoft = attempt(host, "microsoft");
    const google2 = attempt(host, "google");
    await tick();
    // the second Google attempt opens the same popup: the first one ends there
    assert.equal(google2.popup, google1.popup);
    assert.equal(google1.error, OAUTH_POPUP_REUSED);
    assert.equal(host.listeners.size, 2);

    const linkedin = attempt(host, "linkedin");
    assert.notEqual(linkedin.popup, google2.popup);
    assert.notEqual(linkedin.popup, microsoft.popup);
    host.post(linkedin.popup, CLOUD, ANSWER.linkedin());
    await linkedin.done;
    await tick();
    assert.deepEqual(linkedin.value, ANSWER.linkedin());
    assert.equal(google2.settled, false, "the pending Google attempt did not get the LinkedIn code");
    assert.equal(microsoft.settled, false, "the pending Microsoft attempt did not get the LinkedIn code");

    // the abandoned popups are closed: their attempts end and nothing listens any more
    google2.popup.close();
    microsoft.popup.close();
    await Promise.all([google2.done, microsoft.done]);
    assert.equal(google2.error, OAUTH_POPUP_CLOSED);
    assert.equal(microsoft.error, OAUTH_POPUP_CLOSED);
    assert.equal(host.listeners.size, 0);
});

test("a message from another window is ignored", async () => {
    const host = new FakeHost();
    const google = attempt(host, "google");
    const other = host.open("https://evil.example.net/", "other");
    host.post(other, CLOUD, ANSWER.google("stolen"));
    host.post(null, CLOUD, ANSWER.google("no source"));
    await tick();
    assert.equal(google.settled, false);
    host.post(google.popup, CLOUD, ANSWER.google());
    await google.done;
    assert.equal(google.value.code, "google-code");
});

test("a message of the popup from another origin than the redirect URI is ignored", async () => {
    const host = new FakeHost();
    const microsoft = attempt(host, "microsoft");
    for (const origin of ["https://evil.example.net", "http://c8ocloud.convertigo.net", "https://c8ocloud.convertigo.net:8443", APP, "null"]) {
        host.post(microsoft.popup, origin, ANSWER.microsoft());
    }
    await tick();
    assert.equal(microsoft.settled, false);
    host.post(microsoft.popup, CLOUD, ANSWER.microsoft());
    await microsoft.done;
    assert.equal(microsoft.value.access_token, "ms-token");
});

test("the expected origin follows the redirect URI (callback on the application server)", async () => {
    const host = new FakeHost();
    const own = APP + "/convertigo/projects/lib_OAuth/getTokenGoogle.html";
    const url = AUTHORIZE.google.replace(CALLBACK.google, own);
    const name = oauthPopupName(url);
    const popup = host.open(url, name);
    const promise = waitOAuthAnswer({ popup, name, redirectUri: own, state: "c8ocsrf", host, ...FAST });
    host.post(popup, CLOUD, { ...ANSWER.google("from cloud"), redirect_uri: own });
    host.post(popup, APP, { ...ANSWER.google(), redirect_uri: own });
    assert.equal((await promise).code, "google-code");
});

test("an answer for another redirect URI or another state is ignored", async () => {
    const host = new FakeHost();
    const google = attempt(host, "google");
    // the LinkedIn callback page, same origin, in the Google popup
    host.post(google.popup, CLOUD, ANSWER.linkedin());
    host.post(google.popup, CLOUD, { ...ANSWER.google("bad state"), state: "12345" });
    host.post(google.popup, CLOUD, { ...ANSWER.google("bad redirect"), redirect_uri: "not a url" });
    await tick();
    assert.equal(google.settled, false);
    host.post(google.popup, CLOUD, ANSWER.google());
    await google.done;
    assert.equal(google.value.code, "google-code");
});

test("messages that are not an answer are ignored (captcha, other scripts)", async () => {
    const host = new FakeHost();
    const microsoft = attempt(host, "microsoft");
    for (const data of [null, undefined, "access_token=x", 42, {}, { access_token: null }, { type: "recaptcha-setup" }]) {
        host.post(microsoft.popup, CLOUD, data);
    }
    await tick();
    assert.equal(microsoft.settled, false);
    host.post(microsoft.popup, CLOUD, ANSWER.microsoft());
    await microsoft.done;
    assert.equal(microsoft.value.access_token, "ms-token");
});

test("an encoded state in the answer is accepted", () => {
    const popup = {};
    const redirect = new URL(CALLBACK.linkedin);
    assert.equal(isOAuthAnswer({ source: popup, origin: CLOUD, data: { access_token: "none", state: "a%20b" } }, popup, redirect, "a b"), true);
    assert.equal(isOAuthAnswer({ source: popup, origin: CLOUD, data: { access_token: "none", state: ["a b"] } }, popup, redirect, "a b"), false);
    // a provider that does not echo the state is still accepted
    assert.equal(isOAuthAnswer({ source: popup, origin: CLOUD, data: { access_token: "t" } }, popup, redirect, "a b"), true);
});

test("a popup closed without an answer rejects the attempt and removes its listener", async () => {
    const host = new FakeHost();
    const linkedin = attempt(host, "linkedin");
    linkedin.popup.close();
    await linkedin.done;
    assert.equal(linkedin.error, OAUTH_POPUP_CLOSED);
    assert.equal(host.listeners.size, 0);
});

test("the popup is not read while the user signs in in it: no Cross-Origin-Opener-Policy report", async () => {
    const host = new FakeHost();
    const google = attempt(host, "google");
    await tick(30);
    assert.equal(google.popup.reads, 0, "popup.closed is not polled");
    // the user comes back to the application with the popup still open: it is read once, the attempt goes on
    host.focus();
    host.focus();
    await tick(30);
    assert.equal(google.popup.reads, 1);
    assert.equal(google.settled, false);
    // the callback page answers and closes the popup: the answer ends the attempt, the popup is not read again
    host.post(google.popup, CLOUD, ANSWER.google());
    google.popup.close();
    await google.done;
    await tick(30);
    assert.equal(google.value.code, "google-code");
    assert.equal(google.popup.reads, 1);
    assert.equal(host.listeners.size + host.focusListeners.size, 0);
});

test("a tab of the application shown again looks at the popup (mobile browsers open it as a tab)", async () => {
    const host = new FakeHost();
    const visibility = new Set();
    host.document = {
        visibilityState: "hidden",
        addEventListener: (type, listener) => type === "visibilitychange" && visibility.add(listener),
        removeEventListener: (type, listener) => type === "visibilitychange" && visibility.delete(listener),
    };
    const linkedin = attempt(host, "linkedin");
    assert.equal(visibility.size, 1);
    linkedin.popup.isClosed = true; // the tab of the provider is closed, the focus does not come back as an event
    host.document.visibilityState = "visible";
    for (const listener of [...visibility]) listener({ type: "visibilitychange" });
    await linkedin.done;
    assert.equal(linkedin.error, OAUTH_POPUP_CLOSED);
    assert.equal(visibility.size, 0);
});

test("an answer posted while the callback page closes the popup is still accepted", async () => {
    const host = new FakeHost();
    const linkedin = attempt(host, "linkedin", { checkDelay: 1, closeDelay: 50 });
    linkedin.popup.close();
    await tick(10);
    assert.equal(linkedin.settled, false);
    host.post(linkedin.popup, CLOUD, ANSWER.linkedin());
    await linkedin.done;
    assert.equal(linkedin.value.code, "linkedin-code");
    assert.equal(host.listeners.size, 0);
});

test("a blocked popup or an invalid redirect URI rejects at once", async () => {
    const host = new FakeHost();
    await assert.rejects(waitOAuthAnswer({ popup: null, name: "x", redirectUri: CALLBACK.google, host }), (e) => e === OAUTH_POPUP_BLOCKED);
    const popup = host.open("about:blank", "y");
    await assert.rejects(waitOAuthAnswer({ popup, name: "y", redirectUri: "javascript:alert(1)", host }), (e) => e === OAUTH_BAD_REDIRECT);
    assert.equal(popup.isClosed, true);
    assert.equal(host.listeners.size, 0);
});

test("C8oRouter opens its sign-in popups through convertigo.oauth.ts", () => {
    const source = readFileSync(new URL("../src/lib/convertigo.router.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /addEventListener\(\s*['"]message['"]/, "no message listener of its own");
    assert.doesNotMatch(source, /window\.open\([^)]*["']cafLogin["']/, "no shared popup name");
    assert.match(source, /waitOAuthAnswer\(\{ popup: popup, name: name, redirectUri: redirectUri, state: oauthRequestState\(url\) \}\)/);
    assert.match(source, /window\.open\('about:blank', oauthPopupName\(url\), OAUTH_POPUP_FEATURES\)/);
    assert.match(source, /this\.openOAuthLogin\(url, redirectUri, isABoringBrowser, win\)/);
});
