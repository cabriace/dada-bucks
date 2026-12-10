/**
 * Dada Bucks — data layer (js/store.js)
 * ---------------------------------------------------------------------------
 * ALL state reads/writes in the app go through this module, backed by
 * Supabase (auth + Postgres + realtime). UI code (auth.js, parent.js,
 * kid.js) never talks to Supabase directly and never re-implements a
 * business rule — every rule is enforced HERE.
 *
 * Requires, loaded before this file:
 *   - the Supabase JS client (CDN: @supabase/supabase-js@2 → window.supabase)
 *   - js/config.js (window.DADA_CONFIG with the project URL + publishable key)
 * The publishable key is safe in client code: Row Level Security
 * (supabase/schema.sql) scopes every row to the signed-in user's family.
 *
 * Rules enforced here (from the product spec — non-negotiable):
 *   - 100% fake virtual currency. No real money, no banking vocabulary.
 *   - Vault cap: 1000 Dada Bucks per family to start; a parent can change
 *     it in Settings (never below the Bucks already in circulation).
 *     Earning pays a child FROM the family vault; approved spending
 *     returns Bucks TO the vault, so vault + (sum of child balances and
 *     savings) always totals the family's cap.
 *   - Savings (added at Cesar's request, Dec 2026): a child can move
 *     Bucks into Savings. Every full 100 DB saved earns 1 DB per day of
 *     "interest", paid from the vault and credited into Savings (so it
 *     compounds) — 100 saved → +1/day, 200 → +2/day, 300 → +3/day…
 *     Interest is applied lazily by applyInterest() on snapshot load.
 *   - Tasks have a daily max; progress is keyed by calendar date and resets
 *     on a new day (strikes reset too) — via task_progress.day /
 *     daily_state.day rows.
 *   - 3 strikes per day. On strike #3, ALL of today's earnings are forfeited
 *     (moved from the child back to the vault, recorded as a transaction)
 *     and no further earning is allowed that day until a parent resets.
 *   - A child may have only ONE pending spend request at a time (the
 *     balance is "locked" for spending while one is pending). A request's
 *     total may not exceed the child's balance; per-item qty caps apply.
 *   - Approve → deduct from child, return to vault, record one spend
 *     transaction per line. Deny → discard, no balance change.
 *   - Every earn / spend / forfeit / undo creates a timestamped transaction.
 *
 * Accounts (see js/auth.js for the screens):
 *   - Parent sign-up creates a family + linking code and seeds it.
 *   - Co-Parent / Child sign-up joins a family via the linking code.
 *   - Children join as link_status 'pending' until a parent confirms them.
 *
 * NOTE on consistency: mutations are client-side read-modify-write
 * sequences (RLS guarantees they can only touch the user's own family).
 * For a single-family app this is plenty; if Dada Bucks ever grows up,
 * these are the methods to move into Postgres RPC functions.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------ constants */
  var VAULT_CAP = 1000; // default family supply; editable per family (family_state.vault_cap)
  var MAX_STRIKES = 3;
  var SAVING_GOAL = 100; // friendly progress-meter target on the kid page
  var INTEREST_LABEL = 'Savings interest 🌱';
  // Avatar choices offered at sign-up and in the profile editors.
  var AVATARS = ['👸', '🦸', '🦄', '🐶', '🐱', '🦊', '🐼', '🐯', '🦁', '🐸', '🚀', '🌟', '🧒', '👧', '👦', '🎨'];

  /** Daily interest for a savings balance: 1 DB per full 100 DB saved. */
  function savingsRate(savings) { return Math.floor((savings || 0) / 100); }

  /** Whole days from one YYYY-MM-DD key to another (b - a). */
  function dayDiff(a, b) {
    var pa = a.split('-'), pb = b.split('-');
    var da = Date.UTC(+pa[0], +pa[1] - 1, +pa[2]);
    var db = Date.UTC(+pb[0], +pb[1] - 1, +pb[2]);
    return Math.round((db - da) / 86400000);
  }

  var cfg = window.DADA_CONFIG || {};
  var sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  /* ---------------------------------------------------------- seed data */
  // Same starter lists as the original spec (Phase 1). Inserted by the
  // client when a Parent creates a family — see seedFamily().
  function seedTasks() {
    return [
      { name: 'Clean up after yourself', icon: '🧸', payout: 2,  daily_max: 5 },
      { name: 'Make bed',                icon: '🛏️', payout: 3,  daily_max: 1 },
      { name: 'Workbook page',           icon: '📚', payout: 5,  daily_max: 7 },
      { name: 'Read a page',             icon: '📖', payout: 3,  daily_max: 7 },
      { name: 'Help with laundry',       icon: '🧺', payout: 3,  daily_max: 3 },
      { name: 'Pooper scoop',            icon: '💩', payout: 10, daily_max: 1 },
      { name: 'Wash dishes',             icon: '🍽️', payout: 2,  daily_max: 3 },
      { name: 'Wipe table',              icon: '🧽', payout: 2,  daily_max: 5 },
      { name: 'Wash hands',              icon: '🧼', payout: 1,  daily_max: 10 },
      { name: 'Brush teeth AM',          icon: '☀️', payout: 5,  daily_max: 1 },
      { name: 'Brush teeth PM',          icon: '🌙', payout: 5,  daily_max: 1 }
    ];
  }

  function seedSpendItems() {
    return [
      { name: 'Watch a movie',    icon: '🎬', price: 40, unit_label: 'each',           max_qty: null },
      { name: 'Watch TV episode', icon: '📺', price: 20, unit_label: 'each',           max_qty: null },
      { name: 'iPad time',        icon: '📱', price: 1,  unit_label: 'per minute',     max_qty: 30 },
      { name: 'Junk food',        icon: '🍟', price: 5,  unit_label: 'per serving',    max_qty: null },
      { name: 'Games',            icon: '🎮', price: 20, unit_label: 'per 30 minutes', max_qty: null }
    ];
  }

  /* ------------------------------------------------------------- helpers */
  function todayKey(d) {
    d = d || new Date();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  function fail(reason) { return { ok: false, reason: reason }; }
  function errMsg(error, fallback) {
    return (error && error.message) ? error.message : fallback;
  }
  function nameFromEmail(email) {
    var part = String(email || '').split('@')[0].replace(/[._-]+/g, ' ').trim();
    return part ? part.charAt(0).toUpperCase() + part.slice(1) : 'Grown-up';
  }

  /* ------------------------------------------------------ session context */
  // Populated by loadContext(): who is signed in, their profile, family,
  // and (for grown-ups) the family's active children.
  var ctx = null;

  async function getSession() {
    var res = await sb.auth.getSession();
    return res.data.session || null;
  }

  /**
   * Load (and cache) the signed-in context.
   * Returns null when signed out; { user, profile: null } when signed in
   * but onboarding never finished (e.g. email confirmation interrupted
   * sign-up) — auth.js shows a "finish setup" screen for that case.
   */
  async function loadContext() {
    var session = await getSession();
    if (!session) { ctx = null; return null; }

    var profRes = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
    if (profRes.error) throw new Error(profRes.error.message);
    if (!profRes.data) {
      ctx = { user: session.user, profile: null, family: null, children: [], currentChildId: null };
      return ctx;
    }

    var profile = profRes.data;
    var family = null;
    if (profile.family_id) {
      var famRes = await sb.from('families').select('*').eq('id', profile.family_id).maybeSingle();
      if (!famRes.error) family = famRes.data;
    }

    var children = [];
    if (profile.role === 'child') {
      children = [profile];
    } else if (profile.family_id) {
      var chRes = await sb.from('profiles')
        .select('*')
        .eq('family_id', profile.family_id)
        .eq('role', 'child')
        .eq('link_status', 'active')
        .order('created_at', { ascending: true });
      if (!chRes.error) children = chRes.data || [];
    }

    ctx = {
      user: session.user,
      profile: profile,
      family: family,
      children: children,
      currentChildId: children.length ? children[0].id : null
    };
    return ctx;
  }

  function familyId() { return ctx && ctx.profile ? ctx.profile.family_id : null; }

  /* ------------------------------------------------------------ sign-up */
  // Insert the starter vault + task list + treat list for a brand-new
  // family. Runs right after the founding parent's profile exists (RLS
  // resolves current_family_id() from that profile).
  async function seedFamily(fid) {
    var vs = await sb.from('family_state').insert({ family_id: fid, vault: VAULT_CAP, vault_cap: VAULT_CAP });
    if (vs.error) return fail(errMsg(vs.error, 'Could not set up the vault.'));

    var taskRows = seedTasks().map(function (t, i) {
      return { family_id: fid, name: t.name, icon: t.icon, payout: t.payout, daily_max: t.daily_max, sort: i };
    });
    var tr = await sb.from('tasks').insert(taskRows);
    if (tr.error) return fail(errMsg(tr.error, 'Could not set up the task list.'));

    var itemRows = seedSpendItems().map(function (s) {
      return { family_id: fid, name: s.name, icon: s.icon, price: s.price, unit_label: s.unit_label, max_qty: s.max_qty };
    });
    var ir = await sb.from('spend_items').insert(itemRows);
    if (ir.error) return fail(errMsg(ir.error, 'Could not set up the shop.'));

    return { ok: true };
  }

  // Create the family + founding-parent profile for an already-signed-in
  // user (used by signUpParent and by the finish-setup fallback).
  async function createFamilyFor(user, role, phone) {
    var codeRes = await sb.rpc('generate_linking_code');
    if (codeRes.error) return fail(errMsg(codeRes.error, 'Could not create a linking code.'));

    // NOTE: no .select() on this insert. PostgREST reads the new row back
    // under the families SELECT policy (id = current_family_id()), but the
    // founding parent has no profile yet, so current_family_id() is null
    // and the read-back is denied — Postgres then reports the whole insert
    // as "new row violates row-level security policy for table families".
    // Instead, look the id up through the security-definer code RPC.
    var insRes = await sb.from('families').insert({ linking_code: codeRes.data });
    if (insRes.error) return fail(errMsg(insRes.error, 'Could not create your family.'));

    var idRes = await sb.rpc('family_id_for_code', { p_code: codeRes.data });
    if (idRes.error || !idRes.data) return fail('Could not create your family.');
    var familyId = idRes.data;

    var profRes = await sb.from('profiles').insert({
      id: user.id,
      family_id: familyId,
      role: role,
      display_name: nameFromEmail(user.email),
      phone: phone || null,
      link_status: 'active'
    });
    if (profRes.error) return fail(errMsg(profRes.error, 'Could not save your profile.'));

    var seeded = await seedFamily(familyId);
    if (!seeded.ok) return seeded;
    ctx = null; // force a fresh context load
    return { ok: true, code: codeRes.data };
  }

  // Join an existing family (co-parent or child) for a signed-in user.
  async function joinFamilyFor(user, role, fields) {
    var famRes = await sb.rpc('family_id_for_code', { p_code: fields.code || '' });
    if (famRes.error) return fail(errMsg(famRes.error, 'Could not check that linking code.'));
    if (!famRes.data) return fail('That linking code doesn’t look right — check it and try again.');

    var profRes = await sb.from('profiles').insert({
      id: user.id,
      family_id: famRes.data,
      role: role,
      display_name: fields.displayName || nameFromEmail(user.email),
      avatar: fields.avatar || null,
      phone: fields.phone || null,
      link_status: role === 'child' ? 'pending' : 'active'
    });
    if (profRes.error) return fail(errMsg(profRes.error, 'Could not save your profile.'));
    ctx = null;
    return { ok: true };
  }

  /**
   * Parent sign-up: email + password (+ optional phone for notifications).
   * Creates the family, generates its linking code, seeds the starter
   * lists. Returns { ok, code } — the code goes on the big success screen.
   * If Supabase email confirmation is ON, signUp returns no session: we
   * return { ok:true, needsEmailConfirm:true } and nothing else is
   * attempted (the finish-setup screen completes onboarding after the
   * user confirms and signs in).
   */
  async function signUpParent(args) {
    var res = await sb.auth.signUp({ email: args.email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true };
    return createFamilyFor(res.data.user, 'parent', args.phone);
  }

  /** Co-Parent sign-up: joins the family named by the linking code. */
  async function signUpCoparent(args) {
    var res = await sb.auth.signUp({ email: args.email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true };
    var joined = await joinFamilyFor(res.data.user, 'coparent', { code: args.code, phone: args.phone });
    if (!joined.ok) return joined;
    return { ok: true };
  }

  /**
   * Child sign-up: name + avatar + email + password + parent linking code.
   * The profile starts as 'pending' — a grown-up must confirm before the
   * child can use the app (see confirmChild).
   */
  async function signUpChild(args) {
    var res = await sb.auth.signUp({ email: args.email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true };
    var joined = await joinFamilyFor(res.data.user, 'child', {
      code: args.code, displayName: args.name, avatar: args.avatar
    });
    if (!joined.ok) return joined;
    return { ok: true };
  }

  /** Finish-setup fallbacks for a signed-in user with no profile yet. */
  async function finishSetupParent() {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    return createFamilyFor(session.user, 'parent', null);
  }
  async function finishSetupCoparent(code) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    return joinFamilyFor(session.user, 'coparent', { code: code });
  }
  async function finishSetupChild(args) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    return joinFamilyFor(session.user, 'child', {
      code: args.code, displayName: args.name, avatar: args.avatar
    });
  }

  async function signIn(email, password) {
    var res = await sb.auth.signInWithPassword({ email: email, password: password });
    if (res.error) return fail(errMsg(res.error, 'Sign-in failed.'));
    ctx = null;
    return { ok: true };
  }

  async function signOut() {
    await sb.auth.signOut();
    ctx = null;
  }

  /**
   * Change the signed-in user's password (Supabase updateUser — works
   * with any live session; no email round-trip). Used from the profile
   * editors on both pages, e.g. to replace a throwaway test password.
   */
  async function changePassword(newPassword) {
    newPassword = String(newPassword || '');
    if (newPassword.length < 6) {
      return fail('Your new password needs at least 6 characters.');
    }
    var res = await sb.auth.updateUser({ password: newPassword });
    if (res.error) return fail(errMsg(res.error, 'Could not change your password.'));
    return { ok: true };
  }

  /* --------------------------------------------------- low-level readers */
  // False until a child_state row is seen WITH the savings column — i.e.
  // until the 2026-12-09 migration has been run. Savings moves check this
  // so the app degrades gracefully in the gap between deploy and migration.
  var savingsSchemaReady = false;

  async function fetchChildState(childId) {
    var res = await sb.from('child_state').select('*').eq('child_id', childId).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    var row = res.data || { child_id: childId, balance: 0 };
    if ('savings' in row) savingsSchemaReady = true;
    return {
      child_id: row.child_id || childId,
      balance: row.balance || 0,
      savings: row.savings || 0,
      interestThrough: row.interest_through || null
    };
  }

  /** Patch a child's state row (balance / savings / interest_through). */
  async function saveChildState(childId, patch) {
    var res = await sb.from('child_state').update(patch).eq('child_id', childId);
    if (res.error) throw new Error(res.error.message);
  }

  async function fetchFamilyState(fid) {
    var res = await sb.from('family_state').select('*').eq('family_id', fid).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    var row = res.data || { family_id: fid, vault: VAULT_CAP };
    return { family_id: row.family_id || fid, vault: row.vault, vaultCap: row.vault_cap || VAULT_CAP };
  }

  async function fetchDaily(childId, day) {
    var res = await sb.from('daily_state').select('*')
      .eq('child_id', childId).eq('day', day).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    return res.data || { child_id: childId, day: day, strikes: 0, earned_today: 0, forfeited: false };
  }

  async function saveDaily(daily) {
    var res = await sb.from('daily_state').upsert({
      child_id: daily.child_id, day: daily.day,
      strikes: daily.strikes, earned_today: daily.earned_today, forfeited: daily.forfeited
    }, { onConflict: 'child_id,day' });
    if (res.error) throw new Error(res.error.message);
  }

  async function setBalance(childId, balance) {
    var res = await sb.from('child_state')
      .upsert({ child_id: childId, balance: balance }, { onConflict: 'child_id' });
    if (res.error) throw new Error(res.error.message);
  }

  async function setVault(fid, vault) {
    var res = await sb.from('family_state')
      .upsert({ family_id: fid, vault: vault }, { onConflict: 'family_id' });
    if (res.error) throw new Error(res.error.message);
  }

  async function addTransaction(fid, childId, label, amount) {
    var res = await sb.from('transactions')
      .insert({ family_id: fid, child_id: childId, label: label, amount: amount });
    if (res.error) throw new Error(res.error.message);
  }

  async function fetchTasks(fid) {
    var res = await sb.from('tasks').select('*')
      .eq('family_id', fid).eq('active', true).order('sort', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    return res.data || [];
  }

  async function fetchSpendItems(fid) {
    var res = await sb.from('spend_items').select('*')
      .eq('family_id', fid).order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    return res.data || [];
  }

  // One pending request (with its lines) for a child, or null.
  async function fetchPendingRequest(childId) {
    var res = await sb.from('spend_requests').select('*')
      .eq('child_id', childId).eq('status', 'pending')
      .order('created_at', { ascending: true }).limit(1);
    if (res.error) throw new Error(res.error.message);
    if (!res.data || !res.data.length) return null;
    return hydrateRequest(res.data[0]);
  }

  async function hydrateRequest(req) {
    var linesRes = await sb.from('spend_request_lines').select('*').eq('request_id', req.id);
    if (linesRes.error) throw new Error(linesRes.error.message);
    var itemsByName = {};
    // Lines store only the item name/price; pull icons + units from the
    // family's current treat list for display.
    var items = await fetchSpendItems(req.family_id);
    items.forEach(function (it) { itemsByName[it.name] = it; });
    var lines = (linesRes.data || []).map(function (l) {
      var item = itemsByName[l.item_name] || {};
      return {
        itemId: item.id || null,
        name: l.item_name,
        icon: item.icon || '🎁',
        unit: item.unit_label || 'each',
        unitPrice: l.unit_price,
        qty: l.qty,
        lineTotal: l.unit_price * l.qty
      };
    });
    return {
      id: req.id,
      childId: req.child_id,
      lines: lines,
      total: lines.reduce(function (sum, l) { return sum + l.lineTotal; }, 0),
      createdAt: new Date(req.created_at).getTime()
    };
  }

  /* -------------------------------------------------------------- SAVINGS */
  /**
   * Credit any daily interest a child's Savings has earned since the
   * last check. Runs lazily at the top of loadSnapshot() — no cron or
   * server job needed: whenever either page loads, savings catch up.
   *
   * Rules (Cesar's design): every full 100 DB in Savings earns 1 DB per
   * day, paid FROM the vault INTO Savings, so it compounds — each day's
   * rate is computed on the balance including yesterday's interest.
   * The first time a child is seen, interest_through is set to today as
   * a baseline (no retroactive credit). If the vault runs dry mid-way,
   * only what the vault can pay is credited. One aggregated transaction
   * is recorded per catch-up. Any failure (e.g. the migration hasn't run
   * yet) is swallowed — interest simply tries again on the next load.
   */
  async function applyInterest(childId) {
    var fid = familyId();
    if (!fid) return;
    try {
      var cs = await fetchChildState(childId);
      var today = todayKey();
      if (!cs.interestThrough) {
        if (savingsSchemaReady) {
          await saveChildState(childId, { interest_through: today });
        }
        return;
      }
      var days = Math.min(dayDiff(cs.interestThrough, today), 366);
      if (days <= 0) return;

      var famState = await fetchFamilyState(fid);
      var savings = cs.savings;
      var vault = famState.vault;
      var totalPaid = 0;
      for (var i = 0; i < days; i++) {
        var pay = Math.min(savingsRate(savings), vault);
        if (pay <= 0) break;
        savings += pay;
        vault -= pay;
        totalPaid += pay;
      }
      await saveChildState(childId, { savings: savings, interest_through: today });
      if (totalPaid > 0) {
        await setVault(fid, vault);
        await addTransaction(fid, childId, INTEREST_LABEL, totalPaid);
      }
    } catch (e) { /* savings not ready yet — retry next load */ }
  }

  /**
   * Move Bucks between a child's spendable balance and their Savings.
   * direction 'in' = balance → savings, 'out' = savings → balance.
   * Blocked while a spend request is pending (the balance is spoken
   * for). Records a transaction either way.
   */
  async function moveSavings(childId, amount, direction) {
    var fid = familyId();
    amount = Math.floor(Number(amount) || 0);
    if (!savingsSchemaReady) {
      return fail('Savings is still being set up — try again in a minute!');
    }
    if (!amount || amount <= 0) return fail('Pick how many Bucks first!');
    if (ctx && ctx.profile && ctx.profile.role === 'child' && childId !== ctx.profile.id) {
      return fail('You can only move your own Bucks.');
    }
    var pending = await fetchPendingRequest(childId);
    if (pending) return fail('Wait until a grown-up answers your spend request first!');

    var cs = await fetchChildState(childId);
    if (direction === 'in') {
      if (amount > cs.balance) return fail('You only have ' + cs.balance + ' Bucks to save.');
      await saveChildState(childId, {
        balance: cs.balance - amount,
        savings: cs.savings + amount,
        interest_through: cs.interestThrough || todayKey()
      });
      await addTransaction(fid, childId, 'Put into savings 🐷', -amount);
    } else {
      if (amount > cs.savings) return fail('You only have ' + cs.savings + ' Bucks in savings.');
      await saveChildState(childId, {
        balance: cs.balance + amount,
        savings: cs.savings - amount
      });
      await addTransaction(fid, childId, 'Took out of savings 🐷', amount);
    }
    return { ok: true };
  }

  /* ------------------------------------------------------------- snapshot */
  /**
   * Build the render-ready snapshot for one child — deliberately the SAME
   * shape the Phase 1 (localStorage) store produced, so parent.js/kid.js
   * rendering code barely had to change:
   *   { vault, childBalance, child:{id,name,avatar}, tasks[], spendItems[],
   *     progress:{counts}, day:{strikes,earnedToday,forfeited},
   *     pendingRequest, transactions[] }
   */
  async function loadSnapshot(childId) {
    var fid = familyId();
    var day = todayKey();

    // Savings interest catches up first, so every number below is fresh.
    await applyInterest(childId);

    var childProfile = null;
    (ctx.children || []).forEach(function (c) { if (c.id === childId) childProfile = c; });
    if (!childProfile) {
      var pRes = await sb.from('profiles').select('*').eq('id', childId).maybeSingle();
      if (pRes.error) throw new Error(pRes.error.message);
      childProfile = pRes.data;
    }

    var results = await Promise.all([
      fetchFamilyState(fid),
      fetchChildState(childId),
      fetchTasks(fid),
      fetchSpendItems(fid),
      sb.from('task_progress').select('*').eq('child_id', childId).eq('day', day),
      fetchDaily(childId, day),
      fetchPendingRequest(childId),
      sb.from('transactions').select('*').eq('child_id', childId)
        .order('created_at', { ascending: false }).limit(50),
      sb.from('transactions').select('amount').eq('child_id', childId)
        .eq('label', INTEREST_LABEL)
    ]);
    var famState = results[0], childState = results[1], tasks = results[2],
        items = results[3], progRes = results[4], daily = results[5],
        pending = results[6], txRes = results[7], interestRes = results[8];
    if (progRes.error) throw new Error(progRes.error.message);
    if (txRes.error) throw new Error(txRes.error.message);
    var interestEarned = (!interestRes.error && interestRes.data)
      ? interestRes.data.reduce(function (sum, r) { return sum + (r.amount || 0); }, 0)
      : 0;

    var counts = {};
    (progRes.data || []).forEach(function (row) { counts[row.task_id] = row.count; });

    return {
      vault: famState.vault,
      vaultCap: famState.vaultCap,
      childBalance: childState.balance,
      savings: childState.savings,
      savingsRate: savingsRate(childState.savings),
      interestEarned: interestEarned,
      savingsReady: savingsSchemaReady,
      child: {
        id: childId,
        name: (childProfile && childProfile.display_name) || 'Kid',
        avatar: (childProfile && childProfile.avatar) || '😀'
      },
      tasks: tasks.map(function (t) {
        return { id: t.id, name: t.name, icon: t.icon, payout: t.payout, max: t.daily_max };
      }),
      spendItems: items.map(function (s) {
        return { id: s.id, name: s.name, icon: s.icon, price: s.price, unit: s.unit_label, maxQty: s.max_qty };
      }),
      progress: { counts: counts },
      day: { strikes: daily.strikes, earnedToday: daily.earned_today, forfeited: daily.forfeited },
      pendingRequest: pending,
      transactions: (txRes.data || []).map(function (tx) {
        return { id: tx.id, ts: new Date(tx.created_at).getTime(), label: tx.label, amount: tx.amount };
      })
    };
  }

  /* ---------------------------------------------------------------- EARN */
  /**
   * Record one completion of a task for a child: pay FROM the vault.
   * Rejected when: the day was forfeited (strike 3), the task hit its
   * daily max, or the vault can't cover the payout.
   */
  async function earn(childId, taskId) {
    var fid = familyId();
    var day = todayKey();

    var taskRes = await sb.from('tasks').select('*').eq('id', taskId).maybeSingle();
    if (taskRes.error) return fail(taskRes.error.message);
    var task = taskRes.data;
    if (!task) return fail('Task not found.');

    var daily = await fetchDaily(childId, day);
    if (daily.forfeited || daily.strikes >= MAX_STRIKES) {
      return fail('No more earning today — 3 strikes. A grown-up can reset strikes.');
    }

    var progRes = await sb.from('task_progress').select('*')
      .eq('child_id', childId).eq('task_id', taskId).eq('day', day).maybeSingle();
    if (progRes.error) return fail(progRes.error.message);
    var count = progRes.data ? progRes.data.count : 0;
    if (count >= task.daily_max) return fail('All done for today! 🎉');

    var famState = await fetchFamilyState(fid);
    if (famState.vault < task.payout) return fail('The vault is empty!');
    var childState = await fetchChildState(childId);

    var up = await sb.from('task_progress').upsert(
      { child_id: childId, task_id: taskId, day: day, count: count + 1 },
      { onConflict: 'child_id,task_id,day' });
    if (up.error) return fail(up.error.message);
    await setVault(fid, famState.vault - task.payout);
    await setBalance(childId, childState.balance + task.payout);
    daily.earned_today += task.payout;
    await saveDaily(daily);
    await addTransaction(fid, childId, task.name, task.payout);
    return { ok: true, payout: task.payout };
  }

  /** Parent undo of one completion (the small "–" button). */
  async function unearn(childId, taskId) {
    var fid = familyId();
    var day = todayKey();

    var taskRes = await sb.from('tasks').select('*').eq('id', taskId).maybeSingle();
    if (taskRes.error) return fail(taskRes.error.message);
    var task = taskRes.data;
    if (!task) return fail('Task not found.');

    var progRes = await sb.from('task_progress').select('*')
      .eq('child_id', childId).eq('task_id', taskId).eq('day', day).maybeSingle();
    if (progRes.error) return fail(progRes.error.message);
    var count = progRes.data ? progRes.data.count : 0;
    if (count <= 0) return fail('Nothing to undo.');

    var childState = await fetchChildState(childId);
    if (childState.balance < task.payout) {
      return fail('Those Bucks were already spent — cannot undo.');
    }
    var famState = await fetchFamilyState(fid);
    var daily = await fetchDaily(childId, day);

    var up = await sb.from('task_progress').upsert(
      { child_id: childId, task_id: taskId, day: day, count: count - 1 },
      { onConflict: 'child_id,task_id,day' });
    if (up.error) return fail(up.error.message);
    await setVault(fid, famState.vault + task.payout);
    await setBalance(childId, childState.balance - task.payout);
    daily.earned_today = Math.max(0, daily.earned_today - task.payout);
    await saveDaily(daily);
    await addTransaction(fid, childId, 'Undo: ' + task.name, -task.payout);
    return { ok: true };
  }

  /* -------------------------------------------------------------- STRIKES */
  /**
   * Add one strike for a child. On strike #3: forfeit ALL of today's
   * earnings back to the vault (transaction recorded) and block earning
   * for the rest of the day until resetStrikes().
   */
  async function addStrike(childId) {
    var fid = familyId();
    var day = todayKey();
    var daily = await fetchDaily(childId, day);
    if (daily.strikes >= MAX_STRIKES) return fail('Already at 3 strikes today.');
    daily.strikes += 1;

    var forfeitedAmount = 0;
    if (daily.strikes >= MAX_STRIKES && !daily.forfeited) {
      var childState = await fetchChildState(childId);
      var famState = await fetchFamilyState(fid);
      forfeitedAmount = Math.min(daily.earned_today, childState.balance);
      if (forfeitedAmount > 0) {
        await setBalance(childId, childState.balance - forfeitedAmount);
        await setVault(fid, famState.vault + forfeitedAmount);
        await addTransaction(fid, childId, "Strike 3 — today's earnings forfeited", -forfeitedAmount);
      }
      daily.forfeited = true;
    }
    await saveDaily(daily);
    return { ok: true, strikes: daily.strikes, forfeitedAmount: forfeitedAmount };
  }

  /**
   * Parent reset: strikes back to 0 and earning re-enabled.
   * (Forfeited earnings are NOT restored — that is the consequence.)
   */
  async function resetStrikes(childId) {
    var daily = await fetchDaily(childId, todayKey());
    daily.strikes = 0;
    daily.forfeited = false;
    await saveDaily(daily);
    return { ok: true };
  }

  /* ---------------------------------------------------------------- SPEND */
  /**
   * Child checks out: build ONE pending spend request from cart lines
   * [{ itemId, qty }]. Only callable as the signed-in child (the request
   * is created for ctx.profile). Total may not exceed the balance.
   */
  async function createRequest(lines) {
    var fid = familyId();
    var childId = ctx && ctx.profile ? ctx.profile.id : null;
    if (!childId) return fail('You are signed out.');

    var existing = await fetchPendingRequest(childId);
    if (existing) return fail('A request is already waiting for a grown-up!');
    if (!lines || !lines.length) return fail('Pick something first!');

    var items = await fetchSpendItems(fid);
    var byId = {};
    items.forEach(function (it) { byId[it.id] = it; });

    var built = [];
    var total = 0;
    for (var i = 0; i < lines.length; i++) {
      var item = byId[lines[i].itemId];
      var qty = Math.floor(Number(lines[i].qty) || 0);
      if (!item || qty <= 0) continue;
      if (item.max_qty != null && qty > item.max_qty) {
        return fail(item.name + ' is max ' + item.max_qty + ' at a time.');
      }
      total += item.price * qty;
      built.push({ item: item, qty: qty });
    }
    if (!built.length) return fail('Pick something first!');

    var childState = await fetchChildState(childId);
    if (total > childState.balance) {
      return fail('That costs ' + total + ' DB but you have ' + childState.balance + ' DB.');
    }

    var reqRes = await sb.from('spend_requests')
      .insert({ family_id: fid, child_id: childId, status: 'pending' })
      .select().single();
    if (reqRes.error) return fail(errMsg(reqRes.error, 'Could not send the request.'));

    var lineRows = built.map(function (b) {
      return { request_id: reqRes.data.id, item_name: b.item.name, unit_price: b.item.price, qty: b.qty };
    });
    var linesRes = await sb.from('spend_request_lines').insert(lineRows);
    if (linesRes.error) return fail(errMsg(linesRes.error, 'Could not send the request.'));
    return { ok: true, total: total };
  }

  /** All pending spend requests in the family, with child info + lines. */
  async function listPendingRequests() {
    var fid = familyId();
    var res = await sb.from('spend_requests').select('*')
      .eq('family_id', fid).eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);

    var childById = {};
    var profRes = await sb.from('profiles').select('*').eq('family_id', fid).eq('role', 'child');
    if (!profRes.error) (profRes.data || []).forEach(function (p) { childById[p.id] = p; });

    var out = [];
    for (var i = 0; i < (res.data || []).length; i++) {
      var hydrated = await hydrateRequest(res.data[i]);
      var child = childById[hydrated.childId] || {};
      hydrated.childName = child.display_name || 'Kid';
      hydrated.childAvatar = child.avatar || '😀';
      out.push(hydrated);
    }
    return out;
  }

  async function countPendingRequests() {
    var fid = familyId();
    var res = await sb.from('spend_requests').select('id', { count: 'exact', head: true })
      .eq('family_id', fid).eq('status', 'pending');
    if (res.error) return 0;
    return res.count || 0;
  }

  /**
   * Parent approves a request: deduct the total from the child, return it
   * to the vault, record one spend transaction per line.
   */
  async function approveRequest(requestId) {
    var fid = familyId();
    var reqRes = await sb.from('spend_requests').select('*').eq('id', requestId).maybeSingle();
    if (reqRes.error) return fail(reqRes.error.message);
    var req = reqRes.data;
    if (!req || req.status !== 'pending') return fail('No pending request.');

    var hydrated = await hydrateRequest(req);
    var childState = await fetchChildState(req.child_id);
    if (hydrated.total > childState.balance) {
      return fail('Balance changed — not enough Bucks to approve this.');
    }
    var famState = await fetchFamilyState(fid);

    await setBalance(req.child_id, childState.balance - hydrated.total);
    await setVault(fid, famState.vault + hydrated.total);
    for (var i = 0; i < hydrated.lines.length; i++) {
      var line = hydrated.lines[i];
      await addTransaction(fid, req.child_id,
        line.name + (line.qty > 1 ? ' ×' + line.qty : ''), -line.lineTotal);
    }
    var up = await sb.from('spend_requests')
      .update({ status: 'approved', resolved_at: new Date().toISOString() })
      .eq('id', requestId);
    if (up.error) return fail(up.error.message);
    return { ok: true, total: hydrated.total };
  }

  /** Parent denies a request: discarded, no balance change. */
  async function denyRequest(requestId) {
    var reqRes = await sb.from('spend_requests').select('*').eq('id', requestId).maybeSingle();
    if (reqRes.error) return fail(reqRes.error.message);
    if (!reqRes.data || reqRes.data.status !== 'pending') return fail('No pending request.');
    var up = await sb.from('spend_requests')
      .update({ status: 'denied', resolved_at: new Date().toISOString() })
      .eq('id', requestId);
    if (up.error) return fail(up.error.message);
    return { ok: true };
  }

  /* --------------------------------------------------- child link requests */
  /** Children in this family still waiting for a grown-up's yes. */
  async function listPendingChildren() {
    var fid = familyId();
    var res = await sb.from('profiles').select('*')
      .eq('family_id', fid).eq('role', 'child').eq('link_status', 'pending')
      .order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    return res.data || [];
  }

  /** Confirm a pending child: activate the profile + open their stash. */
  async function confirmChild(childId) {
    var up = await sb.from('profiles')
      .update({ link_status: 'active' }).eq('id', childId);
    if (up.error) return fail(up.error.message);
    var cs = await sb.from('child_state')
      .upsert({ child_id: childId, balance: 0 }, { onConflict: 'child_id', ignoreDuplicates: true });
    if (cs.error) return fail(cs.error.message);
    if (ctx) {
      var fresh = await loadContext();
      if (fresh) ctx = fresh;
    }
    return { ok: true };
  }

  /**
   * Decline a pending child: delete the profile row. NOTE: the child's
   * auth account still exists (only an admin API could delete it), but
   * with no profile they land on the "finish setup" screen if they sign
   * in — they would need the linking code again to re-apply. Documented
   * in README.
   */
  async function declineChild(childId) {
    var del = await sb.from('profiles').delete().eq('id', childId);
    if (del.error) return fail(del.error.message);
    return { ok: true };
  }

  /* --------------------------------------------------- task / treat admin */
  async function addTask(name, icon, payout, max) {
    name = String(name || '').trim();
    payout = Math.max(1, Math.floor(Number(payout) || 0));
    max = Math.max(1, Math.floor(Number(max) || 0));
    if (!name || !payout || !max) return fail('A task needs a name, payout and daily max.');
    var existing = await fetchTasks(familyId());
    var res = await sb.from('tasks').insert({
      family_id: familyId(), name: name,
      icon: String(icon || '⭐').trim() || '⭐',
      payout: payout, daily_max: max,
      sort: existing.length
    }).select().single();
    if (res.error) return fail(res.error.message);
    return { ok: true, task: res.data };
  }

  async function updateTask(id, patch) {
    var update = {};
    if (patch.name != null && String(patch.name).trim()) update.name = String(patch.name).trim();
    if (patch.icon != null && String(patch.icon).trim()) update.icon = String(patch.icon).trim();
    if (patch.payout != null) update.payout = Math.max(1, Math.floor(Number(patch.payout) || 1));
    if (patch.max != null) update.daily_max = Math.max(1, Math.floor(Number(patch.max) || 1));
    var res = await sb.from('tasks').update(update).eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  async function deleteTask(id) {
    var res = await sb.from('tasks').update({ active: false }).eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  async function addSpendItem(name, icon, price, unit, maxQty) {
    name = String(name || '').trim();
    price = Math.max(1, Math.floor(Number(price) || 0));
    if (!name || !price) return fail('A treat needs a name and a price.');
    var mq = (maxQty === '' || maxQty == null) ? null : Math.max(1, Math.floor(Number(maxQty) || 1));
    var res = await sb.from('spend_items').insert({
      family_id: familyId(), name: name,
      icon: String(icon || '🎁').trim() || '🎁',
      price: price, unit_label: String(unit || 'each'), max_qty: mq
    }).select().single();
    if (res.error) return fail(res.error.message);
    return { ok: true, item: res.data };
  }

  async function updateSpendItem(id, patch) {
    var update = {};
    if (patch.name != null && String(patch.name).trim()) update.name = String(patch.name).trim();
    if (patch.icon != null && String(patch.icon).trim()) update.icon = String(patch.icon).trim();
    if (patch.price != null) update.price = Math.max(1, Math.floor(Number(patch.price) || 1));
    if (patch.unit != null && String(patch.unit).trim()) update.unit_label = String(patch.unit).trim();
    if (patch.maxQty !== undefined) {
      update.max_qty = (patch.maxQty === '' || patch.maxQty === null)
        ? null : Math.max(1, Math.floor(Number(patch.maxQty) || 1));
    }
    var res = await sb.from('spend_items').update(update).eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  async function deleteSpendItem(id) {
    var res = await sb.from('spend_items').delete().eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  /* ------------------------------------------------------------- profiles */
  /**
   * Edit the signed-in user's own profile: display name, phone
   * (grown-ups), avatar. Only the provided fields change. Keeps the
   * cached context in step so headers and lists update immediately.
   */
  async function updateMyProfile(patch) {
    if (!ctx || !ctx.user) return fail('You are signed out.');
    var update = {};
    if (patch.displayName != null && String(patch.displayName).trim()) {
      update.display_name = String(patch.displayName).trim().slice(0, 60);
    }
    if (patch.phone !== undefined) {
      update.phone = String(patch.phone || '').trim().slice(0, 30) || null;
    }
    if (patch.avatar != null && String(patch.avatar).trim()) {
      update.avatar = String(patch.avatar).trim();
    }
    if (!Object.keys(update).length) return fail('Nothing to save.');
    var res = await sb.from('profiles').update(update).eq('id', ctx.user.id);
    if (res.error) return fail(res.error.message);
    if (ctx.profile) Object.assign(ctx.profile, update);
    (ctx.children || []).forEach(function (c) {
      if (c.id === ctx.user.id) Object.assign(c, update);
    });
    return { ok: true };
  }

  /* ------------------------------------------------------------ vault cap */
  /**
   * Parent-only: change the family's total supply of Bucks. Raising the
   * cap mints the difference into the vault; lowering it is only allowed
   * down to the Bucks already out there (vault + every child's balance
   * and savings), and the excess comes out of the vault.
   */
  async function setVaultCap(newCap) {
    if (!ctx || !ctx.profile || ctx.profile.role === 'child') {
      return fail('Only a grown-up can change the vault max.');
    }
    newCap = Math.floor(Number(newCap) || 0);
    if (!newCap || newCap < 1) return fail('The vault max needs to be at least 1 DB.');
    var fid = familyId();
    var famState = await fetchFamilyState(fid);
    var outThere = famState.vault;
    for (var i = 0; i < (ctx.children || []).length; i++) {
      var cs = await fetchChildState(ctx.children[i].id);
      outThere += cs.balance + cs.savings;
    }
    if (newCap < outThere) {
      return fail('There are already ' + outThere + ' Bucks out there — the max can’t be lower than that.');
    }
    var newVault = famState.vault + (newCap - outThere);
    var res = await sb.from('family_state')
      .update({ vault: newVault, vault_cap: newCap }).eq('family_id', fid);
    if (res.error) return fail(res.error.message);
    return { ok: true, vault: newVault, cap: newCap };
  }

  /* ------------------------------------------------------------- utilities */
  /**
   * Settings "start over" for the economy: vault back to full (the
   * family's cap), every child's stash AND savings to 0, and requests /
   * progress / strikes / history cleared. Tasks, treats and profiles
   * are kept.
   */
  async function resetEconomy() {
    var fid = familyId();
    var famState = await fetchFamilyState(fid);
    await sb.from('spend_requests').delete().eq('family_id', fid); // lines cascade
    await sb.from('transactions').delete().eq('family_id', fid);
    for (var i = 0; i < (ctx.children || []).length; i++) {
      var childId = ctx.children[i].id;
      await sb.from('task_progress').delete().eq('child_id', childId);
      await sb.from('daily_state').delete().eq('child_id', childId);
      await setBalance(childId, 0);
      try { await saveChildState(childId, { savings: 0, interest_through: null }); } catch (e) {}
    }
    await setVault(fid, famState.vaultCap);
    return { ok: true };
  }

  /* -------------------------------------------------------------- realtime */
  /**
   * Subscribe to live changes relevant to the signed-in user; cb fires
   * whenever something changes and the page should refetch:
   *   - grown-ups: new/changed spend requests + profile changes (pending
   *     children) anywhere in the family,
   *   - child: their own requests being resolved + their own balance.
   * Pages ALSO refetch on window focus as a belt-and-braces fallback.
   * Returns an unsubscribe function.
   */
  function subscribe(cb) {
    if (!ctx || !ctx.profile) return function () {};
    var channels = [];
    if (ctx.profile.role === 'child') {
      var childId = ctx.profile.id;
      channels.push(
        sb.channel('dada-kid-' + childId)
          .on('postgres_changes',
            { event: '*', schema: 'public', table: 'spend_requests', filter: 'child_id=eq.' + childId }, cb)
          .on('postgres_changes',
            { event: '*', schema: 'public', table: 'child_state', filter: 'child_id=eq.' + childId }, cb)
          .subscribe()
      );
    } else if (ctx.profile.family_id) {
      var fid = ctx.profile.family_id;
      channels.push(
        sb.channel('dada-family-' + fid)
          .on('postgres_changes',
            { event: '*', schema: 'public', table: 'spend_requests', filter: 'family_id=eq.' + fid }, cb)
          .on('postgres_changes',
            { event: '*', schema: 'public', table: 'profiles', filter: 'family_id=eq.' + fid }, cb)
          .subscribe()
      );
    }
    return function unsubscribe() {
      channels.forEach(function (ch) { sb.removeChannel(ch); });
    };
  }

  /* ------------------------------------------------------------ public API */
  var Store = {
    VAULT_CAP: VAULT_CAP,
    MAX_STRIKES: MAX_STRIKES,
    SAVING_GOAL: SAVING_GOAL,
    AVATARS: AVATARS,
    INTEREST_LABEL: INTEREST_LABEL,
    savingsRate: savingsRate,
    todayKey: todayKey,
    sb: sb,

    // auth + onboarding
    getSession: getSession,
    loadContext: loadContext,
    getContext: function () { return ctx; },
    setCurrentChild: function (id) { if (ctx) ctx.currentChildId = id; },
    signUpParent: signUpParent,
    signUpCoparent: signUpCoparent,
    signUpChild: signUpChild,
    finishSetupParent: finishSetupParent,
    finishSetupCoparent: finishSetupCoparent,
    finishSetupChild: finishSetupChild,
    signIn: signIn,
    signOut: signOut,
    changePassword: changePassword,

    // economy
    loadSnapshot: loadSnapshot,
    moveToSavings: function (childId, amount) { return moveSavings(childId, amount, 'in'); },
    moveFromSavings: function (childId, amount) { return moveSavings(childId, amount, 'out'); },
    updateMyProfile: updateMyProfile,
    setVaultCap: setVaultCap,
    earn: earn,
    unearn: unearn,
    addStrike: addStrike,
    resetStrikes: resetStrikes,
    createRequest: createRequest,
    listPendingRequests: listPendingRequests,
    countPendingRequests: countPendingRequests,
    approveRequest: approveRequest,
    denyRequest: denyRequest,

    // child link requests
    listPendingChildren: listPendingChildren,
    confirmChild: confirmChild,
    declineChild: declineChild,

    // catalog admin
    addTask: addTask,
    updateTask: updateTask,
    deleteTask: deleteTask,
    addSpendItem: addSpendItem,
    updateSpendItem: updateSpendItem,
    deleteSpendItem: deleteSpendItem,

    resetEconomy: resetEconomy,
    subscribe: subscribe
  };

  // Expose globally (plain script tag — no modules/build step by design).
  window.Store = Store;
})();
