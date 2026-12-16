/**
 * Dada Bucks — entry + onboarding logic (js/auth.js)
 * ---------------------------------------------------------------------------
 * Renders the screens on index.html:
 *   boot routing (signed-in users skip straight to their dashboard;
 *   password-recovery links take precedence over everything) →
 *   logged-out landing page → Sign in (one form for everyone) OR
 *   Create account → grown-up-or-child question → parent/child sign-up →
 *   success screens (linking code / waiting) → finish-setup (signed in,
 *   but no profile — e.g. email confirmation interrupted sign-up).
 *
 * Every account operation goes through js/store.js (Store.signUpParent,
 * Store.signUpChild, Store.signIn, …); this file only renders forms and
 * routes.
 *
 * Multi-family v1: post-migration routing reads ctx.memberships — any
 * active grown-up membership → parent.html, else any active child
 * membership → kid.html, else any pending membership → waiting screen
 * (family count only, no leaked names), else finish setup. People with
 * both kinds land on parent.html and switch views from the page
 * headers. Pre-migration routing is the legacy profile check, unchanged.
 *
 * Parent sign-up creates a family (that parent is the family ADMIN,
 * optional family name) and shows its linking code BIG. Co-parents and children join with that
 * code and start 'pending' — children need a grown-up's yes, co-parents
 * need the admin's yes. If Supabase email confirmation is ON, sign-up
 * pauses for the emailed 6-digit code and then finishes onboarding from
 * the intent saved in sessionStorage (never the password); password
 * reset accepts an emailed code too, and the reset link still works.
 */
