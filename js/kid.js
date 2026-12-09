/**
 * Dada Bucks — Child view logic (js/kid.js)
 * ---------------------------------------------------------------------------
 * KID PAGE ONLY: 💰 My Bucks · 🛒 Shop · 😀 Me.
 *
 * Requires a signed-in child whose link a grown-up has confirmed:
 * boot() bounces everyone else to index.html (a pending child lands on
 * the "a grown-up needs to say yes" screen there).
 *
 * There are NO parent controls here by design — no settings, no strikes,
 * no approvals. The only money-out action a child can take is building a
 * spend REQUEST; a grown-up approves or denies it on parent.html. All
 * rules are enforced in js/store.js; this file only renders + calls it.
 * Data syncs across devices through Supabase: realtime updates
 * (Store.subscribe) and window focus both refresh the page, so an
 * approval on a grown-up's phone shows up here on its own.
 */
(function () {
  'use strict';

  var TABS = [
    { id: 'balance', label: '💰 My Bucks' },
    { id: 'shop', label: '🛒 Shop' },
    { id: 'me', label: '😀 Me' }
  ];
  var activeTab = 'balance';
  var cart = {}; // { itemId: qty } — in-memory only until checkout

  var CTX = null;   // Store context (the signed-in child)
  var S = null;     // snapshot for this child (Store.loadSnapshot)
  var refreshing = false;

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

  function cartTotal(s) {
    return s.spendItems.reduce(function (sum, it) {
      return sum + (cart[it.id] || 0) * it.price;
    }, 0);
  }

  /* --------------------------------------------------------------- refresh */
  async function refresh() {
    if (refreshing || !CTX) return;
    refreshing = true;
    try {
      S = await Store.loadSnapshot(CTX.profile.id);
      render();
    } catch (e) {
      toast(e.message || 'Could not load — check your connection.');
    } finally {
      refreshing = false;
    }
  }

  /* ------------------------------------------------------------ tab shell */
  function renderTabs() {
    tabsEl.innerHTML = TABS.map(function (t) {
      return '<button class="tab' + (activeTab === t.id ? ' active' : '') + '" data-tab="' + t.id + '">' + t.label + '</button>';
    }).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () { activeTab = btn.getAttribute('data-tab'); render(); });
    });
  }

  function render() {
    if (!S) return;
    renderTabs();
    viewEl.classList.remove('animate-slide-in');
    void viewEl.offsetWidth;
    viewEl.classList.add('animate-slide-in');
    if (activeTab === 'balance') renderBalance(S);
    else if (activeTab === 'shop') renderShop(S);
    else renderMe(S);
  }

  /* ----------------------------------------------------------- MY BUCKS */
  function renderBalance(s) {
    var pct = Math.min(100, Math.round(s.childBalance / Store.SAVING_GOAL * 100));
    viewEl.innerHTML =
      '<div class="card card-yellow" style="text-align:center;">' +
        '<div class="avatar-big animate-bounce-soft">' + esc(s.child.avatar) + '</div>' +
        '<div class="label">Hi ' + esc(s.child.name) + '! You have</div>' +
        '<div class="balance-display animate-pop">' + s.childBalance + '</div>' +
        '<div class="card-title">Dada Bucks 🪙</div>' +
      '</div>' +
      '<div class="card" style="margin-top:16px;">' +
        '<div class="label">Saving goal: ' + Store.SAVING_GOAL + ' DB</div>' +
        '<div class="progress" style="margin-top:8px;"><div class="progress-fill" style="width:' + pct + '%;"></div></div>' +
        '<p class="muted" style="margin:10px 0 0;">' +
          (s.childBalance >= Store.SAVING_GOAL
            ? '🎉 You reached your goal! Amazing job!'
            : 'Only ' + (Store.SAVING_GOAL - s.childBalance) + ' more Bucks to go!') +
        '</p>' +
      '</div>' +
      '<div class="card card-mint" style="margin-top:16px; text-align:center;">' +
        '<div class="label">⭐ Earned today</div>' +
        '<div class="big-number" style="font-size:44px;">' + s.day.earnedToday + ' DB</div>' +
        '<p class="muted" style="margin:6px 0 0;">Great jobs add up!</p>' +
      '</div>' +
      (s.pendingRequest
        ? '<div class="card card-pink" style="margin-top:16px; text-align:center;">' +
            '<div style="font-size:36px;">📬</div>' +
            '<div class="card-title">Request sent!</div>' +
            '<p class="muted">A grown-up is looking at your ' + s.pendingRequest.total + ' DB treat list.</p>' +
          '</div>'
        : '');
  }

  /* --------------------------------------------------------------- SHOP */
  function renderShop(s) {
    // Balance is locked while a request is pending — show the waiting card.
    if (s.pendingRequest) {
      var lines = s.pendingRequest.lines.map(function (l) {
        return '<div class="chip"><span style="font-size:26px;">' + esc(l.icon) + '</span>' +
          '<div style="flex:1;"><strong>' + esc(l.name) + '</strong>' +
          '<div class="task-meta">× ' + l.qty + '</div></div>' +
          '<strong>' + l.lineTotal + ' DB</strong></div>';
      }).join('');
      viewEl.innerHTML =
        '<div class="card card-pink" style="text-align:center;">' +
          '<div style="font-size:56px;" class="animate-wiggle">📬</div>' +
          '<div class="card-title">Waiting for a grown-up…</div>' +
          '<p class="muted">You asked for treats worth ' + s.pendingRequest.total + ' DB.<br>' +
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
          '<div class="shop-meta">' + it.price + ' DB · ' + esc(it.unit) + (it.maxQty != null ? ' · max ' + it.maxQty : '') + '</div>' +
        '</div>' +
        '<div class="task-actions">' +
          '<button class="stepper-btn minus" data-dec="' + it.id + '" ' + (qty <= 0 ? 'disabled' : '') + ' aria-label="One less">−</button>' +
          '<span class="qty-readout">' + qty + '</span>' +
          '<button class="stepper-btn" data-inc="' + it.id + '" ' + (maxed ? 'disabled' : '') + ' aria-label="One more">+</button>' +
        '</div>' +
      '</div>';
    }).join('');

    viewEl.innerHTML =
      '<h2 class="section-title" style="color:#fff; margin-bottom:6px;">The Shop 🛒</h2>' +
      '<p class="white-text" style="font-weight:700; margin:0 0 16px;">You have <strong>' + s.childBalance + ' DB</strong>. Pick your treats, then tap Complete — a grown-up checks every request!</p>' +
      '<div class="stack">' + cards + '</div>' +
      '<div class="card card-yellow" style="margin-top:16px;">' +
        '<div style="display:flex; justify-content:space-between; align-items:center;">' +
          '<span class="label">Your total</span>' +
          '<span class="big-number" style="font-size:32px;">' + total + ' DB</span>' +
        '</div>' +
        (total > s.childBalance ? '<p style="font-weight:800; color:#dc2626; margin:8px 0 0;">That’s more Bucks than you have! Take something off.</p>' : '') +
        '<button class="btn btn-primary btn-big" id="btn-checkout" style="margin-top:12px;" ' + (total <= 0 || total > s.childBalance ? 'disabled' : '') + '>Complete ✅</button>' +
      '</div>';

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
    var checkout = document.getElementById('btn-checkout');
    if (checkout) checkout.addEventListener('click', async function () {
      var lines = Object.keys(cart).map(function (id) { return { itemId: id, qty: cart[id] }; });
      var r = await Store.createRequest(lines);
      if (!r.ok) { toast(r.reason); return; }
      cart = {};
      toast('Request sent to the grown-ups! 📬');
      refresh();
    });
  }

  /* ----------------------------------------------------------------- ME */
  function renderMe(s) {
    var tx = s.transactions.length
      ? '<div class="tx-list">' + s.transactions.map(function (t) {
          var plus = t.amount >= 0;
          return '<div class="tx-row">' +
            '<div class="tx-label">' + esc(t.label) + '<div class="tx-when">' + fmtTime(t.ts) + '</div></div>' +
            '<div class="tx-amt ' + (plus ? 'plus' : 'minus') + '">' + (plus ? '+' : '−') + Math.abs(t.amount) + ' DB</div>' +
            '</div>';
        }).join('') + '</div>'
      : '<p class="muted">Nothing yet — do a great job and watch this fill up! ⭐</p>';

    viewEl.innerHTML =
      '<div class="card card-cyan" style="text-align:center;">' +
        '<div class="avatar-big">' + esc(s.child.avatar) + '</div>' +
        '<div class="card-title">' + esc(s.child.name) + '</div>' +
        '<div class="label" style="margin-top:6px;">My Bucks</div>' +
        '<div class="big-number" style="font-size:48px;">' + s.childBalance + ' DB</div>' +
      '</div>' +
      '<div class="card" style="margin-top:16px;">' +
        '<div class="card-title">My history 📜</div>' +
        '<div style="margin-top:12px;">' + tx + '</div>' +
      '</div>';
  }

  /* --------------------------------------------------------------- boot */
  async function boot() {
    var session = await Store.getSession();
    if (!session) { window.location.replace('index.html'); return; }
    CTX = await Store.loadContext();
    if (!CTX || !CTX.profile) { window.location.replace('index.html'); return; }
    if (CTX.profile.role !== 'child') { window.location.replace('parent.html'); return; }
    if (CTX.profile.link_status === 'pending') { window.location.replace('index.html'); return; }

    document.getElementById('whoami').textContent =
      (CTX.profile.avatar || '😀') + ' ' + (CTX.profile.display_name || 'Kid');
    document.getElementById('sign-out').addEventListener('click', async function () {
      await Store.signOut();
      window.location.replace('index.html');
    });

    await refresh();
    Store.subscribe(function () { refresh(); });
    window.addEventListener('focus', function () { refresh(); });
  }

  boot().catch(function (e) {
    viewEl.innerHTML = '<div class="card card-pink" style="text-align:center; padding:36px 20px;">' +
      '<div class="card-title">Hmm, that didn’t load</div>' +
      '<p class="muted">' + esc(e.message || 'Something went wrong.') + '</p></div>';
  });
})();
