/**
 * Dada Bucks — Child view logic (js/kid.js)
 * ---------------------------------------------------------------------------
 * KID PAGE ONLY: 💰 My Bucks · 🛒 Shop · 🐷 Savings · 😀 Me.
 *
 * Requires a signed-in child whose link a grown-up has confirmed:
 * boot() bounces everyone else to index.html (a pending child lands on
 * the "a grown-up needs to say yes" screen there).
 *
 * Multi-family v1: a child in two households gets two POCKETS — one
 * separate economy per house, side by side on My Bucks, labeled by
 * house ("Dad's house" / "Mom's house", editable ✏️). Tapping a pocket
 * selects it; Shop/Savings/History always show that pocket's label.
 * A pending pocket shows only "waiting" — no family name, no numbers.
 * Single-pocket (and pre-migration) the page is exactly as before.
 * Joining another family lives in Me (code entry, pending after).
 *
 * There are NO parent controls here by design — no settings, no strikes
 * controls, no approvals. The only money-out action a child can take is building a
 * spend REQUEST; a grown-up approves or denies it on parent.html. All
 * rules are enforced in js/store.js; this file only renders + calls it.
 * Data syncs across devices through Supabase: realtime updates
 * (Store.subscribe) and window focus both refresh the page, so an
 * approval on a grown-up's phone shows up here on its own.
 */
