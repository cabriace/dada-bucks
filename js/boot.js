/* Dada Bucks — instant boot routing (js/boot.js)
   Loaded BLOCKING in index.html <head> (CSP forbids inline scripts, so
   this tiny external file is the pre-paint hook). It synchronously
   checks for a stored Supabase session + last-view hint BEFORE the
   landing nav / skeleton can paint:
     - signed in + hint  -> redirect straight to /parent or /kid
     - signed in, no hint -> branded splash while js/auth.js resolves
     - signed out         -> landing shows immediately (no skeleton)
     - auth email link    -> splash; never redirect away from a
                             recovery/confirmation landing
   The hint is only a routing shortcut: parent/kid pages still verify
   the real session + membership and bounce anyone who doesn't belong.
   A sessionStorage guard stops a stale/wrong hint from looping. */
(function () {
  'use strict';
  var HINT_KEY = 'dada-last-view';
  var GUARD_KEY = 'dada-boot-redirect';
  var root = document.documentElement;

  function splash() {
    root.classList.add('dada-booting');
    // Failsafe: if auth.js somehow never resolves, don't strand the
    // visitor on the splash forever.
    setTimeout(function () { root.classList.remove('dada-booting'); }, 12000);
  }
  function signedOut() {
    try { localStorage.removeItem(HINT_KEY); } catch (e) {}
    root.classList.add('dada-signed-out');
  }

  try {
    var hash = window.location.hash || '';
    var search = window.location.search || '';
    // Email-link landings (recovery / confirm / email change) and auth
    // errors must stay on index for auth.js — never instant-redirect.
    if (/access_token|refresh_token|type=(recovery|signup|email_change|invite|magiclink)|error/.test(hash) ||
        /[?&](code|error|error_code)=/.test(search)) {
      splash();
      return;
    }

    // Find the Supabase session token (sb-<ref>-auth-token).
    var session = null;
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (!key || !/^sb-.*-auth-token$/.test(key)) continue;
      try {
        var parsed = JSON.parse(localStorage.getItem(key) || 'null');
        var candidate = parsed && (parsed.currentSession || parsed.session || parsed);
        if (candidate && candidate.access_token) { session = candidate; break; }
      } catch (e) { /* malformed entry: treat as no session */ }
    }

    if (!session) { signedOut(); return; }

    // Expired access token with no refresh token = truly signed out.
    // With a refresh token, Supabase silently renews — still signed in.
    var expiresAt = Number(session.expires_at || 0);
    if (expiresAt && expiresAt * 1000 < Date.now() && !session.refresh_token) {
      signedOut();
      return;
    }

    var hint = null;
    try { hint = localStorage.getItem(HINT_KEY); } catch (e) {}
    if (hint !== 'parent' && hint !== 'kid') { splash(); return; }

    // Loop guard: if we already instant-redirected to this view in the
    // last 15s and we're back on index, the hint was wrong for this
    // account (shared device / pending / role changed). Splash and let
    // auth.js resolve the real route instead of bouncing forever.
    var now = Date.now();
    try {
      var guard = JSON.parse(sessionStorage.getItem(GUARD_KEY) || 'null');
      if (guard && guard.view === hint && now - guard.ts < 15000) {
        splash();
        return;
      }
      sessionStorage.setItem(GUARD_KEY, JSON.stringify({ view: hint, ts: now }));
    } catch (e) { /* storage unavailable: redirect anyway */ }

    window.location.replace(hint);
  } catch (e) {
    // localStorage blocked (private mode etc.): splash, auth.js decides.
    splash();
  }
})();
