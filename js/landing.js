/* Dada Bucks landing interactions: age tabs, preview toggle, reveals.
   Visible-by-default: content shows even if this file fails. */
(function () {
  'use strict';
  var AGES = [
    ['Level 1 · Ages 5–7', ['What coins and bills are worth', 'Keeping track of your Bucks', 'Choosing: save it or spend it?', 'Needs vs wants', 'Looking after your money', 'Where money comes from']],
    ['Level 2 · Ages 7–9', ['Earning takes work', 'First things first: paying for needs', 'Saving for a goal', 'Counting change and checking totals', 'Waiting vs impulse buys']],
    ['Level 3 · Ages 9–11', ['How a piggy bank grows: interest', 'Making a simple budget', 'Smart shopping: comparing prices', 'Needs, wants, and wishes', 'Giving some away']],
    ['Level 4 · Ages 11–14', ['Budget Boss: planning a week', 'How banks and cards really work', 'Interest that works for you — and against you', 'Spotting ads and sales tricks', 'Saving for bigger goals']],
    ['Ages 14–16', ['First job, first paycheck', 'Taxes in plain English', 'Credit scores without the fear', 'Needs vs lifestyle creep', 'Investing basics: risk and time']],
    ['Ages 16–19', ['Budgeting on your own', 'Rent, bills, and emergency funds', 'Credit cards: tool or trap', 'Long-term investing and compounding', 'Planning for college and beyond']]
  ];
  var panel = document.getElementById('lp-age-panel');
  function showAge(i) {
    if (!panel) return;
    panel.innerHTML = '<div class="card-title">' + AGES[i][0] + '</div><ul class="lp-age-list">' +
      AGES[i][1].map(function (t) { return '<li>⭐ ' + t + '</li>'; }).join('') + '</ul>';
  }
  document.querySelectorAll('.lp-age-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.lp-age-tab').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      showAge(Number(btn.dataset.age));
    });
  });
  showAge(0);

  var PREVIEWS = {
    kid: [
      ['💰 My Bucks', 'Checking, Savings, strikes, and tonight\'s Payday at a glance.'],
      ['🛒 Shop', 'Treats with big price pills — build a request, send it for approval.'],
      ['🐷 Savings', 'Deposit, withdraw, and watch interest land every day.'],
      ['🎓 Learning', 'Buck Education lessons, coming soon.']
    ],
    parent: [
      ['🏠 Home', 'Vault, today\'s strikes, and pending Payday for each child.'],
      ['⭐ Earn', 'Award jobs, gift Bucks for physical cash, manage payouts.'],
      ['🙋 Requests', 'Approve or deny treat requests with one tap.'],
      ['⚙️ Settings', 'Tasks, treats, family members, and linking codes.']
    ]
  };
  var gallery = document.getElementById('lp-gallery');
  function showPreview(kind) {
    if (!gallery) return;
    gallery.innerHTML = PREVIEWS[kind].map(function (p) {
      return '<div class="lp-phone lp-phone-small"><div class="lp-phone-head">' + p[0] +
        '</div><p class="muted">' + p[1] + '</p></div>';
    }).join('');
  }
  document.querySelectorAll('.lp-toggle-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.lp-toggle-btn').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      showPreview(btn.dataset.preview);
    });
  });
  showPreview('kid');

  if ('IntersectionObserver' in window &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { e.target.classList.add('lp-in'); io.unobserve(e.target); }
      });
    }, { threshold: 0.12 });
    document.querySelectorAll('.lp-reveal').forEach(function (el) {
      el.classList.add('lp-will-reveal');
      io.observe(el);
    });
  }
})();