(function () {
  'use strict';

  var TABS = [
    { id: 'balance', icon: '💰', label: 'My Bucks' },
    { id: 'shop', icon: '🛒', label: 'Shop' },
    { id: 'savings', icon: '🐷', label: 'Savings' },
    { id: 'learning', icon: '🎓', label: 'Learning' },
    { id: 'me', icon: '😀', label: 'Me' }
  ];
  var activeTab = 'balance';
  var cart = {}; // { itemId: qty } — in-memory only until checkout
  var saveAmt = 10; // stepper amount on the Savings tab
  var waysExpanded = false; // Ways to earn: first 5, expandable
  var meAvatar = null; // avatar chosen in the Me-tab profile editor
  var txExpanded = false; // My history: recent 5, expandable
  var mePage = null; // Me hub: null = hub root, else sub-page id
  var editingPocketId = null; // pocket whose label is being edited inline
  var lastFamilyId = null;    // detect pocket switches (cart reset)

  var CTX = null;   // Store context (the signed-in child)
  var S = null;     // snapshot for this child (Store.loadSnapshot)
  var refreshing = false;
  var refreshQueued = false; // realtime event landed mid-refresh
  var unsubscribeFn = null;
  var subscribedKey = null; // pocket set the realtime channel watches

  var tabsEl = document.getElementById('tabs');
  var viewEl = document.getElementById('view');

  /* ------------------------------------------------------------ utilities */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(ts) {
    var d = new Date(ts);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' · ' +
           d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function toast(msg) {
    var root = document.getElementById('toast-root');
    root.innerHTML = '<div class="toast animate-pop">' + esc(msg) + '</div>';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { root.innerHTML = ''; }, 2800);
  }

  /* ------------------------------------------------- info button (i) */
  // Reusable "what does this do?" circled-i information button.
  // Tapping it opens a short kid-friendly pop-up instead of wordy
  // page text. Shop first (2026-12-14), then Ways to Earn on
  // My Bucks, then Savings + Me (2026-12-15, Mr Cesar approved the
  // pattern). (He meant an information "i", not an eyeball.)
  function infoBtn(text, label) {
    return '<button type="button" class="info-btn" data-info="' +
      esc(text) + '" aria-label="' + esc(label || 'What does this do?') +
      '" title="What does this do?">' +
      '<span class="info-i" aria-hidden="true">i</span></button>';
  }
  function wireInfoBtns(root) {
    root.querySelectorAll('[data-info]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openInfoModal(btn.getAttribute('data-info'));
      });
    });
  }
  function openInfoModal(text) {
    var overlay = document.createElement('div');
    overlay.className = 'decision-overlay info-overlay';
    overlay.innerHTML =
      '<div class="decision-card info-card" role="dialog" aria-modal="true" ' +
        'aria-live="polite" aria-label="How it works">' +
        '<div class="info-icon" aria-hidden="true">' +
          '<span class="info-i">i</span></div>' +
        '<p class="decision-msg" style="margin-top:8px;">' + esc(text) + '</p>' +
        '<button class="btn btn-primary btn-big decision-dismiss" type="button">Got it!</button>' +
      '</div>';
    function dismiss() {
      document.removeEventListener('keydown', onKey);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }
    function onKey(e) { if (e.key === 'Escape') dismiss(); }
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) dismiss();
    });
    overlay.querySelector('.decision-dismiss').addEventListener('click', dismiss);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    var btn = overlay.querySelector('.decision-dismiss');
    if (btn && btn.focus) btn.focus();
  }


  /* --------------------------------- forgot password (signed in) */
  // Dec 16: signed-in but forgot current password -> emailed recovery
  // code (same Store reset-by-code as sign-in screen), stay signed in.
  // State survives re-renders/realtime refreshes.
  var forgotPwState = null; // null | 'confirm' | 'code'
  var forgotPwError = '';
  function forgotPwHtml() {
    var email = (CTX.user && CTX.user.email) || '';
    var html = '<p style="text-align:center; margin:14px 0 0;">' +
      '<button class="btn btn-small" id="me-forgot-open">Forgot your password?</button></p>';
    if (!forgotPwState) return html;
    html += '<div class="center-stack" style="margin-top:12px;">';
    if (forgotPwState === 'confirm') {
      html += '<p class="muted" style="margin:0; text-align:center;">' + 'We’ll email a 6-digit code to <strong>' + esc(email) + '</strong>. Ask a grown-up to help you check the email, then type the code here to set a new password.' + '</p>' +
        '<button class="btn btn-primary" id="me-forgot-send">Email me a code</button>' +
        '<button class="btn btn-small" id="me-forgot-cancel">Cancel</button>';
    } else {
      html += '<p class="muted" style="margin:0; text-align:center;">Check <strong>' + esc(email) +
        '</strong> for your 6-digit code.</p>' +
        '<label class="field"><span class="label">6-digit code</span>' +
          '<input class="input" id="me-forgot-code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" style="letter-spacing:0.3em; text-align:center; font-size:22px;"></label>' +
        '<label class="field"><span class="label">New password</span>' +
          '<input class="input" id="me-forgot-new1" type="password" placeholder="New password (' + Store.PASSWORD_MIN + '+ characters)" autocomplete="new-password"></label>' +
        '<label class="field"><span class="label">Type it again</span>' +
          '<input class="input" id="me-forgot-new2" type="password" placeholder="Type it again" autocomplete="new-password"></label>' +
        (forgotPwError ? '<p style="font-weight:800; color:#D93A2B; margin:0; text-align:center;">' + esc(forgotPwError) + '</p>' : '') +
        '<button class="btn btn-primary" id="me-forgot-submit">Set new password</button>' +
        '<button class="btn btn-small" id="me-forgot-resend">Resend code</button>' +
        '<button class="btn btn-small" id="me-forgot-cancel">Cancel</button>';
    }
    return html + '</div>';
  }
  function wireForgotPw() {
    var email = (CTX.user && CTX.user.email) || '';
    var open = document.getElementById('me-forgot-open');
    if (open) open.addEventListener('click', function () {
      forgotPwState = 'confirm'; forgotPwError = ''; render();
    });
    var cancel = document.getElementById('me-forgot-cancel');
    if (cancel) cancel.addEventListener('click', function () {
      forgotPwState = null; forgotPwError = ''; render();
    });
    var send = document.getElementById('me-forgot-send');
    if (send) send.addEventListener('click', async function () {
      send.disabled = true; send.textContent = 'One sec…';
      var r = await Store.requestPasswordReset(email);
      if (!r.ok) { forgotPwError = r.reason; toast(r.reason); render(); return; }
      forgotPwState = 'code'; forgotPwError = '';
      toast('Code sent — check your email. 📧');
      render();
    });
    var resend = document.getElementById('me-forgot-resend');
    if (resend) resend.addEventListener('click', async function () {
      resend.disabled = true;
      var r = await Store.requestPasswordReset(email);
      toast(r.ok ? 'Fresh code sent — check your email. 📧' : r.reason);
      var left = 60;
      resend.textContent = 'Resend code (' + left + 's)';
      var timer = setInterval(function () {
        left -= 1;
        var btn = document.getElementById('me-forgot-resend');
        if (!btn || left <= 0) {
          clearInterval(timer);
          if (btn) { btn.disabled = false; btn.textContent = 'Resend code'; }
        } else btn.textContent = 'Resend code (' + left + 's)';
      }, 1000);
    });
    var submit = document.getElementById('me-forgot-submit');
    if (submit) submit.addEventListener('click', async function () {
      var code = document.getElementById('me-forgot-code').value;
      var p1 = document.getElementById('me-forgot-new1').value;
      var p2 = document.getElementById('me-forgot-new2').value;
      if (!code.trim()) { toast('Type the code from the email first!'); return; }
      if (p1 !== p2) { toast('The two passwords don’t match — try again!'); return; }
      submit.disabled = true; submit.textContent = 'One sec…';
      var r = await Store.resetPasswordWithCode(email, code, p1);
      if (!r.ok) {
        forgotPwError = r.reason;
        if (r.verified) forgotPwError = r.reason + ' Try setting the password again.';
        render();
        return;
      }
      forgotPwState = null; forgotPwError = '';
      toast('Password updated! Use it next time you sign in. 🔑');
      refresh();
    });
  }

  /* ------------------------------------------- request decision pop-up */
  // When a grown-up approves/denies a spend request, a big friendly
  // pop-up lands on the kid's screen right away (realtime refresh ->
  // checkRequestDecisions). No false pops:
  //  - First ever check on a device baselines silently: everything
  //    already resolved is marked seen, pending ones are tracked.
  //  - A request pops once when it flips pending -> approved/denied,
  //    or when it was created AND decided while the app was closed
  //    (resolved after the baseline) — so next open shows it once.
  //  - Notified ids persist in memory + sessionStorage + localStorage
  //    (per child), so refresh/re-render/realtime duplicates and
  //    reopening never repeat a pop-up. Old history never replays.
  var decisionQueue = [];
  var decisionShowing = false;
  var decisionNotifiedMem = {}; // id -> status, this page session

  function decisionStorageKey() {
    return 'dada-decisions-' + ((CTX && CTX.profile && CTX.profile.id) || 'kid');
  }
  function loadDecisionState() {
    try {
      var raw = window.localStorage.getItem(decisionStorageKey()) ||
                window.sessionStorage.getItem(decisionStorageKey());
      if (!raw) return null;
      var st = JSON.parse(raw);
      if (!st || typeof st !== 'object') return null;
      st.pending = st.pending || {};
      st.notified = st.notified || {};
      return st;
    } catch (e) { return null; }
  }
  function saveDecisionState(st) {
    // Keep the notified set bounded (ids are uuids; 60 is plenty).
    var ids = Object.keys(st.notified);
    if (ids.length > 60) {
      ids.slice(0, ids.length - 60).forEach(function (id) { delete st.notified[id]; });
    }
    try {
      var raw = JSON.stringify(st);
      window.localStorage.setItem(decisionStorageKey(), raw);
      window.sessionStorage.setItem(decisionStorageKey(), raw);
    } catch (e) { /* private mode etc. — memory set still dedupes */ }
  }

  async function checkRequestDecisions() {
    if (!CTX || !CTX.profile || !Store.loadMyRequestStatuses) return;
    var requests;
    try {
      requests = await Store.loadMyRequestStatuses();
    } catch (e) { return; } // pop-up is a bonus; never break refresh
    var ownId = CTX.profile.id;
    requests = (requests || []).filter(function (r) { return r.childId === ownId; });

    var st = loadDecisionState();
    if (!st) {
      // Fresh device / first ever check: baseline, no pops for history.
      st = { baselineAt: Date.now(), pending: {}, notified: {} };
      requests.forEach(function (r) {
        if (r.status === 'pending') st.pending[r.id] = 1;
        else { st.notified[r.id] = r.status; decisionNotifiedMem[r.id] = r.status; }
      });
      saveDecisionState(st);
      return;
    }

    var fresh = [];
    requests.forEach(function (r) {
      if (r.status === 'pending') { st.pending[r.id] = 1; return; }
      if (r.status !== 'approved' && r.status !== 'denied') return;
      if (st.notified[r.id] || decisionNotifiedMem[r.id]) {
        delete st.pending[r.id];
        return;
      }
      var wasPending = !!st.pending[r.id];
      var decidedSinceBaseline = r.resolvedAt && st.baselineAt &&
        r.resolvedAt > st.baselineAt;
      if (wasPending || decidedSinceBaseline) fresh.push(r);
      // Mark before showing: duplicates/reloads can never re-pop.
      st.notified[r.id] = r.status;
      decisionNotifiedMem[r.id] = r.status;
      delete st.pending[r.id];
    });
    saveDecisionState(st);

    // Oldest decision first, queued one at a time.
    fresh.sort(function (a, b) {
      return (a.resolvedAt || a.createdAt || 0) - (b.resolvedAt || b.createdAt || 0);
    });
    for (var i = 0; i < fresh.length; i++) {
      var details = null;
      try { details = await Store.loadMyRequestDetails(fresh[i].id); } catch (e) {}
      decisionQueue.push(details || fresh[i]);
    }
    showNextDecision();
  }

  function decisionPocketLabel(familyId) {
    if (!multiPocket()) return '';
    var label = '';
    pockets().forEach(function (pk) {
      if (pk.familyId === familyId && pk.linkStatus === 'active') label = pk.label;
    });
    return label;
  }

  function showNextDecision() {
    if (decisionShowing || !decisionQueue.length) return;
    decisionShowing = true;
    var req = decisionQueue.shift();
    var approved = req.status === 'approved';
    if (window.DadaNative) DadaNative.buzz(approved ? 'celebrate' : 'gentle');
    var lines = req.lines || [];
    var treatHtml = lines.length
      ? '<div class="decision-treats">' + lines.map(function (l) {
          return '<div class="decision-treat"><span aria-hidden="true">' + esc(l.icon || '🎁') +
            '</span> ' + esc(l.name) + (l.qty > 1 ? ' × ' + l.qty : '') +
            ' <strong>' + l.lineTotal + ' DB</strong></div>';
        }).join('') + '</div>'
      : (req.total ? '<p class="decision-total">' + req.total + ' DB</p>' : '');
    var pocketLabel = decisionPocketLabel(req.familyId);
    var burst = approved
      ? '<div class="decision-burst" aria-hidden="true">' +
          ['🎉', '⭐', '⭐', '🎊', '🌟', '🎉', '⭐', '⭐'].map(function (e, i) {
            return '<span style="left:' + (6 + i * 12) + '%; animation-delay:' +
              (i * 0.09) + 's;">' + e + '</span>';
          }).join('') + '</div>'
      : '';

    var overlay = document.createElement('div');
    overlay.className = 'decision-overlay';
    overlay.innerHTML =
      '<div class="decision-card ' + (approved ? 'decision-approved' : 'decision-denied') +
        '" role="dialog" aria-modal="true" aria-live="polite" aria-labelledby="decision-title">' +
        burst +
        '<div class="decision-emoji" aria-hidden="true">' + (approved ? '🎉' : '💛') + '</div>' +
        '<h2 class="decision-title" id="decision-title">' +
          (approved ? 'Request approved!' : 'Not this time') + '</h2>' +
        (pocketLabel ? '<div class="pocket-banner" style="margin:10px 0 0;">🏠 ' +
          esc(pocketLabel) + ' pocket</div>' : '') +
        treatHtml +
        '<p class="decision-msg">' +
          (approved
            ? 'A grown-up said yes — enjoy! 🎈'
            : 'Your request was denied — but your Bucks are still yours. Try again later! 💛') +
        '</p>' +
        '<button class="btn btn-primary btn-big decision-dismiss" type="button">' +
          (approved ? 'Yay! 🎉' : 'Okay 💛') + '</button>' +
      '</div>';

    function dismiss() {
      document.removeEventListener('keydown', onKey);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      decisionShowing = false;
      showNextDecision();
      if (typeof showNextGift === 'function') showNextGift();
    }
    function onKey(e) { if (e.key === 'Escape') dismiss(); }
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) dismiss(); // tap outside
    });
    overlay.querySelector('.decision-dismiss')
      .addEventListener('click', dismiss);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    var btn = overlay.querySelector('.decision-dismiss');
    if (btn && btn.focus) btn.focus();
  }

  /* ------------------------------------------------------ gift pop-up */
  // A grown-up gift lands instantly; celebrate once per gift. Same
  // no-false-pops rules: first check baselines silently, notified ids
  // persist, a gift sent while the app was closed shows once on open.
  var giftQueue = [];
  var giftNotifiedMem = {};
  function giftStorageKey() {
    return 'dada-gifts-' + ((CTX && CTX.profile && CTX.profile.id) || 'kid');
  }
  async function checkGifts() {
    if (!CTX || !CTX.profile || !Store.loadMyGifts) return;
    var gifts;
    try { gifts = await Store.loadMyGifts(); } catch (e) { return; }
    var st = null;
    try {
      var raw = window.localStorage.getItem(giftStorageKey()) ||
                window.sessionStorage.getItem(giftStorageKey());
      if (raw) st = JSON.parse(raw);
    } catch (e) {}
    if (!st || typeof st !== 'object') {
      st = { baselineAt: Date.now(), notified: {} };
      gifts.forEach(function (g) { st.notified[g.id] = 1; giftNotifiedMem[g.id] = 1; });
    } else {
      st.notified = st.notified || {};
      gifts.slice().reverse().forEach(function (g) {
        if (st.notified[g.id] || giftNotifiedMem[g.id]) return;
        st.notified[g.id] = 1; giftNotifiedMem[g.id] = 1;
        if (g.ts > (st.baselineAt || 0)) giftQueue.push(g);
      });
    }
    var ids = Object.keys(st.notified);
    if (ids.length > 60) ids.slice(0, ids.length - 60)
      .forEach(function (id) { delete st.notified[id]; });
    try {
      var out = JSON.stringify(st);
      window.localStorage.setItem(giftStorageKey(), out);
      window.sessionStorage.setItem(giftStorageKey(), out);
    } catch (e) {}
    showNextGift();
  }
  function showNextGift() {
    if (decisionShowing || !giftQueue.length) return;
    decisionShowing = true; // share the one-modal-at-a-time lock
    var g = giftQueue.shift();
    var pocketLabel = decisionPocketLabel(g.familyId);
    var burst = '<div class="decision-burst" aria-hidden="true">' +
      ['🎁', '⭐', '⭐', '🎉', '🌟', '🎁', '⭐', '⭐'].map(function (e, i) {
        return '<span style="left:' + (6 + i * 12) + '%; animation-delay:' +
          (i * 0.09) + 's;">' + e + '</span>';
      }).join('') + '</div>';
    var overlay = document.createElement('div');
    if (window.DadaNative) DadaNative.buzz('celebrate');
    overlay.className = 'decision-overlay';
    overlay.innerHTML =
      '<div class="decision-card decision-approved" role="dialog" aria-modal="true" ' +
        'aria-live="polite" aria-labelledby="gift-title">' + burst +
        '<div class="decision-emoji" aria-hidden="true">🎁</div>' +
        '<h2 class="decision-title" id="gift-title">You got a gift!</h2>' +
        (pocketLabel ? '<div class="pocket-banner" style="margin:10px 0 0;">🏠 ' +
          esc(pocketLabel) + ' pocket</div>' : '') +
        '<p class="decision-total">+' + g.amount + ' DB</p>' +
        '<p class="decision-msg">' + esc(g.label) + '</p>' +
        '<button class="btn btn-primary btn-big decision-dismiss" type="button">Yay! 🎉</button>' +
      '</div>';
    function dismiss() {
      document.removeEventListener('keydown', onKey);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      decisionShowing = false;
      showNextDecision();
      showNextGift();
    }
    function onKey(e) { if (e.key === 'Escape') dismiss(); }
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) dismiss();
    });
    overlay.querySelector('.decision-dismiss').addEventListener('click', dismiss);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    var btn = overlay.querySelector('.decision-dismiss');
    if (btn && btn.focus) btn.focus();
  }

  function txRowHtml(t) {
    var plus = t.amount >= 0;
    return '<div class="tx-row">' +
      '<div class="tx-label">' + esc(t.label) + '<div class="tx-when">' + fmtTime(t.ts) + '</div></div>' +
      '<div class="tx-amt ' + (plus ? 'plus' : 'minus') + '">' + (plus ? '+' : '−') + Math.abs(t.amount) + ' DB</div>' +
      '</div>';
  }

  // Recent 5 by default so My history stays short; expand/collapse
  // reveals the rest (snapshot carries the latest 50). Toggle is
  // DOM-only so unsaved profile edits above are not wiped.
  function txListHtml(transactions) {
    if (!transactions.length) {
      return '<p class="muted">Nothing yet — do a great job and watch this fill up! ⭐</p>';
    }
    var recent = transactions.slice(0, 5);
    var rest = transactions.slice(5);
    var html = '<div class="tx-list">' + recent.map(txRowHtml).join('') + '</div>';
    if (rest.length) {
      html += '<div class="tx-list" id="tx-extra" style="margin-top:10px;' +
          (txExpanded ? '' : ' display:none;') + '">' + rest.map(txRowHtml).join('') + '</div>' +
        '<button class="btn" id="tx-toggle" aria-expanded="' + txExpanded + '" style="margin-top:12px; width:100%;">' +
          (txExpanded
            ? 'Show recent 5 only ⌃'
            : 'Show all ' + transactions.length + ' transactions ⌄') +
        '</button>';
    }
    return html;
  }

  function wireTxToggle(transactions) {
    var btn = document.getElementById('tx-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      txExpanded = !txExpanded;
      var extra = document.getElementById('tx-extra');
      if (extra) extra.style.display = txExpanded ? '' : 'none';
      btn.setAttribute('aria-expanded', String(txExpanded));
      btn.textContent = txExpanded
        ? 'Show recent 5 only ⌃'
        : 'Show all ' + transactions.length + ' transactions ⌄';
    });
  }

  // Instant updates must not eat unsaved typing (profile name, join
  // code, pocket rename): dirty inputs + scroll survive a re-render.
  function snapshotDirtyInputs() {
    var saved = {};
    viewEl.querySelectorAll('input[id], textarea[id], select[id]').forEach(function (el) {
      if (el.getAttribute('data-dirty')) saved[el.id] = el.value;
    });
    return saved;
  }
  function restoreDirtyInputs(saved) {
    Object.keys(saved).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.value = saved[id]; el.setAttribute('data-dirty', '1'); }
    });
  }
  function pocketKey() {
    return pockets().map(function (pk) { return pk.familyId + ':' + pk.linkStatus; }).join(',');
  }
  function restartSubscription() {
    if (unsubscribeFn) unsubscribeFn();
    subscribedKey = pocketKey();
    unsubscribeFn = Store.subscribe(function () { refresh(); });
  }

  function cartTotal(s) {
    return s.spendItems.reduce(function (sum, it) {
      return sum + (cart[it.id] || 0) * it.price;
    }, 0);
  }

  function strikeBadges(strikes) {
    var html = '<div class="strikes">';
    for (var i = 0; i < Store.MAX_STRIKES; i++) {
      html += '<div class="strike-badge' + (i < strikes ? ' filled' : '') + '">' + (i < strikes ? '✕' : (i + 1)) + '</div>';
    }
    return html + '</div>';
  }

  // The strikes card for My Bucks: Sophia can SEE her strikes for the
  // day and how many she has left — and, on strike 3, that today's
  // earnings went back to the vault (the store enforces the forfeit;
  // this is the visible part Cesar asked for).
  function strikesCard(s) {
    var left = Store.MAX_STRIKES - s.day.strikes;
    if (s.day.forfeited || s.day.strikes >= Store.MAX_STRIKES) {
      return '<div class="card card-strikes" style="margin-top:16px; text-align:center;">' +
        '<div class="label">Strikes today</div>' +
        '<div style="display:flex; justify-content:center; margin:10px 0;">' + strikeBadges(s.day.strikes) + '</div>' +
        '<div class="card-title">Strike 3 today 😢</div>' +
        '<p class="muted">The Bucks you earned today went back to the vault, and earning is paused. A grown-up can reset your strikes to bring them back. You’ve got this! 🌈</p>' +
      '</div>';
    }
    return '<div class="card card-strikes" style="margin-top:16px; text-align:center;">' +
      '<div class="label">Strikes today</div>' +
      '<div style="display:flex; justify-content:center; margin:10px 0;">' + strikeBadges(s.day.strikes) + '</div>' +
      '<p class="muted" style="margin:0;">' +
        (s.day.strikes === 0
          ? 'No strikes — great job today! 🌟 <strong style="color:#12315E;">3 left.</strong>'
          : 'You have <strong style="color:#12315E;">' + left + (left === 1 ? ' strike' : ' strikes') + ' left</strong> today. Careful — strike 3 sends today’s Bucks back to the vault!') +
      '</p>' +
    '</div>';
  }

  /* ------------------------------------------------------ pocket helpers */
  function pockets() { return (CTX && CTX.pockets) || []; }
  function activePockets() {
    return pockets().filter(function (pk) { return pk.linkStatus === 'active'; });
  }
  function pendingPockets() {
    return pockets().filter(function (pk) { return pk.linkStatus === 'pending'; });
  }
  function multiPocket() { return activePockets().length > 1; }
  function showPockets() {
    return !!(CTX && CTX.multiFamily &&
              (activePockets().length > 1 || pendingPockets().length > 0));
  }
  function activePocket() {
    var found = null;
    pockets().forEach(function (pk) {
      if (pk.familyId === (CTX && CTX.activeFamilyId)) found = pk;
    });
    return found;
  }
  function activePocketLabel() {
    var pk = activePocket();
    return pk && pk.label ? pk.label : 'My family';
  }
  function hasActiveChild() {
    if (!CTX) return false;
    if (!CTX.multiFamily) {
      return !!(CTX.profile && CTX.profile.role === 'child' &&
                CTX.profile.link_status === 'active');
    }
    return activePockets().length > 0;
  }
  function hasGrownMembership() {
    return ((CTX && CTX.memberships) || []).some(function (m) {
      return m.role !== 'child' && m.link_status === 'active';
    });
  }
  // Header "Grown-up view" link — only if this person is also an
  // active grown-up in some family.
  function syncGrownupLink() {
    var anchor = document.getElementById('refresh-btn');
    if (!anchor || !anchor.parentNode) return;
    var link = document.getElementById('grownup-view-link');
    if (CTX && CTX.multiFamily && hasGrownMembership()) {
      if (!link) {
        link = document.createElement('a');
        link.id = 'grownup-view-link';
        link.className = 'btn btn-small header-link';
        link.href = 'parent';
        link.textContent = '🧑 Grown-up';
        link.setAttribute('aria-label', 'Grown-up view');
        link.title = 'Grown-up view';
        anchor.parentNode.insertBefore(link, anchor);
      }
    } else if (link) {
      link.parentNode.removeChild(link);
    }
  }
  // The selected pocket's label, shown on Shop/Savings/History so it
  // is always clear WHICH house's Bucks are on screen.
  function pocketBannerHtml() {
    if (!multiPocket()) return '';
    return '<div class="pocket-banner">🏠 ' + esc(activePocketLabel()) + '</div>';
  }

  function pocketEditFormHtml() {
    if (!editingPocketId) return '';
    var pk = null;
    pockets().forEach(function (x) { if (x.familyId === editingPocketId) pk = x; });
    if (!pk) return '';
    return '<div class="card card-cream" style="margin-top:12px;">' +
      '<div class="label">Name this pocket ✏️</div>' +
      '<p class="muted" style="margin:6px 0 0;">Like “Dad’s house” or “Mom’s house”. ' +
      'Leave it empty to use the family name (' + esc(pk.name || 'My family') + ').</p>' +
      '<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">' +
        '<input class="input" id="pocket-label-input" maxlength="40" placeholder="' +
          esc(pk.name || 'My family') + '" value="' + esc(pk.pocketLabel || '') +
          '" style="flex:1; min-width:170px;">' +
        '<button class="btn btn-primary" id="pocket-label-save">Save</button>' +
        '<button class="btn" id="pocket-label-cancel">Cancel</button>' +
      '</div></div>';
  }

  function pocketCardsHtml() {
    if (!showPockets()) return '';
    var cards = pockets().map(function (pk) {
      if (pk.linkStatus === 'pending') {
        return '<div class="pocket-card pocket-waiting">' +
          '<div class="pocket-label">⏳ New pocket</div>' +
          '<p class="muted" style="margin:8px 0 0;">Waiting for a grown-up to say yes ⏳</p>' +
        '</div>';
      }
      return '<div class="pocket-card' + (pk.selected ? ' selected' : '') + '">' +
        '<button class="pocket-main" data-pocket="' + pk.familyId + '" ' +
          'aria-pressed="' + !!pk.selected + '" aria-label="Use the ' + esc(pk.label) + ' pocket">' +
          '<span class="pocket-label">🏠 ' + esc(pk.label) + (pk.selected ? ' ✓' : '') + '</span>' +
          '<span class="pocket-balance">' + (pk.balance == null ? '…' : '$' + pk.balance) + ' DB</span>' +
          '<span class="pocket-meta">🐷 Savings ' + (pk.savings == null ? '…' : pk.savings) +
            ' DB · Pending ' + (pk.pending == null ? '…' : pk.pending) + ' DB · Strikes ' + (pk.strikes == null ? '…' : pk.strikes) + '/' + Store.MAX_STRIKES + '</span>' +
        '</button>' +
        '<button class="pocket-edit" data-edit-pocket="' + pk.familyId +
          '" aria-label="Rename the ' + esc(pk.label) + ' pocket">✏️</button>' +
      '</div>';
    }).join('');
    return '<div class="pocket-row">' + cards + '</div>' + pocketEditFormHtml();
  }

  function wirePocketControls() {
    viewEl.querySelectorAll('[data-pocket]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var fid = btn.getAttribute('data-pocket');
        if (fid === CTX.activeFamilyId) return;
        var r = await Store.setActiveFamily(fid);
        if (!r.ok) { toast(r.reason); return; }
        CTX = r.context;
        cart = {};
        editingPocketId = null;
        toast('Now using your ' + activePocketLabel() + ' pocket 🏠');
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-edit-pocket]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        editingPocketId = btn.getAttribute('data-edit-pocket');
        render();
        var input = document.getElementById('pocket-label-input');
        if (input) input.focus();
      });
    });
    var save = document.getElementById('pocket-label-save');
    if (save) save.addEventListener('click', async function () {
      var r = await Store.setPocketLabel(editingPocketId,
        document.getElementById('pocket-label-input').value);
      if (!r.ok) { toast(r.reason); return; }
      CTX = r.context;
      editingPocketId = null;
      toast('Pocket name saved! 🏠');
      refresh();
    });
    var cancel = document.getElementById('pocket-label-cancel');
    if (cancel) cancel.addEventListener('click', function () {
      editingPocketId = null;
      render();
    });
    viewEl.querySelectorAll('[data-leave-pocket]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var fid = btn.getAttribute('data-leave-pocket');
        if (btn.getAttribute('data-leave-pending')) {
          if (!confirm('Cancel this request? The new pocket will not open. ' +
              'You can ask again later with the family code.')) return;
        } else {
          var pk = null;
          pockets().forEach(function (x) { if (x.familyId === fid) pk = x; });
          var bal = pk && pk.balance != null ? pk.balance
            : (pk && pk.selected && S ? S.childBalance : 0);
          var sav = pk && pk.savings != null ? pk.savings
            : (pk && pk.selected && S ? S.savings : 0);
          var only = activePockets().length <= 1;
          var msg = 'Leave your ' + (btn.getAttribute('data-leave-label') || '') + ' pocket?\n\n' +
            'Your ' + bal + ' DB and ' + sav + ' DB in savings there go back to ' +
            'that family’s vault, and this pocket closes. This cannot be undone.' +
            (only ? '\n\nThis is your only pocket — a grown-up would need to add you again before you can earn or spend.' : '');
          if (!confirm(msg)) return;
        }
        var r = await Store.leaveFamily(fid);
        if (!r.ok) { toast(r.reason); return; }
        CTX = r.context;
        cart = {};
        editingPocketId = null;
        if (!hasActiveChild()) { window.location.replace('./'); return; }
        toast(r.wasPending ? 'Request cancelled.' : 'Pocket closed. 👋');
        refresh();
      });
    });
  }

  /* --------------------------------------------------------------- refresh */
  async function refresh() {
    if (!CTX) return;
    if (refreshing) { refreshQueued = true; return; }
    refreshing = true;
    try {
      // Reload the context: pockets/memberships can change under us
      // (a pending pocket approved, a label renamed on another device).
      var fresh = await Store.loadContext({ view: 'child' });
      if (fresh) CTX = fresh;
      if (!hasActiveChild()) { window.location.replace('./'); return; }
      if (lastFamilyId && lastFamilyId !== CTX.activeFamilyId) cart = {};
      lastFamilyId = CTX.activeFamilyId;
      if (showPockets()) await Store.loadPockets();
      // Decision pop-up check runs alongside the snapshot load; the
      // modal lives on <body>, so the re-render below can't wipe it.
      var decisionCheck = checkRequestDecisions().catch(function () {});
      var giftCheck = checkGifts().catch(function () {});
      S = await Store.loadSnapshot(CTX.profile.id, CTX.activeFamilyId);
      if (subscribedKey !== pocketKey()) restartSubscription();
      var dirty = snapshotDirtyInputs();
      var scrollY = window.scrollY || 0;
      render();
      restoreDirtyInputs(dirty);
      if (scrollY) window.scrollTo(0, scrollY);
      await decisionCheck;
      await giftCheck;
    } catch (e) {
      toast(e.message || 'Could not load — check your connection.');
    } finally {
      refreshing = false;
      if (refreshQueued) { refreshQueued = false; refresh(); }
    }
  }

  /* ------------------------------------------------------------ tab shell */
  function renderTabs() {
    tabsEl.innerHTML = TABS.map(function (t) {
      return '<button class="tab' + (activeTab === t.id ? ' active' : '') + '" data-tab="' + t.id + '"' +
        (activeTab === t.id ? ' aria-current="page"' : '') + ' aria-label="' + t.label + '">' +
        '<span class="tab-icon" aria-hidden="true">' + t.icon + '</span>' +
        '<span class="tab-label">' + t.label + '</span></button>';
    }).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeTab = btn.getAttribute('data-tab');
        if (activeTab === 'me') mePage = null; // tab tap → Me hub root
        render();
      });
    });
  }

  function render() {
    if (!S) { removeCheckoutFloat(); return; }
    if (activeTab !== 'shop') removeCheckoutFloat();
    syncGrownupLink();
    renderTabs();
    viewEl.classList.remove('animate-slide-in');
    void viewEl.offsetWidth;
    viewEl.classList.add('animate-slide-in');
    if (activeTab === 'balance') renderBalance(S);
    else if (activeTab === 'shop') renderShop(S);
    else if (activeTab === 'savings') renderSavings(S);
    else if (activeTab === 'learning') renderLearning(S);
    else renderMe(S);
  }

  /* ---------------------------------------------------------- LEARNING */
  // Placeholder (Dec 12): tab is live, lessons are not built yet.
  function renderLearning(s) {
    viewEl.innerHTML =
      '<div class="card card-yellow" style="text-align:center; padding:36px 20px;">' +
        '<img src="icons/buck.jpg?v=20261222a" alt="Buck the piggy-bank mascot" ' +
          'style="width:150px; height:150px; object-fit:cover; border-radius:24px; ' +
          'border:3px solid #12315E; box-shadow:0 4px 0 #12315E;">' +
        '<div class="card-title" style="margin-top:12px;">🎓 Buck Education</div>' +
        '<p class="muted">🚧 Under Construction 🚧</p>' +
        '<p style="margin:0;"><strong>Buck is getting your lessons ready!</strong> 🐷</p>' +
      '</div>' +
      '<div class="card card-mint" style="margin-top:16px; text-align:center;">' +
        '<p style="margin:0 0 10px;">Soon you can watch short, fun lessons in Buck\'s Knowledge Vault with <strong>Buck</strong> 🐷 ' +
        'about needs vs wants, saving up, and earning Bucks.</p>' +
        '<p style="margin:0;">Answer the questions at the end and <strong>earn Bucks for learning!</strong></p>' +
        '<button class="btn" disabled style="margin-top:16px;">Coming soon!</button>' +
        '<p class="muted" style="margin:12px 0 0;">Check back soon!</p>' +
      '</div>';
  }

  /* ------------------------------------------------------ WAYS TO EARN */
  // Read-only job list on My Bucks (no new tab): what she can do, what
  // it pays, today's progress. A grown-up taps + on their Earn tab.
  function waysToEarnHtml(s) {
    if (!s.tasks.length) return '';
    // ONE stack for every row (first 5 + the rest identical container);
    // rows past 5 hide individually until expanded. Two stacks let the
    // first group size differently from the rest on stale-cached CSS.
    var rows = s.tasks.map(function (t, idx) {
      var count = s.progress.counts[t.id] || 0;
      var done = count >= t.max;
      var hidden = idx >= 5 && !waysExpanded;
      var marks = '';
      for (var i = 0; i < t.max; i++) marks += i < count
          ? '<span class="progress-mark done">✅</span>'
          : '<span class="progress-mark"></span>';
      return '<div class="chip" style="' + (done ? 'background:#9FE8D8;' : '') +
        (hidden ? 'display:none;' : '') + '">' +
        '<span style="font-size:26px; flex-shrink:0;" aria-hidden="true">' + esc(t.icon) + '</span>' +
        '<div style="flex:1; min-width:0; overflow:hidden;"><strong>' + esc(t.name) + '</strong>' +
          '<div class="task-meta">+' + t.payout + ' DB · up to ' + t.max + '/day · ' +
          count + ' of ' + t.max + ' done</div>' +
          '<div class="progress-marks" aria-hidden="true">' + marks + '</div>' +
        '</div>' +
        (done ? '<strong style="color:#0F766E; flex-shrink:0; white-space:nowrap;">Done! 🎉</strong>'
              : '<strong style="flex-shrink:0; white-space:nowrap;">+' + t.payout + ' DB</strong>') +
      '</div>';
    });
    var html = '<div class="card has-info" style="margin-top:16px;">' +
      infoBtn('Do a job, tell a grown-up, and Bucks wait for your 9 PM payday.',
        'How Ways to Earn works') +
      '<div class="card-title card-title-center" style="margin-bottom:12px;">⭐ Ways to Earn</div>' +
      '<div class="stack" style="gap:10px;">' + rows.join('') + '</div>';
    if (rows.length > 5) {
      html += '<button class="btn" id="ways-toggle" aria-expanded="' + waysExpanded +
        '" style="width:100%; margin-top:12px;">' +
        (waysExpanded ? 'Show fewer jobs ⌃' : 'Show all ' + rows.length + ' jobs ⌄') +
        '</button>';
    }
    return html + '</div>';
  }

  /* ----------------------------------------------------------- MY BUCKS */
  function renderBalance(s) {
    // Checking + Savings balances together at the top (Mr Cesar,
    // 2026-12-14): checking as-is, savings right underneath, then
    // strikes, pending payday, ways to earn. The next-goal progress
    // bar lives on the Savings tab only.
    viewEl.innerHTML =
      pocketCardsHtml() +
      '<div class="card card-yellow" style="text-align:center;' +
        (showPockets() ? ' margin-top:16px;' : '') + '">' +
        '<div class="label">Checking</div>' +
        '<div class="avatar-big animate-bounce-soft">' + esc(s.child.avatar) + '</div>' +
        (showPockets() ? '<div class="pocket-banner">🏠 ' + esc(activePocketLabel()) + '</div>' : '') +
        '<div class="label">Hi ' + esc(s.child.name) + '! You have</div>' +
        '<div class="balance-display animate-pop">$' + s.childBalance + '</div>' +
        '<div class="card-title">Dada Bucks</div>' +
      '</div>' +
      '<button class="card card-savings" id="go-savings" style="margin-top:16px; width:100%; text-align:center; cursor:pointer; font:inherit; color:inherit;">' +
        '<div class="card-title card-title-center">🐷 Savings</div>' +
        '<div class="big-number" style="font-size:42px; text-align:center; margin-top:6px;">$' + s.savings + ' DB</div>' +
        '<div style="text-align:center; margin-top:8px;"><span style="display:inline-block; background:#D6EBFF; border:3px solid #12315E; border-radius:999px; padding:4px 12px; font-weight:900; color:#1450A8;">+$' + s.savingsRate + ' DB every day 🌱</span></div>' +
      '</button>' +
      strikesCard(s) +
      '<div class="card card-payday" style="margin-top:16px; text-align:center;">' +
        '<div class="label">Pending payday</div>' +
        '<div class="big-number" style="font-size:44px;">$' + (s.day.pending || 0) + ' DB</div>' +
        '<p class="muted" style="margin:6px 0 0;">' +
          (s.paydayReady
            ? 'Earned today: $' + s.day.earnedToday + ' DB — pending Bucks land at <strong>9 PM</strong>! 🌙'
            : 'Earned today: $' + s.day.earnedToday + ' DB. Great jobs add up!') +
        '</p>' +
      '</div>' +
      waysToEarnHtml(s) +
      (s.pendingRequest
        ? '<div class="card card-pink" style="margin-top:16px; text-align:center;">' +
            '<div style="font-size:36px;">📬</div>' +
            '<div class="card-title">Request sent!</div>' +
            '<p class="muted">A grown-up is looking at your $' + s.pendingRequest.total + ' DB treat list.</p>' +
          '</div>'
        : '');

    wirePocketControls();
    wireInfoBtns(viewEl);
    var waysBtn = document.getElementById('ways-toggle');
    if (waysBtn) waysBtn.addEventListener('click', function () {
      waysExpanded = !waysExpanded;
      render();
    });
    var go = document.getElementById('go-savings');
    if (go) go.addEventListener('click', function () { activeTab = 'savings'; render(); });
  }

  /* ------------------------------------------------------------ SAVINGS */
  function renderSavings(s) {
    var toNext = 100 - (s.savings % 100);
    var pct = s.savings === 0 ? 0 : (s.savings % 100);

    // Savings Achievements: 100 → 1/day, 200 → 2/day … Reached ones are
    // checked off (green, struck through, "Completed!") so finishing one
    // feels like an accomplishment; the next one is highlighted as the
    // goal with how many Bucks are left to reach it.
    var completedCount = Math.min(5, Math.floor(s.savings / 100));
    var ladder = '';
    for (var tier = 1; tier <= 5; tier++) {
      var isHere = s.savingsRate === tier;
      var reached = s.savings >= tier * 100;
      var isNext = !reached && tier === s.savingsRate + 1;
      ladder += '<div class="chip" style="' +
          (reached ? 'background:#9FE8D8;' : isNext ? 'background:#FFAA00;' : 'opacity:0.75;') + '">' +
        '<span style="font-size:26px;">' + (reached ? '✅' : isNext ? '🎯' : '⭐') + '</span>' +
        '<div style="flex:1;"><strong' +
          (reached ? ' style="text-decoration:line-through; text-decoration-thickness:3px; text-decoration-color:#148F7A;"' : '') +
          '>Save $' + (tier * 100) + ' DB</strong>' +
        '<div class="task-meta">earn ' + tier + ' extra Buck' + (tier > 1 ? 's' : '') + ' every day</div></div>' +
        (reached
          ? '<strong style="color:#0F766E;">Completed!' + (isHere ? ' You’re here! 🎉' : ' 🌟') + '</strong>'
          : isNext
            ? '<strong>$' + toNext + ' DB to go!</strong>'
            : '<span aria-hidden="true">🔒</span>') +
      '</div>';
    }
    if (s.savingsRate > 5) {
      ladder += '<div class="chip" style="background:#9FE8D8;"><span style="font-size:26px;">🚀</span>' +
        '<div style="flex:1;"><strong style="text-decoration:line-through; text-decoration-thickness:3px; text-decoration-color:#148F7A;">Save $' + s.savings + ' DB</strong>' +
        '<div class="task-meta">earning ' + s.savingsRate + ' extra Bucks every day — it keeps going up every 100!</div></div>' +
        '<strong style="color:#0F766E;">Completed! You’re here! 🎉</strong></div>';
    }
    var achievements =
      '<div class="card has-info" style="margin-top:16px;">' +
        infoBtn('Save enough Bucks to finish an achievement and it gets ' +
          'checked off! Bigger savings earn more Bucks every day.',
          'How Savings Achievements work') +
        '<div class="card-title card-title-center">🏆 Savings Achievements</div>' +
        '<p class="muted" style="margin:6px 0 0; text-align:center;">' +
          (completedCount >= 5
            ? 'You completed them all — amazing saving! 🎉'
            : completedCount + ' of 5 completed') +
        '</p>' +
        '<div class="stack" style="gap:10px; margin-top:14px;">' + ladder + '</div>' +
      '</div>';

    var mover = s.pendingRequest
      ? '<div class="card card-pink" style="margin-top:16px; text-align:center;">' +
          '<div style="font-size:36px;">📬</div>' +
          '<div class="card-title">One thing at a time!</div>' +
          '<p class="muted">Your Bucks are waiting on a grown-up’s answer to your spend request. You can move Bucks again after that.</p>' +
        '</div>'
      : '<div class="card has-info" style="margin-top:16px;">' +
          infoBtn('Pick how many Bucks, then deposit them into savings ' +
            'or withdraw them back to your checking Bucks to spend.',
            'How deposit and withdraw work') +
          '<div class="card-title card-title-center">Deposit or Withdraw</div>' +
          '<div style="display:flex; align-items:center; justify-content:center; gap:14px; margin:14px 0;">' +
            '<button class="stepper-btn minus" id="amt-dec" ' + (saveAmt <= 5 ? 'disabled' : '') + ' aria-label="Less">−</button>' +
            '<span class="big-number" style="font-size:40px; min-width:110px; text-align:center;">$' + saveAmt + ' DB</span>' +
            '<button class="stepper-btn" id="amt-inc" aria-label="More">+</button>' +
          '</div>' +
          '<div style="display:flex; gap:10px; flex-wrap:wrap;">' +
            '<button class="btn btn-primary btn-big" id="btn-save-in" style="flex:1;" ' + (s.childBalance <= 0 ? 'disabled' : '') + '>Deposit 🐷</button>' +
            '<button class="btn btn-big" id="btn-save-out" style="flex:1;" ' + (s.savings <= 0 ? 'disabled' : '') + '>Withdraw 💸</button>' +
          '</div>' +
        '</div>';

    viewEl.innerHTML =
      pocketBannerHtml() +
      '<div class="card card-savings" style="text-align:center;">' +
        '<div style="font-size:52px;" class="animate-bounce-soft">🐷</div>' +
        '<div class="label">My Savings' +
          (multiPocket() ? ' — ' + esc(activePocketLabel()) : '') + '</div>' +
        '<div class="balance-display animate-pop">$' + s.savings + '</div>' +
        '<div class="card-title">Dada Bucks saved</div>' +
        '<p class="muted" style="margin:8px 0 0;">Spend Bucks: <strong style="color:#12315E;">$' + s.childBalance + ' DB</strong></p>' +
      '</div>' +
      '<div class="card card-savings-grow has-info" style="margin-top:16px;">' +
        infoBtn('Bucks in savings grow by themselves! Every full 100 DB ' +
          'saved earns +1 DB every day. Deposit moves Bucks from checking ' +
          'into savings. Withdraw moves them back to checking so you can ' +
          'spend them.', 'How Savings works') +
        '<div class="card-title card-title-center">' +
          '<span class="savings-grow-line">Savings grow</span>' +
          '<span class="savings-grow-line">+$1/day per $100</span>' +
        '</div>' +
        '<div style="text-align:center; margin-top:8px;">' +
          '<span class="label">You earn now </span>' +
          '<span class="big-number" style="font-size:30px; color:#1450A8;">+$' + s.savingsRate + ' DB/day</span>' +
        '</div>' +
        '<div class="progress" style="margin-top:8px;"><div class="progress-fill" style="width:' + pct + '%;"></div></div>' +
        '<p class="muted" style="margin:8px 0 0; text-align:center;">' +
          (s.savingsRate === 0
            ? 'Save ' + toNext + ' more Bucks to start earning!'
            : 'Save ' + toNext + ' more to earn ' + (s.savingsRate + 1) + ' a day!') +
        '</p>' +
        (s.interestEarned > 0
          ? '<p style="font-weight:800; margin:12px 0 0;">🎉 Your savings have earned you $' + s.interestEarned + ' DB so far — free Bucks, just for being patient!</p>'
          : '') +
      '</div>' +
      mover +
      achievements;

    wireInfoBtns(viewEl);
    if (!s.pendingRequest) {
      var dec = document.getElementById('amt-dec');
      var inc = document.getElementById('amt-inc');
      if (dec) dec.addEventListener('click', function () { saveAmt = Math.max(5, saveAmt - 5); render(); });
      if (inc) inc.addEventListener('click', function () { saveAmt += 5; render(); });
      var inBtn = document.getElementById('btn-save-in');
      var outBtn = document.getElementById('btn-save-out');
      if (inBtn) inBtn.addEventListener('click', async function () {
        var r = await Store.moveToSavings(CTX.profile.id, saveAmt, CTX.activeFamilyId);
        if (!r.ok) { toast(r.reason); return; }
        toast('Deposited! Your piggy bank is growing 🐷');
        refresh();
      });
      if (outBtn) outBtn.addEventListener('click', async function () {
        var r = await Store.moveFromSavings(CTX.profile.id, saveAmt, CTX.activeFamilyId);
        if (!r.ok) { toast(r.reason); return; }
        toast('Withdrawn to your spend Bucks 💸');
        refresh();
      });
    }
  }

  /* ------------------------------------------- floating checkout */
  // The Complete button lives as a direct <body> child, NOT inside
  // #view: #view gets the slide-in transform animation and html/body
  // clip horizontal overflow — on iOS Safari either can trap a
  // position:fixed descendant so it scrolls with the page and parks
  // on top of the last treat card (Mr Cesar's 2026-12-15 report).
  // The tab bar works because it is already a body child; the
  // checkout now is too. render() removes it off-Shop; renderShop
  // re-syncs it (total/disabled/warning) on every render, so cart
  // taps and realtime refreshes always show fresh numbers, and
  // remove-first means re-renders never stack duplicates.
  function removeCheckoutFloat() {
    var el = document.getElementById('checkout-float');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }
  function syncCheckoutFloat(s, total) {
    removeCheckoutFloat();
    if (activeTab !== 'shop' || !s || s.pendingRequest) return;
    var el = document.createElement('div');
    el.id = 'checkout-float';
    el.className = 'checkout-float';
    el.innerHTML =
      (total > s.childBalance
        ? '<div class="checkout-warning">That’s more Bucks than you have! Take something off.</div>'
        : '') +
      '<button class="btn btn-primary btn-big checkout-btn" id="btn-checkout" ' +
        (total <= 0 || total > s.childBalance ? 'disabled' : '') +
        '>Complete · $' + total + ' DB</button>';
    document.body.appendChild(el);
    var checkout = document.getElementById('btn-checkout');
    if (checkout) checkout.addEventListener('click', async function () {
      var lines = Object.keys(cart).map(function (id) { return { itemId: id, qty: cart[id] }; });
      var r = await Store.createRequest(lines);
      if (!r.ok) { toast(r.reason); return; }
      cart = {};
      removeCheckoutFloat();
      if (window.DadaNative) DadaNative.buzz('sent');
      toast('Request sent to the grown-ups! 📬');
      refresh();
    });
  }

  /* --------------------------------------------------------------- SHOP */
  function renderShop(s) {
    // Balance is locked while a request is pending — show the waiting card.
    if (s.pendingRequest) {
      removeCheckoutFloat();
      var lines = s.pendingRequest.lines.map(function (l) {
        return '<div class="chip"><span style="font-size:26px;">' + esc(l.icon) + '</span>' +
          '<div style="flex:1;"><strong>' + esc(l.name) + '</strong>' +
          '<div class="task-meta">× ' + l.qty + '</div></div>' +
          '<strong>' + l.lineTotal + ' DB</strong></div>';
      }).join('');
      viewEl.innerHTML =
        pocketBannerHtml() +
        '<div class="card card-pink" style="text-align:center;">' +
          '<div style="font-size:56px;" class="animate-wiggle">📬</div>' +
          '<div class="card-title">Waiting for a grown-up…</div>' +
          '<p class="muted">You asked for treats worth $' + s.pendingRequest.total + ' DB.<br>' +
          'Your Bucks are locked until a grown-up says yes or no.</p>' +
        '</div>' +
        '<div class="stack" style="gap:10px; margin-top:16px;">' + lines + '</div>';
      return;
    }

    var total = cartTotal(s);
    var cards = s.spendItems.map(function (it) {
      var qty = cart[it.id] || 0;
      var maxed = it.maxQty != null && qty >= it.maxQty;
      return '<div class="card shop-card">' +
        '<div class="shop-icon">' + esc(it.icon) + '</div>' +
        '<div class="shop-main">' +
          '<div class="shop-name">' + esc(it.name) + '</div>' +
          '<div class="price-pill">$' + it.price + ' DB</div>' +
          ((it.unit || it.maxQty != null)
            ? '<div class="shop-meta">' +
              [it.unit ? esc(it.unit) : '', it.maxQty != null ? 'max ' + it.maxQty : '']
                .filter(Boolean).join(' · ') + '</div>'
            : '') +
        '</div>' +
        '<div class="task-actions">' +
          '<button class="stepper-btn minus" data-dec="' + it.id + '" ' + (qty <= 0 ? 'disabled' : '') + ' aria-label="One less">−</button>' +
          '<span class="qty-readout">' + qty + '</span>' +
          '<button class="stepper-btn" data-inc="' + it.id + '" ' + (maxed ? 'disabled' : '') + ' aria-label="One more">+</button>' +
        '</div>' +
      '</div>';
    }).join('');

    viewEl.innerHTML =
      '<div class="shop-head has-info">' +
        infoBtn('You have ' + s.childBalance + ' Dada Bucks. Pick your treats, ' +
          'then press Complete. A grown-up will approve it or deny it.',
          'How the Shop works') +
        '<h2 class="section-title" style="color:#fff; margin-bottom:6px; text-align:center;">Shop</h2>' +
        pocketBannerHtml() +
        '<div class="shop-balance-row" style="justify-content:center;">' +
          '<span>Checking balance: <strong>$' + s.childBalance + ' DB</strong>' +
          (multiPocket() ? ' · ' + esc(activePocketLabel()) : '') + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="stack">' + cards + '</div>' +
      '<div class="checkout-spacer" aria-hidden="true"></div>';
    wireInfoBtns(viewEl);
    syncCheckoutFloat(s, total);

    viewEl.querySelectorAll('[data-inc]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-inc');
        cart[id] = (cart[id] || 0) + 1;
        render();
      });
    });
    viewEl.querySelectorAll('[data-dec]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-dec');
        cart[id] = Math.max(0, (cart[id] || 0) - 1);
        if (cart[id] === 0) delete cart[id];
        render();
      });
    });
  }

  /* ----------------------------------------------------------------- ME */
  // Simple hub, same pattern as the grown-up Settings: header card, then
  // grouped rows that tap through to sub-pages with a back button. No
  // family controls, no delete-account/danger zone, no resets here.
  function meHubRow(page, icon, iconClass, label, sub) {
    return '<button class="hub-row" data-me-page="' + page + '">' +
      '<span class="hub-row-icon ' + iconClass + '" aria-hidden="true">' + icon + '</span>' +
      '<span class="hub-row-main"><span class="hub-row-label">' + label + '</span>' +
      (sub ? '<span class="hub-row-sub">' + sub + '</span>' : '') + '</span>' +
      '<span class="hub-chevron" aria-hidden="true">›</span>' +
    '</button>';
  }

  function renderMe(s) {
    var chosen = meAvatar || s.child.avatar;
    var avatarGrid = '<div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:8px;">' +
      Store.AVATARS.map(function (a) {
        return '<button class="btn btn-small' + (a === chosen ? ' btn-primary' : '') + '" data-me-avatar="' + a +
          '" style="font-size:24px; padding:8px 12px;">' + a + '</button>';
      }).join('') + '</div>';

    var headerCard =
      '<div class="card card-cyan has-info" style="text-align:center;">' +
        infoBtn('This is your page! My Profile changes your name and ' +
          'picture. My Account is for your email and password — ask a ' +
          'grown-up to help. My History shows Bucks you earned and ' +
          'spent. My Pockets are your Bucks at each house.',
          'How the Me page works') +
        '<div class="avatar-big">' + esc(s.child.avatar) + '</div>' +
        '<div class="card-title card-title-center">' + esc(s.child.name) + '</div>' +
        '<div class="label" style="margin-top:6px;">My Bucks</div>' +
        '<div class="big-number" style="font-size:48px;">$' + s.childBalance + ' DB</div>' +
        '<p class="muted" style="margin:4px 0 0;">🐷 In savings: <strong style="color:#12315E;">$' + s.savings + ' DB</strong></p>' +
        (multiPocket() ? '<div class="pocket-banner" style="margin-top:10px;">🏠 ' + esc(activePocketLabel()) + ' pocket</div>' : '') +
      '</div>';

    var profileCard =
      '<div class="card" data-settings-section="profile">' +
        '<div class="card-title card-title-center">My profile ✏️</div>' +
        '<label class="field" style="margin-top:12px;"><span class="label">My name</span>' +
          '<input class="input" id="me-name" value="' + esc(s.child.name) + '" maxlength="60"></label>' +
        '<div class="label" style="margin-top:12px;">My picture</div>' +
        avatarGrid +
        '<button class="btn btn-primary" id="me-save" style="margin-top:14px;">Save my profile</button>' +
      '</div>';

    var accountCard =
      '<div class="card has-info" data-settings-section="account-security">' +
        infoBtn('Ask a grown-up to help change your email or password. ' +
          'If you change your email, confirmation links get emailed, and ' +
          'the address only changes once they are clicked.',
          'How My Account works') +
        '<div class="card-title card-title-center">My account 🔑</div>' +
        '<div class="label" style="margin-top:12px;">My email</div>' +
        '<p style="font-weight:800; margin:4px 0 0;">' + esc((CTX.user && CTX.user.email) || '') + '</p>' +
        '<div class="center-stack" style="margin-top:10px;">' +
          '<label class="field"><span class="label">New email</span>' +
            '<input class="input" id="me-email" type="email" placeholder="New email address" autocomplete="email"></label>' +
          '<label class="field"><span class="label">Current password</span>' +
            '<input class="input" id="me-email-pass" type="password" placeholder="Current password" autocomplete="current-password"></label>' +
          '<button class="btn" id="me-email-save">Change email</button>' +
        '</div>' +
        '<div class="label" style="margin-top:18px; text-align:center;">My password</div>' +
        '<div class="center-stack" style="margin-top:8px;">' +
          '<label class="field"><span class="label">Current password</span>' +
            '<input class="input" id="me-pass0" type="password" placeholder="Current password" autocomplete="current-password"></label>' +
          '<label class="field"><span class="label">New password</span>' +
            '<input class="input" id="me-pass1" type="password" placeholder="New password (' + Store.PASSWORD_MIN + '+ characters)" autocomplete="new-password"></label>' +
          '<label class="field"><span class="label">Type it again</span>' +
            '<input class="input" id="me-pass2" type="password" placeholder="Type it again" autocomplete="new-password"></label>' +
          '<button class="btn" id="me-pass-save">Change my password</button>' +
        '</div>' +
        forgotPwHtml() +
      '</div>';

    var historyCard =
      '<div class="card has-info">' +
        infoBtn(multiPocket()
          ? 'This shows Bucks you earned and spent in your ' +
            activePocketLabel() + ' pocket. Tap the other pocket on ' +
            'My Bucks to see its history.'
          : 'This shows Bucks you earned and spent.',
          'How My History works') +
        '<div class="card-title card-title-center">My history 📜' +
          (multiPocket() ? ' — ' + esc(activePocketLabel()) : '') + '</div>' +
        '<div style="margin-top:12px;">' + txListHtml(s.transactions) + '</div>' +
      '</div>';

    // Join another family (multi-family only; hidden pre-migration).
    // Sophia joining Mom's family from her own account: type that
    // family's code, wait for a grown-up there to say yes, and a new
    // pocket appears on My Bucks.
    var familiesCard = '';
    if (CTX.multiFamily) {
      var pocketRows = pockets().map(function (pk) {
        if (pk.linkStatus === 'pending') {
          return '<div class="chip" style="flex-wrap:wrap;">' +
            '<span style="font-size:26px;">⏳</span>' +
            '<div style="flex:1; min-width:140px;"><strong>New pocket</strong>' +
            '<div class="task-meta">Waiting for a grown-up to say yes ⏳</div></div>' +
            '<button class="btn btn-small btn-danger" data-leave-pocket="' + pk.familyId +
              '" data-leave-pending="1">Cancel request</button></div>';
        }
        return '<div class="chip" style="flex-wrap:wrap;">' +
          '<span style="font-size:26px;">🏠</span>' +
          '<div style="flex:1; min-width:140px;"><strong>' + esc(pk.label) + '</strong>' +
          (pk.selected ? ' <span class="badge">Using now</span>' : '') +
          '<div class="task-meta">' + esc(pk.name || 'My family') + '</div></div>' +
          '<button class="btn btn-small" data-edit-pocket="' + pk.familyId +
            '" aria-label="Rename the ' + esc(pk.label) + ' pocket">✏️ Rename</button>' +
          '<button class="btn btn-small btn-danger" data-leave-pocket="' + pk.familyId +
            '" data-leave-label="' + esc(pk.label) + '">Leave</button>' +
        '</div>';
      }).join('');
      familiesCard =
        '<div class="card has-info">' +
          infoBtn('Each house has its own pocket of Bucks. Tap a pocket ' +
            'on My Bucks to use it. Leaving a pocket sends its Bucks ' +
            'back to that house.', 'How My Pockets work') +
          '<div class="card-title card-title-center">My pockets 🏠</div>' +
          '<div class="stack" style="gap:10px; margin-top:12px;">' + pocketRows + '</div>' +
          pocketEditFormHtml() +
          '<div class="has-info" style="margin-top:18px; padding-top:6px;">' +
            infoBtn('Ask a grown-up there for their family linking code ' +
              'and type it here. They have to say yes first — then your ' +
              'new pocket opens up!', 'How joining a family works') +
            '<div class="label" style="text-align:center;">Join another family</div>' +
          '</div>' +
          '<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">' +
            '<input class="input" id="me-join-code" maxlength="8" autocomplete="off" ' +
              'placeholder="Family linking code" style="flex:1; min-width:170px; text-transform:uppercase;">' +
            '<button class="btn btn-primary" id="me-join-family">Join</button>' +
          '</div>' +
        '</div>';
    }

    // mePage survives refresh re-renders, so a realtime/focus refresh
    // never kicks Sophia out of the sub-page she is on.
    var titles = {
      profile: '✏️ My Profile',
      account: '🔑 My Account',
      history: '📜 My History',
      families: '🏠 My Pockets'
    };
    var page = mePage && titles[mePage] ? mePage : null;

    if (page) {
      var bodies = { profile: profileCard, account: accountCard, history: historyCard, families: familiesCard };
      viewEl.innerHTML =
        '<div class="hub-subhead">' +
          '<button class="hub-back" id="me-back">‹ Me</button>' +
          '<h2 class="section-title" style="color:#fff;">' + titles[page] + '</h2>' +
        '</div>' +
        '<div class="stack">' + bodies[page] + '</div>';
    } else {
      mePage = null;
      viewEl.innerHTML =
        headerCard +
        '<div class="hub-group-title">My stuff</div>' +
        '<div class="hub-list">' +
          meHubRow('profile', '✏️', 'hub-icon-cyan', 'My Profile', 'My name &amp; picture') +
          meHubRow('account', '🔑', 'hub-icon-pink', 'My Account', 'My email &amp; password') +
          meHubRow('history', '📜', 'hub-icon-mint', 'My History', 'Bucks I earned &amp; spent') +
          (CTX.multiFamily
            ? meHubRow('families', '🏠', 'hub-icon-yellow', 'My Pockets',
                multiPocket() ? activePockets().length + ' pockets · join another family'
                              : 'Join another family')
            : '') +
        '</div>' +
        '<p style="text-align:center; margin:28px 0 8px;"><button class="btn" id="sign-out-bottom">Sign out</button></p>';
    }

    wireInfoBtns(viewEl);
    viewEl.querySelectorAll('[data-me-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        mePage = btn.getAttribute('data-me-page');
        render();
        window.scrollTo(0, 0);
      });
    });
    var back = document.getElementById('me-back');
    if (back) back.addEventListener('click', function () {
      mePage = null;
      render();
      window.scrollTo(0, 0);
    });
    var signOutBtn = document.getElementById('sign-out-bottom');
    if (signOutBtn) signOutBtn.addEventListener('click', async function () {
      removeCheckoutFloat();
      await Store.signOut();
      window.location.replace('./');
    });

    wireTxToggle(s.transactions);
    wirePocketControls();
    var joinBtn = document.getElementById('me-join-family');
    if (joinBtn) joinBtn.addEventListener('click', async function () {
      var r = await Store.joinAdditionalFamily(
        document.getElementById('me-join-code').value, 'child');
      if (!r.ok) { toast(r.reason); return; }
      CTX = r.context;
      toast('Request sent! A grown-up there needs to say yes ⏳');
      refresh();
    });
    viewEl.querySelectorAll('[data-me-avatar]').forEach(function (btn) {
      btn.addEventListener('click', function () { meAvatar = btn.getAttribute('data-me-avatar'); render(); });
    });
    var saveBtn = document.getElementById('me-save');
    if (saveBtn) saveBtn.addEventListener('click', async function () {
      var r = await Store.updateMyProfile({
        displayName: document.getElementById('me-name').value,
        avatar: chosen
      });
      if (!r.ok) { toast(r.reason); return; }
      meAvatar = null;
      document.getElementById('whoami').textContent =
        (CTX.profile.avatar || '😀') + ' ' + (CTX.profile.display_name || 'Kid');
      toast('Profile saved! ✨');
      refresh();
    });
    var emailBtn = document.getElementById('me-email-save');
    if (emailBtn) emailBtn.addEventListener('click', async function () {
      var cur = document.getElementById('me-email-pass').value;
      if (!cur) { toast('Type your current password first!'); return; }
      var r = await Store.changeEmail(document.getElementById('me-email').value, cur);
      toast(r.ok
        ? 'Check the email — a grown-up can help click the confirmation link(s). 📧'
        : r.reason);
      if (r.ok) refresh();
    });
    var passBtn = document.getElementById('me-pass-save');
    if (passBtn) passBtn.addEventListener('click', async function () {
      var current = document.getElementById('me-pass0').value;
      var p1 = document.getElementById('me-pass1').value;
      var p2 = document.getElementById('me-pass2').value;
      if (!current) { toast('Type your current password first!'); return; }
      if (p1 !== p2) { toast('The two passwords don’t match — try again!'); return; }
      var r = await Store.changePassword(p1, current);
      if (!r.ok) { toast(r.reason); return; }
      toast('Password changed! 🔑');
      refresh();
    });
    wireForgotPw();
  }

  /* --------------------------------------------------------------- boot */
  async function boot() {
    // Refresh a lapsed session first (account switching in another
    // tab can invalidate it); only a truly signed-out kid bounces.
    var session = Store.ensureSession
      ? await Store.ensureSession() : await Store.getSession();
    if (!session) { window.location.replace('./'); return; }
    CTX = await Store.loadContext({ view: 'child' });
    if (!CTX || !CTX.profile) { window.location.replace('./'); return; }
    // Post-migration: any active child membership opens this page
    // (index.html routes grown-up-only / pending people elsewhere).
    if (!hasActiveChild()) { window.location.replace('./'); return; }
    try {
      localStorage.setItem('dada-last-view', 'kid');
      sessionStorage.removeItem('dada-boot-redirect');
    } catch (e) {}

    document.getElementById('whoami').textContent =
      (CTX.profile.avatar || '😀') + ' ' + (CTX.profile.display_name || 'Kid');
    viewEl.addEventListener('input', function (e) {
      if (e.target && e.target.id) e.target.setAttribute('data-dirty', '1');
    });
    var refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { refresh(); });

    await refresh(); // also starts the realtime channel
    window.addEventListener('focus', function () { refresh(); });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh();
    });
  }

  boot().catch(function (e) {
    removeCheckoutFloat();
    var msg = (e && e.message) || 'Something went wrong.';
    // A lapsed/invalidated session surfaces as a raw database/auth
    // error here — translate it into plain guidance a kid (or the
    // grown-up helping) can act on, with sign-out at the bottom.
    var expired = /permission denied|jwt|expired|invalid.*token|refresh|401|not authenticated/i.test(msg);
    viewEl.innerHTML = '<div class="card card-pink" style="text-align:center; padding:36px 20px;">' +
      '<div style="font-size:52px;" aria-hidden="true">' + (expired ? '🔑' : '🙈') + '</div>' +
      '<div class="card-title">' +
        (expired ? 'Your sign-in expired' : 'Hmm, that didn’t load') + '</div>' +
      '<p class="muted">' +
        (expired
          ? 'Your sign-in expired on this device. Sign out below, then sign back in — your Bucks are safe!'
          : esc(msg)) +
      '</p>' +
      '<button class="btn btn-primary" id="boot-retry" style="margin-top:8px;">Try again ↻</button>' +
      '</div>' +
      '<p style="text-align:center; margin:28px 0 8px;">' +
        '<button class="btn" id="boot-sign-out">Sign out</button></p>';
    var retry = document.getElementById('boot-retry');
    if (retry) retry.addEventListener('click', function () { window.location.reload(); });
    var out = document.getElementById('boot-sign-out');
    if (out) out.addEventListener('click', async function () {
      try { await Store.signOut(); } catch (err) {}
      window.location.replace('./');
    });
  });
})();
