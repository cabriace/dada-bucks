/* Dada Bucks native-feel helpers: service worker registration,
   haptics, and the install prompt. Safe no-ops where unsupported. */
(function () {
  'use strict';
  var PATTERNS = {
    tap: 8, success: [12, 40, 18], celebrate: [15, 50, 15, 50, 30],
    gentle: 25, warn: [35, 60, 35], sent: [10, 35, 10]
  };
  function buzz(kind) {
    try {
      if (navigator.vibrate) navigator.vibrate(PATTERNS[kind] || kind || 8);
    } catch (e) {}
  }
  window.DadaNative = { buzz: buzz };

  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    });
  }

  /* ------------------------------------------------ install prompt */
  var card = document.getElementById('install-card');
  if (!card) return;
  var KEY = 'dada-install-dismissed';
  var dismissed = false;
  try { dismissed = !!window.localStorage.getItem(KEY); } catch (e) {}
  var standalone = window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  if (dismissed || standalone) return;

  var deferred = null;
  var title = card.querySelector('[data-install-title]');
  var body = card.querySelector('[data-install-body]');
  var action = card.querySelector('[data-install-action]');
  var close = card.querySelector('[data-install-close]');
  function hide(remember) {
    card.hidden = true;
    if (remember) { try { window.localStorage.setItem(KEY, '1'); } catch (e) {} }
  }
  if (close) close.addEventListener('click', function () { hide(true); });

  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    deferred = event;
    if (title) title.textContent = '📱 Install Dada Bucks';
    if (body) body.textContent = 'Add it to your home screen — full-screen, fast, and it opens even with no signal.';
    if (action) action.hidden = false;
    card.hidden = false;
  });
  if (action) action.addEventListener('click', function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () { deferred = null; hide(true); });
  });
  window.addEventListener('appinstalled', function () { hide(true); });

  // iOS Safari has no install prompt API: show the Share-sheet steps,
  // only on iPhone/iPad Safari and only until dismissed once.
  var ua = navigator.userAgent || '';
  var isIOS = /iphone|ipad|ipod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isSafari = /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
  if (isIOS && isSafari && !deferred) {
    if (title) title.textContent = '📱 Put Dada Bucks on your home screen';
    if (body) body.innerHTML = 'Tap <strong>Share</strong> ⬆️ below, then <strong>Add to Home Screen</strong>. It opens full-screen like a real app.';
    if (action) action.hidden = true;
    card.hidden = false;
  }
})();
