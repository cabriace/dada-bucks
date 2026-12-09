/**
 * Dada Bucks — entry + onboarding logic (js/auth.js)
 * ---------------------------------------------------------------------------
 * Renders the screens on index.html:
 *   boot routing → role selection → parent sign-in/sign-up →
 *   child sign-in/sign-up → success screens (linking code / waiting) →
 *   finish-setup (signed in, but no profile — e.g. email confirmation
 *   interrupted sign-up).
 *
 * Every account operation goes through js/store.js (Store.signUpParent,
 * Store.signUpChild, Store.signIn, …); this file only renders forms and
 * routes. NO identity verification anywhere, per the product spec — an
 * email + password is the whole account.
 *
 * Parent sign-up creates a family and shows its linking code BIG.
 * Co-parents join a family with that code at sign-up. Children sign up
 * with the code and start 'pending' until a grown-up confirms them.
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
    if (profile.role === 'child') {
      if (profile.link_status === 'pending') { showWaiting(profile); return; }
      window.location.replace('kid.html');
      return;
    }
    window.location.replace('parent.html');
  }

  async function boot() {
    var session = await Store.getSession();
    if (!session) { showRoleSelect(); return; }
    var context = await Store.loadContext();
    routeProfile(context && context.profile);
  }

  /* --------------------------------------------------------- role select */
  function showRoleSelect() {
    setView(
      '<h1 class="hero-title animate-pop">Welcome to<br>Dada Bucks! 🪙</h1>' +
      '<p class="hero-sub">Earn Bucks for great jobs. Spend them on fun treats.<br>All pretend — all learning!</p>' +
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
      '</div>'
    );
    document.getElementById('role-parent').addEventListener('click', function () { showParentAuth('signup'); });
    document.getElementById('role-child').addEventListener('click', function () { showChildAuth('signup'); });
  }

  function backLink() {
    return '<p style="text-align:center; margin-top:16px;"><button class="btn btn-small" id="auth-back">← Back</button></p>';
  }
  function wireBack() {
    var b = document.getElementById('auth-back');
    if (b) b.addEventListener('click', showRoleSelect);
  }

  function modeTabs(mode, kind) {
    return '<div class="tabs">' +
      '<button class="tab' + (mode === 'signin' ? ' active' : '') + '" data-mode="signin">Sign in</button>' +
      '<button class="tab' + (mode === 'signup' ? ' active' : '') + '" data-mode="signup">Sign up</button>' +
      '</div>';
  }
  function wireModeTabs(mode, kind, rerender) {
    viewEl.querySelectorAll('[data-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () { rerender(btn.getAttribute('data-mode')); });
    });
  }

  /* --------------------------------------------------------- parent auth */
  function showParentAuth(mode, errorText) {
    var isSignup = mode === 'signup';
    setView(
      '<h2 class="section-title" style="color:#fff; text-align:center;">Grown-ups 🧑‍🤝‍🧑</h2>' +
      modeTabs(mode, 'parent') +
      '<div class="card card-cream" style="max-width:520px; margin:0 auto;">' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">I am a…</span>' +
              '<div class="tabs" style="margin:0; justify-content:flex-start;">' +
                '<button type="button" class="tab active" id="gp-parent">Parent</button>' +
                '<button type="button" class="tab" id="gp-coparent">Co-Parent</button>' +
              '</div>' +
              '<p class="muted" style="margin:6px 0 0;" id="gp-note">A Parent starts a brand-new family and gets its linking code.</p>' +
            '</div>' +
            '<div class="field" id="gp-code-field" style="margin-bottom:12px; display:none;"><span class="label">Family linking code</span>' +
              '<input class="input" id="gp-code" placeholder="e.g. K7PX2Q" autocomplete="off" style="text-transform:uppercase;"></div>'
          : '') +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="pa-email" type="email" autocomplete="email" placeholder="you@example.com"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Password</span>' +
          '<input class="input" id="pa-password" type="password" autocomplete="' + (isSignup ? 'new-password' : 'current-password') + '" placeholder="••••••••"></div>' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">Phone (optional — notifications only)</span>' +
              '<input class="input" id="pa-phone" type="tel" autocomplete="tel" placeholder="Optional"></div>'
          : '') +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="pa-submit" style="margin-top:8px;">' +
          (isSignup ? 'Create my account' : 'Sign in') + '</button>' +
      '</div>' +
      backLink()
    );
    wireBack();
    wireModeTabs(mode, 'parent', showParentAuth);

    var joinAsCoparent = false;
    if (isSignup) {
      var pBtn = document.getElementById('gp-parent');
      var cBtn = document.getElementById('gp-coparent');
      var note = document.getElementById('gp-note');
      var codeField = document.getElementById('gp-code-field');
      pBtn.addEventListener('click', function () {
        joinAsCoparent = false;
        pBtn.classList.add('active'); cBtn.classList.remove('active');
        codeField.style.display = 'none';
        note.textContent = 'A Parent starts a brand-new family and gets its linking code.';
      });
      cBtn.addEventListener('click', function () {
        joinAsCoparent = true;
        cBtn.classList.add('active'); pBtn.classList.remove('active');
        codeField.style.display = '';
        note.textContent = 'A Co-Parent joins the family a Parent already started — you’ll need its linking code.';
      });
    }

    document.getElementById('pa-submit').addEventListener('click', async function (ev) {
      var email = val('pa-email'), password = val('pa-password');
      if (!email || !password) { toast('Add your email and password first.'); return; }
      busy(ev.target, true);
      try {
        if (!isSignup) {
          var signin = await Store.signIn(email, password);
          if (!signin.ok) { showParentAuth('signin', signin.reason); return; }
          var context = await Store.loadContext();
          routeProfile(context && context.profile);
          return;
        }
        var result = joinAsCoparent
          ? await Store.signUpCoparent({ email: email, password: password, phone: val('pa-phone'), code: val('gp-code') })
          : await Store.signUpParent({ email: email, password: password, phone: val('pa-phone') });
        if (!result.ok) { showParentAuth('signup', result.reason); return; }
        if (result.needsEmailConfirm) { showCheckEmail(); return; }
        if (joinAsCoparent) {
          toast('Welcome to the family! 🎉');
          window.location.replace('parent.html');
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
      '<h2 class="section-title" style="color:#fff; text-align:center;">Kids 🪙</h2>' +
      modeTabs(mode, 'child') +
      '<div class="card card-cyan" style="max-width:520px; margin:0 auto;">' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">My name</span>' +
              '<input class="input" id="ca-name" autocomplete="off" placeholder="e.g. Sophia"></div>' +
            '<div class="field" style="margin-bottom:12px;"><span class="label">Pick my picture</span>' +
              avatarPickerHtml('👸') + '</div>'
          : '') +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Email</span>' +
          '<input class="input" id="ca-email" type="email" autocomplete="email" placeholder="kid@example.com"></div>' +
        '<div class="field" style="margin-bottom:12px;"><span class="label">Password</span>' +
          '<input class="input" id="ca-password" type="password" autocomplete="' + (isSignup ? 'new-password' : 'current-password') + '" placeholder="••••••••"></div>' +
        (isSignup
          ? '<div class="field" style="margin-bottom:12px;"><span class="label">Parent linking code</span>' +
              '<input class="input" id="ca-code" placeholder="Ask a grown-up!" autocomplete="off" style="text-transform:uppercase;"></div>' +
            '<p class="muted" style="margin:0 0 4px;">A grown-up has to say yes before your Bucks open up. That keeps everything fair!</p>'
          : '') +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="ca-submit" style="margin-top:8px;">' +
          (isSignup ? 'Join Dada Bucks!' : 'Sign in') + '</button>' +
      '</div>' +
      backLink()
    );
    wireBack();
    wireModeTabs(mode, 'child', showChildAuth);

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
      var email = val('ca-email'), password = val('ca-password');
      if (!email || !password) { toast('Add your email and password first.'); return; }
      busy(ev.target, true);
      try {
        if (!isSignup) {
          var signin = await Store.signIn(email, password);
          if (!signin.ok) { showChildAuth('signin', signin.reason); return; }
          var context = await Store.loadContext();
          routeProfile(context && context.profile);
          return;
        }
        if (!val('ca-name')) { toast('Tell us your name first!'); busy(ev.target, false); return; }
        if (!val('ca-code')) { toast('You need the parent linking code!'); busy(ev.target, false); return; }
        var result = await Store.signUpChild({
          name: val('ca-name'), avatar: chosenAvatar,
          email: email, password: password, code: val('ca-code')
        });
        if (!result.ok) { showChildAuth('signup', result.reason); return; }
        if (result.needsEmailConfirm) { showCheckEmail(); return; }
        showWaiting({ display_name: val('ca-name'), avatar: chosenAvatar });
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
        '<div class="big-number" style="font-size:clamp(44px, 12vw, 64px); letter-spacing:0.12em; margin:10px 0;">' + esc(code || '••••••') + '</div>' +
        '<p style="font-weight:700; margin:0;">Share this code with your child — they’ll type it in when they sign up, and with any co-parent who joins your family.</p>' +
      '</div>' +
      '<p style="text-align:center; margin-top:20px;">' +
        '<a class="btn btn-primary btn-big" style="max-width:520px;" href="parent.html">Start using Dada Bucks →</a></p>' +
      '<p class="hero-sub" style="font-size:14px;">You can always find this code again in Settings.</p>'
    );
  }

  function showWaiting(profile) {
    var name = (profile && profile.display_name) || 'friend';
    var avatar = (profile && profile.avatar) || '👸';
    setView(
      '<div class="card card-pink animate-pop" style="max-width:520px; margin:26px auto 0; text-align:center;">' +
        '<div class="avatar-big animate-bounce-soft">' + esc(avatar) + '</div>' +
        '<div class="card-title">Almost there, ' + esc(name) + '!</div>' +
        '<p class="muted" style="margin-top:8px;">A grown-up needs to say yes before your Bucks open up.<br>' +
        'Ask them to open Dada Bucks and look in <strong>Settings → Link requests</strong>.</p>' +
        '<div style="font-size:40px;" class="animate-wiggle">📬</div>' +
      '</div>' +
      '<p style="text-align:center; margin-top:20px;"><button class="btn" id="waiting-signout">Sign out</button></p>'
    );
    document.getElementById('waiting-signout').addEventListener('click', async function () {
      await Store.signOut();
      showRoleSelect();
    });
  }

  function showCheckEmail() {
    setView(
      '<div class="card card-cream" style="max-width:520px; margin:26px auto 0; text-align:center;">' +
        '<div style="font-size:52px;">📧</div>' +
        '<div class="card-title">Check your email!</div>' +
        '<p class="muted" style="margin-top:8px;">We sent a confirmation link. Tap it, then come back and sign in — we’ll finish setting things up together.</p>' +
      '</div>' +
      backLink()
    );
    wireBack();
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
        '<div class="field" id="fs-name-field" style="margin-bottom:12px; display:none;"><span class="label">My name</span>' +
          '<input class="input" id="fs-name" autocomplete="off" placeholder="e.g. Sophia"></div>' +
        '<div class="field" id="fs-avatar-field" style="margin-bottom:12px; display:none;"><span class="label">Pick my picture</span>' +
          avatarPickerHtml('👸') + '</div>' +
        '<div class="field" id="fs-code-field" style="margin-bottom:12px; display:none;"><span class="label">Family linking code</span>' +
          '<input class="input" id="fs-code" autocomplete="off" style="text-transform:uppercase;" placeholder="e.g. K7PX2Q"></div>' +
        errorNote(errorText) +
        '<button class="btn btn-primary btn-big" id="fs-submit" style="margin-top:8px;">Finish setup</button>' +
      '</div>' +
      '<p style="text-align:center; margin-top:16px;"><button class="btn btn-small" id="fs-signout">Sign out</button></p>'
    );

    var role = 'parent';
    var chosenAvatar = '👸';
    var nameField = document.getElementById('fs-name-field');
    var avatarField = document.getElementById('fs-avatar-field');
    var codeField = document.getElementById('fs-code-field');

    function syncFields() {
      nameField.style.display = role === 'child' ? '' : 'none';
      avatarField.style.display = role === 'child' ? '' : 'none';
      codeField.style.display = role === 'parent' ? 'none' : '';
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
      showRoleSelect();
    });

    document.getElementById('fs-submit').addEventListener('click', async function (ev) {
      busy(ev.target, true);
      try {
        var result;
        if (role === 'parent') {
          result = await Store.finishSetupParent();
          if (!result.ok) { showFinishSetup(result.reason); return; }
          showLinkingCode(result.code);
          return;
        }
        if (!val('fs-code')) { toast('You need the family linking code!'); busy(ev.target, false); return; }
        if (role === 'coparent') {
          result = await Store.finishSetupCoparent(val('fs-code'));
          if (!result.ok) { showFinishSetup(result.reason); return; }
          window.location.replace('parent.html');
          return;
        }
        if (!val('fs-name')) { toast('Tell us your name first!'); busy(ev.target, false); return; }
        result = await Store.finishSetupChild({ name: val('fs-name'), avatar: chosenAvatar, code: val('fs-code') });
        if (!result.ok) { showFinishSetup(result.reason); return; }
        showWaiting({ display_name: val('fs-name'), avatar: chosenAvatar });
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