(function () {
  'use strict';

  var viewEl = document.getElementById('view');

  var AVATARS = ['👸', '🦸', '🦄', '🐶', '🐱', '🦊', '🐼', '🐯', '🦁', '🐸', '🚀', '🌟', '🧒', '👧', '👦', '🎨'];

  /* ------------------------------------------------------------ utilities */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg) {
    var root = document.getElementById('toast-root');
    root.innerHTML = '<div class="toast animate-pop">' + esc(msg) + '</div>';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { root.innerHTML = ''; }, 3200);
  }

  function setView(html) {
    viewEl.classList.remove('animate-slide-in');
    void viewEl.offsetWidth; // restart the slide-in animation
    viewEl.classList.add('animate-slide-in');
    viewEl.innerHTML = html;
  }

  function val(id) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : '';
  }

  function busy(btn, isBusy) {
    if (!btn) return;
    btn.disabled = !!isBusy;
    if (isBusy) { btn.dataset.label = btn.textContent; btn.textContent = 'One sec…'; }
    else if (btn.dataset.label) btn.textContent = btn.dataset.label;
  }

  function errorNote(text) {
    return text ? '<p style="font-weight:800; color:#dc2626; margin:12px 0 0;">' + esc(text) + '</p>' : '';
  }

  /* -------------------------------------------------------------- routing */
  function routeProfile(profile) {
    if (!profile) { showFinishSetup(); return; }
    if (profile.link_status === 'pending') { showWaiting(profile); return; }
    if (profile.role === 'child') {
      window.location.replace('kid.html');
      return;
    }
    window.location.replace('parent.html');
  }

  // Memberships routing (post-migration). Falls back to the legacy
  // profile routing pre-migration, byte-for-byte.
  function routeContext(context) {
    if (!context || !context.multiFamily) {
      routeProfile(context && context.profile);
      return;
    }
    var memberships = context.memberships || [];
    var hasGrown = memberships.some(function (m) {
      return m.role !== 'child' && m.link_status === 'active';
    });
    var hasChild = memberships.some(function (m) {
      return m.role === 'child' && m.link_status === 'active';
    });
    var pending = memberships.filter(function (m) {
      return m.link_status === 'pending';
    });
    if (hasGrown) { window.location.replace('parent.html'); return; }
    if (hasChild) { window.location.replace('kid.html'); return; }
    if (pending.length) {
      showWaiting(context.profile, { pendingCount: pending.length });
      return;
    }
    showFinishSetup();
  }

  /* ------------------------------------------- sign-up intent (no password) */
  var INTENT_KEY = 'dada-signup-intent';
  function saveIntent(intent) {
    try { sessionStorage.setItem(INTENT_KEY, JSON.stringify(intent)); } catch (e) {}
  }
  function loadIntent() {
    try {
      var raw = sessionStorage.getItem(INTENT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function clearIntent() {
    try { sessionStorage.removeItem(INTENT_KEY); } catch (e) {}
  }

  // After the email code verifies (or a confirmation link lands with a
  // session), finish the create/join captured at sign-up and route.
  async function finishIntent(intent) {
    var result = await Store.completeSignupIntent(intent);
    if (!result.ok) {
      clearIntent();
      var context = await Store.loadContext().catch(function () { return null; });
      if (context && (context.profile || (context.memberships || []).length)) {
        routeContext(context); return;
      }
      showFinishSetup(result.reason);
      return;
    }
    clearIntent();
    if (result.alreadySetUp) {
      if (result.context) { routeContext(result.context); return; }
      routeProfile(result.profile);
      return;
    }
    if (intent && intent.kind === 'parent' && result.code) {
      showLinkingCode(result.code);
      return;
    }
    var ctx2 = await Store.loadContext().catch(function () { return null; });
    if (ctx2 && (ctx2.profile || (ctx2.memberships || []).length)) {
      routeContext(ctx2); return;
    }
    showWaiting({
      role: (intent && intent.kind) || 'child',
      display_name: intent && intent.name,
      avatar: intent && intent.avatar
    });
  }

  // Resend button with a 60-second cooldown (Supabase rate-limits anyway).
  function wireResend(btnId, sendFn) {
    var btn = document.getElementById(btnId);
    if (!btn) return;
    var label = btn.textContent;
    btn.addEventListener('click', async function () {
      btn.disabled = true;
      var result = await sendFn();
      toast(result.ok ? 'Fresh code sent — check your email. 📧' : result.reason);
      var left = 60;
      btn.textContent = 'Resend code (' + left + 's)';
      var timer = setInterval(function () {
        left -= 1;
        if (left <= 0) {
          clearInterval(timer);
          btn.disabled = false;
          btn.textContent = label;
        } else {
          btn.textContent = 'Resend code (' + left + 's)';
        }
      }, 1000);
    });
  }

  var recoveryMode = /[#&]type=recovery/.test(window.location.hash || '');

  async function boot() {
    if (recoveryMode) { showRecovery(); return; }
    var session = await Store.getSession();
    if (!session) { showLanding(); return; }
    // Clean any auth tokens out of the URL bar (email-change landings).
    if (/access_token=/.test(window.location.hash || '')) {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    var context = await Store.loadContext();
    if (context && !context.profile) {
      var intent = loadIntent();
      if (intent && intent.email &&
          String(session.user.email || '').toLowerCase() === intent.email) {
        await finishIntent(intent);
        return;
      }
    }
    routeContext(context);
  }

  // Recovery links can also arrive as an auth event after boot.
  Store.onAuthChange(function (event) {
    if (event === 'PASSWORD_RECOVERY' && !recoveryMode) {
      recoveryMode = true;
      showRecovery();
    }
  });

  /* ------------------------------------------------------------- landing */
  // Logged-out front door. Signed-in users never see this (boot routes
  // them straight to parent.html / kid.html / waiting / finish-setup).
  function showLanding() {
    setView(
      '<h1 class="hero-title animate-pop">Dada Bucks!</h1>' +
      '<p class="hero-sub">Kids earn pretend Bucks for chores and routines,<br>' +
      'then spend them on fun treats — with a grown-up approving every spend.</p>' +
      '<div style="display:flex; gap:12px; flex-wrap:wrap; justify-content:center; max-width:520px; margin:22px auto 0;">' +
        '<button class="btn btn-primary btn-big" id="landing-signin" style="flex:1; min-width:200px;">Sign in</button>' +
        '<button class="btn btn-big" id="landing-create" style="flex:1; min-width:200px;">Create account</button>' +
      '</div>' +
      '<p class="hero-sub" style="font-size:14px; margin-top:14px;">100% pretend currency. No real money, no banks, no cards — just learning.</p>' +
      '<div class="grid" style="margin-top:26px; text-align:left;">' +
        '<div class="card card-cream"><div style="font-size:40px;">🌟</div>' +
          '<div class="card-title">Earn</div>' +
          '<p class="muted">Make the bed, read a page, help with laundry — great jobs pay Dada Bucks out of the family Vault.</p></div>' +
        '<div class="card card-cyan"><div style="font-size:40px;">🛒</div>' +
          '<div class="card-title">Spend, with approval</div>' +
          '<p class="muted">Kids build a treat list in the Shop and send it as a request. Nothing is spent until a grown-up says yes.</p></div>' +
        '<div class="card card-mint"><div style="font-size:40px;">🐷</div>' +
          '<div class="card-title">Save &amp; grow</div>' +
          '<p class="muted">Bucks put into Savings earn a little interest every day — a first, friendly lesson in patience and responsibility.</p></div>' +
      '</div>' +
      '<div class="card" style="margin-top:16px; text-align:left;">' +
        '<div class="card-title">How it works for parents</div>' +
        '<p class="muted" style="margin-top:8px;"><strong>1.</strong> Create your account — you get a family linking code.<br>' +
        '<strong>2.</strong> Your child (or a co-parent) signs up with that code, and you confirm them — nobody joins on the code alone.<br>' +
        '<strong>3.</strong> Award Bucks for jobs, approve treat requests, and watch savings grow. Strikes keep the day honest: strike 3 forfeits today’s earnings.</p>' +
      '</div>'
    );
    document.getElementById('landing-signin').addEventListener('click', function () { showSignIn(); });
    document.getElementById('landing-create').addEventListener('click', showCreateAccount);
  }

  /* ------------------------------------------------------ create account */
  function showCreateAccount() {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Create account</h2>' +
      '<p class="hero-sub">Who is this account for?</p>' +
      '<div class="role-grid">' +
        '<div class="card card-cream role-card animate-slide-in" id="role-parent" role="button" tabindex="0">' +
          '<div class="role-emoji">🧑‍🤝‍🧑</div>' +
          '<div class="card-title">I’m a Parent</div>' +
          '<p class="muted">Tasks, strikes &amp; approvals</p>' +
          '<span class="btn btn-primary">Grown-ups start here</span>' +
        '</div>' +
        '<div class="card card-cyan role-card animate-slide-in" id="role-child" role="button" tabindex="0">' +
          '<div class="role-emoji animate-bounce-soft">👸</div>' +
          '<div class="card-title">I’m a Child</div>' +
          '<p class="muted">My Bucks &amp; the Shop</p>' +
          '<span class="btn btn-primary">Kids start here</span>' +
        '</div>' +
      '</div>' +
      backLink()
    );
    wireBack(showLanding);
    document.getElementById('role-parent').addEventListener('click', function () { showParentAuth('signup'); });
    document.getElementById('role-child').addEventListener('click', function () { showChildAuth('signup'); });
  }

  /* ------------------------------------------------------------ sign in */
  // ONE sign-in form for everyone; routing by role happens after.
  function showSignIn(errorText, noticeText) {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Welcome back!</h2>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        (noticeText ? '<p style="font-weight:800; color:#15803d; margin:0 0 12px;">' + esc(noticeText) + '</p>' : '') +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="si-email" type="email" autocomplete="email" placeholder="you@example.com"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Password</span>' +
          '<input class="input" id="si-password" type="password" autocomplete="current-password" placeholder="••••••••"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="si-submit" style="margin-top:8px;">Sign in</button>' +
        '<p style="text-align:center; margin:14px 0 0;"><button class="btn btn-small" id="si-forgot">Forgot password?</button></p>' +
        '<p class="muted" style="text-align:center; margin:12px 0 0;">New here? <button class="btn btn-small" id="si-create">Create account</button></p>' +
      '</div>' +
      backLink()
    );
    wireBack(showLanding);
    document.getElementById('si-forgot').addEventListener('click', function () {
      showForgotPassword(val('si-email'));
    });
    document.getElementById('si-create').addEventListener('click', showCreateAccount);
    document.getElementById('si-submit').addEventListener('click', async function (ev) {
      var email = val('si-email'), password = document.getElementById('si-password').value;
      if (!email || !password) { toast('Add your email and password first.'); return; }
      busy(ev.target, true);
      try {
        var signin = await Store.signIn(email, password);
        if (!signin.ok) {
          if (/not confirmed|confirm your email/i.test(signin.reason || '')) {
            var intent = loadIntent();
            if (!intent || intent.email !== email.trim().toLowerCase()) {
              intent = { kind: 'unknown', email: email.trim().toLowerCase() };
              saveIntent(intent);
            }
            showEmailCode(intent, 'That email still needs confirming — type the code we sent you, or resend a fresh one.');
            return;
          }
          showSignIn(signin.reason);
          return;
        }
        var context = await Store.loadContext();
        routeContext(context);
      } catch (e) {
        showSignIn(e.message || 'Something went wrong — try again.');
      }
    });
  }

  function showForgotPassword(prefillEmail) {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Forgot password? 🔑</h2>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        '<p class="muted" style="margin-top:0;">Type the email on the account and we’ll email you a 6-digit code to set a new password.</p>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="fp-email" type="email" autocomplete="email" placeholder="you@example.com" value="' + esc(prefillEmail || '') + '"></div>' +
        '<button class="btn btn-primary btn-big" id="fp-submit">Email me a code</button>' +
      '</div>' +
      backLink()
    );
    wireBack(function () { showSignIn(); });
    document.getElementById('fp-submit').addEventListener('click', async function (ev) {
      var email = val('fp-email');
      if (!email) { toast('Add your email first.'); return; }
      busy(ev.target, true);
      var result = await Store.requestPasswordReset(email);
      if (!result.ok) { busy(ev.target, false); toast(result.reason); return; }
      showResetCode(email.trim().toLowerCase());
    });
  }

  // Password reset by emailed code (the reset LINK still works too —
  // it lands on showRecovery). Generic copy: no account probing.
  function showResetCode(email, errorText) {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Check your email 📧</h2>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        '<p class="muted" style="margin-top:0;">If an account uses <strong>' + esc(email) + '</strong>, ' +
        'a 6-digit code is on its way. Type it here with your new password. ' +
        '(Got a reset link instead? Tapping it works too.)</p>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">6-digit code</span>' +
          '<input class="input" id="rc-code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" style="letter-spacing:0.3em; text-align:center; font-size:22px;"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">New password (at least ' + Store.PASSWORD_MIN + ' characters)</span>' +
          '<input class="input" id="rc-new1" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Type it again</span>' +
          '<input class="input" id="rc-new2" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="rc-code-submit" style="margin-top:8px;">Set new password</button>' +
        '<p style="text-align:center; margin:14px 0 0;"><button class="btn btn-small" id="rc-resend">Resend code</button></p>' +
      '</div>' +
      backLink()
    );
    wireBack(function () { showSignIn(); });
    wireResend('rc-resend', function () { return Store.requestPasswordReset(email); });
    document.getElementById('rc-code-submit').addEventListener('click', async function (ev) {
      var code = val('rc-code');
      var p1 = document.getElementById('rc-new1').value;
      var p2 = document.getElementById('rc-new2').value;
      if (!code) { toast('Type the code from the email first.'); return; }
      if (p1 !== p2) { toast('The two passwords don’t match.'); return; }
      busy(ev.target, true);
      var result = await Store.resetPasswordWithCode(email, code, p1);
      if (!result.ok) {
        if (result.verified) { showRecovery(result.reason); return; }
        showResetCode(email, result.reason);
        return;
      }
      await Store.signOut();
      showSignIn(null, 'Password updated! Sign in with your new password.');
    });
  }

  /* ------------------------------------------------- password recovery */
  function showRecovery(errorText) {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Set a new password 🔑</h2>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        '<p class="muted" style="margin-top:0;">Choose a new password (at least ' + Store.PASSWORD_MIN + ' characters).</p>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">New password</span>' +
          '<input class="input" id="rc-pass1" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Type it again</span>' +
          '<input class="input" id="rc-pass2" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="rc-submit" style="margin-top:8px;">Save new password</button>' +
      '</div>'
    );
    document.getElementById('rc-submit').addEventListener('click', async function (ev) {
      var p1 = document.getElementById('rc-pass1').value;
      var p2 = document.getElementById('rc-pass2').value;
      if (p1 !== p2) { toast('The two passwords don’t match.'); return; }
      busy(ev.target, true);
      var result = await Store.changePassword(p1);
      if (!result.ok) { showRecovery(result.reason); return; }
      recoveryMode = false;
      history.replaceState(null, '', window.location.pathname + window.location.search);
      await Store.signOut();
      showSignIn(null, 'Password updated! Sign in with your new password.');
    });
  }

  function backLink() {
    return '<p style="text-align:center; margin-top:16px;"><button class="btn btn-small" id="auth-back">← Back</button></p>';
  }

  function legalLine() {
    return '<p class="muted" style="text-align:center; font-size:12px; margin:12px 0 0;">' +
      'By creating an account you agree to our <a href="terms.html">Terms</a> and ' +
      '<a href="privacy.html">Privacy Policy</a>.</p>';
  }

  function wireBack(target) {
    var b = document.getElementById('auth-back');
    if (b) b.addEventListener('click', target || showLanding);
  }

  /* --------------------------------------------------------- parent auth */
  function showParentAuth(mode, errorText) {
    var isSignup = mode === 'signup';
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Grown-ups 🧑‍🤝‍🧑</h2>' +
      '<p class="hero-sub">Create your grown-up account.</p>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">I am a…</span>' +
              '<div class="tabs" style="margin:0; justify-content:flex-start;">' +
                '<button type="button" class="tab active" id="gp-parent">Parent</button>' +
                '<button type="button" class="tab" id="gp-coparent">Co-Parent</button>' +
              '</div>' +
              '<p class="muted" style="margin:6px 0 0;" id="gp-note">A Parent starts a brand-new family and gets its linking code.</p>' +
            '</div>' +
            '<div class="field" id="gp-code-field" style="margin-bottom:12px; display:none;"><span class="label">Family linking code</span>' +
              '<input class="input" id="gp-code" placeholder="e.g. K7PX2QAB" autocomplete="off" maxlength="8" style="text-transform:uppercase;"></div>' +
            '<div class="field" id="gp-family-field" style="margin-bottom:12px;"><span class="label">Family name (optional)</span>' +
              '<input class="input" id="gp-family-name" autocomplete="off" maxlength="60" placeholder="e.g. Dad’s house"></div>' +
            '<div class="field" style="margin-bottom:12px;"><span class="label">Your name</span>' +
              '<input class="input" id="pa-name" autocomplete="name" maxlength="60" placeholder="e.g. Cesar"></div>'
          : '') +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="pa-email" type="email" autocomplete="email" placeholder="you@example.com"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Password (at least ' + Store.PASSWORD_MIN + ' characters)</span>' +
          '<input class="input" id="pa-password" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Type password again</span>' +
          '<input class="input" id="pa-password2" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">Phone (optional — notifications only)</span>' +
              '<input class="input" id="pa-phone" type="tel" autocomplete="tel" placeholder="Optional"></div>'
          : '') +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="pa-submit" style="margin-top:8px;">Create my account</button>' +
        (isSignup ? legalLine() : '') +
        '<p class="muted" style="text-align:center; margin:12px 0 0;">Already have an account? <button class="btn btn-small" id="pa-signin">Sign in</button></p>' +
      '</div>' +
      backLink()
    );
    wireBack(showCreateAccount);
    document.getElementById('pa-signin').addEventListener('click', function () { showSignIn(); });

    var joinAsCoparent = false;
    if (isSignup) {
      var pBtn = document.getElementById('gp-parent');
      var cBtn = document.getElementById('gp-coparent');
      var note = document.getElementById('gp-note');
      var codeField = document.getElementById('gp-code-field');
      var familyField = document.getElementById('gp-family-field');
      pBtn.addEventListener('click', function () {
        joinAsCoparent = false;
        pBtn.classList.add('active'); cBtn.classList.remove('active');
        codeField.style.display = 'none';
        if (familyField) familyField.style.display = '';
        note.textContent = 'A Parent starts a brand-new family and gets its linking code.';
      });
      cBtn.addEventListener('click', function () {
        joinAsCoparent = true;
        cBtn.classList.add('active'); pBtn.classList.remove('active');
        codeField.style.display = '';
        if (familyField) familyField.style.display = 'none';
        note.textContent = 'A Co-Parent joins the family a Parent already started — you’ll need its linking code, and the family admin has to say yes before you can see anything.';
      });
    }

    document.getElementById('pa-submit').addEventListener('click', async function (ev) {
      var email = val('pa-email');
      var password = document.getElementById('pa-password').value;
      var password2 = document.getElementById('pa-password2').value;
      if (!email || !password) { toast('Add your email and password first.'); return; }
      if (password !== password2) { toast('The two passwords don’t match.'); return; }
      busy(ev.target, true);
      try {
        var result = joinAsCoparent
          ? await Store.signUpCoparent({ email: email, password: password, phone: val('pa-phone'), code: val('gp-code'), name: val('pa-name') })
          : await Store.signUpParent({ email: email, password: password, phone: val('pa-phone'), name: val('pa-name'), familyName: val('gp-family-name') });
        if (!result.ok) { showParentAuth('signup', result.reason); return; }
        if (result.needsEmailConfirm) {
          var intent = {
            kind: joinAsCoparent ? 'coparent' : 'parent',
            email: email.trim().toLowerCase(),
            name: val('pa-name'), phone: val('pa-phone'),
            familyName: joinAsCoparent ? null : val('gp-family-name'),
            code: joinAsCoparent ? val('gp-code') : null
          };
          saveIntent(intent);
          showEmailCode(intent);
          return;
        }
        if (joinAsCoparent) {
          showWaiting({ role: 'coparent', display_name: val('pa-name') });
        } else {
          showLinkingCode(result.code);
        }
      } catch (e) {
        showParentAuth(mode, e.message || 'Something went wrong — try again.');
      }
    });
  }

  /* ---------------------------------------------------------- child auth */
  function avatarPickerHtml(selected) {
    return '<div style="display:flex; flex-wrap:wrap; gap:8px;" id="avatar-grid">' +
      AVATARS.map(function (a) {
        return '<button type="button" class="tab' + (a === selected ? ' active' : '') +
          '" data-avatar="' + a + '" style="font-size:24px; padding:8px 12px;">' + a + '</button>';
      }).join('') + '</div>';
  }

  function showChildAuth(mode, errorText) {
    var isSignup = mode === 'signup';
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Kids</h2>' +
      '<p class="hero-sub">Create your kid account.</p>' +
      '<div class="card card-cyan" style="max-width:520px; margin:18px auto 0;">' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">My name</span>' +
              '<input class="input" id="ca-name" autocomplete="off" placeholder="e.g. Sophia"></div>' +
            '<div class="field" style="margin-bottom:12px;"><span class="label">Pick my picture</span>' +
              avatarPickerHtml('👸') + '</div>'
          : '') +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="ca-email" type="email" autocomplete="email" placeholder="kid@example.com"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Password (at least ' + Store.PASSWORD_MIN + ' characters)</span>' +
          '<input class="input" id="ca-password" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Type password again</span>' +
          '<input class="input" id="ca-password2" type="password" autocomplete="new-password" placeholder="••••••••"></div>' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">Parent linking code</span>' +
              '<input class="input" id="ca-code" placeholder="Ask a grown-up!" autocomplete="off" maxlength="8" style="text-transform:uppercase;"></div>' +
            '<p class="muted" style="margin:0 0 4px;">A grown-up has to say yes before your Bucks open up. That keeps everything fair!</p>'
          : '') +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="ca-submit" style="margin-top:8px;">Join Dada Bucks!</button>' +
        (isSignup ? legalLine() : '') +
        '<p class="muted" style="text-align:center; margin:12px 0 0;">Already have an account? <button class="btn btn-small" id="ca-signin">Sign in</button></p>' +
      '</div>' +
      backLink()
    );
    wireBack(showCreateAccount);
    document.getElementById('ca-signin').addEventListener('click', function () { showSignIn(); });

    var chosenAvatar = '👸';
    var grid = document.getElementById('avatar-grid');
    if (grid) {
      grid.querySelectorAll('[data-avatar]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          chosenAvatar = btn.getAttribute('data-avatar');
          grid.querySelectorAll('[data-avatar]').forEach(function (b) { b.classList.remove('active'); });
          btn.classList.add('active');
        });
      });
    }

    document.getElementById('ca-submit').addEventListener('click', async function (ev) {
      var email = val('ca-email');
      var password = document.getElementById('ca-password').value;
      var password2 = document.getElementById('ca-password2').value;
      if (!email || !password) { toast('Add your email and password first.'); return; }
      if (password !== password2) { toast('The two passwords don’t match — try again!'); return; }
      busy(ev.target, true);
      try {
        if (!val('ca-name')) { toast('Tell us your name first!'); busy(ev.target, false); return; }
        if (!val('ca-code')) { toast('You need the parent linking code!'); busy(ev.target, false); return; }
        var result = await Store.signUpChild({
          name: val('ca-name'), avatar: chosenAvatar,
          email: email, password: password, code: val('ca-code')
        });
        if (!result.ok) { showChildAuth('signup', result.reason); return; }
        if (result.needsEmailConfirm) {
          var intent = {
            kind: 'child', email: email.trim().toLowerCase(),
            name: val('ca-name'), avatar: chosenAvatar, code: val('ca-code')
          };
          saveIntent(intent);
          showEmailCode(intent);
          return;
        }
        showWaiting({ role: 'child', display_name: val('ca-name'), avatar: chosenAvatar });
      } catch (e) {
        showChildAuth(mode, e.message || 'Something went wrong — try again.');
      }
    });
  }

  /* ------------------------------------------------------- success screens */
  function showLinkingCode(code) {
    setView(
      '<h2 class="section-title animate-pop" style="color:#fff; text-align:center;">Your family is ready! 🎉</h2>' +
      '<div class="card card-yellow" style="max-width:520px; margin:18px auto 0; text-align:center;">' +
        '<div class="label">Your family linking code</div>' +
        '<div class="big-number" style="font-size:clamp(44px, 12vw, 64px); letter-spacing:0.12em; margin:10px 0;">' + esc(code || '••••••••') + '</div>' +
        '<p style="font-weight:700; margin:0;">Share this code with your child — they’ll type it in when they sign up, and with any co-parent who joins your family. Nobody gets in on the code alone: you approve every request in Settings.</p>' +
      '</div>' +
      '<p style="text-align:center; margin-top:20px;">' +
        '<a class="btn btn-primary btn-big" style="max-width:520px;" href="parent.html">Start using Dada Bucks →</a></p>' +
      '<p class="hero-sub" style="font-size:14px;">You can always find this code again in Settings.</p>'
    );
  }

  function showWaiting(profile, opts) {
    opts = opts || {};
    var name = (profile && profile.display_name) || 'friend';
    var isCoparent = profile && profile.role === 'coparent';
    var avatar = (profile && profile.avatar) || (isCoparent ? '🧑‍🤝‍🧑' : '👸');
    var body = opts.pendingCount
      ? 'You’re waiting for a yes from <strong>' + opts.pendingCount +
        (opts.pendingCount === 1 ? ' family' : ' families') + '</strong>.<br>' +
        'Ask a grown-up there to open Dada Bucks and look in ' +
        '<strong>Settings → Link requests</strong>. ' +
        'Nothing about ' + (opts.pendingCount === 1 ? 'that family' : 'those families') +
        ' is visible to you until then.'
      : isCoparent
      ? 'The family admin needs to say yes before you can see the family’s Dada Bucks.<br>' +
        'Ask them to open Dada Bucks and look in <strong>Settings → Link requests</strong>. ' +
        'Nothing about the family is visible to you until then.'
      : 'A grown-up needs to say yes before your Bucks open up.<br>' +
        'Ask them to open Dada Bucks and look in <strong>Settings → Link requests</strong>.';
    setView(
      '<div class="card card-pink animate-pop" style="max-width:520px; margin:26px auto 0; text-align:center;">' +
        '<div class="avatar-big animate-bounce-soft">' + esc(avatar) + '</div>' +
        '<div class="card-title">Almost there, ' + esc(name) + '!</div>' +
        '<p class="muted" style="margin-top:8px;">' + body + '</p>' +
        '<div style="font-size:40px;" class="animate-wiggle">📬</div>' +
        '<p style="margin-top:14px;"><button class="btn" id="waiting-check">Check again</button></p>' +
      '</div>' +
      '<p style="text-align:center; margin-top:20px;"><button class="btn" id="waiting-signout">Sign out</button></p>'
    );
    document.getElementById('waiting-check').addEventListener('click', async function () {
      var context = await Store.loadContext().catch(function () { return null; });
      if (context) routeContext(context);
    });
    document.getElementById('waiting-signout').addEventListener('click', async function () {
      await Store.signOut();
      showLanding();
    });
  }

  // Sign-up email confirmation by code. Shown only when the dashboard
  // has Confirm email ON (signUp returned no session); with it OFF the
  // sign-up flows never land here.
  function showEmailCode(intent, errorText) {
    var email = (intent && intent.email) || '';
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Check your email 📧</h2>' +
      '<div class="card card-cream" style="max-width:520px; margin:18px auto 0;">' +
        '<p class="muted" style="margin-top:0;">We emailed a 6-digit code to <strong>' + esc(email) + '</strong>. ' +
        'Type it here to confirm your email and finish creating your account. ' +
        'Kids: you’ll need to open that email inbox (ask a grown-up to help).</p>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">6-digit code</span>' +
          '<input class="input" id="ec-code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" style="letter-spacing:0.3em; text-align:center; font-size:22px;"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="ec-submit" style="margin-top:8px;">Confirm my email</button>' +
        '<p style="text-align:center; margin:14px 0 0;"><button class="btn btn-small" id="ec-resend">Resend code</button></p>' +
        '<p class="muted" style="text-align:center; margin:12px 0 0;">Wrong email, or already confirmed? <button class="btn btn-small" id="ec-signin">Sign in</button></p>' +
      '</div>' +
      backLink()
    );
    wireBack(showLanding);
    document.getElementById('ec-signin').addEventListener('click', function () { showSignIn(); });
    wireResend('ec-resend', function () { return Store.resendSignupCode(email); });
    document.getElementById('ec-submit').addEventListener('click', async function (ev) {
      var code = val('ec-code');
      if (!code) { toast('Type the code from the email first.'); return; }
      busy(ev.target, true);
      var result = await Store.verifySignupCode(email, code);
      if (!result.ok) { showEmailCode(intent, result.reason); return; }
      await finishIntent(intent);
    });
  }

  /* --------------------------------------------------------- finish setup */
  // Signed in but no profile row: onboarding was interrupted (most often
  // by email confirmation). Ask the role once more and complete it.
  function showFinishSetup(errorText) {
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Let’s finish setting up 🛠️</h2>' +
      '<p class="hero-sub">You’re signed in — we just need to know who you are.</p>' +
      '<div class="card" style="max-width:520px; margin:18px auto 0;">' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">I am a…</span>' +
          '<div class="tabs" style="margin:0; justify-content:flex-start;">' +
            '<button type="button" class="tab active" data-fs-role="parent">Parent</button>' +
            '<button type="button" class="tab" data-fs-role="coparent">Co-Parent</button>' +
            '<button type="button" class="tab" data-fs-role="child">Child</button>' +
          '</div></div>' +
        '<div class="field" id="fs-name-field" style="margin-bottom:12px;"><span class="label">My name</span>' +
          '<input class="input" id="fs-name" autocomplete="name" maxlength="60" placeholder="Your name"></div>' +
        '<div class="field" id="fs-family-field" style="margin-bottom:12px;"><span class="label">Family name (optional)</span>' +
          '<input class="input" id="fs-family-name" autocomplete="off" maxlength="60" placeholder="e.g. Dad’s house"></div>' +
        '<div class="field" id="fs-avatar-field" style="margin-bottom:12px; display:none;"><span class="label">Pick my picture</span>' +
          avatarPickerHtml('👸') + '</div>' +
        '<div class="field" id="fs-code-field" style="margin-bottom:12px; display:none;"><span class="label">Family linking code</span>' +
          '<input class="input" id="fs-code" autocomplete="off" style="text-transform:uppercase;" placeholder="e.g. K7PX2QAB" maxlength="8"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="fs-submit" style="margin-top:8px;">Finish setup</button>' +
        legalLine() +
      '</div>' +
      '<p style="text-align:center; margin-top:20px;"><button class="btn" id="fs-signout">Sign out</button></p>'
    );

    var role = 'parent';
    var chosenAvatar = '👸';
    var nameField = document.getElementById('fs-name-field');
    var familyField = document.getElementById('fs-family-field');
    var avatarField = document.getElementById('fs-avatar-field');
    var codeField = document.getElementById('fs-code-field');

    function syncFields() {
      nameField.style.display = '';
      avatarField.style.display = role === 'child' ? '' : 'none';
      codeField.style.display = role === 'parent' ? 'none' : '';
      if (familyField) familyField.style.display = role === 'parent' ? '' : 'none';
    }
    syncFields();

    viewEl.querySelectorAll('[data-fs-role]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        role = btn.getAttribute('data-fs-role');
        viewEl.querySelectorAll('[data-fs-role]').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        syncFields();
      });
    });
    var grid = document.getElementById('avatar-grid');
    if (grid) {
      grid.querySelectorAll('[data-avatar]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          chosenAvatar = btn.getAttribute('data-avatar');
          grid.querySelectorAll('[data-avatar]').forEach(function (b) { b.classList.remove('active'); });
          btn.classList.add('active');
        });
      });
    }

    document.getElementById('fs-signout').addEventListener('click', async function () {
      await Store.signOut();
      showLanding();
    });

    document.getElementById('fs-submit').addEventListener('click', async function (ev) {
      busy(ev.target, true);
      try {
        var result;
        if (role === 'parent') {
          result = await Store.finishSetupParent(val('fs-name'), null, val('fs-family-name'));
          if (!result.ok) { showFinishSetup(result.reason); return; }
          showLinkingCode(result.code);
          return;
        }
        if (!val('fs-code')) { toast('You need the family linking code!'); busy(ev.target, false); return; }
        if (role === 'coparent') {
          result = await Store.finishSetupCoparent(val('fs-code'), val('fs-name'));
          if (!result.ok) { showFinishSetup(result.reason); return; }
          showWaiting({ role: 'coparent', display_name: val('fs-name') });
          return;
        }
        if (!val('fs-name')) { toast('Tell us your name first!'); busy(ev.target, false); return; }
        result = await Store.finishSetupChild({ name: val('fs-name'), avatar: chosenAvatar, code: val('fs-code') });
        if (!result.ok) { showFinishSetup(result.reason); return; }
        showWaiting({ role: 'child', display_name: val('fs-name'), avatar: chosenAvatar });
      } catch (e) {
        showFinishSetup(e.message || 'Something went wrong — try again.');
      }
    });
  }

  /* ----------------------------------------------------------------- boot */
  boot().catch(function (e) {
    setView('<div class="card card-pink" style="max-width:520px; margin:26px auto 0; text-align:center;">' +
      '<div class="card-title">Hmm, that didn’t load</div>' +
      '<p class="muted">' + esc(e.message || 'Something went wrong.') + '</p></div>');
  });
})();
