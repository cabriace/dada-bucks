/**
 * Dada Bucks — Parent view logic (js/parent.js)
 * ---------------------------------------------------------------------------
 * Rendering + event handling ONLY. Every rule (vault cap, daily maxes,
 * strike forfeit, request locking…) is enforced in js/store.js — this
 * file just calls Store.* and shows the result.
 *
 * Requires a signed-in parent/co-parent: boot() bounces anyone else to
 * index.html. Data comes from Supabase via the Store; refresh() reloads
 * the snapshot for the currently selected child plus the family's
 * pending spend requests, pending link requests (children + co-parents)
 * and the family members list, then renders. Pending co-parents bounce
 * to index.html (waiting screen) — they never reach this page.
 * Realtime updates (Store.subscribe) and window focus both re-refresh,
 * so a request a child sends from their iPad appears here on its own.
 *
 * Sections: Home · Earn · Requests · Settings
 *
 * Multi-family v1: everything on this page is scoped to the ACTIVE
 * grown-up family (switcher card at the top when there are several;
 * Settings → Family lists/creates/joins families). A person who is
 * also a child in another family gets a "Kid view" link in the header.
 * Pre-migration the page is the single-family page as before, plus a
 * quiet note in Settings → Family.
 */
(function () {
  'use strict';

  var TABS = [
    { id: 'home', icon: '🏠', label: 'Home' },
    { id: 'earn', icon: '⭐', label: 'Earn' },
    { id: 'requests', icon: '🙋', label: 'Requests' },
    { id: 'learning', icon: '🎓', label: 'Learning' },
    { id: 'settings', icon: '⚙️', label: 'Settings' }
  ];
  var activeTab = 'home';

  var CTX = null;        // Store context (user, profile, family, children)
  var S = null;          // snapshot for the selected child (Store.loadSnapshot)
  var PENDING = [];      // family-wide pending spend requests
  var LINKS = [];        // pending link requests (children + co-parents)
  var MEMBERS = [];      // all family profiles (admin/co-parents/children)
  var REMOVE_TARGET = null; // {id, name, kind:'child'|'coparent'} being removed
  var refreshing = false;
  var refreshQueued = false; // realtime event landed mid-refresh
  var myAvatar = null;   // avatar chosen in the Settings profile editor
  var txExpanded = false; // transaction history: recent 5, expandable
  var settingsPage = null; // Settings hub: null = hub root, else sub-page id
  var unsubscribeFn = null;      // realtime unsubscribe (active-family scoped)
  var subscribedFamilyId = null; // family the realtime channel watches

  var tabsEl = document.getElementById('tabs');
  var viewEl = document.getElementById('view');
  var switcherEl = document.getElementById('child-switcher');

  function currentChildId() { return CTX ? CTX.currentChildId : null; }

  /* ------------------------------------------------- multi-family helpers */
  function memberships() { return (CTX && CTX.memberships) || []; }
  function grownMemberships() {
    return memberships().filter(function (m) {
      return m.role !== 'child' && m.link_status === 'active';
    });
  }
  function hasActiveGrown() {
    if (!CTX) return false;
    if (!CTX.multiFamily) {
      return !!(CTX.profile && CTX.profile.role !== 'child' &&
                CTX.profile.link_status === 'active');
    }
    return grownMemberships().length > 0;
  }
  function hasKidMembership() {
    return memberships().some(function (m) {
      return m.role === 'child' && m.link_status === 'active';
    });
  }
  function familyDisplayName(m) {
    return (m && m.name) || 'My family';
  }
  function activeFamilyName() {
    if (CTX && CTX.family && CTX.family.name) return CTX.family.name;
    var found = null;
    memberships().forEach(function (m) {
      if (m.family_id === (CTX && CTX.activeFamilyId)) found = m;
    });
    return familyDisplayName(found);
  }
  function membershipRoleLabel(m) {
    if (m.role === 'parent') return 'Admin';
    if (m.role === 'coparent') return 'Co-Parent';
    return 'Child';
  }
  // Header "Kid view" link — only for people who are also an active
  // child somewhere. Kept in sync on every render.
  function syncKidViewLink() {
    var anchor = document.getElementById('refresh-btn');
    if (!anchor || !anchor.parentNode) return;
    var link = document.getElementById('kid-view-link');
    if (CTX && CTX.multiFamily && hasKidMembership()) {
      if (!link) {
        link = document.createElement('a');
        link.id = 'kid-view-link';
        link.className = 'btn btn-small header-link';
        link.href = 'kid';
        link.textContent = '🧒 Kid';
        link.setAttribute('aria-label', 'Kid view');
        link.title = 'Kid view';
        anchor.parentNode.insertBefore(link, anchor);
      }
    } else if (link) {
      link.parentNode.removeChild(link);
    }
  }
  function restartSubscription() {
    if (unsubscribeFn) unsubscribeFn();
    subscribedFamilyId = CTX ? CTX.activeFamilyId : null;
    unsubscribeFn = Store.subscribe(function () { refresh(); });
  }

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
    toast._t = setTimeout(function () { root.innerHTML = ''; }, 2600);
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
      '<button class="btn btn-small" id="pf-forgot-open">Forgot your password?</button></p>';
    if (!forgotPwState) return html;
    html += '<div class="center-stack" style="margin-top:12px;">';
    if (forgotPwState === 'confirm') {
      html += '<p class="muted" style="margin:0; text-align:center;">' + 'We’ll email a 6-digit code to <strong>' + esc(email) + '</strong>. Type the code here to set a new password — no current password needed.' + '</p>' +
        '<button class="btn btn-primary" id="pf-forgot-send">Email me a code</button>' +
        '<button class="btn btn-small" id="pf-forgot-cancel">Cancel</button>';
    } else {
      html += '<p class="muted" style="margin:0; text-align:center;">Check <strong>' + esc(email) +
        '</strong> for your 6-digit code.</p>' +
        '<label class="field"><span class="label">6-digit code</span>' +
          '<input class="input" id="pf-forgot-code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" style="letter-spacing:0.3em; text-align:center; font-size:22px;"></label>' +
        '<label class="field"><span class="label">New password</span>' +
          '<input class="input" id="pf-forgot-new1" type="password" placeholder="New password (' + Store.PASSWORD_MIN + '+ characters)" autocomplete="new-password"></label>' +
        '<label class="field"><span class="label">Confirm new password</span>' +
          '<input class="input" id="pf-forgot-new2" type="password" placeholder="Confirm new password" autocomplete="new-password"></label>' +
        (forgotPwError ? '<p style="font-weight:800; color:#D93A2B; margin:0; text-align:center;">' + esc(forgotPwError) + '</p>' : '') +
        '<button class="btn btn-primary" id="pf-forgot-submit">Set new password</button>' +
        '<button class="btn btn-small" id="pf-forgot-resend">Resend code</button>' +
        '<button class="btn btn-small" id="pf-forgot-cancel">Cancel</button>';
    }
    return html + '</div>';
  }
  function wireForgotPw() {
    var email = (CTX.user && CTX.user.email) || '';
    var open = document.getElementById('pf-forgot-open');
    if (open) open.addEventListener('click', function () {
      forgotPwState = 'confirm'; forgotPwError = ''; render();
    });
    var cancel = document.getElementById('pf-forgot-cancel');
    if (cancel) cancel.addEventListener('click', function () {
      forgotPwState = null; forgotPwError = ''; render();
    });
    var send = document.getElementById('pf-forgot-send');
    if (send) send.addEventListener('click', async function () {
      send.disabled = true; send.textContent = 'One sec…';
      var r = await Store.requestPasswordReset(email);
      if (!r.ok) { forgotPwError = r.reason; toast(r.reason); render(); return; }
      forgotPwState = 'code'; forgotPwError = '';
      toast('Code sent — check your email. 📧');
      render();
    });
    var resend = document.getElementById('pf-forgot-resend');
    if (resend) resend.addEventListener('click', async function () {
      resend.disabled = true;
      var r = await Store.requestPasswordReset(email);
      toast(r.ok ? 'Fresh code sent — check your email. 📧' : r.reason);
      var left = 60;
      resend.textContent = 'Resend code (' + left + 's)';
      var timer = setInterval(function () {
        left -= 1;
        var btn = document.getElementById('pf-forgot-resend');
        if (!btn || left <= 0) {
          clearInterval(timer);
          if (btn) { btn.disabled = false; btn.textContent = 'Resend code'; }
        } else btn.textContent = 'Resend code (' + left + 's)';
      }, 1000);
    });
    var submit = document.getElementById('pf-forgot-submit');
    if (submit) submit.addEventListener('click', async function () {
      var code = document.getElementById('pf-forgot-code').value;
      var p1 = document.getElementById('pf-forgot-new1').value;
      var p2 = document.getElementById('pf-forgot-new2').value;
      if (!code.trim()) { toast('Type the code from the email first.'); return; }
      if (p1 !== p2) { toast('The two passwords don’t match.'); return; }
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

  /* ------------------------------------------------- info button (i) */
  // Same circled-i pattern as the kid pages (Dec 15): explanations
  // live behind a top-right i pop-up so grown-up pages stay simple.
  // Settings hub stays as is; Family sub-page sections use it too (Dec 15).
  function infoBtn(text, label) {
    return '<button type="button" class="info-btn" data-info="' +
      esc(text) + '" aria-label="' + esc(label || 'How does this work?') +
      '" title="How does this work?">' +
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
  // Centered page title with the i in the top-right corner.
  function pageHead(title, info, marginBottom) {
    return '<div class="page-head has-info" style="margin-bottom:' +
      (marginBottom == null ? 16 : marginBottom) + 'px;">' +
      infoBtn(info, 'How the ' + title + ' page works') +
      '<h2 class="section-title" style="color:#fff; margin:0;">' + title + '</h2></div>';
  }

  // Reset strikes (Settings → Reset only, Dec 15): confirm, then
  // restore any forfeited pending back into pending payday (Dec 14).
  async function confirmResetStrikes() {
    var owed = (S && S.day && S.day.forfeitedAmount) || 0;
    var msg = 'Are you sure you want to reset today’s strikes' +
      (S ? ' for ' + S.child.name : '') + '?' +
      (owed > 0
        ? ' This also restores ' + owed + ' DB of forfeited pending payday.'
        : ' Any forfeited pending Bucks will be restored.');
    if (!confirm(msg)) return;
    var r = await Store.resetStrikes(currentChildId());
    if (!r.ok) { toast(r.reason || 'Could not reset strikes.'); return; }
    toast(r.restoredAmount > 0
      ? 'Strikes reset — ' + r.restoredAmount + ' DB back in pending payday 💸'
      : 'Strikes reset. Fresh start! 🌈');
    refresh();
  }

  // Instant updates must not eat unsaved typing: inputs the user has
  // touched (data-dirty) keep their value across a realtime re-render,
  // and scroll position is restored. Tab/sub-page already survive via
  // activeTab/settingsPage state.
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

  function strikeBadges(strikes) {
    var html = '<div class="strikes">';
    for (var i = 0; i < Store.MAX_STRIKES; i++) {
      html += '<div class="strike-badge' + (i < strikes ? ' filled' : '') + '">' + (i < strikes ? '✕' : (i + 1)) + '</div>';
    }
    return html + '</div>';
  }

  function txRowHtml(tx) {
    var plus = tx.amount >= 0;
    return '<div class="tx-row">' +
      '<div class="tx-label">' + esc(tx.label) + '<div class="tx-when">' + fmtTime(tx.ts) + '</div></div>' +
      '<div class="tx-amt ' + (plus ? 'plus' : 'minus') + '">' + (plus ? '+' : '−') + Math.abs(tx.amount) + ' DB</div>' +
      '</div>';
  }

  // Recent 5 by default so Settings stays short; expand/collapse reveals
  // the rest (snapshot carries the latest 50). Toggle is DOM-only so
  // unsaved edits elsewhere in Settings are not wiped by a re-render.
  function txListHtml(transactions) {
    if (!transactions.length) return '<p class="muted">No transactions yet.</p>';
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

  function wireTxToggle() {
    var btn = document.getElementById('tx-toggle');
    if (!btn || !S) return;
    btn.addEventListener('click', function () {
      txExpanded = !txExpanded;
      var extra = document.getElementById('tx-extra');
      if (extra) extra.style.display = txExpanded ? '' : 'none';
      btn.setAttribute('aria-expanded', String(txExpanded));
      btn.textContent = txExpanded
        ? 'Show recent 5 only ⌃'
        : 'Show all ' + S.transactions.length + ' transactions ⌄';
    });
  }

  /* --------------------------------------------------------------- refresh */
  async function refresh() {
    if (!CTX) return;
    if (refreshing) { refreshQueued = true; return; }
    refreshing = true;
    try {
      // Reload the context too: memberships, the active family and its
      // children can change under us (link approved, family switched
      // on another device, multi-family just activated).
      var prevChild = currentChildId();
      var fresh = await Store.loadContext({ view: 'parent' });
      if (fresh) CTX = fresh;
      if (!hasActiveGrown()) { window.location.replace('./'); return; }
      if (prevChild && CTX.children.some(function (c) { return c.id === prevChild; })) {
        Store.setCurrentChild(prevChild);
      }
      if (subscribedFamilyId !== CTX.activeFamilyId) restartSubscription();
      var childId = currentChildId();
      var results = await Promise.all([
        childId ? Store.loadSnapshot(childId, CTX.activeFamilyId) : Promise.resolve(null),
        Store.listPendingRequests(),
        Store.listPendingMembers(),
        Store.listFamilyMembers()
      ]);
      S = results[0];
      PENDING = results[1];
      LINKS = results[2];
      MEMBERS = results[3];
      var dirty = snapshotDirtyInputs();
      var scrollY = window.scrollY || 0;
      render();
      restoreDirtyInputs(dirty);
      if (scrollY) window.scrollTo(0, scrollY);
    } catch (e) {
      toast(e.message || 'Could not load — check your connection.');
    } finally {
      refreshing = false;
      if (refreshQueued) { refreshQueued = false; refresh(); }
    }
  }

  /* ------------------------------------------------------------ tab shell */
  function renderSwitcher() {
    syncKidViewLink();
    if (!CTX) { switcherEl.innerHTML = ''; return; }
    var grown = grownMemberships();
    var showFamily = !!(CTX.multiFamily && grown.length);
    if (!showFamily && !CTX.children.length) { switcherEl.innerHTML = ''; return; }

    // Active family is always obvious post-migration; with several
    // grown-up families it becomes a switcher. Every family has its
    // own vault, tasks, treats, code and members.
    var familyRow = '';
    if (showFamily) {
      familyRow =
        '<div class="family-switcher-row">' +
          '<span class="label" style="white-space:nowrap;">🏠 Family</span>' +
          (grown.length > 1
            ? '<select class="input" id="family-select" style="flex:1;" aria-label="Choose which family you are managing">' +
                grown.map(function (m) {
                  return '<option value="' + m.family_id + '"' +
                    (m.family_id === CTX.activeFamilyId ? ' selected' : '') + '>' +
                    esc(familyDisplayName(m) + ' (' + membershipRoleLabel(m) + ')') + '</option>';
                }).join('') +
              '</select>'
            : '<strong class="family-switcher-name">' + esc(activeFamilyName()) + '</strong>') +
        '</div>';
    }
    // A "Managing" dropdown, always visible once a child is linked, so
    // it's obvious where to switch when more children join the family.
    var childRow = '';
    if (CTX.children.length) {
      childRow =
        '<div class="family-switcher-row">' +
          '<span class="label" style="white-space:nowrap;">🧒 Managing</span>' +
          '<select class="input" id="child-select" style="flex:1;" aria-label="Choose which child you are managing">' +
            CTX.children.map(function (c) {
              return '<option value="' + c.id + '"' + (c.id === currentChildId() ? ' selected' : '') + '>' +
                esc((c.avatar || '😀') + ' ' + (c.display_name || 'Kid')) + '</option>';
            }).join('') +
          '</select>' +
        '</div>';
    } else if (showFamily) {
      childRow = '<p class="muted" style="margin:4px 0 0;">No kids linked in this family yet — share its linking code from Settings → Family.</p>';
    }
    switcherEl.innerHTML =
      '<div class="card family-switcher">' + familyRow + childRow + '</div>';

    var famSelect = document.getElementById('family-select');
    if (famSelect) famSelect.addEventListener('change', async function (ev) {
      var r = await Store.setActiveFamily(ev.target.value);
      if (!r.ok) { toast(r.reason); render(); return; }
      CTX = r.context;
      REMOVE_TARGET = null;
      txExpanded = false;
      restartSubscription();
      toast('Now managing ' + activeFamilyName() + ' 🏠');
      refresh();
    });
    var childSelect = document.getElementById('child-select');
    if (childSelect) childSelect.addEventListener('change', function (ev) {
      txExpanded = false;
      Store.setCurrentChild(ev.target.value);
      refresh();
    });
  }

  function renderTabs() {
    tabsEl.innerHTML = TABS.map(function (t) {
      var badge = '';
      if (t.id === 'requests' && PENDING.length) badge = '<span class="badge">' + PENDING.length + '</span>';
      if (t.id === 'settings' && LINKS.length) badge = '<span class="badge">' + LINKS.length + '</span>';
      return '<button class="tab' + (activeTab === t.id ? ' active' : '') + '" data-tab="' + t.id + '"' +
        (activeTab === t.id ? ' aria-current="page"' : '') + ' aria-label="' + t.label + '">' +
        '<span class="tab-icon" aria-hidden="true">' + t.icon + '</span>' +
        '<span class="tab-label">' + t.label + '</span>' + badge + '</button>';
    }).join('');
    tabsEl.querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeTab = btn.getAttribute('data-tab');
        if (activeTab === 'settings') settingsPage = null; // tab tap → hub root
        render();
      });
    });
  }

  function render() {
    renderSwitcher();
    renderTabs();
    viewEl.classList.remove('animate-slide-in');
    void viewEl.offsetWidth; // restart the slide-in animation
    viewEl.classList.add('animate-slide-in');
    if (activeTab === 'home') renderHome();
    else if (activeTab === 'earn') renderEarn();
    else if (activeTab === 'requests') renderRequests();
    else if (activeTab === 'learning') renderLearning();
    else renderSettings();
  }

  /* ---------------------------------------------------------- LEARNING */
  // Placeholder (Dec 12): tab is live, lessons are not built yet.
  function renderLearning() {
    viewEl.innerHTML =
      '<div class="card card-yellow has-info" style="text-align:center; padding:36px 20px;">' +
        infoBtn('Each lesson ends with a few quick questions. Finishing one ' +
          'is planned to earn 20 DB automatically, with badges and seasons ' +
          'to collect along the way.', 'How Buck Education will work') +
        '<img src="icons/buck.jpg?v=20261222a" alt="Buck the piggy-bank mascot" ' +
          'style="width:120px; height:120px; object-fit:cover; border-radius:24px; ' +
          'border:3px solid #12315E; box-shadow:0 4px 0 #12315E;">' +
        '<div class="card-title card-title-center" style="margin-top:12px;">🎓 Buck Education</div>' +
        '<p class="muted">🚧 Under Construction 🚧</p>' +
        '<p style="margin:0;">Learning is coming to Dada Bucks — Buck is getting the lessons ready!</p>' +
      '</div>' +
      '<div class="card" style="margin-top:16px; text-align:center;">' +
        '<p style="margin:0 0 10px;">Short, fun lessons for kids (Buck\'s Knowledge Vault), starring <strong>Buck</strong> the piggy-bank mascot 🐷 — ' +
        'needs vs wants, first things first, saving for a goal, how interest grows, ' +
        'earning takes work, budgeting, smart shopping, and giving.</p>' +
        '<p class="muted" style="margin:0;">We are building it out now — check back soon!</p>' +
        '<button class="btn" disabled style="margin-top:16px;">Coming soon</button>' +
      '</div>';
    wireInfoBtns(viewEl);
  }

  function noChildYet() {
    return '<div class="card card-cream has-info" style="text-align:center; padding:36px 20px;">' +
      infoBtn('Share your family linking code with your child. They sign ' +
        'up with it, you say yes in Settings, and their Bucks appear here.',
        'How to link a child') +
      '<div style="font-size:52px;">🧒</div>' +
      '<div class="card-title card-title-center">No kids linked yet</div>' +
      '<p class="muted">Family linking code<br><strong style="color:#12315E; font-size:20px;">' +
      esc((CTX.family && CTX.family.linking_code) || '••••••••') +
      '</strong></p></div>';
  }

  function linksBanner() {
    if (!LINKS.length) return '';
    return '<div class="card card-pink has-info" style="margin-bottom:16px; text-align:center;">' +
      infoBtn('They signed up with your family linking code. Review them ' +
        'in Settings and say yes or no — nothing is shared until you approve.',
        'About join requests') +
      '<div class="label" style="text-align:center; padding:0 44px;">Waiting for you</div>' +
      '<div class="card-title card-title-center">' + LINKS.length + (LINKS.length === 1 ? ' person wants' : ' people want') + ' to join!</div>' +
      '<p class="muted">' + LINKS.map(function (c) {
        return esc((c.display_name || 'Someone') + (c.role === 'coparent' ? ' (co-parent)' : ' (child)'));
      }).join(', ') + '</p>' +
      '<button class="btn btn-primary" id="go-links">Review →</button></div>';
  }

  /* ------------------------------------------------------------- HOME */
  function renderHome() {
    var banner = linksBanner();
    if (!S) {
      viewEl.innerHTML = pageHead('Today',
        'Your family at a glance: the vault, your child\'s Bucks, ' +
        'strikes, and anything waiting for you.') +
        banner + noChildYet();
      wireBanner();
      wireInfoBtns(viewEl);
      return;
    }

    var first = PENDING[0];
    var pendingCard = first
      ? '<div class="card card-pink has-info" style="text-align:center;">' +
        infoBtn('Your child picked treats in the Shop and is waiting for ' +
          'your answer. Approve or deny it on the Requests tab.',
          'About spend requests') +
        '<div class="label" style="text-align:center; padding:0 44px;">Waiting for you</div>' +
        '<div class="card-title card-title-center">' + PENDING.length + (PENDING.length === 1 ? ' spend request' : ' spend requests') + '</div>' +
        '<p class="muted">' + esc(first.childAvatar) + ' ' + esc(first.childName) + ' wants to spend $' + first.total + ' DB.</p>' +
        '<button class="btn btn-primary" id="go-requests">Review →</button></div>'
      : '<div class="card has-info" style="text-align:center;">' +
        infoBtn('When your child asks to spend Bucks in the Shop, the ' +
          'request waits here and on the Requests tab for your answer.',
          'About spend requests') +
        '<div class="label" style="text-align:center; padding:0 44px;">Spend requests</div>' +
        '<div class="card-title card-title-center">All caught up ✅</div>' +
        '<p class="muted">No requests waiting.</p></div>';

    viewEl.innerHTML =
      pageHead('Today',
        'Your family at a glance: the vault, your child\'s Bucks, ' +
        'strikes, and anything waiting for you.') +
      banner +
      '<div class="grid">' +
        '<div class="card card-cream has-info" style="text-align:center;">' +
          infoBtn('The vault holds every Buck not in a child\'s balance or ' +
            'savings. Earnings and gifts come out of it; approved spending ' +
            'goes back in. The max is the family cap — the total Bucks ' +
            'that exist. Change it in Settings → Vault & Rules.',
            'About the vault') +
          '<div class="label" style="text-align:center; padding:0 44px;">Vault · max $' + S.vaultCap + '</div>' +
          '<div class="big-number" style="font-size:56px;">$' + S.vault + ' <span style="font-size:22px;">DB</span></div>' +
          '<div class="progress" style="margin-top:10px;"><div class="progress-fill" style="width:' + (S.vault / S.vaultCap * 100) + '%;"></div></div>' +
        '</div>' +
        '<div class="card card-cyan has-info" style="text-align:center;">' +
          infoBtn('Checking is spendable in the Shop. Earned Bucks wait ' +
            'as pending payday and land at 9 PM. Savings grow +$1 DB/day ' +
            'for every full $100 saved.', 'About these balances') +
          '<div class="label" style="text-align:center; padding:0 44px;">' + esc(S.child.avatar) + ' ' + esc(S.child.name) + '’s Bucks</div>' +
          '<div class="big-number" style="font-size:56px;">$' + S.childBalance + ' <span style="font-size:22px;">DB</span></div>' +
          '<p class="muted" style="margin:8px 0 0;">Earned today: <strong style="color:#12315E;">$' + S.day.earnedToday + ' DB</strong></p>' +
          (S.paydayReady
            ? '<p class="muted" style="margin:4px 0 0;">💸 Pending payday: <strong style="color:#12315E;">' +
              '$' + S.day.pending + ' DB</strong> — pays at 9 PM</p>'
            : '<p class="muted" style="margin:4px 0 0;">💸 9 PM Payday needs the small database update (see Earn tab).</p>') +
          '<p class="muted" style="margin:4px 0 0;">🐷 Savings: <strong style="color:#12315E;">$' + S.savings + ' DB</strong>' +
            (S.savingsRate > 0 ? ' — growing +$' + S.savingsRate + ' DB/day' : '') + '</p>' +
        '</div>' +
      '</div>' +
      '<div class="stack" style="margin-top:16px;">' +
        '<div class="card has-info" style="text-align:center;">' +
          infoBtn('Three strikes in a day forfeits that day\'s pending ' +
            'payday and pauses earning. Resetting strikes restores the ' +
            'forfeited Bucks. Strikes and job counts reset at midnight.',
            'How strikes work') +
          '<div class="label" style="text-align:center; padding:0 44px;">Strikes today — ' + esc(S.child.name) + '</div>' +
          '<div style="display:flex; align-items:center; justify-content:center; gap:16px; flex-wrap:wrap; margin-top:8px;">' +
            strikeBadges(S.day.strikes) +
          '</div>' +
          (S.day.forfeited
            ? '<p style="font-weight:800; color:#D93A2B; margin:12px 0 0;">Strike 3 — today’s pending payday was forfeited and earning is paused. Reset strikes in Settings → Reset to restore the forfeited Bucks and start fresh.</p>'
            : (S.day.forfeitedAmount > 0
              ? '<p style="font-weight:800; color:#D93A2B; margin:12px 0 0;">' + S.day.forfeitedAmount + ' DB of today’s pending payday is still forfeited. Reset strikes in Settings → Reset to restore it.</p>'
              : '')) +
          '<div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center; margin-top:14px;">' +
            '<button class="btn btn-coral" id="btn-strike" ' + (S.day.strikes >= Store.MAX_STRIKES ? 'disabled' : '') + '>Add a strike</button>' +
          '</div>' +
        '</div>' +
        pendingCard +
      '</div>';

    wireBanner();
    wireInfoBtns(viewEl);
    document.getElementById('btn-strike').addEventListener('click', async function () {
      var r = await Store.addStrike(currentChildId());
      if (!r.ok) { toast(r.reason); return; }
      if (window.DadaNative) DadaNative.buzz('warn');
      if (r.forfeitedAmount > 0) toast('Strike 3! ' + r.forfeitedAmount + ' DB went back to the vault.');
      else if (r.strikes >= Store.MAX_STRIKES) toast('Strike 3! Earning is paused for today.');
      else toast('Strike ' + r.strikes + ' of ' + Store.MAX_STRIKES + '.');
      refresh();
    });
    var go = document.getElementById('go-requests');
    if (go) go.addEventListener('click', function () { activeTab = 'requests'; render(); });
  }

  function wireBanner() {
    var b = document.getElementById('go-links');
    if (b) b.addEventListener('click', function () {
      activeTab = 'settings';
      settingsPage = 'family'; // land on the link requests
      render();
    });
  }

  /* ------------------------------------------------------------- EARN */
  function renderEarn() {
    if (!S) {
      viewEl.innerHTML = pageHead('Earn 🌟',
        'Tap + when your child finishes a job. Bucks wait as pending, ' +
        'then pay at 9 PM.') + noChildYet();
      wireInfoBtns(viewEl);
      return;
    }
    var paused = S.day.forfeited || S.day.strikes >= Store.MAX_STRIKES;
    var cards = S.tasks.map(function (t) {
      var count = S.progress.counts[t.id] || 0;
      var done = count >= t.max;
      var dots = '';
      for (var i = 0; i < t.max; i++) dots += '<span class="dot' + (i < count ? ' filled' : '') + '"></span>';
      return '<div class="card task-card">' +
        '<div class="task-icon">' + esc(t.icon) + '</div>' +
        '<div class="task-main">' +
          '<div class="task-name">' + esc(t.name) + '</div>' +
          '<div class="task-meta">+' + t.payout + ' DB · max ' + t.max + '/day · ' + count + ' of ' + t.max + ' done</div>' +
          '<div class="dots" style="margin-top:6px;">' + dots + '</div>' +
        '</div>' +
        '<div class="task-actions">' +
          '<button class="stepper-btn minus" data-undo="' + t.id + '" ' + (count <= 0 ? 'disabled' : '') + ' aria-label="Undo">−</button>' +
          '<button class="stepper-btn" data-earn="' + t.id + '" ' + (done || paused ? 'disabled' : '') + ' aria-label="Complete task">+</button>' +
        '</div>' +
      '</div>';
    }).join('');

    var paydayCard = S.paydayReady
      ? '<div class="card card-yellow has-info" style="margin-bottom:16px; text-align:center;">' +
          infoBtn('Bucks earned today wait here, then land in ' +
            esc(S.child.name) + '’s balance at 9 PM as one Payday ' +
            'transaction. Undoing a job before 9 PM shrinks this amount.',
            'How pending payday works') +
          '<div class="label" style="text-align:center; padding:0 44px;">💸 Pending payday — ' + esc(S.child.name) + '</div>' +
          '<div class="big-number" style="font-size:40px;">$' + S.day.pending + ' <span style="font-size:20px;">DB</span></div>' +
          '<p class="muted" style="margin:4px 0 0;">Earned today: $' + S.day.earnedToday + ' DB</p>' +
        '</div>'
      : '<div class="card card-pink" style="margin-bottom:16px; text-align:center;"><strong>💸 9 PM Payday is almost ready</strong>' +
        '<p class="muted" style="margin:6px 0 0;">' + esc(Store.PAYDAY_PENDING) + '</p></div>';
    var giftCard =
      '<div class="card card-mint has-info" style="margin-top:16px; text-align:center;">' +
        infoBtn('Send Bucks right now — birthday, physical cash Bucks, ' +
          'just because. It comes out of the vault and lands in their ' +
          'balance instantly as its own transaction, separate from payday.',
          'How Gift Bucks works') +
        '<div class="card-title card-title-center">Gift Bucks</div>' +
        '<p class="muted" style="margin:6px 0 12px; text-align:center;">Vault: $' + S.vault + ' DB</p>' +
        '<div class="center-stack">' +
          '<label class="field"><span class="label">Amount (DB)</span>' +
            '<input class="input" id="gift-amount" type="number" inputmode="numeric" min="1" max="100000" step="1" placeholder="20"></label>' +
          '<label class="field"><span class="label">Note (optional)</span>' +
            '<input class="input" id="gift-note" type="text" maxlength="80" placeholder="e.g. Cash Bucks"></label>' +
          '<button class="btn btn-primary" id="btn-gift">Send Bucks</button>' +
        '</div>' +
      '</div>';

    viewEl.innerHTML =
      pageHead('Earn 🌟',
        'Tap + when ' + esc(S.child.name) + ' finishes a job — Bucks wait ' +
        'as pending, then pay at 9 PM. Tap − to undo. Each job has a ' +
        'daily max, and counts reset at midnight. Three strikes forfeits ' +
        'today\'s pending payday and pauses earning.') +
      paydayCard +
      (paused ? '<div class="card card-pink" style="margin-bottom:16px; text-align:center;"><strong>⏸️ Earning is paused</strong> — 3 strikes today. Reset strikes in Settings → Reset to start again.</div>' : '') +
      '<div class="stack">' + cards + '</div>' + giftCard;
    wireInfoBtns(viewEl);

    document.getElementById('btn-gift').addEventListener('click', async function () {
      var amount = Math.floor(Number(document.getElementById('gift-amount').value) || 0);
      var note = document.getElementById('gift-note').value.trim();
      if (!amount || amount <= 0) { toast('Pick a gift amount first.'); return; }
      if (!confirm('Send ' + amount + ' DB to ' + S.child.name + ' right now' +
          (note ? ' (“' + note + '”)' : '') + '? It comes out of the vault.')) return;
      var r = await Store.giftBucks(currentChildId(), amount, note);
      toast(r.ok ? amount + ' DB sent to ' + S.child.name + '!' : r.reason);
      if (r.ok) {
        document.getElementById('gift-amount').value = '';
        document.getElementById('gift-note').value = '';
      }
      refresh();
    });

    viewEl.querySelectorAll('[data-earn]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.earn(currentChildId(), btn.getAttribute('data-earn'));
        if (!r.ok) toast(r.reason); else toast('+' + r.payout + ' DB pending — pays at 9 PM 💸');
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-undo]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.unearn(currentChildId(), btn.getAttribute('data-undo'));
        if (!r.ok) toast(r.reason); else toast('Undone.');
        refresh();
      });
    });
  }

  /* ---------------------------------------------------------- REQUESTS */
  function requestCard(req) {
    var lines = req.lines.map(function (l) {
      return '<div class="chip"><span style="font-size:26px;">' + esc(l.icon) + '</span>' +
        '<div style="flex:1;"><strong>' + esc(l.name) + '</strong>' +
        '<div class="task-meta">' + l.qty + ' × ' + l.unitPrice + ' DB (' + esc(l.unit) + ')</div></div>' +
        '<strong>' + l.lineTotal + ' DB</strong></div>';
    }).join('');

    return '<div class="card card-cream has-info">' +
      infoBtn('Approving sends these Bucks back to the vault and your ' +
        'child gets the treats. Denying moves no Bucks — they stay in ' +
        'their balance to try again later.', 'Approve or deny?') +
      '<div class="label" style="text-align:center; padding:0 44px;">' + esc(req.childAvatar) + ' ' + esc(req.childName) + ' would like…</div>' +
      '<p class="muted" style="margin:4px 0 14px; text-align:center;">Asked ' + fmtTime(req.createdAt) + '</p>' +
      '<div class="stack" style="gap:10px;">' + lines + '</div>' +
      '<div style="display:flex; justify-content:space-between; align-items:center; margin-top:16px;">' +
        '<span class="label">Total</span>' +
        '<span class="big-number" style="font-size:32px;">$' + req.total + ' DB</span>' +
      '</div>' +
      '<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:8px;">' +
        '<button class="btn btn-success btn-big" data-approve="' + req.id + '" style="flex:1;">✅ Approve</button>' +
        '<button class="btn btn-danger btn-big" data-deny="' + req.id + '" style="flex:1;">❌ Deny</button>' +
      '</div>' +
    '</div>';
  }

  function renderRequests() {
    if (!PENDING.length) {
      viewEl.innerHTML =
        pageHead('Requests 📬',
          'When your child asks to spend Bucks in the Shop, the request ' +
          'shows up here. Approve and the Bucks go back to the vault; ' +
          'deny and no Bucks move.') +
        '<div class="card" style="text-align:center; padding:36px 20px;">' +
          '<div style="font-size:52px;">📭</div>' +
          '<div class="card-title card-title-center">Nothing waiting</div>' +
        '</div>';
      wireInfoBtns(viewEl);
      return;
    }
    viewEl.innerHTML =
      pageHead('Requests 📬',
        'Your child picked these treats in the Shop. Approve and the ' +
        'Bucks go back to the vault; deny and no Bucks move — they stay ' +
        'in their balance.') +
      '<div class="stack">' + PENDING.map(requestCard).join('') + '</div>';
    wireInfoBtns(viewEl);

    viewEl.querySelectorAll('[data-approve]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.approveRequest(btn.getAttribute('data-approve'));
        if (r.ok && window.DadaNative) DadaNative.buzz('success');
        toast(r.ok ? 'Approved! ' + r.total + ' DB back in the vault.' : r.reason);
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-deny]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.denyRequest(btn.getAttribute('data-deny'));
        if (r.ok && window.DadaNative) DadaNative.buzz('gentle');
        toast(r.ok ? 'Request denied — no Bucks moved.' : r.reason);
        refresh();
      });
    });
  }

  /* ---------------------------------------------------------- SETTINGS */
  function renderSettings() {
    var isAdmin = Store.isAdmin(); // admin of the ACTIVE family
    var linkRows = LINKS.length
      ? LINKS.map(function (c) {
          var isCo = c.role === 'coparent';
          var canDecide = !isCo || isAdmin;
          return '<div class="chip" style="flex-wrap:wrap;">' +
            '<span style="font-size:30px;">' + esc(c.avatar || (isCo ? '🧑‍🤝‍🧑' : '😀')) + '</span>' +
            '<div style="flex:1; min-width:140px;"><strong>' + esc(c.display_name || (isCo ? 'A co-parent' : 'A child')) + '</strong> ' +
            '<span class="badge">' + (isCo ? 'Co-Parent' : 'Child') + '</span>' +
            '<div class="task-meta">Signed up ' + fmtTime(new Date(c.created_at).getTime()) +
            (isCo && !canDecide ? ' · only the family admin can approve co-parents' : '') + '</div></div>' +
            (canDecide
              ? '<button class="btn btn-small btn-success" data-confirm="' + c.id + '">✅ Say yes</button>' +
                '<button class="btn btn-small btn-danger" data-decline="' + c.id + '">❌ No</button>'
              : '') +
          '</div>';
        }).join('')
      : '<p class="muted">Nobody waiting right now. When a child or co-parent signs up with your linking code, they’ll appear here — nobody joins on the code alone.</p>';

    // Hub section: My families (multi-family). Pre-migration this is a
    // quiet note only — no dead buttons.
    var myFamiliesCard;
    if (!CTX.multiFamily) {
      myFamiliesCard =
        '<div class="card" data-settings-section="family">' +
          '<div class="card-title">My families 🏠</div>' +
          '<p class="muted" style="margin:8px 0 0;">More than one household? Creating, joining and ' +
          'switching between families activates after the database update. Until then, ' +
          'Dada Bucks keeps working with your one family exactly as today.</p>' +
        '</div>';
    } else {
      var familyRows = memberships().map(function (m) {
        if (m.link_status === 'pending') {
          return '<div class="chip" style="flex-wrap:wrap;">' +
            '<span style="font-size:28px;">⏳</span>' +
            '<div style="flex:1; min-width:140px;"><strong>Waiting for a yes</strong> ' +
            '<span class="badge">' + membershipRoleLabel(m) + ' · Pending</span>' +
            '<div class="task-meta">A grown-up in that family needs to approve you in their Settings → Link requests.</div></div>' +
            '<button class="btn btn-small btn-danger" data-leave-family="' + m.family_id +
              '" data-leave-pending="1">Cancel request</button>' +
          '</div>';
        }
        var isActive = m.family_id === CTX.activeFamilyId && m.role !== 'child';
        var action = m.role === 'child'
          ? '<a class="btn btn-small" href="kid">🧒 Kid view</a>'
          : isActive
            ? '<span class="badge">Active</span>'
            : '<button class="btn btn-small btn-primary" data-switch-family="' + m.family_id + '">Switch</button>';
        // Leave (Dec 11): co-parents can leave a household themselves;
        // admins cannot (adminship stays with the founder for now);
        // an active child pocket is left from the kid view (Me →
        // My Pockets), where the balance warning lives.
        var leaveBtn = m.role === 'coparent'
          ? '<button class="btn btn-small btn-danger" data-leave-family="' + m.family_id +
            '" data-leave-name="' + esc(familyDisplayName(m)) + '">Leave</button>'
          : '';
        var adminNote = m.role === 'parent'
          ? '<div class="task-meta">You are the admin here — admins can’t leave their family.</div>'
          : '';
        return '<div class="chip" style="flex-wrap:wrap;">' +
          '<span style="font-size:28px;">' + (m.role === 'child' ? '🧒' : '🏠') + '</span>' +
          '<div style="flex:1; min-width:140px;"><strong>' + esc(familyDisplayName(m)) + '</strong> ' +
          '<span class="badge">' + membershipRoleLabel(m) + '</span>' + adminNote + '</div>' +
          action + leaveBtn +
        '</div>';
      }).join('');
      myFamiliesCard =
        '<div class="card" data-settings-section="family" style="text-align:center;">' +
          '<div class="card-title card-title-center">My families 🏠</div>' +
          '<p class="muted" style="text-align:center;">Each family has its own vault, tasks, treats, linking code and members. ' +
          'Everything on this page — code, requests, members below — is for the active family: ' +
          '<strong style="color:#12315E;">' + esc(activeFamilyName()) + '</strong>.</p>' +
          '<div class="stack" style="gap:10px;">' + familyRows + '</div>' +
          (isAdmin
            ? '<div class="family-action">' +
                '<div class="section-heading-big">Rename this family (admin)</div>' +
                '<div class="center-stack" style="margin-top:8px;">' +
                  '<input class="input" id="mf-rename" maxlength="60" placeholder="Family name" value="' +
                    esc((CTX.family && CTX.family.name) || '') + '">' +
                  '<button class="btn" id="mf-rename-save">Save name</button>' +
                '</div></div>'
            : '') +
          '<div class="family-action has-info">' +
            infoBtn('Start a second household — you’ll be its admin, with a ' +
              'fresh vault, starter tasks and treats, and its own linking code.',
              'About creating a new family') +
            '<div class="section-heading-big" style="padding:0 44px;">Create a new family</div>' +
            '<div class="center-stack" style="margin-top:8px;">' +
              '<input class="input" id="mf-new-name" maxlength="60" placeholder="e.g. Mom’s house">' +
              '<button class="btn btn-primary" id="mf-create">Create family</button>' +
            '</div></div>' +
          '<div class="family-action has-info">' +
            infoBtn('Type that family’s linking code. You’ll wait for its ' +
              'admin to say yes — the code alone lets nobody in.',
              'About joining a family as co-parent') +
            '<div class="section-heading-big" style="padding:0 44px;">Join a family as co-parent</div>' +
            '<div class="center-stack" style="margin-top:8px;">' +
              '<input class="input" id="mf-join-code" maxlength="8" autocomplete="off" placeholder="Linking code" style="text-transform:uppercase;">' +
              '<button class="btn" id="mf-join">Join as co-parent</button>' +
            '</div></div>' +
        '</div>';
    }

    // Hub section: Family (linking code + rotate), scoped to active family.
    var familyCard =
      '<div class="card card-yellow" data-settings-section="family" style="text-align:center;">' +
        '<div class="card-title card-title-center">Your family' +
          (CTX.multiFamily ? ' — ' + esc(activeFamilyName()) : '') + '</div>' +
        '<div class="label" style="margin-top:10px; text-align:center;">Linking code — share it with your kids &amp; co-parents</div>' +
        '<div class="big-number" style="font-size:44px; letter-spacing:0.12em; margin-top:4px; text-align:center;">' +
          esc((CTX.family && CTX.family.linking_code) || '••••••••') + '</div>' +
        '<p class="muted" style="margin:8px 0 0; text-align:center;">Signed in as ' + esc(CTX.profile.display_name || '') +
          ' (' + (CTX.profile.role === 'coparent' ? 'Co-Parent' : 'Family admin') + ').' +
          (isAdmin ? ' As admin, you approve co-parents and can remove family members below.' : '') + '</p>' +
        '<button class="btn" id="btn-rotate-code" style="margin-top:12px;">Make a new linking code</button>' +
        '<p class="muted" style="margin:8px 0 0; text-align:center;">Use this if the code was shared too widely. The old code stops working right away; everyone already linked stays linked.</p>' +
      '</div>';

    var linksCard =
      '<div class="card card-pink" data-settings-section="family" style="text-align:center;">' +
        '<div class="card-title card-title-center">Link requests</div>' +
        '<p class="muted" style="text-align:center;">Children and co-parents who signed up with your code wait here. Children need any grown-up’s yes; co-parents need the family admin’s yes.</p>' +
        '<div class="stack" style="gap:10px;">' + linkRows + '</div>' +
      '</div>';

    var chosenAvatar = myAvatar || CTX.profile.avatar || '🦸';
    // Hub section: Profile (name / phone / avatar).
    var profileCard =
      '<div class="card card-cyan" data-settings-section="profile">' +
        '<div class="card-title">My profile</div>' +
        '<label class="field" style="margin-top:12px;"><span class="label">My name</span>' +
          '<input class="input" id="pf-name" value="' + esc(CTX.profile.display_name || '') + '" maxlength="60"></label>' +
        '<label class="field" style="margin-top:10px;"><span class="label">My phone (for notifications, optional)</span>' +
          '<input class="input" id="pf-phone" type="tel" value="' + esc(CTX.profile.phone || '') + '" maxlength="30" placeholder="e.g. 303-555-0123"></label>' +
        '<div class="label" style="margin-top:12px;">My picture</div>' +
        '<div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:8px;">' +
          Store.AVATARS.map(function (a) {
            return '<button class="btn btn-small' + (a === chosenAvatar ? ' btn-primary' : '') + '" data-pf-avatar="' + a +
              '" style="font-size:24px; padding:8px 12px;">' + a + '</button>';
          }).join('') + '</div>' +
        '<button class="btn btn-primary" id="pf-save" style="margin-top:14px;">Save my profile</button>' +
      '</div>';

    // Hub sub-pages: Account Details (profile + email) and Security
    // (password, with delete-account danger zone at the very bottom).
    var emailCard =
      '<div class="card" data-settings-section="account-details">' +
        '<div class="card-title">My email 📧</div>' +
        '<div class="label" style="margin-top:12px;">Email</div>' +
        '<p style="font-weight:800; margin:4px 0 0;">' + esc((CTX.user && CTX.user.email) || '') + '</p>' +
        '<div class="center-stack" style="margin-top:10px;">' +
          '<label class="field"><span class="label">New email</span>' +
            '<input class="input" id="pf-email" type="email" placeholder="New email address" autocomplete="email"></label>' +
          '<label class="field"><span class="label">Current password</span>' +
            '<input class="input" id="pf-email-pass" type="password" placeholder="Current password" autocomplete="current-password"></label>' +
          '<button class="btn" id="pf-email-save">Change email</button>' +
        '</div>' +
        '<p class="muted" style="margin:8px 0 0;">We’ll email confirmation link(s) — the address only changes once they are clicked.</p>' +
      '</div>';

    var securityCard =
      '<div class="card" data-settings-section="security" style="text-align:center;">' +
        '<div class="card-title card-title-center">Password 🔐</div>' +
        '<div class="label" style="margin-top:12px; text-align:center;">Change my password</div>' +
        '<div class="center-stack" style="margin-top:10px;">' +
          '<label class="field"><span class="label">Current password</span>' +
            '<input class="input" id="pf-pass0" type="password" placeholder="Current password" autocomplete="current-password"></label>' +
          '<label class="field"><span class="label">New password</span>' +
            '<input class="input" id="pf-pass1" type="password" placeholder="New password (' + Store.PASSWORD_MIN + '+ characters)" autocomplete="new-password"></label>' +
          '<label class="field"><span class="label">Confirm new password</span>' +
            '<input class="input" id="pf-pass2" type="password" placeholder="Confirm new password" autocomplete="new-password"></label>' +
          '<button class="btn" id="pf-pass-save">Change password</button>' +
        '</div>' +
        forgotPwHtml() +
        '<p class="muted" style="margin:10px 0 0; text-align:center;">Takes effect right away — use the new password next time you sign in, on every device. Existing shorter passwords keep working until changed.</p>' +
      '</div>';

    var dangerCard =
      '<div class="card card-pink" data-settings-section="security" style="text-align:center;">' +
        '<div class="card-title card-title-center">Danger zone ⚠️</div>' +
        '<div class="label" style="margin-top:12px; color:#D93A2B; text-align:center;">Reset Bucks &amp; history</div>' +
        '<p class="muted" style="margin:6px 0 0; text-align:center;">⚠️ This wipes the family economy: the vault goes back to full' +
          (S ? ' (' + S.vaultCap + ' DB)' : '') +
          ', every child’s stash and savings go to 0, and requests, progress and history are cleared. ' +
          'Tasks, treats and accounts stay. This cannot be undone.</p>' +
        (!isAdmin
          ? '<p class="muted" style="margin:8px 0 0; text-align:center;">🔒 Only the family admin can reset Bucks &amp; history — ask them if a fresh start is needed.</p>'
          : S
          ? '<div class="center-stack" style="margin-top:12px;">' +
              '<label class="field"><span class="label">Your password</span>' +
                '<input class="input" id="pf-reset-pass" type="password" placeholder="Your password" autocomplete="current-password"></label>' +
              '<label class="field"><span class="label">Type RESET</span>' +
                '<input class="input" id="pf-reset-confirm" placeholder="Type RESET" autocomplete="off"></label>' +
              '<button class="btn btn-danger" id="btn-reset-all">Reset Bucks &amp; history</button>' +
            '</div>'
          : '<p class="muted" style="margin:8px 0 0; text-align:center;">Link a child first — there is nothing to reset yet.</p>') +
        '<div style="border-top:3px dashed rgba(18,49,94,0.25); margin-top:18px;"></div>' +
        '<div class="label" style="margin-top:14px; color:#D93A2B; text-align:center;">Delete account</div>' +
        '<p class="muted" style="margin:6px 0 0; text-align:center;">Delete my account permanently. ' +
          (CTX.multiFamily
            ? 'The guards span every family you belong to: this is refused while you are the admin of a family with members still linked, or while kids in any of your families would be left with no grown-up — sort those families out first.'
            : 'If other family members are still linked, this is refused so nobody gets stranded — remove them first.') +
          '</p>' +
        '<div class="center-stack" style="margin-top:12px;">' +
          '<label class="field"><span class="label">Your password</span>' +
            '<input class="input" id="pf-del-pass" type="password" placeholder="Your password" autocomplete="current-password"></label>' +
          '<label class="field"><span class="label">Type DELETE</span>' +
            '<input class="input" id="pf-del-confirm" placeholder="Type DELETE" autocomplete="off"></label>' +
          '<button class="btn btn-danger" id="pf-delete-account">Delete my account</button>' +
        '</div>' +
      '</div>';

    // Hub section: Family members (admin / co-parents / children) with
    // per-person remove actions. Removing deletes that account entirely
    // (child Bucks return to the vault); co-parent removal is admin-only.
    function roleBadge(m) {
      if (m.role === 'parent') return 'Admin';
      if (m.role === 'coparent') return 'Co-Parent';
      return 'Child';
    }
    var activeMembers = MEMBERS.filter(function (m) { return m.link_status === 'active'; });
    var memberRows = activeMembers.length
      ? activeMembers.map(function (m) {
          var isSelf = m.id === CTX.profile.id;
          var canRemove = !isSelf && m.role !== 'parent' &&
            (m.role === 'child' || (m.role === 'coparent' && isAdmin));
          return '<div class="chip" style="flex-wrap:wrap;">' +
            '<span style="font-size:28px;">' + esc(m.avatar || (m.role === 'child' ? '😀' : '🧑‍🤝‍🧑')) + '</span>' +
            '<div style="flex:1; min-width:140px;"><strong>' + esc(m.display_name || 'Member') + '</strong>' +
            (isSelf ? ' <span class="muted">(you)</span>' : '') +
            ' <span class="badge">' + roleBadge(m) + '</span>' +
            '<div class="task-meta">Joined ' + fmtTime(new Date(m.created_at).getTime()) + '</div></div>' +
            (canRemove
              ? '<button class="btn btn-small btn-danger" data-remove-member="' + m.id +
                '" data-remove-kind="' + m.role + '" data-remove-name="' +
                esc(m.display_name || 'this member') + '">Remove</button>'
              : '') +
          '</div>';
        }).join('')
      : '<p class="muted">No family members yet.</p>';
    var removePanel = REMOVE_TARGET
      ? '<div class="label" style="margin-top:18px; color:#D93A2B;">Remove ' + esc(REMOVE_TARGET.name) + '?</div>' +
        '<p class="muted" style="margin:6px 0 0;">' +
        (CTX.multiFamily
          ? 'This removes them from <strong style="color:#12315E;">this family (' + esc(activeFamilyName()) + ')</strong>' +
            (REMOVE_TARGET.kind === 'child' ? ' and their Bucks here return to this vault.' : '.') +
            ' Their account is deleted only if they belong to no other family — pockets and memberships elsewhere are untouched.'
          : 'This permanently deletes ' +
            (REMOVE_TARGET.kind === 'child'
              ? 'that child’s account. Their Bucks return to the vault.'
              : 'that co-parent’s account. They will not be able to sign back in.')) +
        ' If the linking code may have leaked, make a new code afterwards too.</p>' +
        '<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">' +
          '<input class="input" id="rm-pass" type="password" placeholder="Your password" autocomplete="current-password" style="flex:1; min-width:160px;">' +
          '<input class="input" id="rm-confirm" placeholder="Type DELETE" autocomplete="off" style="flex:1; min-width:130px;">' +
        '</div>' +
        '<div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">' +
          '<button class="btn btn-danger" id="btn-remove-member">' +
            (CTX.multiFamily ? 'Remove from this family' : 'Remove permanently') + '</button>' +
          '<button class="btn" id="btn-remove-cancel">Cancel</button>' +
        '</div>'
      : '<p class="muted" style="margin:12px 0 0;">Wrong person got in through a leaked code? Remove them here, then make a new linking code above.' +
        (isAdmin ? '' : ' Co-parent removal is the family admin’s job.') + '</p>';
    var childrenCard =
      '<div class="card" data-settings-section="family">' +
        '<div class="card-title">Family members</div>' +
        '<div class="stack" style="gap:10px; margin-top:10px;">' + memberRows + '</div>' +
        removePanel +
      '</div>';

    // Who made a task/treat (co-parent permissions): own items say so,
    // admin/seeded/unstamped items are the admin's, other co-parents'
    // items carry their name. Locked rows are read-only for co-parents.
    function madeByLabel(item) {
      if (item.mine) return 'Made by you';
      var creator = null;
      MEMBERS.forEach(function (m) { if (m.id === item.createdBy) creator = m; });
      if (creator && creator.role === 'coparent') {
        return 'Made by ' + (creator.display_name || 'a co-parent');
      }
      return 'Made by Admin';
    }

    // Child-dependent cards (only once a child is linked).
    var vaultCard = '', tasksCard = '', treatsCard = '', historyCard = '';
    if (S) {
      vaultCard =
        '<div class="card card-cream" style="text-align:center;">' +
          '<div class="card-title card-title-center">The Vault — max Bucks</div>' +
          '<p class="muted" style="text-align:center;">Your family has <strong style="color:#12315E;">' + S.vaultCap + ' Dada Bucks</strong> in total — ' +
            S.vault + ' sitting in the vault, the rest out with your kids (spend Bucks + savings). ' +
            'Raise the max and the new Bucks appear in the vault. Lower it (down to what’s already out there) and the extra comes out of the vault.</p>' +
          (isAdmin
            ? '<div class="center-stack">' +
                '<label class="field"><span class="label">Max Dada Bucks</span>' +
                '<input class="input" type="number" min="1" id="vc-cap" value="' + S.vaultCap + '"></label>' +
                '<button class="btn btn-primary" id="vc-save">Save max</button>' +
              '</div>'
            : '<p class="muted" style="margin:8px 0 0; text-align:center;">🔒 Only the family admin can change the vault max — ask them if it needs changing. Resetting strikes is in Settings → Reset.</p>') +
        '</div>';

      var taskRows = S.tasks.map(function (t) {
        var dis = t.canEdit ? '' : ' disabled';
        return '<div class="chip editor-row" data-task-card="' + t.id + '">' +
          '<div class="editor-head">' +
            (isAdmin ? '<button type="button" class="drag-handle" data-drag="' + t.id + '" aria-label="Drag to reorder ' + esc(t.name) + '" title="Drag to reorder">≡</button>' : '') +
            '<span class="editor-icon">' + esc(t.icon) + '</span>' +
            '<input class="input editor-name" value="' + esc(t.name) + '" data-tf="name" data-id="' + t.id + '" aria-label="Task name"' + dis + '>' +
          '</div>' +
          '<div class="editor-fields">' +
            '<label class="field"><span class="label">Icon</span><input class="input num" value="' + esc(t.icon) + '" data-tf="icon" data-id="' + t.id + '"' + dis + '></label>' +
            '<label class="field"><span class="label">Payout DB</span><input class="input num" type="number" min="1" value="' + t.payout + '" data-tf="payout" data-id="' + t.id + '"' + dis + '></label>' +
            '<label class="field"><span class="label">Max / day</span><input class="input num" type="number" min="1" value="' + t.max + '" data-tf="max" data-id="' + t.id + '"' + dis + '></label>' +
          '</div>' +
          '<div class="editor-actions">' +
            (t.canEdit
              ? '<button class="btn btn-small btn-primary" data-tsave="' + t.id + '">Save</button>' +
                '<button class="btn btn-small btn-danger" data-tdel="' + t.id + '">Delete</button>'
              : '<span class="badge">🔒 ' + esc(madeByLabel(t)) + '</span>') +
            (t.canEdit && !isAdmin ? '<span class="badge">' + esc(madeByLabel(t)) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join('');

      tasksCard =
        '<div class="card card-cream" style="text-align:center;">' +
          '<div class="card-title card-title-center">Tasks &amp; payouts</div>' +
          '<p class="muted" style="text-align:center;">Change what a job pays and how often it can be done each day.' +
          (isAdmin ? ' Drag the ≡ handle to reorder — Earn and Sophia’s Ways to Earn follow the same order.' : ' Tasks the admin set up are locked — ask them to change those, and add your own below.') + '</p>' +
          '<div class="stack" style="gap:10px;">' + taskRows + '</div>' +
          '<div class="chip editor-row" style="margin-top:12px; background:#FFE9B8;">' +
            '<div class="editor-head"><input class="input editor-name" id="nt-name" placeholder="New task name"></div>' +
            '<div class="editor-fields">' +
              '<input class="input num" id="nt-icon" placeholder="⭐" maxlength="4" aria-label="New task icon">' +
              '<input class="input num" type="number" min="1" id="nt-payout" placeholder="DB" aria-label="New task payout">' +
              '<input class="input num" type="number" min="1" id="nt-max" placeholder="Max" aria-label="New task max per day">' +
            '</div>' +
            '<div class="editor-actions"><button class="btn btn-small btn-success" id="nt-add">+ Add task</button></div>' +
          '</div>' +
        '</div>';

      var itemRows = S.spendItems.map(function (it) {
        var dis = it.canEdit ? '' : ' disabled';
        return '<div class="chip editor-row">' +
          '<div class="editor-head">' +
            '<span class="editor-icon">' + esc(it.icon) + '</span>' +
            '<input class="input editor-name" value="' + esc(it.name) + '" data-sf="name" data-id="' + it.id + '" aria-label="Treat name"' + dis + '>' +
          '</div>' +
          '<div class="editor-fields">' +
            '<label class="field"><span class="label">Icon</span><input class="input num" value="' + esc(it.icon) + '" data-sf="icon" data-id="' + it.id + '"' + dis + '></label>' +
            '<label class="field"><span class="label">Price DB</span><input class="input num" type="number" min="1" value="' + it.price + '" data-sf="price" data-id="' + it.id + '"' + dis + '></label>' +
            '<label class="field"><span class="label">Unit</span><input class="input editor-unit" value="' + esc(it.unit) + '" data-sf="unit" data-id="' + it.id + '"' + dis + '></label>' +
            '<label class="field"><span class="label">Max qty</span><input class="input num" type="number" min="1" placeholder="—" value="' + (it.maxQty == null ? '' : it.maxQty) + '" data-sf="maxQty" data-id="' + it.id + '"' + dis + '></label>' +
          '</div>' +
          '<div class="editor-actions">' +
            (it.canEdit
              ? '<button class="btn btn-small btn-primary" data-ssave="' + it.id + '">Save</button>' +
                '<button class="btn btn-small btn-danger" data-sdel="' + it.id + '">Delete</button>'
              : '<span class="badge">🔒 ' + esc(madeByLabel(it)) + '</span>') +
            (it.canEdit && !isAdmin ? '<span class="badge">' + esc(madeByLabel(it)) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join('');

      treatsCard =
        '<div class="card card-cyan" style="text-align:center;">' +
          '<div class="card-title card-title-center">Shop treats</div>' +
          '<p class="muted" style="text-align:center;">Change treat prices, or add new ones.' +
          (isAdmin ? '' : ' Treats the admin set up are locked — ask them to change those, and add your own below.') + '</p>' +
          '<div class="stack" style="gap:10px;">' + itemRows + '</div>' +
          '<div class="chip editor-row" style="margin-top:12px; background:#A9D1FF;">' +
            '<div class="editor-head"><input class="input editor-name" id="ns-name" placeholder="New treat name"></div>' +
            '<div class="editor-fields">' +
              '<input class="input num" id="ns-icon" placeholder="🎁" maxlength="4" aria-label="New treat icon">' +
              '<input class="input num" type="number" min="1" id="ns-price" placeholder="DB" aria-label="New treat price">' +
              '<input class="input editor-unit" id="ns-unit" placeholder="each" aria-label="New treat unit">' +
            '</div>' +
            '<div class="editor-actions"><button class="btn btn-small btn-success" id="ns-add">+ Add treat</button></div>' +
          '</div>' +
        '</div>';

      historyCard =
        '<div class="card">' +
          '<div class="card-title">Transaction history — ' + esc(S.child.name) + '</div>' +
          '<div style="margin-top:12px;">' + txListHtml(S.transactions) + '</div>' +
        '</div>';
    }

    // Hub root vs sub-page. settingsPage survives refresh re-renders, so
    // a realtime/focus refresh never kicks the user out of a sub-page.
    var titles = {
      account: '👤 Account Details',
      security: '🔐 Security',
      family: '👨‍👩‍👧 Family',
      vault: '🏦 Vault &amp; Rules',
      tasks: '⭐ Tasks &amp; Payouts',
      treats: '🍬 Edit Treats',
      history: '📜 Transaction History'
    };
    var childPages = { vault: true, tasks: true, treats: true, history: true };
    var page = settingsPage;
    if (!page || !titles[page] || (childPages[page] && !S)) page = null;

    if (page) {
      var bodies = {
        account: profileCard + emailCard,
        security: securityCard + dangerCard,
        family: myFamiliesCard + familyCard + linksCard + childrenCard,
        vault: vaultCard,
        tasks: tasksCard,
        treats: treatsCard,
        history: historyCard
      };
      var centerTitle = { security: true, family: true, vault: true, tasks: true, treats: true };
      viewEl.innerHTML =
        '<div class="hub-subhead">' +
          '<button class="hub-back" id="hub-back">‹ Settings</button>' +
          '<h2 class="section-title" style="color:#fff;' +
            (centerTitle[page] ? ' flex:1; text-align:center;' : '') + '">' + titles[page] + '</h2>' +
        '</div>' +
        '<div class="stack">' + bodies[page] + '</div>';
    } else {
      settingsPage = null;
      viewEl.innerHTML = settingsHubHtml(isAdmin);
    }
    wireSettingsPage();
  }

  function hubRow(page, icon, iconClass, label, sub, badge, disabled) {
    return '<button class="hub-row" data-settings-page="' + page + '"' +
      (disabled ? ' disabled' : '') + '>' +
      '<span class="hub-row-icon ' + iconClass + '" aria-hidden="true">' + icon + '</span>' +
      '<span class="hub-row-main"><span class="hub-row-label">' + label + '</span>' +
      (sub ? '<span class="hub-row-sub">' + sub + '</span>' : '') + '</span>' +
      (badge ? '<span class="hub-badge" aria-label="' + badge + ' waiting">' + badge + '</span>' : '') +
      '<span class="hub-chevron" aria-hidden="true">›</span>' +
    '</button>';
  }

  function settingsHubHtml(isAdmin) {
    var roleLabel = isAdmin ? 'Admin' : 'Co-Parent';
    var email = (CTX.user && CTX.user.email) || '';
    var noChildSub = 'Link a child first';
    return '<h2 class="section-title" style="color:#fff; margin-bottom:16px;">Settings ⚙️</h2>' +

      '<button class="card card-cyan hub-profile" data-settings-page="account">' +
        '<span class="hub-avatar" aria-hidden="true">' + esc(CTX.profile.avatar || '🦸') + '</span>' +
        '<span class="hub-row-main">' +
          '<span class="hub-profile-name">' + esc(CTX.profile.display_name || 'Grown-up') + '</span>' +
          '<span class="hub-profile-sub">' + roleLabel + (email ? ' · ' + esc(email) : '') + '</span>' +
        '</span>' +
        '<span class="hub-chevron" aria-hidden="true">›</span>' +
      '</button>' +

      '<div class="hub-group-title">General</div>' +
      '<div class="hub-list">' +
        hubRow('account', '👤', 'hub-icon-cyan', 'Account Details', 'Name, picture, phone &amp; email') +
        hubRow('security', '🔐', 'hub-icon-pink', 'Security', 'Password, reset &amp; delete account') +
        hubRow('family', '👨‍👩‍👧', 'hub-icon-yellow', 'Family',
          CTX.multiFamily
            ? esc(activeFamilyName()) + ' · code, requests &amp; members'
            : 'Linking code, requests &amp; members', LINKS.length || 0) +
      '</div>' +

      '<div class="hub-group-title">Family &amp; Bucks</div>' +
      (S ? '' : '<div class="card card-cream" style="margin-bottom:12px;">' +
        '<div class="card-title">No kids linked yet 🧒</div>' +
        '<p class="muted" style="margin:6px 0 0;">Share your linking code from <strong style="color:#12315E;">Family</strong> above. ' +
        'Vault, tasks, treats and history open up once a child is linked.</p></div>') +
      '<div class="hub-list">' +
        hubRow('vault', '🏦', '', 'Vault &amp; Rules',
          S ? 'Max $' + S.vaultCap + ' DB · $' + S.vault + ' in the vault' : noChildSub, 0, !S) +
        hubRow('tasks', '⭐', 'hub-icon-yellow', 'Tasks &amp; Payouts',
          S ? S.tasks.length + ' tasks for ' + esc(S.child.name) : noChildSub, 0, !S) +
        hubRow('treats', '🍬', 'hub-icon-cyan', 'Edit Treats',
          S ? S.spendItems.length + ' treats in the shop' : noChildSub, 0, !S) +
        hubRow('history', '📜', 'hub-icon-mint', 'Transaction History',
          S ? 'Recent activity for ' + esc(S.child.name) : noChildSub, 0, !S) +
      '</div>' +

      '<div class="hub-group-title">Reset</div>' +
      '<div class="hub-list">' +
        '<button class="hub-row" id="btn-strike-reset-2"' + (S ? '' : ' disabled') + '>' +
          '<span class="hub-row-icon hub-icon-mint" aria-hidden="true">🌈</span>' +
          '<span class="hub-row-main"><span class="hub-row-label">Reset today’s strikes</span>' +
          '<span class="hub-row-sub">' +
            (S ? esc(S.child.name) + ': ' + S.day.strikes + ' of ' + Store.MAX_STRIKES + ' today' : noChildSub) +
          '</span></span>' +
        '</button>' +
      '</div>' +
      '<p style="text-align:center; margin:28px 0 8px;"><button class="btn" id="sign-out-bottom">Sign out</button></p>';
  }

  function wireSettingsPage() {
    viewEl.querySelectorAll('[data-settings-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        settingsPage = btn.getAttribute('data-settings-page');
        render();
        window.scrollTo(0, 0);
      });
    });
    var back = document.getElementById('hub-back');
    if (back) back.addEventListener('click', function () {
      settingsPage = null;
      render();
      window.scrollTo(0, 0);
    });
    wireInfoBtns(viewEl);
    wireLinkButtons();
    wireProfileCard();
    wireFamilyCards();
    wireTxToggle();
    wireVaultCard();
    wireTasksCard();
    wireTreatsCard();
    wireStrikeReset();
    wireResetEconomy();
    wireSignOut();
  }

  function wireSignOut() {
    var btn = document.getElementById('sign-out-bottom');
    if (!btn) return;
    btn.addEventListener('click', async function () {
      await Store.signOut();
      window.location.replace('./');
    });
  }

  function wireVaultCard() {
    var save = document.getElementById('vc-save');
    if (!save) return;
    save.addEventListener('click', async function () {
      var r = await Store.setVaultCap(document.getElementById('vc-cap').value);
      if (!r.ok) { toast(r.reason); return; }
      toast('Vault max is now ' + r.cap + ' DB — the vault holds ' + r.vault + '. 🏦');
      refresh();
    });
  }

  function wireStrikeReset() {
    var btn = document.getElementById('btn-strike-reset-2');
    if (!btn || !S) return;
    btn.addEventListener('click', confirmResetStrikes);
  }

  function wireResetEconomy() {
    var btn = document.getElementById('btn-reset-all');
    if (!btn || !S) return;
    btn.addEventListener('click', async function () {
      if (document.getElementById('pf-reset-confirm').value.trim() !== 'RESET') {
        toast('Type RESET to confirm.'); return;
      }
      if (!confirm('⚠️ Reset Bucks & history? The vault goes back to full, every child’s stash and savings go to 0, and history is cleared. This cannot be undone.')) return;
      var rr = await Store.resetEconomy(document.getElementById('pf-reset-pass').value);
      toast(rr.ok ? 'Fresh start! Vault is full again.' : rr.reason);
      if (rr.ok) refresh();
    });
  }

  function wireTasksCard() {
    wireTaskDrag();
    viewEl.querySelectorAll('[data-tsave]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-tsave');
        var patch = {};
        viewEl.querySelectorAll('[data-tf][data-id="' + id + '"]').forEach(function (inp) {
          var f = inp.getAttribute('data-tf');
          patch[f] = (f === 'payout' || f === 'max') ? Number(inp.value) : inp.value;
        });
        var r = await Store.updateTask(id, patch);
        toast(r.ok ? 'Task saved.' : r.reason);
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-tdel]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        if (confirm('Delete this task?')) { await Store.deleteTask(btn.getAttribute('data-tdel')); refresh(); }
      });
    });
    var add = document.getElementById('nt-add');
    if (add) add.addEventListener('click', async function () {
      var r = await Store.addTask(
        document.getElementById('nt-name').value,
        document.getElementById('nt-icon').value,
        document.getElementById('nt-payout').value,
        document.getElementById('nt-max').value
      );
      toast(r.ok ? 'Task added! ⭐' : r.reason);
      if (r.ok) refresh();
    });
  }


  // Drag-and-drop task order (admin handles only). Pointer events so
  // touch (iOS Safari) and mouse share one path; the handle has
  // touch-action:none so dragging never scrolls the page. Cards swap
  // live in the DOM; on drop the full id order saves via RPC, and a
  // failure (e.g. pre-paste) refreshes back to the stored order.
  function wireTaskDrag() {
    viewEl.querySelectorAll('[data-drag]').forEach(function (handle) {
      handle.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        var card = handle.closest('[data-task-card]');
        var sib = e.key === 'ArrowUp' ? card.previousElementSibling : card.nextElementSibling;
        if (!sib || !sib.hasAttribute('data-task-card')) return;
        if (e.key === 'ArrowUp') card.parentNode.insertBefore(card, sib);
        else card.parentNode.insertBefore(sib, card);
        saveTaskOrder(card.parentNode);
        var h = card.querySelector('[data-drag]'); if (h) h.focus();
      });
      handle.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        var card = handle.closest('[data-task-card]');
        if (!card) return;
        var list = card.parentNode;
        var startOrder = taskOrderOf(list);
        card.classList.add('dragging');
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
        function move(ev) {
          var sibs = Array.prototype.slice.call(list.querySelectorAll('[data-task-card]'));
          for (var i = 0; i < sibs.length; i++) {
            var sib = sibs[i];
            if (sib === card) continue;
            var r = sib.getBoundingClientRect();
            var mid = r.top + r.height / 2;
            if (ev.clientY < mid && sib.compareDocumentPosition(card) & 4) {
              list.insertBefore(card, sib); break;
            }
            if (ev.clientY > mid && sib.compareDocumentPosition(card) & 2) {
              list.insertBefore(card, sib.nextSibling); break;
            }
          }
        }
        function up() {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          card.classList.remove('dragging');
          if (taskOrderOf(list).join() !== startOrder.join()) saveTaskOrder(list);
        }
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    });
  }
  function taskOrderOf(list) {
    return Array.prototype.map.call(
      list.querySelectorAll('[data-task-card]'),
      function (c) { return c.getAttribute('data-task-card'); });
  }
  async function saveTaskOrder(list) {
    var r = await Store.reorderTasks(taskOrderOf(list));
    toast(r.ok ? 'Task order saved. ≡' : r.reason);
    refresh(); // success: confirm from DB; failure: snap back
  }

  function wireTreatsCard() {
    viewEl.querySelectorAll('[data-ssave]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-ssave');
        var patch = {};
        viewEl.querySelectorAll('[data-sf][data-id="' + id + '"]').forEach(function (inp) {
          var f = inp.getAttribute('data-sf');
          if (f === 'price') patch[f] = Number(inp.value);
          else if (f === 'maxQty') patch[f] = inp.value === '' ? '' : Number(inp.value);
          else patch[f] = inp.value;
        });
        var r = await Store.updateSpendItem(id, patch);
        toast(r.ok ? 'Treat saved.' : r.reason);
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-sdel]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        if (confirm('Delete this treat?')) { await Store.deleteSpendItem(btn.getAttribute('data-sdel')); refresh(); }
      });
    });
    var add = document.getElementById('ns-add');
    if (add) add.addEventListener('click', async function () {
      var r = await Store.addSpendItem(
        document.getElementById('ns-name').value,
        document.getElementById('ns-icon').value,
        document.getElementById('ns-price').value,
        document.getElementById('ns-unit').value || 'each',
        null
      );
      toast(r.ok ? 'Treat added! 🎁' : r.reason);
      if (r.ok) refresh();
    });
  }

  function wireProfileCard() {
    viewEl.querySelectorAll('[data-pf-avatar]').forEach(function (btn) {
      btn.addEventListener('click', function () { myAvatar = btn.getAttribute('data-pf-avatar'); render(); });
    });
    var save = document.getElementById('pf-save');
    if (save) save.addEventListener('click', async function () {
      var r = await Store.updateMyProfile({
        displayName: document.getElementById('pf-name').value,
        phone: document.getElementById('pf-phone').value,
        avatar: myAvatar || CTX.profile.avatar || '🦸'
      });
      if (!r.ok) { toast(r.reason); return; }
      myAvatar = null;
      document.getElementById('whoami').textContent = 'Hi, ' + (CTX.profile.display_name || 'Grown-up');
      toast('Profile saved! ✨');
      refresh();
    });
    var passSave = document.getElementById('pf-pass-save');
    if (passSave) passSave.addEventListener('click', async function () {
      var current = document.getElementById('pf-pass0').value;
      var p1 = document.getElementById('pf-pass1').value;
      var p2 = document.getElementById('pf-pass2').value;
      if (!current) { toast('Type your current password first.'); return; }
      if (p1 !== p2) { toast('The new passwords don’t match.'); return; }
      var r = await Store.changePassword(p1, current);
      if (!r.ok) { toast(r.reason); return; }
      toast('Password changed! Use it next time you sign in. 🔑');
      render();
    });
    wireForgotPw();
    var emailSave = document.getElementById('pf-email-save');
    if (emailSave) emailSave.addEventListener('click', async function () {
      var cur = document.getElementById('pf-email-pass').value;
      if (!cur) { toast('Type your current password first.'); return; }
      var r = await Store.changeEmail(document.getElementById('pf-email').value, cur);
      toast(r.ok
        ? 'Check your email — click the confirmation link(s) to finish the change. 📧'
        : r.reason);
      if (r.ok) render();
    });
    var delBtn = document.getElementById('pf-delete-account');
    if (delBtn) delBtn.addEventListener('click', async function () {
      if (document.getElementById('pf-del-confirm').value.trim() !== 'DELETE') {
        toast('Type DELETE to confirm.'); return;
      }
      if (!confirm('Delete your Dada Bucks account permanently? This cannot be undone.')) return;
      var r = await Store.deleteMyAccount(document.getElementById('pf-del-pass').value);
      if (!r.ok) { toast(r.reason); return; }
      window.location.replace('./');
    });
  }

  function wireFamilyCards() {
    viewEl.querySelectorAll('[data-switch-family]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.setActiveFamily(btn.getAttribute('data-switch-family'));
        if (!r.ok) { toast(r.reason); return; }
        CTX = r.context;
        REMOVE_TARGET = null;
        txExpanded = false;
        restartSubscription();
        toast('Now managing ' + activeFamilyName() + ' 🏠');
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-leave-family]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var pending = btn.getAttribute('data-leave-pending');
        var name = btn.getAttribute('data-leave-name') || 'that family';
        var msg = pending
          ? 'Cancel your request to join that family? You can ask again later with the linking code.'
          : 'Leave ' + name + '? You will lose access to that household right away. ' +
            'Tasks and treats you made there stay and become the admin’s. ' +
            'To come back you would need the linking code and the admin’s yes.';
        if (!confirm(msg)) return;
        var r = await Store.leaveFamily(btn.getAttribute('data-leave-family'));
        if (!r.ok) { toast(r.reason); return; }
        CTX = r.context;
        REMOVE_TARGET = null;
        txExpanded = false;
        if (!hasActiveGrown()) { window.location.replace('./'); return; }
        restartSubscription();
        toast(pending ? 'Request cancelled.' : 'You left ' + name + '.');
        refresh();
      });
    });
    var createBtn = document.getElementById('mf-create');
    if (createBtn) createBtn.addEventListener('click', async function () {
      var r = await Store.createAdditionalFamily(
        document.getElementById('mf-new-name').value);
      if (!r.ok) { toast(r.reason); return; }
      CTX = r.context;
      REMOVE_TARGET = null;
      restartSubscription();
      toast('Family created! Its linking code is ' + (r.code || 'in Settings') + ' 🎉');
      refresh();
    });
    var joinBtn = document.getElementById('mf-join');
    if (joinBtn) joinBtn.addEventListener('click', async function () {
      var r = await Store.joinAdditionalFamily(
        document.getElementById('mf-join-code').value, 'coparent');
      if (!r.ok) { toast(r.reason); return; }
      CTX = r.context;
      toast('Request sent — that family’s admin needs to say yes. ⏳');
      refresh();
    });
    var renameBtn = document.getElementById('mf-rename-save');
    if (renameBtn) renameBtn.addEventListener('click', async function () {
      var r = await Store.renameFamily(document.getElementById('mf-rename').value);
      if (!r.ok) { toast(r.reason); return; }
      CTX = r.context;
      toast('Family renamed to ' + r.name + ' 🏠');
      refresh();
    });
    var rotate = document.getElementById('btn-rotate-code');
    if (rotate) rotate.addEventListener('click', async function () {
      if (!confirm('Make a new linking code? The old code will stop working right away.')) return;
      var r = await Store.rotateLinkingCode();
      if (!r.ok) { toast(r.reason); return; }
      toast('New linking code: ' + r.code);
      render();
    });
    viewEl.querySelectorAll('[data-remove-member]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        REMOVE_TARGET = {
          id: btn.getAttribute('data-remove-member'),
          kind: btn.getAttribute('data-remove-kind'),
          name: btn.getAttribute('data-remove-name')
        };
        render();
      });
    });
    var cancel = document.getElementById('btn-remove-cancel');
    if (cancel) cancel.addEventListener('click', function () {
      REMOVE_TARGET = null;
      render();
    });
    var remove = document.getElementById('btn-remove-member');
    if (remove) remove.addEventListener('click', async function () {
      if (!REMOVE_TARGET) return;
      if (document.getElementById('rm-confirm').value.trim() !== 'DELETE') {
        toast('Type DELETE to confirm.'); return;
      }
      var target = REMOVE_TARGET;
      if (!confirm(CTX.multiFamily
        ? 'Remove ' + target.name + ' from this family (' + activeFamilyName() + ')? Their account is deleted only if they belong to no other family. This cannot be undone.'
        : 'Remove ' + target.name + ' permanently? This deletes their account and cannot be undone.')) return;
      var password = document.getElementById('rm-pass').value;
      var r = target.kind === 'child'
        ? await Store.deleteChildAccount(target.id, password)
        : await Store.removeCoparent(target.id, password);
      if (!r.ok) { toast(r.reason); return; }
      REMOVE_TARGET = null;
      CTX = await Store.loadContext({ view: 'parent' });
      toast(r.removedAccount === false
        ? target.name + ' removed from this family. Their account and other families are untouched.'
        : target.name + ' removed.');
      // They knew the linking code — offer a fresh one right away.
      if (confirm(target.name + ' knew the linking code. Make a new linking code now so the old one stops working?')) {
        var rr = await Store.rotateLinkingCode();
        toast(rr.ok ? 'New linking code: ' + rr.code : rr.reason);
      }
      refresh();
    });
  }

  function wireLinkButtons() {
    viewEl.querySelectorAll('[data-confirm]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var r = await Store.confirmMember(btn.getAttribute('data-confirm'));
        if (!r.ok) { toast(r.reason); return; }
        CTX = await Store.loadContext({ view: 'parent' });
        toast(r.role === 'coparent' ? 'Co-parent linked! 🎉' : 'Linked! Their Bucks are open. 🎉');
        refresh();
      });
    });
    viewEl.querySelectorAll('[data-decline]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        if (!confirm('Decline this link request? They will not be able to use Dada Bucks with this family.')) return;
        var r = await Store.declineMember(btn.getAttribute('data-decline'));
        toast(r.ok ? 'Link request declined.' : r.reason);
        refresh();
      });
    });
  }

  /* --------------------------------------------------------------- boot */
  async function boot() {
    var session = await Store.getSession();
    if (!session) { window.location.replace('./'); return; }
    CTX = await Store.loadContext({ view: 'parent' });
    if (!CTX || !CTX.profile) { window.location.replace('./'); return; }
    // Post-migration: any active grown-up membership opens this page
    // (index.html routes everyone else). Pre-migration: legacy check.
    if (!hasActiveGrown()) { window.location.replace('./'); return; }
    try {
      localStorage.setItem('dada-last-view', 'parent');
      sessionStorage.removeItem('dada-boot-redirect');
    } catch (e) {}

    document.getElementById('whoami').textContent =
      'Hi, ' + (CTX.profile.display_name || 'Grown-up');
    // Mark typed-in fields so realtime re-renders preserve them.
    viewEl.addEventListener('input', function (e) {
      if (e.target && e.target.id) e.target.setAttribute('data-dirty', '1');
    });
    var refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { refresh(); });

    await refresh(); // also starts the active-family realtime channel
    window.addEventListener('focus', function () { refresh(); });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh();
    });
  }

  boot().catch(function (e) {
    viewEl.innerHTML = '<div class="card card-pink" style="text-align:center; padding:36px 20px;">' +
      '<div class="card-title">Hmm, that didn’t load</div>' +
      '<p class="muted">' + esc(e.message || 'Something went wrong.') + '</p></div>';
  });
})();
