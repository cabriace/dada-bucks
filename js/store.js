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
 *   - 9 PM Payday (Dec 13): task earnings reserve Bucks out of the vault
 *     into pending (not spendable, no per-task transaction). At/after
 *     9 PM family-local time the next load pays each unpaid day as ONE
 *     "Payday" transaction (lazy catch-up). Spends/gifts are their own
 *     transactions. Invariant: vault + pending + balances + savings = cap.
 *   - 3 strikes per day. On strike #3, today's PENDING is forfeited back
 *     to the vault (paid Bucks are never clawed back) and no further
 *     earning is allowed that day until a parent resets; resetting
 *     strikes RESTORES the forfeited pending (Dec 14, accidental
 *     strike case), so tasks can then be undone or earned again.
 *   - A child may have only ONE pending spend request at a time (the
 *     balance is "locked" for spending while one is pending). A request's
 *     total may not exceed the child's balance; per-item qty caps apply.
 *   - Approve → deduct from child, return to vault, record one spend
 *     transaction per line. Deny → discard, no balance change.
 *   - Payday / spend / gift / paid-undo create timestamped transactions.
 *
 * Accounts (see js/auth.js for the screens):
 *   - Parent sign-up creates a family + linking code and seeds it. The
 *     founding parent (role 'parent') is the family ADMIN.
 *   - Co-Parent / Child sign-up joins a family via the linking code and
 *     starts link_status 'pending': children need any grown-up's yes,
 *     co-parents need the ADMIN's yes (a leaked code alone grants nothing).
 *   - Email codes: if Supabase email confirmation is ON, sign-up pauses
 *     for the emailed 6-digit code; password reset accepts a code too
 *     (the reset LINK keeps working). See README dashboard steps.
 *
 * Multi-family v1 (Dec 11, 2026): a person can belong to several
 * families with a role per family (memberships table; a child has one
 * "pocket" — separate economy — per household). This folds into the
 * same Dec 10 migration: loadContext() probes dada_my_memberships();
 * while it is missing the client runs EXACTLY the single-family paths
 * below (ctx.multiFamily === false), and multi-family activates on the
 * first load after Cesar runs the one migration paste. Post-migration
 * every operation is scoped to ctx.activeFamilyId (the grown-up family
 * being managed, or the child's selected pocket) and RPCs receive
 * p_family_id; pre-migration no p_family_id is ever sent.
 *
 * NOTE on consistency (Dec 10, 2026 security pass): every mutation is
 * RPC-FIRST — it calls a security-definer Postgres function
 * (supabase/migration-2026-12-10-accounts-security.sql) that checks the
 * caller's role server-side and runs as one transaction with row locks.
 * Only when that RPC does not exist yet (migration not run) does the
 * client fall back to the original direct-write path, so the live app
 * works before AND after the migration. Business/permission errors from
 * an RPC are never masked by the fallback.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------ constants */
  var VAULT_CAP = 1000;
  var PASSWORD_MIN = 8; // for NEW sign-ups + password changes; existing passwords still sign in // default family supply; editable per family (family_state.vault_cap)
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
  var SESSION_EXPIRED = 'Your sign-in expired on this device — ' +
    'sign out, sign back in, and try again.';
  function errMsg(error, fallback) {
    // A stale/expired session makes PostgREST call RPCs as anon, which
    // Postgres refuses with 42501 "permission denied for function …".
    // That raw message reads like a database bug; translate it.
    if (error && (error.code === '42501' ||
        /permission denied for function/i.test(String(error.message || '')))) {
      return SESSION_EXPIRED;
    }
    return (error && error.message) ? error.message : fallback;
  }
  function nameFromEmail(email) {
    var part = String(email || '').split('@')[0].replace(/[._-]+/g, ' ').trim();
    return part ? part.charAt(0).toUpperCase() + part.slice(1) : 'Grown-up';
  }
  function normalizeEmail(email) { return String(email || '').trim().toLowerCase(); }
  function validEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
  }
  function normalizeCode(code) { return String(code || '').trim().toUpperCase().replace(/\s+/g, ''); }
  function validCode(code) { return /^[A-Z2-9]{6}$/.test(code) || /^[A-Z2-9]{8}$/.test(code); }
  function validNewPassword(password) {
    return String(password || '').length >= PASSWORD_MIN;
  }
  // The app's clean root URL, for auth email redirects (reset / email change).
  function appIndexUrl() {
    try {
      var url = new URL(window.location.href);
      url.hash = ''; url.search = '';
      url.pathname = url.pathname.replace(/(parent|kid|privacy|terms|index)(\.html)?$/, '');
      if (!/\/$/.test(url.pathname)) url.pathname += '/';
      return url.toString();
    } catch (e) {
      return 'https://dadabucks.com/';
    }
  }

  /* ------------------------------------------------------ RPC-first calls */
  // Returns { data } on success, { error } on a real RPC error, or
  // { missing: true } ONLY when the function does not exist yet
  // (security migration not run) — the sole fallback trigger.
  function isMissingRpc(error, name) {
    if (!error) return false;
    var msg = String(error.message || '');
    // Only THIS rpc being absent counts — an unrelated missing-function
    // error inside an RPC must surface, not trigger the fallback.
    if (msg.indexOf(name) === -1) return false;
    return error.code === 'PGRST202' || error.code === '42883' ||
           /could not find the function/i.test(msg) ||
           /function .* does not exist/i.test(msg);
  }
  var missingRpcs = {}; // per page-load; hard-refresh after the migration
  async function callRpc(name, args) {
    if (missingRpcs[name]) return { missing: true };
    var res = await sb.rpc(name, args || {});
    if (res.error) {
      if (isMissingRpc(res.error, name)) { missingRpcs[name] = true; return { missing: true }; }
      return { error: res.error };
    }
    return { data: res.data };
  }
  function isMultiCtx() { return !!(ctx && ctx.multiFamily); }
  // Role checks follow the ACTIVE membership post-migration (a person
  // can be admin in one family, co-parent in another, even a child in a
  // third); pre-migration they read the legacy profile, as before.
  function isParentCtx() {
    if (isMultiCtx()) {
      var m = ctx.activeMembership;
      return !!(m && m.role !== 'child' && m.link_status === 'active');
    }
    return !!(ctx && ctx.profile && ctx.profile.role !== 'child' &&
              ctx.profile.link_status === 'active');
  }
  function isAdminCtx() {
    if (isMultiCtx()) {
      var m = ctx.activeMembership;
      return !!(m && m.role === 'parent' && m.link_status === 'active');
    }
    return !!(ctx && ctx.profile && ctx.profile.role === 'parent' &&
              ctx.profile.link_status === 'active');
  }
  var MIGRATION_PENDING = 'The security update has not been applied yet, so this is not available. ' +
    'A grown-up needs to run the Dec 10 migration in the Supabase SQL Editor first (see README).';
  var MULTI_FAMILY_PENDING = 'Multi-family activates after the database update — ' +
    'a grown-up needs to run the migration in the Supabase SQL Editor first (see README). ' +
    'Until then Dada Bucks keeps working with your one family, exactly as today.';
  // Add p_family_id to an RPC call ONLY post-migration (the parameter
  // does not exist in the pre-migration function signatures).
  function famArgs(args, familyId) {
    var out = Object.assign({}, args || {});
    if (isMultiCtx()) {
      out.p_family_id = familyId || ctx.activeFamilyId || null;
    }
    return out;
  }
  // When multi-family is live the RPCs must exist; a missing one is a
  // contract break, so fail plainly instead of falling back to direct
  // writes against the new schema.
  function rpcMissingFail() { return fail(MIGRATION_PENDING); }
  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) {}
  }
  function activeFamilyKey(userId) { return 'dada-active-family:' + userId; }
  function activePocketKey(userId) { return 'dada-active-pocket:' + userId; }
  // Which view this page is showing ('parent' | 'child'); remembered so
  // context reloads inside a page keep the same active family/pocket
  // for people who hold both kinds of membership.
  var preferredView = null;

  /* ------------------------------------------------------ session context */
  // Populated by loadContext(): who is signed in, their profile, family,
  // and (for grown-ups) the family's active children.
  var ctx = null;

  async function getSession() {
    var res = await sb.auth.getSession();
    return res.data.session || null;
  }

  // A live session, refreshing once if the stored one has lapsed
  // (e.g. the tab sat open while accounts were switched in another
  // tab, which can invalidate the refresh token). Null = signed out;
  // callers must fail with SESSION_EXPIRED instead of letting the RPC
  // go out as anon and bounce off Postgres with "permission denied".
  async function ensureSession() {
    var session = await getSession();
    if (session) return session;
    try {
      var res = await sb.auth.refreshSession();
      return (res.data && res.data.session) || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Load (and cache) the signed-in context.
   * Returns null when signed out; { user, profile: null } when signed in
   * but onboarding never finished (e.g. email confirmation interrupted
   * sign-up) — auth.js shows a "finish setup" screen for that case.
   */
  // Probe for the multi-family schema. Deliberately NOT callRpc():
  // that caches missing functions per page-load, and loadContext must
  // re-probe so multi-family switches on after the migration runs.
  // Returns null pre-migration, else the memberships array:
  // [{family_id, name, role, link_status, pocket_label, linking_code}]
  // (name is null while pending; linking_code only for active grown-ups).
  async function probeMemberships() {
    var res = await sb.rpc('dada_my_memberships', {});
    if (res.error) {
      if (isMissingRpc(res.error, 'dada_my_memberships')) return null;
      throw new Error(res.error.message);
    }
    return Array.isArray(res.data) ? res.data : [];
  }

  function normalizeMembership(m) {
    return {
      family_id: m.family_id,
      name: m.name || null,
      role: m.role,
      link_status: m.link_status,
      pocket_label: m.pocket_label || null,
      linking_code: m.linking_code || null
    };
  }

  // A child's pockets: one per child membership. Pending pockets carry
  // no family name and no numbers — just "waiting".
  function pocketsFrom(memberships, activeFamilyId) {
    return memberships
      .filter(function (m) { return m.role === 'child'; })
      .map(function (m) {
        var active = m.link_status === 'active';
        return {
          familyId: m.family_id,
          name: active ? m.name : null,
          pocketLabel: m.pocket_label || null,
          label: active ? (m.pocket_label || m.name || 'My family') : null,
          linkStatus: m.link_status,
          selected: active && m.family_id === activeFamilyId,
          balance: null, savings: null, strikes: null,
          earnedToday: null, forfeited: false
        };
      });
  }

  // Post-migration member list for one family: memberships rows (RLS:
  // own + a grown-up sees their families' memberships) joined manually
  // with identity profiles. Returned rows look like legacy profiles
  // ({id, display_name, avatar, phone, role, link_status, family_id,
  // created_at = when they joined THIS family}).
  async function fetchMembersForFamily(fid, filter) {
    filter = filter || {};
    var q = sb.from('memberships').select('*').eq('family_id', fid);
    if (filter.role) q = q.eq('role', filter.role);
    if (filter.roles) q = q.in('role', filter.roles);
    if (filter.status) q = q.eq('link_status', filter.status);
    var res = await q.order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    var rows = res.data || [];
    var byId = {};
    if (rows.length) {
      var profRes = await sb.from('profiles').select('*')
        .in('id', rows.map(function (r) { return r.user_id; }));
      if (profRes.error) throw new Error(profRes.error.message);
      (profRes.data || []).forEach(function (pr) { byId[pr.id] = pr; });
    }
    return rows.map(function (m) {
      var prof = byId[m.user_id] || {};
      return Object.assign({}, prof, {
        id: m.user_id,
        family_id: m.family_id,
        role: m.role,
        link_status: m.link_status,
        pocket_label: m.pocket_label || null,
        created_at: m.created_at,
        membership_created_at: m.created_at
      });
    });
  }

  async function loadContext(opts) {
    if (opts && opts.view) preferredView = opts.view;
    var session = await getSession();
    if (!session) { ctx = null; return null; }

    var profRes = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
    if (profRes.error) throw new Error(profRes.error.message);
    var profile = profRes.data;

    var membershipsRaw = await probeMemberships();

    if (membershipsRaw === null) {
      /* ---- pre-migration: single-family, exactly as before ---- */
      if (!profile) {
        ctx = { user: session.user, profile: null, family: null, children: [],
                currentChildId: null, multiFamily: false, memberships: [],
                activeFamilyId: null, activeMembership: null, pockets: [] };
        return ctx;
      }
      var family = null;
      if (profile.family_id && profile.link_status === 'active') {
        var famRes = await sb.from('families').select('*').eq('id', profile.family_id).maybeSingle();
        if (!famRes.error) family = famRes.data;
      }
      var children = [];
      if (profile.role === 'child') {
        children = profile.link_status === 'active' ? [profile] : [];
      } else if (profile.family_id && profile.link_status === 'active') {
        var chRes = await sb.from('profiles')
          .select('*')
          .eq('family_id', profile.family_id)
          .eq('role', 'child')
          .eq('link_status', 'active')
          .order('created_at', { ascending: true });
        if (!chRes.error) children = chRes.data || [];
      }
      var legacyMembership = profile.family_id ? {
        family_id: profile.family_id,
        name: (family && family.name) || null,
        role: profile.role,
        link_status: profile.link_status,
        pocket_label: null,
        linking_code: (family && family.linking_code) || null
      } : null;
      ctx = {
        user: session.user,
        profile: profile,
        family: family,
        children: children,
        currentChildId: children.length ? children[0].id : null,
        multiFamily: false,
        memberships: legacyMembership ? [legacyMembership] : [],
        activeFamilyId: profile.family_id || null,
        activeMembership: legacyMembership,
        pockets: legacyMembership ? pocketsFrom([legacyMembership], profile.family_id) : []
      };
      return ctx;
    }

    /* ---- post-migration: memberships model ---- */
    var memberships = membershipsRaw.map(normalizeMembership);
    if (!profile && !memberships.length) {
      ctx = { user: session.user, profile: null, family: null, children: [],
              currentChildId: null, multiFamily: true, memberships: [],
              activeFamilyId: null, activeMembership: null, pockets: [] };
      return ctx;
    }
    var identity = profile || {
      id: session.user.id,
      display_name: nameFromEmail(session.user.email),
      avatar: null, phone: null
    };

    var active = memberships.filter(function (m) { return m.link_status === 'active'; });
    var grown = active.filter(function (m) { return m.role !== 'child'; });
    var kids = active.filter(function (m) { return m.role === 'child'; });
    var pending = memberships.filter(function (m) { return m.link_status === 'pending'; });

    // Pick the active family: the kid page works in the selected
    // pocket, the parent page in the selected grown-up family; each
    // choice persists per user and is validated against memberships.
    var pool, storeKey;
    if (preferredView === 'child' && kids.length) {
      pool = kids; storeKey = activePocketKey(session.user.id);
    } else if (grown.length) {
      pool = grown; storeKey = activeFamilyKey(session.user.id);
    } else if (kids.length) {
      pool = kids; storeKey = activePocketKey(session.user.id);
    } else {
      pool = pending; storeKey = null;
    }
    var storedId = storeKey ? storageGet(storeKey) : null;
    var activeMembership = null;
    pool.forEach(function (m) { if (m.family_id === storedId) activeMembership = m; });
    if (!activeMembership) activeMembership = pool.length ? pool[0] : null;
    var activeFamilyId = activeMembership ? activeMembership.family_id : null;

    var family2 = activeMembership ? {
      id: activeMembership.family_id,
      name: activeMembership.link_status === 'active' ? activeMembership.name : null,
      linking_code: activeMembership.linking_code || null
    } : null;
    // Fill name/code from the families row if the RPC left gaps
    // (grown-ups only; a child's name comes from the membership).
    if (activeMembership && activeMembership.role !== 'child' &&
        activeMembership.link_status === 'active' &&
        family2 && (!family2.name || !family2.linking_code)) {
      var famRes2 = await sb.from('families').select('*')
        .eq('id', activeFamilyId).maybeSingle();
      if (!famRes2.error && famRes2.data) {
        family2.name = family2.name || famRes2.data.name || null;
        family2.linking_code = family2.linking_code || famRes2.data.linking_code || null;
        activeMembership.name = activeMembership.name || family2.name;
        activeMembership.linking_code = activeMembership.linking_code || family2.linking_code;
      }
    }

    // ctx.profile is the identity, with role/link_status/family_id
    // synthesized from the ACTIVE membership so existing UI checks
    // keep meaning "in the family/pocket on screen".
    var synthProfile = Object.assign({}, identity, {
      role: activeMembership ? activeMembership.role : (identity.role || null),
      link_status: activeMembership ? activeMembership.link_status
                                    : (identity.link_status || null),
      family_id: activeFamilyId
    });

    var children2 = [];
    if (activeMembership && activeMembership.role !== 'child' &&
        activeMembership.link_status === 'active') {
      children2 = await fetchMembersForFamily(activeFamilyId,
        { role: 'child', status: 'active' });
    } else if (activeMembership && activeMembership.role === 'child' &&
               activeMembership.link_status === 'active') {
      children2 = [synthProfile];
    }

    ctx = {
      user: session.user,
      profile: synthProfile,
      identity: identity,
      family: family2,
      children: children2,
      currentChildId: children2.length ? children2[0].id : null,
      multiFamily: true,
      memberships: memberships,
      activeFamilyId: activeFamilyId,
      activeMembership: activeMembership,
      pockets: pocketsFrom(memberships, activeFamilyId)
    };
    return ctx;
  }

  function familyId() {
    if (!ctx) return null;
    return ctx.activeFamilyId ||
      (ctx.profile ? ctx.profile.family_id : null) || null;
  }

  /* ------------------------------------------------------------ sign-up */
  // Insert the starter vault + task list + treat list for a brand-new
  // family. Runs right after the founding parent's profile exists (RLS
  // resolves current_family_id() from that profile).
  // Catalog ownership (Dec 10 co-parent permissions): tasks/treats carry
  // created_by once the security migration adds the column. Until then
  // the column does not exist live, so inserts try stamping it and
  // quietly retry without it on a missing-column error only — and any
  // row with no creator stamp counts as admin-owned (see
  // checkCatalogOwnership), which is exactly right for the seeded lists.
  function isMissingCreatedBy(error) {
    if (!error) return false;
    var msg = String(error.message || '');
    return msg.indexOf('created_by') !== -1 &&
      (error.code === 'PGRST204' || error.code === '42703' ||
       /column/i.test(msg) || /schema cache/i.test(msg));
  }
  function stripCreatedBy(row) {
    var copy = Object.assign({}, row);
    delete copy.created_by;
    return copy;
  }
  async function insertCatalogRows(table, rows) {
    var res = await sb.from(table).insert(rows);
    if (res.error && isMissingCreatedBy(res.error)) {
      res = await sb.from(table).insert(rows.map(stripCreatedBy));
    }
    return res;
  }
  async function insertCatalogRow(table, row) {
    var res = await sb.from(table).insert(row).select().single();
    if (res.error && isMissingCreatedBy(res.error)) {
      res = await sb.from(table).insert(stripCreatedBy(row)).select().single();
    }
    return res;
  }

  async function seedFamily(fid, creatorId) {
    var vs = await sb.from('family_state').insert({ family_id: fid, vault: VAULT_CAP, vault_cap: VAULT_CAP });
    if (vs.error) return fail(errMsg(vs.error, 'Could not set up the vault.'));

    var taskRows = seedTasks().map(function (t, i) {
      return { family_id: fid, name: t.name, icon: t.icon, payout: t.payout, daily_max: t.daily_max, sort: i, created_by: creatorId || null };
    });
    var tr = await insertCatalogRows('tasks', taskRows);
    if (tr.error) return fail(errMsg(tr.error, 'Could not set up the task list.'));

    var itemRows = seedSpendItems().map(function (s) {
      return { family_id: fid, name: s.name, icon: s.icon, price: s.price, unit_label: s.unit_label, max_qty: s.max_qty, created_by: creatorId || null };
    });
    var ir = await insertCatalogRows('spend_items', itemRows);
    if (ir.error) return fail(errMsg(ir.error, 'Could not set up the shop.'));

    return { ok: true };
  }

  // Create the family + founding-parent profile for an already-signed-in
  // user (used by signUpParent and by the finish-setup fallback).
  async function createFamilyFor(user, role, phone, displayName, familyName) {
    var createArgs = {
      p_display_name: displayName || null, p_phone: phone || null
    };
    // Optional family name; only sent when given, so the pre-migration
    // signature is called exactly as before otherwise. The direct-write
    // fallback below ignores it (name is settable later in Settings).
    var cleanFamilyName = String(familyName || '').trim().slice(0, 60);
    if (cleanFamilyName) createArgs.p_name = cleanFamilyName;
    var rpc = await callRpc('dada_create_family', createArgs);
    if (!rpc.missing) {
      if (rpc.error) return fail(errMsg(rpc.error, 'Could not create your family.'));
      ctx = null;
      return { ok: true, code: rpc.data && rpc.data.code };
    }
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
      display_name: (displayName && String(displayName).trim().slice(0, 60)) || nameFromEmail(user.email),
      phone: phone || null,
      link_status: 'active'
    });
    if (profRes.error) return fail(errMsg(profRes.error, 'Could not save your profile.'));

    var seeded = await seedFamily(familyId, user.id);
    if (!seeded.ok) return seeded;
    ctx = null; // force a fresh context load
    return { ok: true, code: codeRes.data };
  }

  // Join an existing family (co-parent or child) for a signed-in user.
  async function joinFamilyFor(user, role, fields) {
    var code = normalizeCode(fields.code);
    if (!validCode(code)) {
      return fail('That linking code doesn’t look right — check it and try again.');
    }
    var rpc = await callRpc('dada_join_family', {
      p_code: code, p_role: role,
      p_display_name: fields.displayName || null,
      p_avatar: fields.avatar || null,
      p_phone: fields.phone || null
    });
    if (!rpc.missing) {
      if (rpc.error) return fail(errMsg(rpc.error, 'Could not join that family.'));
      if (rpc.data && rpc.data.ok === false) return fail(rpc.data.reason);
      ctx = null;
      return { ok: true };
    }
    var famRes = await sb.rpc('family_id_for_code', { p_code: code });
    if (famRes.error) return fail(errMsg(famRes.error, 'Could not check that linking code.'));
    if (!famRes.data) return fail('That linking code doesn’t look right — check it and try again.');

    var profRes = await sb.from('profiles').insert({
      id: user.id,
      family_id: famRes.data,
      role: role,
      display_name: (fields.displayName && String(fields.displayName).trim().slice(0, 60)) || nameFromEmail(user.email),
      avatar: fields.avatar || null,
      phone: fields.phone || null,
      link_status: 'pending'  // children AND co-parents wait for a yes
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
  function validateSignup(email, password) {
    if (!validEmail(email)) return fail('That email address doesn’t look right.');
    if (!validNewPassword(password)) {
      return fail('Your password needs at least ' + PASSWORD_MIN + ' characters.');
    }
    return null;
  }

  async function signUpParent(args) {
    var email = normalizeEmail(args.email);
    var invalid = validateSignup(email, args.password);
    if (invalid) return invalid;
    var res = await sb.auth.signUp({ email: email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true, email: email };
    return createFamilyFor(res.data.user, 'parent', args.phone, args.name, args.familyName);
  }

  /** Co-Parent sign-up: joins by linking code, PENDING until the family admin says yes. */
  async function signUpCoparent(args) {
    var email = normalizeEmail(args.email);
    var invalid = validateSignup(email, args.password);
    if (invalid) return invalid;
    var res = await sb.auth.signUp({ email: email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true, email: email };
    var joined = await joinFamilyFor(res.data.user, 'coparent',
      { code: args.code, phone: args.phone, displayName: args.name });
    if (!joined.ok) return joined;
    return { ok: true };
  }

  /**
   * Child sign-up: name + avatar + email + password + parent linking code.
   * The profile starts as 'pending' — a grown-up must confirm before the
   * child can use the app (see confirmMember).
   */
  async function signUpChild(args) {
    var email = normalizeEmail(args.email);
    var invalid = validateSignup(email, args.password);
    if (invalid) return invalid;
    var res = await sb.auth.signUp({ email: email, password: args.password });
    if (res.error) return fail(errMsg(res.error, 'Sign-up failed.'));
    if (!res.data.session) return { ok: true, needsEmailConfirm: true, email: email };
    var joined = await joinFamilyFor(res.data.user, 'child', {
      code: args.code, displayName: args.name, avatar: args.avatar
    });
    if (!joined.ok) return joined;
    return { ok: true };
  }

  /**
   * M5 dead end: post-migration a profile can exist with ZERO
   * memberships (removed from / declined by every family, account
   * kept). dada_create_family / dada_join_family refuse existing
   * profiles, so finish-setup for such a person must go through the
   * additional-family RPCs instead. A brand-new user (no profile yet)
   * still uses create/join-family, which create the profile.
   */
  async function existingProfileNoMemberships() {
    var c = await loadContext();
    return !!(c && c.multiFamily && c.profile &&
              !(c.memberships || []).length);
  }
  // The additional-family RPCs take no identity fields (the profile
  // already exists), so save the name/phone/avatar typed on the
  // finish-setup screen onto the profile first. Empty fields never
  // wipe what's already there.
  async function saveIdentityFromSetup(fields) {
    var patch = {};
    if (fields.displayName) patch.displayName = fields.displayName;
    if (fields.phone) patch.phone = fields.phone;
    if (fields.avatar) patch.avatar = fields.avatar;
    if (!Object.keys(patch).length) return { ok: true };
    return updateMyProfile(patch);
  }
  function defaultFamilyName(familyName, displayName) {
    var clean = String(familyName || '').trim().slice(0, 60);
    if (clean) return clean;
    var who = String(displayName || '').trim().slice(0, 45);
    return who ? who + "'s family" : 'My family';
  }

  /** Finish-setup fallbacks for a signed-in user with no profile yet
   *  (or, post-migration, a profile with zero memberships — see above). */
  async function finishSetupParent(name, phone, familyName) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    if (await existingProfileNoMemberships()) {
      var saved = await saveIdentityFromSetup(
        { displayName: name || null, phone: phone || null });
      if (!saved.ok) return saved;
      return createAdditionalFamily(defaultFamilyName(familyName, name));
    }
    return createFamilyFor(session.user, 'parent', phone || null, name || null, familyName || null);
  }
  async function finishSetupCoparent(code, name) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    if (await existingProfileNoMemberships()) {
      var saved = await saveIdentityFromSetup({ displayName: name || null });
      if (!saved.ok) return saved;
      return joinAdditionalFamily(code, 'coparent');
    }
    return joinFamilyFor(session.user, 'coparent', { code: code, displayName: name || null });
  }
  async function finishSetupChild(args) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    if (await existingProfileNoMemberships()) {
      var saved = await saveIdentityFromSetup(
        { displayName: args.name || null, avatar: args.avatar || null });
      if (!saved.ok) return saved;
      return joinAdditionalFamily(args.code, 'child');
    }
    return joinFamilyFor(session.user, 'child', {
      code: args.code, displayName: args.name, avatar: args.avatar
    });
  }

  async function signIn(email, password) {
    var res = await sb.auth.signInWithPassword(
      { email: normalizeEmail(email), password: password });
    if (res.error) return fail(errMsg(res.error, 'Sign-in failed.'));
    ctx = null;
    return { ok: true };
  }

  async function signOut() {
    await sb.auth.signOut();
    ctx = null;
    // No instant-redirect hint for the next (signed-out) open.
    try {
      window.localStorage.removeItem('dada-last-view');
      window.sessionStorage.removeItem('dada-boot-redirect');
    } catch (e) {}
  }

  /**
   * Change the signed-in user's password (Supabase updateUser — works
   * with any live session; no email round-trip). Used from the profile
   * editors on both pages, e.g. to replace a throwaway test password.
   */
  async function changePassword(newPassword, currentPassword) {
    newPassword = String(newPassword || '');
    if (!validNewPassword(newPassword)) {
      return fail('Your new password needs at least ' + PASSWORD_MIN + ' characters.');
    }
    // Settings (grown-up + kid, Dec 16) pass current password: verify via
    // reauth first. Only recovery flows call without it (email code/link).
    if (currentPassword != null) {
      var check = await reauth(currentPassword);
      if (!check.ok) return check;
    }
    var res = await sb.auth.updateUser({ password: newPassword });
    if (res.error) return fail(errMsg(res.error, 'Could not change your password.'));
    return { ok: true };
  }

  /**
   * Forgot password: ask Supabase to email a recovery code (and link,
   * if the template includes one) — auth.js offers code entry first and
   * the link landing keeps working. Always reports success so the form
   * cannot be used to probe which emails have accounts. NOTE: delivery
   * depends on Supabase Auth email settings — the built-in sender is
   * rate-limited and team-only; production needs custom SMTP and the
   * {{ .Token }} template variable (see README dashboard steps).
   */
  async function requestPasswordReset(email) {
    email = normalizeEmail(email);
    if (!validEmail(email)) return fail('That email address doesn’t look right.');
    try {
      await sb.auth.resetPasswordForEmail(email, { redirectTo: appIndexUrl() });
    } catch (e) { /* generic response either way */ }
    return { ok: true };
  }

  /* ------------------------------------------------------ email codes */
  // Sign-up confirmation + password reset by emailed code (Mr Cesar's
  // Dec 10 direction). These only come into play when the Supabase
  // dashboard has Confirm email ON and the email templates include
  // {{ .Token }}; with confirmation OFF, sign-up never pauses here.
  function normalizeOtp(code) { return String(code || '').replace(/\D/g, ''); }
  function otpError(error, fallback) {
    var msg = String((error && error.message) || '');
    if (/expired|invalid|token|otp/i.test(msg)) {
      return 'That code is wrong or has expired — check the email and try again, or resend a fresh code.';
    }
    if (/rate|too many|security purposes/i.test(msg)) {
      return 'Too many tries just now — wait a minute, then resend a fresh code.';
    }
    return msg || fallback;
  }

  /** Verify the sign-up confirmation code; on success a session exists. */
  async function verifySignupCode(email, code) {
    email = normalizeEmail(email);
    code = normalizeOtp(code);
    if (!validEmail(email)) return fail('That email address doesn’t look right.');
    if (code.length < 6 || code.length > 10) {
      return fail('Type the 6-digit code from the email.');
    }
    var res = await sb.auth.verifyOtp({ email: email, token: code, type: 'signup' });
    if (res.error) return fail(otpError(res.error, 'Could not check that code.'));
    ctx = null;
    return { ok: true, user: res.data && res.data.user };
  }

  /** Resend the sign-up confirmation code. */
  async function resendSignupCode(email) {
    email = normalizeEmail(email);
    if (!validEmail(email)) return fail('That email address doesn’t look right.');
    var res = await sb.auth.resend({
      type: 'signup', email: email,
      options: { emailRedirectTo: appIndexUrl() }
    });
    if (res.error) return fail(otpError(res.error, 'Could not resend the code.'));
    return { ok: true };
  }

  /**
   * Finish onboarding after the email code verified (or a confirmation
   * link landed): run the create/join captured at sign-up. The intent
   * never contains the password. kind: 'parent' | 'coparent' | 'child'.
   */
  async function completeSignupIntent(intent) {
    var session = await getSession();
    if (!session) return fail('You are signed out — sign in to finish setting up.');
    var existing = await loadContext();
    if (existing && existing.profile &&
        (!existing.multiFamily || (existing.memberships || []).length)) {
      return { ok: true, alreadySetUp: true, profile: existing.profile, context: existing };
    }
    // Profile exists but zero memberships (see M5 note at finishSetup):
    // create/join-family would refuse the existing profile.
    if (existing && existing.multiFamily && existing.profile) {
      if (!intent || intent.kind === 'parent') {
        var savedP = await saveIdentityFromSetup(
          { displayName: intent && intent.name, phone: intent && intent.phone });
        if (!savedP.ok) return savedP;
        return createAdditionalFamily(defaultFamilyName(
          intent && intent.familyName, intent && intent.name));
      }
      if (intent.kind === 'coparent') {
        var savedCo = await saveIdentityFromSetup(
          { displayName: intent.name, phone: intent.phone });
        if (!savedCo.ok) return savedCo;
        var joinedAddCo = await joinAdditionalFamily(intent.code, 'coparent');
        if (!joinedAddCo.ok) return joinedAddCo;
        return { ok: true, pending: true, role: 'coparent' };
      }
      if (intent.kind === 'child') {
        var savedKid = await saveIdentityFromSetup(
          { displayName: intent.name, avatar: intent.avatar });
        if (!savedKid.ok) return savedKid;
        var joinedAddKid = await joinAdditionalFamily(intent.code, 'child');
        if (!joinedAddKid.ok) return joinedAddKid;
        return { ok: true, pending: true, role: 'child' };
      }
      return fail('Finish setting up your account first.');
    }
    if (!intent || intent.kind === 'parent') {
      return createFamilyFor(session.user, 'parent',
        intent && intent.phone, intent && intent.name, intent && intent.familyName);
    }
    if (intent.kind === 'coparent') {
      var joinedCo = await joinFamilyFor(session.user, 'coparent',
        { code: intent.code, phone: intent.phone, displayName: intent.name });
      if (!joinedCo.ok) return joinedCo;
      return { ok: true, pending: true, role: 'coparent' };
    }
    if (intent.kind === 'child') {
      var joinedKid = await joinFamilyFor(session.user, 'child',
        { code: intent.code, displayName: intent.name, avatar: intent.avatar });
      if (!joinedKid.ok) return joinedKid;
      return { ok: true, pending: true, role: 'child' };
    }
    return fail('Finish setting up your account first.');
  }

  /**
   * Password reset by code: verify the recovery code, then set the new
   * password on the session it creates. verified:true on a password-set
   * failure lets the UI fall back to the set-password screen.
   */
  async function resetPasswordWithCode(email, code, newPassword) {
    email = normalizeEmail(email);
    code = normalizeOtp(code);
    if (!validEmail(email)) return fail('That email address doesn’t look right.');
    if (code.length < 6 || code.length > 10) {
      return fail('Type the 6-digit code from the email.');
    }
    if (!validNewPassword(newPassword)) {
      return fail('Your new password needs at least ' + PASSWORD_MIN + ' characters.');
    }
    var res = await sb.auth.verifyOtp({ email: email, token: code, type: 'recovery' });
    if (res.error) return fail(otpError(res.error, 'Could not check that code.'));
    ctx = null;
    var changed = await changePassword(newPassword);
    if (!changed.ok) {
      return { ok: false, verified: true, reason: changed.reason };
    }
    return { ok: true };
  }

  /**
   * Change the signed-in user's email. Supabase emails confirmation
   * link(s); the address only changes once they are clicked. Same
   * delivery caveat as password reset (custom SMTP for production).
   */
  async function changeEmail(newEmail, currentPassword) {
    newEmail = normalizeEmail(newEmail);
    if (!validEmail(newEmail)) return fail('That email address doesn’t look right.');
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    if (normalizeEmail(session.user.email) === newEmail) {
      return fail('That is already your email address.');
    }
    // Email change requires current password (Dec 16), same as password change.
    if (currentPassword != null) {
      var check = await reauth(currentPassword);
      if (!check.ok) return check;
    }
    var res = await sb.auth.updateUser(
      { email: newEmail }, { emailRedirectTo: appIndexUrl() });
    if (res.error) return fail(errMsg(res.error, 'Could not start the email change.'));
    return { ok: true };
  }

  /** Subscribe to auth events (PASSWORD_RECOVERY etc.). Returns unsubscribe. */
  function onAuthChange(cb) {
    var sub = sb.auth.onAuthStateChange(function (event, session) { cb(event, session); });
    return function () {
      if (sub && sub.data && sub.data.subscription) sub.data.subscription.unsubscribe();
    };
  }

  /** Grown-up only: mint a fresh linking code for the ACTIVE family. */
  async function rotateLinkingCode() {
    if (!isParentCtx()) {
      return fail('Only a grown-up can change the linking code.');
    }
    var rpc = await callRpc('dada_rotate_linking_code', famArgs({}));
    if (rpc.missing) return fail(MIGRATION_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not make a new linking code.'));
    var code = rpc.data && rpc.data.code;
    if (code) {
      if (ctx.family) ctx.family.linking_code = code;
      if (ctx.activeMembership) ctx.activeMembership.linking_code = code;
      (ctx.memberships || []).forEach(function (m) {
        if (m.family_id === ctx.activeFamilyId) m.linking_code = code;
      });
    }
    return { ok: true, code: code };
  }

  async function reauth(password) {
    var session = await getSession();
    if (!session) return fail('You are signed out.');
    if (!password) return fail('Type your password to confirm.');
    var res = await sb.auth.signInWithPassword(
      { email: session.user.email, password: password });
    if (res.error) return fail('That password doesn’t match — nothing was changed.');
    return { ok: true };
  }

  /**
   * Delete the signed-in grown-up's own account (password re-checked
   * first). Server-side guard: refused while other family members are
   * linked to a founding parent, or while kids would be left with no
   * grown-up. Needs the security migration; fails plainly before it.
   */
  async function deleteMyAccount(password) {
    var check = await reauth(password);
    if (!check.ok) return check;
    // Account-level (guards span ALL the person's families), so no
    // p_family_id here even post-migration.
    var rpc = await callRpc('dada_delete_my_account', {});
    if (rpc.missing) return fail(MIGRATION_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not delete this account.'));
    try { await sb.auth.signOut(); } catch (e) {}
    ctx = null;
    // No instant-redirect hint for the next (signed-out) open.
    try {
      window.localStorage.removeItem('dada-last-view');
      window.sessionStorage.removeItem('dada-boot-redirect');
    } catch (e) {}
    return { ok: true };
  }

  /**
   * Remove a member from the ACTIVE family (password re-checked).
   * Post-migration this is dada_remove_member: the person leaves THIS
   * family (child Bucks return to this vault); their account is
   * deleted only if they belong to no other family — the result's
   * removedAccount says which happened, for honest UI copy.
   * Pre-migration the legacy RPCs delete the account outright.
   * Co-parent removal stays admin-only either way.
   */
  async function removeMember(memberId, password, kind) {
    if (kind === 'child') {
      if (!isParentCtx()) {
        return fail('Only a grown-up can remove a child account.');
      }
    } else {
      if (!isAdminCtx()) {
        return fail('Only the family admin (the parent who created the family) can remove a co-parent.');
      }
      if (ctx.profile.id === memberId) {
        return fail('You cannot remove your own admin account here.');
      }
    }
    var check = await reauth(password);
    if (!check.ok) return check;
    if (isMultiCtx()) {
      var rpc = await callRpc('dada_remove_member', {
        p_family_id: ctx.activeFamilyId, p_user_id: memberId
      });
      if (rpc.missing) return fail(MIGRATION_PENDING);
      if (rpc.error) return fail(errMsg(rpc.error, 'Could not remove that member.'));
      ctx = await loadContext();
      return { ok: true, suggestRotate: true,
               removedAccount: !!(rpc.data && rpc.data.removed_account) };
    }
    var legacy = kind === 'child'
      ? await callRpc('dada_delete_child_account', { p_child_id: memberId })
      : await callRpc('dada_remove_coparent', { p_member_id: memberId });
    if (legacy.missing) return fail(MIGRATION_PENDING);
    if (legacy.error) {
      return fail(errMsg(legacy.error, kind === 'child'
        ? 'Could not remove that child account.'
        : 'Could not remove that co-parent.'));
    }
    ctx = await loadContext();
    return { ok: true, suggestRotate: true, removedAccount: true };
  }

  /** Grown-up removes a child from the active family. */
  async function deleteChildAccount(childId, password) {
    return removeMember(childId, password, 'child');
  }

  /** Family ADMIN removes a co-parent from the active family. */
  async function removeCoparent(memberId, password) {
    return removeMember(memberId, password, 'coparent');
  }

  /* --------------------------------------------------- low-level readers */
  // False until a child_state row is seen WITH the savings column — i.e.
  // until the 2026-12-09 migration has been run. Savings moves check this
  // so the app degrades gracefully in the gap between deploy and migration.
  var savingsSchemaReady = false;
  // False until dada_payout_pending answers (Dec 13 repair pasted).
  // Earn/undo/strike/gift refuse plainly before that instead of using
  // the old instant-pay RPCs, so the model never mixes.
  var paydayReady = false;
  var PAYDAY_PENDING = 'Payday needs the small database update first — ' +
    'a grown-up pastes supabase/repair-2026-12-13-payday-gifts.sql in ' +
    'Supabase (SQL Editor → Run), then close/reopen the app.';

  // child_state / daily_state / task_progress gain family_id in the
  // multi-family migration (one row per child PER family). Reads add
  // the family filter only post-migration — pre-migration the column
  // may not exist and queries stay exactly as they were.
  async function fetchChildState(childId, familyId) {
    var q = sb.from('child_state').select('*').eq('child_id', childId);
    if (isMultiCtx()) q = q.eq('family_id', familyId || ctx.activeFamilyId);
    var res = await q.maybeSingle();
    if (res.error) throw new Error(res.error.message);
    var row = res.data || { child_id: childId, balance: 0 };
    if ('savings' in row) savingsSchemaReady = true;
    return {
      child_id: row.child_id || childId,
      family_id: row.family_id || familyId || null,
      balance: row.balance || 0,
      savings: row.savings || 0,
      interestThrough: row.interest_through || null
    };
  }

  /** Patch a child's state row (balance / savings / interest_through). */
  async function saveChildState(childId, patch, familyId) {
    var q = sb.from('child_state').update(patch).eq('child_id', childId);
    if (isMultiCtx()) q = q.eq('family_id', familyId || ctx.activeFamilyId);
    var res = await q;
    if (res.error) throw new Error(res.error.message);
  }

  async function fetchFamilyState(fid) {
    var res = await sb.from('family_state').select('*').eq('family_id', fid).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    var row = res.data || { family_id: fid, vault: VAULT_CAP };
    return { family_id: row.family_id || fid, vault: row.vault, vaultCap: row.vault_cap || VAULT_CAP };
  }

  async function fetchDaily(childId, day, familyId) {
    var q = sb.from('daily_state').select('*')
      .eq('child_id', childId).eq('day', day);
    if (isMultiCtx()) q = q.eq('family_id', familyId || ctx.activeFamilyId);
    var res = await q.maybeSingle();
    if (res.error) throw new Error(res.error.message);
    return res.data || { child_id: childId, family_id: familyId || null,
                         day: day, strikes: 0, earned_today: 0, pending: 0, forfeited: false };
  }

  async function saveDaily(daily) {
    var row = {
      child_id: daily.child_id, day: daily.day,
      strikes: daily.strikes, earned_today: daily.earned_today, forfeited: daily.forfeited
    };
    if (isMultiCtx()) row.family_id = daily.family_id || ctx.activeFamilyId;
    var res = await sb.from('daily_state').upsert(row,
      { onConflict: isMultiCtx() ? 'child_id,family_id,day' : 'child_id,day' });
    if (res.error) throw new Error(res.error.message);
  }

  async function setBalance(childId, balance, familyId) {
    var row = { child_id: childId, balance: balance };
    if (isMultiCtx()) row.family_id = familyId || ctx.activeFamilyId;
    var res = await sb.from('child_state').upsert(row,
      { onConflict: isMultiCtx() ? 'child_id,family_id' : 'child_id' });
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
      .eq('family_id', fid).eq('active', true)
      .order('sort', { ascending: true })
      .order('created_at', { ascending: true });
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
  async function fetchPendingRequest(childId, familyId) {
    var q = sb.from('spend_requests').select('*')
      .eq('child_id', childId).eq('status', 'pending');
    if (isMultiCtx()) q = q.eq('family_id', familyId || ctx.activeFamilyId);
    var res = await q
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
      familyId: req.family_id,
      status: req.status,
      resolvedAt: req.resolved_at ? new Date(req.resolved_at).getTime() : null,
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
  async function applyInterestDirect(childId, famId) {
    var fid = famId || familyId();
    if (!fid) return;
    try {
      var cs = await fetchChildState(childId, fid);
      var today = todayKey();
      if (!cs.interestThrough) {
        if (savingsSchemaReady) {
          await saveChildState(childId, { interest_through: today }, fid);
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
      await saveChildState(childId, { savings: savings, interest_through: today }, fid);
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
  async function moveSavingsDirect(childId, amount, direction, famId) {
    var fid = famId || familyId();
    amount = Math.floor(Number(amount) || 0);
    if (!savingsSchemaReady) {
      return fail('Savings is still being set up — try again in a minute!');
    }
    if (!amount || amount <= 0) return fail('Pick how many Bucks first!');
    if (ctx && ctx.profile && ctx.profile.role === 'child' && childId !== ctx.profile.id) {
      return fail('You can only move your own Bucks.');
    }
    var pending = await fetchPendingRequest(childId, fid);
    if (pending) return fail('Wait until a grown-up answers your spend request first!');

    var cs = await fetchChildState(childId, fid);
    if (direction === 'in') {
      if (amount > cs.balance) return fail('You only have ' + cs.balance + ' Bucks to save.');
      await saveChildState(childId, {
        balance: cs.balance - amount,
        savings: cs.savings + amount,
        interest_through: cs.interestThrough || todayKey()
      }, fid);
      await addTransaction(fid, childId, 'Put into savings 🐷', -amount);
    } else {
      if (amount > cs.savings) return fail('You only have ' + cs.savings + ' Bucks in savings.');
      await saveChildState(childId, {
        balance: cs.balance + amount,
        savings: cs.savings - amount
      }, fid);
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
  async function loadSnapshot(childId, famId) {
    var fid = famId || familyId();
    var day = todayKey();

    // Payday first (9 PM rule, lazy + catch-up), then savings interest,
    // so every number below is fresh.
    await payoutPending(childId, fid);
    await applyInterest(childId, fid);

    var childProfile = null;
    if (fid === (ctx && ctx.activeFamilyId)) {
      (ctx.children || []).forEach(function (c) { if (c.id === childId) childProfile = c; });
    }
    if (!childProfile && ctx && ctx.profile && ctx.profile.id === childId) {
      childProfile = ctx.profile;
    }
    if (!childProfile) {
      var pRes = await sb.from('profiles').select('*').eq('id', childId).maybeSingle();
      if (pRes.error) throw new Error(pRes.error.message);
      childProfile = pRes.data;
    }

    var progQ = sb.from('task_progress').select('*').eq('child_id', childId).eq('day', day);
    var txQ = sb.from('transactions').select('*').eq('child_id', childId);
    var interestQ = sb.from('transactions').select('amount').eq('child_id', childId)
      .eq('label', INTEREST_LABEL);
    if (isMultiCtx()) {
      progQ = progQ.eq('family_id', fid);
      txQ = txQ.eq('family_id', fid);
      interestQ = interestQ.eq('family_id', fid);
    }
    var results = await Promise.all([
      fetchFamilyState(fid),
      fetchChildState(childId, fid),
      fetchTasks(fid),
      fetchSpendItems(fid),
      progQ,
      fetchDaily(childId, day, fid),
      fetchPendingRequest(childId, fid),
      txQ.order('created_at', { ascending: false }).limit(50),
      interestQ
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

    var famName = null;
    (ctx.memberships || []).forEach(function (m) {
      if (m.family_id === fid) famName = m.name;
    });
    if (!famName && ctx.family && ctx.family.id === fid) famName = ctx.family.name;

    return {
      familyId: fid,
      familyName: famName,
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
        return {
          id: t.id, name: t.name, icon: t.icon, payout: t.payout, max: t.daily_max,
          createdBy: t.created_by || null,
          mine: !!(t.created_by && ctx.profile && t.created_by === ctx.profile.id),
          canEdit: isAdminCtx() || !!(t.created_by && ctx.profile && t.created_by === ctx.profile.id)
        };
      }),
      spendItems: items.map(function (s) {
        return {
          id: s.id, name: s.name, icon: s.icon, price: s.price, unit: s.unit_label, maxQty: s.max_qty,
          createdBy: s.created_by || null,
          mine: !!(s.created_by && ctx.profile && s.created_by === ctx.profile.id),
          canEdit: isAdminCtx() || !!(s.created_by && ctx.profile && s.created_by === ctx.profile.id)
        };
      }),
      progress: { counts: counts },
      paydayReady: paydayReady,
      day: { strikes: daily.strikes, earnedToday: daily.earned_today,
             pending: daily.pending || 0, paidOut: !!daily.paid_out,
             forfeited: daily.forfeited,
             forfeitedAmount: daily.forfeited_amount || 0 },
      pendingRequest: pending,
      transactions: (txRes.data || []).map(function (tx) {
        return { id: tx.id, ts: new Date(tx.created_at).getTime(), label: tx.label,
                   amount: tx.amount, kind: tx.kind || null, familyId: tx.family_id || fid };
      })
    };
  }

  /* ---------------------------------------------------------------- EARN */
  /**
   * Record one completion of a task for a child: pay FROM the vault.
   * Rejected when: the day was forfeited (strike 3), the task hit its
   * daily max, or the vault can't cover the payout.
   */
  async function earnDirect(childId, taskId) {
    var fid = familyId();
    var day = todayKey();

    var taskRes = await sb.from('tasks').select('*').eq('id', taskId).maybeSingle();
    if (taskRes.error) return fail(taskRes.error.message);
    var task = taskRes.data;
    if (!task) return fail('Task not found.');

    var daily = await fetchDaily(childId, day, fid);
    if (daily.forfeited || daily.strikes >= MAX_STRIKES) {
      return fail('No more earning today — 3 strikes. A grown-up can reset strikes.');
    }

    var progQ = sb.from('task_progress').select('*')
      .eq('child_id', childId).eq('task_id', taskId).eq('day', day);
    if (isMultiCtx()) progQ = progQ.eq('family_id', fid);
    var progRes = await progQ.maybeSingle();
    if (progRes.error) return fail(progRes.error.message);
    var count = progRes.data ? progRes.data.count : 0;
    if (count >= task.daily_max) return fail('All done for today! 🎉');

    var famState = await fetchFamilyState(fid);
    if (famState.vault < task.payout) return fail('The vault is empty!');
    var childState = await fetchChildState(childId, fid);

    var progRow = { child_id: childId, task_id: taskId, day: day, count: count + 1 };
    if (isMultiCtx()) progRow.family_id = fid;
    var up = await sb.from('task_progress').upsert(progRow,
      { onConflict: 'child_id,task_id,day' });
    if (up.error) return fail(up.error.message);
    await setVault(fid, famState.vault - task.payout);
    await setBalance(childId, childState.balance + task.payout, fid);
    daily.family_id = fid;
    daily.earned_today += task.payout;
    await saveDaily(daily);
    await addTransaction(fid, childId, task.name, task.payout);
    return { ok: true, payout: task.payout };
  }

  /** Parent undo of one completion (the small "–" button). */
  async function unearnDirect(childId, taskId) {
    var fid = familyId();
    var day = todayKey();

    var taskRes = await sb.from('tasks').select('*').eq('id', taskId).maybeSingle();
    if (taskRes.error) return fail(taskRes.error.message);
    var task = taskRes.data;
    if (!task) return fail('Task not found.');

    var dailyCheck = await fetchDaily(childId, day, fid);
    if (dailyCheck.forfeited) {
      return fail('Today’s earnings were already forfeited — nothing to undo.');
    }
    var progQ = sb.from('task_progress').select('*')
      .eq('child_id', childId).eq('task_id', taskId).eq('day', day);
    if (isMultiCtx()) progQ = progQ.eq('family_id', fid);
    var progRes = await progQ.maybeSingle();
    if (progRes.error) return fail(progRes.error.message);
    var count = progRes.data ? progRes.data.count : 0;
    if (count <= 0) return fail('Nothing to undo.');

    var childState = await fetchChildState(childId, fid);
    if (childState.balance < task.payout) {
      return fail('Those Bucks were already spent — cannot undo.');
    }
    var famState = await fetchFamilyState(fid);
    var daily = await fetchDaily(childId, day, fid);

    var progRow = { child_id: childId, task_id: taskId, day: day, count: count - 1 };
    if (isMultiCtx()) progRow.family_id = fid;
    var up = await sb.from('task_progress').upsert(progRow,
      { onConflict: 'child_id,task_id,day' });
    if (up.error) return fail(up.error.message);
    await setVault(fid, famState.vault + task.payout);
    await setBalance(childId, childState.balance - task.payout, fid);
    daily.family_id = fid;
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
  async function addStrikeDirect(childId) {
    var fid = familyId();
    var day = todayKey();
    var daily = await fetchDaily(childId, day, fid);
    daily.family_id = fid;
    if (daily.strikes >= MAX_STRIKES) return fail('Already at 3 strikes today.');
    daily.strikes += 1;

    var forfeitedAmount = 0;
    if (daily.strikes >= MAX_STRIKES && !daily.forfeited) {
      var childState = await fetchChildState(childId, fid);
      var famState = await fetchFamilyState(fid);
      forfeitedAmount = Math.min(daily.earned_today, childState.balance);
      if (forfeitedAmount > 0) {
        await setBalance(childId, childState.balance - forfeitedAmount, fid);
        await setVault(fid, famState.vault + forfeitedAmount);
        await addTransaction(fid, childId, "Strike 3 — today's earnings forfeited", -forfeitedAmount);
      }
      daily.forfeited = true;
      daily.earned_today = Math.max(0, daily.earned_today - forfeitedAmount);
    }
    await saveDaily(daily);
    return { ok: true, strikes: daily.strikes, forfeitedAmount: forfeitedAmount };
  }

  /**
   * Parent reset: strikes back to 0, earning re-enabled, and any
   * forfeited pending restored from the vault (Dec 14 rule). Direct
   * fallback (pre-RPC databases): best-effort with the columns that
   * exist; the RPC path is authoritative.
   */
  async function resetStrikesDirect(childId) {
    var fid = familyId();
    var daily = await fetchDaily(childId, todayKey(), fid);
    daily.family_id = fid;
    var owed = daily.forfeited_amount || 0;
    var restored = 0;
    if (owed > 0) {
      var famState = await fetchFamilyState(fid);
      restored = Math.min(owed, Math.max(0, famState.vault || 0));
      if (restored > 0) await setVault(fid, famState.vault - restored);
    }
    daily.strikes = 0;
    daily.forfeited = false;
    daily.pending = (daily.pending || 0) + restored;
    daily.earned_today = (daily.earned_today || 0) + restored;
    daily.forfeited_amount = owed - restored;
    var row = {
      child_id: daily.child_id, day: daily.day, strikes: 0,
      earned_today: daily.earned_today, forfeited: false,
      pending: daily.pending, forfeited_amount: daily.forfeited_amount
    };
    if (isMultiCtx()) row.family_id = fid;
    var res = await sb.from('daily_state').upsert(row,
      { onConflict: isMultiCtx() ? 'child_id,family_id,day' : 'child_id,day' });
    if (res.error) {
      // Older database without pending/forfeited_amount columns:
      // fall back to the plain strike reset.
      await saveDaily(daily);
      return { ok: true, restoredAmount: 0 };
    }
    return { ok: true, restoredAmount: restored };
  }

  /* ---------------------------------------------------------------- SPEND */
  /**
   * Child checks out: build ONE pending spend request from cart lines
   * [{ itemId, qty }]. Only callable as the signed-in child (the request
   * is created for ctx.profile). Total may not exceed the balance.
   */
  async function createRequestDirect(lines) {
    var fid = familyId();
    var childId = ctx && ctx.profile ? ctx.profile.id : null;
    if (!childId) return fail('You are signed out.');

    var existing = await fetchPendingRequest(childId, fid);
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

    var childState = await fetchChildState(childId, fid);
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

  /**
   * The signed-in child's own recent spend requests across ALL their
   * pockets, lightweight (no lines) — kid.js polls this on every
   * realtime refresh to spot pending -> approved/denied transitions
   * for the decision pop-up. RLS already scopes rows to their own.
   */
  async function loadMyRequestStatuses() {
    if (!ctx || !ctx.profile) return [];
    var res = await sb.from('spend_requests')
      .select('id, family_id, child_id, status, created_at, resolved_at')
      .eq('child_id', ctx.profile.id)
      .order('created_at', { ascending: false }).limit(30);
    if (res.error) throw new Error(res.error.message);
    return (res.data || []).map(function (r) {
      return {
        id: r.id, familyId: r.family_id, childId: r.child_id, status: r.status,
        createdAt: new Date(r.created_at).getTime(),
        resolvedAt: r.resolved_at ? new Date(r.resolved_at).getTime() : null
      };
    });
  }

  /** One of the signed-in child's own requests, hydrated with lines. */
  async function loadMyRequestDetails(requestId) {
    if (!ctx || !ctx.profile) return null;
    var res = await sb.from('spend_requests').select('*')
      .eq('id', requestId).eq('child_id', ctx.profile.id).maybeSingle();
    if (res.error) throw new Error(res.error.message);
    if (!res.data) return null;
    return hydrateRequest(res.data);
  }

  /** All pending spend requests in the family, with child info + lines. */
  async function listPendingRequests() {
    var fid = familyId();
    var res = await sb.from('spend_requests').select('*')
      .eq('family_id', fid).eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);

    var childById = {};
    if (isMultiCtx()) {
      var members = await fetchMembersForFamily(fid, { role: 'child' });
      members.forEach(function (p) { childById[p.id] = p; });
    } else {
      var profRes = await sb.from('profiles').select('*').eq('family_id', fid).eq('role', 'child');
      if (!profRes.error) (profRes.data || []).forEach(function (p) { childById[p.id] = p; });
    }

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
  async function approveRequestDirect(requestId) {
    var fid = familyId(); // refined from the request row below
    var reqRes = await sb.from('spend_requests').select('*').eq('id', requestId).maybeSingle();
    if (reqRes.error) return fail(reqRes.error.message);
    var req = reqRes.data;
    if (!req || req.status !== 'pending') return fail('No pending request.');

    fid = req.family_id || fid;
    var hydrated = await hydrateRequest(req);
    var childState = await fetchChildState(req.child_id, fid);
    if (hydrated.total > childState.balance) {
      return fail('Balance changed — not enough Bucks to approve this.');
    }
    var famState = await fetchFamilyState(fid);

    await setBalance(req.child_id, childState.balance - hydrated.total, fid);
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
  async function denyRequestDirect(requestId) {
    var reqRes = await sb.from('spend_requests').select('*').eq('id', requestId).maybeSingle();
    if (reqRes.error) return fail(reqRes.error.message);
    if (!reqRes.data || reqRes.data.status !== 'pending') return fail('No pending request.');
    var up = await sb.from('spend_requests')
      .update({ status: 'denied', resolved_at: new Date().toISOString() })
      .eq('id', requestId);
    if (up.error) return fail(up.error.message);
    return { ok: true };
  }

  /* --------------------------------------------------- family members */
  /** Everyone in the ACTIVE family (grown-up view). */
  async function listFamilyMembers() {
    if (!isParentCtx()) return [];
    if (isMultiCtx()) return fetchMembersForFamily(ctx.activeFamilyId, {});
    var res = await sb.from('profiles').select('*')
      .eq('family_id', familyId())
      .order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    return res.data || [];
  }

  /** Pending link requests in the ACTIVE family: children AND co-parents. */
  async function listPendingMembers() {
    if (!isParentCtx()) return [];
    if (isMultiCtx()) {
      return fetchMembersForFamily(ctx.activeFamilyId,
        { roles: ['child', 'coparent'], status: 'pending' });
    }
    var res = await sb.from('profiles').select('*')
      .eq('family_id', familyId()).eq('link_status', 'pending')
      .in('role', ['child', 'coparent'])
      .order('created_at', { ascending: true });
    if (res.error) throw new Error(res.error.message);
    return res.data || [];
  }

  /** Back-compat: pending children only. */
  async function listPendingChildren() {
    var all = await listPendingMembers();
    return all.filter(function (m) { return m.role === 'child'; });
  }

  // Approver rule, enforced again server-side in the RPC: children need
  // any active grown-up; co-parents need the family ADMIN, so a leaked
  // linking code can never quietly add another grown-up.
  function canDecideLink(target) {
    if (!isParentCtx() || !target) return false;
    if (target.role === 'child') return true;
    if (target.role === 'coparent') return isAdminCtx();
    return false;
  }

  async function fetchPendingMember(memberId) {
    if (isMultiCtx()) {
      var members = await fetchMembersForFamily(ctx.activeFamilyId,
        { roles: ['child', 'coparent'], status: 'pending' });
      var found = null;
      members.forEach(function (m) { if (m.id === memberId) found = m; });
      return found;
    }
    var check = await sb.from('profiles').select('*').eq('id', memberId).maybeSingle();
    if (check.error || !check.data || check.data.link_status !== 'pending' ||
        check.data.family_id !== familyId() ||
        (check.data.role !== 'child' && check.data.role !== 'coparent')) {
      return null;
    }
    return check.data;
  }

  /** Confirm a pending member (pre-migration direct path). */
  async function confirmMemberDirect(memberId) {
    var target = await fetchPendingMember(memberId);
    if (!target) return fail('That link request is no longer waiting.');
    if (!canDecideLink(target)) {
      return fail(target.role === 'coparent'
        ? 'Only the family admin can approve a co-parent.'
        : 'Only a grown-up can confirm a link request.');
    }
    var up = await sb.from('profiles')
      .update({ link_status: 'active' }).eq('id', memberId);
    if (up.error) return fail(up.error.message);
    if (target.role === 'child') {
      var cs = await sb.from('child_state')
        .upsert({ child_id: memberId, balance: 0 },
                { onConflict: 'child_id', ignoreDuplicates: true });
      if (cs.error) return fail(cs.error.message);
    }
    ctx = await loadContext();
    return { ok: true, role: target.role };
  }

  /**
   * Decline a pending member (pre-migration direct path): delete the
   * profile row. The auth account remains and would need the linking
   * code again to re-apply — and another yes. Documented in README.
   */
  async function declineMemberDirect(memberId) {
    var target = await fetchPendingMember(memberId);
    if (!target) return fail('That link request is no longer waiting.');
    if (!canDecideLink(target)) {
      return fail(target.role === 'coparent'
        ? 'Only the family admin can decline a co-parent.'
        : 'Only a grown-up can decline a link request.');
    }
    var del = await sb.from('profiles').delete().eq('id', memberId);
    if (del.error) return fail(del.error.message);
    return { ok: true, role: target.role };
  }

  /* --------------------------------------------------- task / treat admin */
  // Co-parent permissions: the admin can edit/delete every task/treat;
  // a co-parent only their OWN (created_by = them). No stamp (seeded
  // lists, anything created before the migration adds the column, or a
  // creator who was later removed) counts as admin-owned. This Store
  // guard holds pre-migration; the migration's RPCs enforce the same
  // rule server-side, where raw API calls can't bypass it.
  async function checkCatalogOwnership(table, id, kind) {
    if (isAdminCtx()) return { ok: true };
    var res = await sb.from(table).select('*')
      .eq('id', id).eq('family_id', familyId()).maybeSingle();
    if (res.error) return fail(res.error.message);
    if (!res.data) return fail(kind === 'task' ? 'Task not found.' : 'Treat not found.');
    if (res.data.created_by && ctx.profile && res.data.created_by === ctx.profile.id) {
      return { ok: true };
    }
    return fail('Only the grown-up who made that ' + kind +
      ' (or the family admin) can change or delete it — ask them, or add your own below.');
  }

  async function addTaskDirect(name, icon, payout, max) {
    name = String(name || '').trim().slice(0, 80);
    payout = Math.max(1, Math.floor(Number(payout) || 0));
    max = Math.max(1, Math.floor(Number(max) || 0));
    if (!name || !payout || !max) return fail('A task needs a name, payout and daily max.');
    var existing = await fetchTasks(familyId());
    var res = await insertCatalogRow('tasks', {
      family_id: familyId(), name: name,
      icon: String(icon || '⭐').trim().slice(0, 16) || '⭐',
      payout: payout, daily_max: max,
      sort: existing.reduce(function (m, t) { return Math.max(m, (t.sort || 0) + 1); }, 0),
      created_by: ctx.profile ? ctx.profile.id : null
    });
    if (res.error) return fail(res.error.message);
    return { ok: true, task: res.data };
  }

  async function updateTaskDirect(id, patch) {
    var update = {};
    if (patch.name != null && String(patch.name).trim()) update.name = String(patch.name).trim();
    if (patch.icon != null && String(patch.icon).trim()) update.icon = String(patch.icon).trim();
    if (patch.payout != null) update.payout = Math.max(1, Math.floor(Number(patch.payout) || 1));
    if (patch.max != null) update.daily_max = Math.max(1, Math.floor(Number(patch.max) || 1));
    var res = await sb.from('tasks').update(update).eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  async function deleteTaskDirect(id) {
    var res = await sb.from('tasks').update({ active: false }).eq('id', id);
    if (res.error) return fail(res.error.message);
    return { ok: true };
  }

  async function addSpendItemDirect(name, icon, price, unit, maxQty) {
    name = String(name || '').trim().slice(0, 80);
    price = Math.max(1, Math.floor(Number(price) || 0));
    if (!name || !price) return fail('A treat needs a name and a price.');
    var mq = (maxQty === '' || maxQty == null) ? null : Math.max(1, Math.floor(Number(maxQty) || 1));
    var res = await insertCatalogRow('spend_items', {
      family_id: familyId(), name: name,
      icon: String(icon || '🎁').trim().slice(0, 16) || '🎁',
      price: price, unit_label: String(unit || 'each').trim().slice(0, 30) || 'each', max_qty: mq,
      created_by: ctx.profile ? ctx.profile.id : null
    });
    if (res.error) return fail(res.error.message);
    return { ok: true, item: res.data };
  }

  async function updateSpendItemDirect(id, patch) {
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

  async function deleteSpendItemDirect(id) {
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
      var avatar = String(patch.avatar).trim();
      if (AVATARS.indexOf(avatar) === -1) return fail('Pick one of the avatar pictures.');
      update.avatar = avatar;
    }
    if (!Object.keys(update).length) return fail('Nothing to save.');
    var res = await sb.from('profiles').update(update).eq('id', ctx.user.id);
    if (res.error) return fail(res.error.message);
    if (ctx.profile) Object.assign(ctx.profile, update);
    if (ctx.identity) Object.assign(ctx.identity, update);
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
  async function setVaultCapDirect(newCap) {
    if (!isAdminCtx()) {
      return fail('Only the family admin can change the vault max — ask them if it needs changing.');
    }
    newCap = Math.floor(Number(newCap) || 0);
    if (!newCap || newCap < 1) return fail('The vault max needs to be at least 1 DB.');
    var fid = familyId();
    var famState = await fetchFamilyState(fid);
    var outThere = famState.vault;
    for (var i = 0; i < (ctx.children || []).length; i++) {
      var cs = await fetchChildState(ctx.children[i].id, fid);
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
  async function resetEconomyDirect() {
    var fid = familyId();
    var famState = await fetchFamilyState(fid);
    await sb.from('spend_requests').delete().eq('family_id', fid); // lines cascade
    await sb.from('transactions').delete().eq('family_id', fid);
    for (var i = 0; i < (ctx.children || []).length; i++) {
      var childId = ctx.children[i].id;
      var progDel = sb.from('task_progress').delete().eq('child_id', childId);
      var dailyDel = sb.from('daily_state').delete().eq('child_id', childId);
      if (isMultiCtx()) {
        progDel = progDel.eq('family_id', fid);
        dailyDel = dailyDel.eq('family_id', fid);
      }
      await progDel;
      await dailyDel;
      await setBalance(childId, 0, fid);
      try { await saveChildState(childId, { savings: 0, interest_through: null }, fid); } catch (e) {}
    }
    await setVault(fid, famState.vaultCap);
    return { ok: true };
  }

  /* -------------------------------------------------------------- realtime */
  /**
   * Subscribe to live changes relevant to the signed-in user; cb fires
   * (debounced, so one earn = several row events = one refetch) whenever
   * something changes and the page should refetch. Dec 11 instant
   * updates: strikes/task counts (daily_state/task_progress), vault
   * (family_state), catalog (tasks/spend_items) and history
   * (transactions) are subscribed too — before, only requests/balances/
   * memberships were, so strikes needed a reload. The matching tables
   * join the realtime publication in
   * supabase/repair-2026-12-11-leave-family-realtime.sql; until that
   * paste runs those subscriptions simply stay quiet. RLS scopes every
   * event to rows the subscriber may SELECT — no cross-family leakage.
   * Pages ALSO refetch on window focus + a header refresh button.
   * Returns an unsubscribe function.
   */
  function subscribe(cb) {
    if (!ctx || !ctx.profile) return function () {};
    var channels = [];
    var timer = null;
    function fire() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; cb(); }, 250);
    }
    // Unique channel names: restartSubscription() removes then re-adds,
    // and removeChannel is async — reusing a name can collide.
    var suffix = '-' + Date.now() + '-' + Math.floor(Math.random() * 1000000);
    function chan(name, specs) {
      var ch = sb.channel(name + suffix);
      specs.forEach(function (s) {
        var opts = { event: '*', schema: 'public', table: s[0] };
        if (s[1]) opts.filter = s[1];
        ch = ch.on('postgres_changes', opts, fire);
      });
      channels.push(ch.subscribe());
    }
    // Everything scoped to one family (grown-up view of that household).
    function familySpecs(fid) {
      var f = 'family_id=eq.' + fid;
      return [
        ['spend_requests', f], ['memberships', f], ['child_state', f],
        ['daily_state', f], ['task_progress', f], ['transactions', f],
        ['tasks', f], ['spend_items', f], ['family_state', f],
        ['families', 'id=eq.' + fid]
      ];
    }
    // Everything that is the child's own, across all their pockets.
    function kidOwnSpecs(ownId) {
      var c = 'child_id=eq.' + ownId;
      return [
        ['spend_requests', c], ['child_state', c], ['daily_state', c],
        ['task_progress', c], ['transactions', c],
        ['memberships', 'user_id=eq.' + ownId],
        ['profiles', 'id=eq.' + ownId]
      ];
    }
    if (isMultiCtx() && ctx.activeMembership &&
        ctx.activeMembership.link_status === 'active') {
      if (ctx.activeMembership.role === 'child') {
        // Kid: own rows in every pocket + each pocket family's catalog
        // and vault (treat/task edits and vault changes land live).
        var ownId = ctx.profile.id;
        var specs = kidOwnSpecs(ownId);
        (ctx.memberships || []).forEach(function (m) {
          if (m.role === 'child' && m.link_status === 'active') {
            var f = 'family_id=eq.' + m.family_id;
            specs.push(['tasks', f], ['spend_items', f], ['family_state', f]);
          }
        });
        chan('dada-kid-' + ownId, specs);
      } else {
        // Grown-up: the ACTIVE family in full, plus own memberships
        // anywhere (approved/removed/left in another household) and
        // member profiles (RLS limits these to people they may see).
        var afid = ctx.activeFamilyId;
        chan('dada-family-' + afid, familySpecs(afid).concat([
          ['memberships', 'user_id=eq.' + ctx.profile.id],
          ['profiles', null]
        ]));
      }
    } else if (isMultiCtx()) {
      // Pending-only: hear the yes/no the moment it lands.
      chan('dada-pending-' + ctx.profile.id,
        [['memberships', 'user_id=eq.' + ctx.profile.id]]);
    } else if (ctx.profile.role === 'child') {
      var childId = ctx.profile.id;
      var legacySpecs = kidOwnSpecs(childId);
      if (ctx.profile.family_id) {
        var lf = 'family_id=eq.' + ctx.profile.family_id;
        legacySpecs.push(['tasks', lf], ['spend_items', lf], ['family_state', lf]);
      }
      chan('dada-kid-' + childId, legacySpecs);
    } else if (ctx.profile.family_id && ctx.profile.link_status === 'active') {
      var fid = ctx.profile.family_id;
      chan('dada-family-' + fid, familySpecs(fid).concat([
        ['profiles', 'family_id=eq.' + fid]
      ]));
    }
    return function unsubscribe() {
      if (timer) clearTimeout(timer);
      channels.forEach(function (ch) { sb.removeChannel(ch); });
    };
  }


  /* ------------------------------------------- RPC-first mutation wrappers */
  // Each wrapper calls the security-definer RPC (role-checked, atomic).
  // ONLY a missing-function error falls back to the *Direct path above,
  // which is the pre-migration behavior. See header note.
  async function applyInterest(childId, familyId) {
    var rpc = await callRpc('dada_apply_interest',
      famArgs({ p_child_id: childId, p_today: todayKey() }, familyId));
    if (rpc.missing) {
      if (isMultiCtx()) return; // swallowed; retries next load
      return applyInterestDirect(childId, familyId);
    }
    if (!rpc.error) savingsSchemaReady = true;
    // Errors are swallowed like the direct path: interest retries next load.
  }

  async function moveSavings(childId, amount, direction, familyId) {
    amount = Math.floor(Number(amount) || 0);
    if (!amount || amount <= 0) return fail('Pick how many Bucks first!');
    if (ctx && ctx.profile && ctx.profile.role === 'child' && childId !== ctx.profile.id) {
      return fail('You can only move your own Bucks.');
    }
    var rpc = await callRpc('dada_move_savings',
      famArgs({ p_child_id: childId, p_amount: amount, p_direction: direction }, familyId));
    if (rpc.missing) {
      if (isMultiCtx()) return rpcMissingFail();
      return moveSavingsDirect(childId, amount, direction, familyId);
    }
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not move those Bucks.'));
    return { ok: true };
  }

  // Lazy 9 PM payout; also the feature probe. Missing RPC = repair not
  // pasted yet (paydayReady stays false, UI explains). Errors swallowed
  // like interest — retries next load — except session expiry surfaces
  // via the snapshot read that follows.
  async function payoutPending(childId, familyId) {
    var rpc = await callRpc('dada_payout_pending',
      famArgs({ p_child_id: childId }, familyId));
    if (rpc.missing) { paydayReady = false; return { ok: false, missing: true }; }
    if (rpc.error) return { ok: false, reason: errMsg(rpc.error, 'Payday check failed.') };
    paydayReady = true;
    return { ok: true, paid: (rpc.data && rpc.data.paid) || 0,
             days: (rpc.data && rpc.data.days) || 0 };
  }

  async function giftBucks(childId, amount, note) {
    if (!isParentCtx()) return fail('Only a grown-up can send a gift.');
    amount = Math.floor(Number(amount) || 0);
    if (!amount || amount <= 0 || amount > 100000) {
      return fail('Pick an amount between 1 and 100,000 DB.');
    }
    var cleanNote = String(note || '').trim().slice(0, 80) || null;
    var rpc = await callRpc('dada_gift_bucks',
      famArgs({ p_child_id: childId, p_amount: amount, p_note: cleanNote }));
    if (rpc.missing) { paydayReady = false; return fail(PAYDAY_PENDING); }
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not send that gift.'));
    paydayReady = true;
    return { ok: true, amount: amount, label: rpc.data && rpc.data.label };
  }

  // Kid gift pop-up source: own gift transactions, newest first.
  // Pre-repair the kind column is missing — query errors, return [].
  async function loadMyGifts() {
    if (!ctx || !ctx.profile) return [];
    var res = await sb.from('transactions')
      .select('id, family_id, amount, label, created_at')
      .eq('child_id', ctx.profile.id).eq('kind', 'gift')
      .order('created_at', { ascending: false }).limit(20);
    if (res.error) return [];
    return (res.data || []).map(function (tx) {
      return { id: tx.id, familyId: tx.family_id, amount: tx.amount,
               label: tx.label, ts: new Date(tx.created_at).getTime() };
    });
  }

  async function earn(childId, taskId) {
    if (!isParentCtx()) return fail('Only a grown-up can record earning.');
    if (!paydayReady) {
      var probe = await payoutPending(childId);
      if (!probe.ok) return fail(PAYDAY_PENDING);
    }
    var rpc = await callRpc('dada_earn',
      famArgs({ p_child_id: childId, p_task_id: taskId, p_day: todayKey() }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : earnDirect(childId, taskId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not record that job.'));
    return { ok: true, payout: rpc.data && rpc.data.payout,
             pending: rpc.data && rpc.data.pending };
  }

  async function unearn(childId, taskId) {
    if (!isParentCtx()) return fail('Only a grown-up can undo earning.');
    if (!paydayReady) return fail(PAYDAY_PENDING);
    var rpc = await callRpc('dada_unearn',
      famArgs({ p_child_id: childId, p_task_id: taskId, p_day: todayKey() }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : unearnDirect(childId, taskId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not undo that job.'));
    return { ok: true };
  }

  async function addStrike(childId) {
    if (!isParentCtx()) return fail('Only a grown-up can add a strike.');
    if (!paydayReady) return fail(PAYDAY_PENDING);
    var rpc = await callRpc('dada_add_strike',
      famArgs({ p_child_id: childId, p_day: todayKey() }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : addStrikeDirect(childId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not add that strike.'));
    return { ok: true, strikes: rpc.data && rpc.data.strikes,
             forfeitedAmount: (rpc.data && rpc.data.forfeited_amount) || 0 };
  }

  async function resetStrikes(childId) {
    if (!isParentCtx()) return fail('Only a grown-up can reset strikes.');
    var rpc = await callRpc('dada_reset_strikes',
      famArgs({ p_child_id: childId, p_day: todayKey() }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : resetStrikesDirect(childId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not reset strikes.'));
    // restored_amount is absent on the pre-Dec-14 function (before the
    // repair paste) — reset still works the old way, restored 0.
    return { ok: true,
             restoredAmount: (rpc.data && rpc.data.restored_amount) || 0 };
  }

  async function createRequest(lines) {
    if (!ctx || !ctx.profile || ctx.profile.role !== 'child') {
      return fail('Only a child can send a spend request.');
    }
    var rpcLines = (lines || []).map(function (l) {
      return { item_id: l.itemId, qty: Math.floor(Number(l.qty) || 0) };
    });
    var rpc = await callRpc('dada_create_spend_request', famArgs({ p_lines: rpcLines }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : createRequestDirect(lines);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not send the request.'));
    return { ok: true, total: rpc.data && rpc.data.total };
  }

  async function approveRequest(requestId) {
    if (!isParentCtx()) return fail('Only a grown-up can approve requests.');
    var rpc = await callRpc('dada_approve_request', famArgs({ p_request_id: requestId }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : approveRequestDirect(requestId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not approve that request.'));
    return { ok: true, total: rpc.data && rpc.data.total };
  }

  async function denyRequest(requestId) {
    if (!isParentCtx()) return fail('Only a grown-up can deny requests.');
    var rpc = await callRpc('dada_deny_request', famArgs({ p_request_id: requestId }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : denyRequestDirect(requestId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not deny that request.'));
    return { ok: true };
  }

  async function confirmMember(memberId) {
    if (!isParentCtx()) return fail('Only a grown-up can confirm a link request.');
    var target = await fetchPendingMember(memberId);
    if (!target) return fail('That link request is no longer waiting.');
    if (!canDecideLink(target)) {
      return fail('Only the family admin can approve a co-parent.');
    }
    var rpc = await callRpc('dada_confirm_member', famArgs({ p_member_id: memberId }));
    if (rpc.missing && !isMultiCtx() && target.role === 'child') {
      // Older migration (child-only RPC) applied, newer one not yet.
      rpc = await callRpc('dada_confirm_child', { p_child_id: memberId });
    }
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : confirmMemberDirect(memberId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not confirm that link request.'));
    ctx = await loadContext();
    return { ok: true, role: target.role };
  }

  async function declineMember(memberId) {
    if (!isParentCtx()) return fail('Only a grown-up can decline a link request.');
    var target = await fetchPendingMember(memberId);
    if (!target) return fail('That link request is no longer waiting.');
    if (!canDecideLink(target)) {
      return fail('Only the family admin can decline a co-parent.');
    }
    var rpc = await callRpc('dada_decline_member', famArgs({ p_member_id: memberId }));
    if (rpc.missing && !isMultiCtx() && target.role === 'child') {
      rpc = await callRpc('dada_decline_child', { p_child_id: memberId });
    }
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : declineMemberDirect(memberId);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not decline that link request.'));
    return { ok: true, role: target.role };
  }

  // Back-compat names (child link requests).
  async function confirmChild(childId) { return confirmMember(childId); }
  async function declineChild(childId) { return declineMember(childId); }

  async function addTask(name, icon, payout, max) {
    if (!isParentCtx()) return fail('Only a grown-up can manage tasks.');
    var rpc = await callRpc('dada_add_task', famArgs({
      p_name: String(name || '').trim().slice(0, 80),
      p_icon: String(icon || '⭐').trim().slice(0, 16) || '⭐',
      p_payout: Math.floor(Number(payout) || 0),
      p_daily_max: Math.floor(Number(max) || 0)
    }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : addTaskDirect(name, icon, payout, max);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not add that task.'));
    return { ok: true, task: { id: rpc.data && rpc.data.id } };
  }

  async function updateTask(id, patch) {
    if (!isParentCtx()) return fail('Only a grown-up can manage tasks.');
    var own = await checkCatalogOwnership('tasks', id, 'task');
    if (!own.ok) return own;
    var rpc = await callRpc('dada_update_task', famArgs({
      p_id: id,
      p_name: patch.name != null ? String(patch.name).trim().slice(0, 80) : null,
      p_icon: patch.icon != null ? String(patch.icon).trim().slice(0, 16) : null,
      p_payout: patch.payout != null ? Math.floor(Number(patch.payout) || 0) : null,
      p_daily_max: patch.max != null ? Math.floor(Number(patch.max) || 0) : null
    }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : updateTaskDirect(id, patch);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not save that task.'));
    return { ok: true };
  }

  async function deleteTask(id) {
    if (!isParentCtx()) return fail('Only a grown-up can manage tasks.');
    var own = await checkCatalogOwnership('tasks', id, 'task');
    if (!own.ok) return own;
    var rpc = await callRpc('dada_delete_task', famArgs({ p_id: id }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : deleteTaskDirect(id);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not delete that task.'));
    return { ok: true };
  }

  // Drag-and-drop task order (Dec 15): admin-only, following the
  // admin-set-it principle — co-parents see no handles and the RPC
  // refuses them too. Order lives in tasks.sort (existing column);
  // Earn, the editor and kid Ways to Earn all read it via fetchTasks.
  async function reorderTasks(taskIds) {
    if (!isAdminCtx()) return fail('Only the family admin can reorder tasks.');
    var ids = (taskIds || []).filter(Boolean);
    if (!ids.length) return { ok: true };
    var rpc = await callRpc('dada_reorder_tasks',
      { p_task_ids: ids, p_family_id: familyId() });
    if (rpc.missing) return fail('Task reordering needs one small database update first — ' +
      'run dada-bucks-repair-task-order.sql in the Supabase SQL Editor, then try again. ' +
      'Nothing was changed.');
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not save the new task order.'));
    return { ok: true };
  }

  async function addSpendItem(name, icon, price, unit, maxQty) {
    if (!isParentCtx()) return fail('Only a grown-up can manage treats.');
    var rpc = await callRpc('dada_add_spend_item', famArgs({
      p_name: String(name || '').trim().slice(0, 80),
      p_icon: String(icon || '🎁').trim().slice(0, 16) || '🎁',
      p_price: Math.floor(Number(price) || 0),
      p_unit_label: String(unit || 'each').trim().slice(0, 30) || 'each',
      p_max_qty: (maxQty === '' || maxQty == null) ? null : Math.floor(Number(maxQty) || 0)
    }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : addSpendItemDirect(name, icon, price, unit, maxQty);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not add that treat.'));
    return { ok: true, item: { id: rpc.data && rpc.data.id } };
  }

  async function updateSpendItem(id, patch) {
    if (!isParentCtx()) return fail('Only a grown-up can manage treats.');
    var own = await checkCatalogOwnership('spend_items', id, 'treat');
    if (!own.ok) return own;
    var clearMax = patch.maxQty !== undefined &&
      (patch.maxQty === '' || patch.maxQty === null);
    var rpc = await callRpc('dada_update_spend_item', famArgs({
      p_id: id,
      p_name: patch.name != null ? String(patch.name).trim().slice(0, 80) : null,
      p_icon: patch.icon != null ? String(patch.icon).trim().slice(0, 16) : null,
      p_price: patch.price != null ? Math.floor(Number(patch.price) || 0) : null,
      p_unit_label: patch.unit != null ? String(patch.unit).trim().slice(0, 30) : null,
      p_max_qty: (!clearMax && patch.maxQty !== undefined)
        ? Math.floor(Number(patch.maxQty) || 0) : null,
      p_clear_max_qty: clearMax
    }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : updateSpendItemDirect(id, patch);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not save that treat.'));
    return { ok: true };
  }

  async function deleteSpendItem(id) {
    if (!isParentCtx()) return fail('Only a grown-up can manage treats.');
    var own = await checkCatalogOwnership('spend_items', id, 'treat');
    if (!own.ok) return own;
    var rpc = await callRpc('dada_delete_spend_item', famArgs({ p_id: id }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : deleteSpendItemDirect(id);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not delete that treat.'));
    return { ok: true };
  }

  async function setVaultCap(newCap) {
    if (!isAdminCtx()) {
      return fail('Only the family admin can change the vault max — ask them if it needs changing.');
    }
    var rpc = await callRpc('dada_set_vault_cap',
      famArgs({ p_new_cap: Math.floor(Number(newCap) || 0) }));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : setVaultCapDirect(newCap);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not change the vault max.'));
    return { ok: true, vault: rpc.data && rpc.data.vault, cap: rpc.data && rpc.data.cap };
  }

  // Danger-zone reset: password re-checked first (typed RESET is
  // enforced in the UI), same guardrail pattern as account deletion.
  async function resetEconomy(password) {
    if (!isAdminCtx()) {
      return fail('Only the family admin can reset Bucks & history — ask them if a fresh start is needed.');
    }
    var check = await reauth(password);
    if (!check.ok) return check;
    var rpc = await callRpc('dada_reset_economy', famArgs({}));
    if (rpc.missing) return isMultiCtx() ? rpcMissingFail() : resetEconomyDirect();
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not reset the Bucks.'));
    return { ok: true };
  }

  /* ------------------------------------------------- multi-family APIs */
  // All of these fail plainly pre-migration (no fake success) and
  // reload the context on success so ctx.memberships / active family /
  // children / pockets are immediately truthful.

  /** Switch the active family (grown-up) or pocket (child). */
  async function setActiveFamily(familyId) {
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    var target = null;
    (ctx.memberships || []).forEach(function (m) {
      if (m.family_id === familyId && m.link_status === 'active') target = m;
    });
    if (!target) return fail('That family is not one of yours (or is still waiting for a yes).');
    var view = target.role === 'child' ? 'child' : 'parent';
    storageSet(view === 'child' ? activePocketKey(ctx.user.id)
                                : activeFamilyKey(ctx.user.id), familyId);
    ctx = await loadContext({ view: view });
    return { ok: true, context: ctx };
  }

  /**
   * Start another family (creator is its admin). Allowed for an
   * active grown-up, and for a profile with ZERO memberships
   * (finish-setup after removal/decline — their first family via
   * this RPC). Child-only memberships are still refused.
   */
  async function createAdditionalFamily(name) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return fail('Give the new family a name first.');
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    if (!(await ensureSession())) return fail(SESSION_EXPIRED);
    var memberships = ctx.memberships || [];
    var canCreate = memberships.length === 0 || memberships.some(function (m) {
      return m.role !== 'child' && m.link_status === 'active';
    });
    if (!canCreate) {
      return fail('Only a grown-up can start a new family.');
    }
    var rpc = await callRpc('dada_create_additional_family', { p_name: name });
    if (rpc.missing) return fail(MULTI_FAMILY_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not create that family.'));
    var newId = rpc.data && rpc.data.family_id;
    if (newId) storageSet(activeFamilyKey(ctx.user.id), newId);
    ctx = await loadContext({ view: 'parent' });
    return { ok: true, familyId: newId, context: ctx,
             code: rpc.data && rpc.data.linking_code,
             name: (rpc.data && rpc.data.name) || name };
  }

  /**
   * Join another family with its linking code, as 'coparent' (from the
   * parent UI) or 'child' (from the kid Me page). Starts pending —
   * that family's grown-ups (admin for co-parents) must say yes.
   */
  async function joinAdditionalFamily(code, role) {
    code = normalizeCode(code);
    if (role !== 'coparent' && role !== 'child') {
      return fail('Join as a co-parent or as a child.');
    }
    if (!validCode(code)) {
      return fail('That linking code doesn’t look right — check it and try again.');
    }
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    if (!(await ensureSession())) return fail(SESSION_EXPIRED);
    var rpc = await callRpc('dada_join_additional_family',
      { p_code: code, p_role: role });
    if (rpc.missing) return fail(MULTI_FAMILY_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not join that family.'));
    if (rpc.data && rpc.data.ok === false) return fail(rpc.data.reason);
    ctx = await loadContext();
    return { ok: true, context: ctx,
             familyId: rpc.data && rpc.data.family_id,
             role: (rpc.data && rpc.data.role) || role,
             linkStatus: (rpc.data && rpc.data.link_status) || 'pending' };
  }

  var LEAVE_PENDING = 'Leaving a family needs the small database update first — ' +
    'a grown-up pastes supabase/repair-2026-12-11-leave-family-realtime.sql ' +
    'into the Supabase SQL Editor and runs it (see README). Nothing was changed.';

  /**
   * Leave one family yourself (Dec 11): co-parent in someone else's
   * household, child closing a pocket, or withdrawing a pending
   * request. Admins cannot leave (server enforces too). Child pocket
   * Bucks return to that family's vault, exactly like removal; the
   * account itself is never deleted — leaving your last family lands
   * on finish-setup. Fails plainly until the repair SQL is pasted.
   */
  async function leaveFamily(familyId) {
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    if (!(await ensureSession())) return fail(SESSION_EXPIRED);
    var mine = null;
    (ctx.memberships || []).forEach(function (m) {
      if (m.family_id === familyId) mine = m;
    });
    if (!mine) return fail('You are not a member of that family.');
    if (mine.role === 'parent') {
      return fail('The family admin cannot leave this family.');
    }
    var rpc = await callRpc('dada_leave_family', { p_family_id: familyId });
    if (rpc.missing) return fail(LEAVE_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not leave that family.'));
    // Drop stored active-family/pocket pointers at the family just left
    // so the next context load lands on a remaining family.
    [activeFamilyKey(ctx.user.id), activePocketKey(ctx.user.id)].forEach(function (k) {
      if (storageGet(k) === familyId) {
        try { window.localStorage.removeItem(k); } catch (e) {}
      }
    });
    ctx = await loadContext();
    return { ok: true, context: ctx, role: mine.role,
             wasPending: mine.link_status === 'pending',
             remaining: rpc.data && rpc.data.remaining_memberships };
  }

  /** Rename a family (its admin only). Defaults to the active family. */
  async function renameFamily(name, familyId) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return fail('Give the family a name first.');
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    var fid = familyId || ctx.activeFamilyId;
    var mine = null;
    (ctx.memberships || []).forEach(function (m) {
      if (m.family_id === fid) mine = m;
    });
    if (!mine || mine.role !== 'parent' || mine.link_status !== 'active') {
      return fail('Only the family admin can rename the family — ask them.');
    }
    var rpc = await callRpc('dada_rename_family',
      { p_family_id: fid, p_name: name });
    if (rpc.missing) return fail(MULTI_FAMILY_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not rename the family.'));
    ctx = await loadContext();
    return { ok: true, name: name, context: ctx };
  }

  /**
   * A child's own label for a pocket ("Dad's house"). Display-only;
   * empty clears it back to the family name.
   */
  async function setPocketLabel(familyId, label) {
    if (!ctx) await loadContext();
    if (!isMultiCtx()) return fail(MULTI_FAMILY_PENDING);
    var mine = null;
    (ctx.memberships || []).forEach(function (m) {
      if (m.family_id === familyId && m.role === 'child') mine = m;
    });
    if (!mine) return fail('That pocket is not one of yours.');
    var clean = String(label || '').trim().slice(0, 40);
    var rpc = await callRpc('dada_set_pocket_label',
      { p_family_id: familyId, p_label: clean || null });
    if (rpc.missing) return fail(MULTI_FAMILY_PENDING);
    if (rpc.error) return fail(errMsg(rpc.error, 'Could not save that name.'));
    ctx = await loadContext();
    return { ok: true, label: clean || null, context: ctx };
  }

  /** My memberships (via loadContext, which re-probes each time). */
  async function listMyMemberships() {
    if (!ctx) await loadContext();
    return ctx ? (ctx.memberships || []).slice() : [];
  }

  /**
   * Enrich ctx.pockets with live numbers for the kid page: balance,
   * savings and today's strikes per ACTIVE pocket (interest caught up
   * first). Pending pockets stay numberless. Single-pocket/pre-
   * migration this is a no-op beyond returning the pockets.
   */
  async function loadPockets() {
    if (!ctx) await loadContext();
    if (!ctx) return [];
    if (!isMultiCtx()) return ctx.pockets || [];
    var ownId = ctx.profile.id;
    var day = todayKey();
    for (var i = 0; i < (ctx.pockets || []).length; i++) {
      var pocket = ctx.pockets[i];
      if (pocket.linkStatus !== 'active') continue;
      await payoutPending(ownId, pocket.familyId);
      await applyInterest(ownId, pocket.familyId);
      var cs = await fetchChildState(ownId, pocket.familyId);
      var daily = await fetchDaily(ownId, day, pocket.familyId);
      pocket.balance = cs.balance;
      pocket.savings = cs.savings;
      pocket.strikes = daily.strikes;
      pocket.earnedToday = daily.earned_today;
      pocket.pending = daily.pending || 0;
      pocket.forfeited = !!daily.forfeited;
      pocket.forfeitedAmount = daily.forfeited_amount || 0;
    }
    return ctx.pockets;
  }

  /* ------------------------------------------------------------ public API */
  var Store = {
    VAULT_CAP: VAULT_CAP,
    MAX_STRIKES: MAX_STRIKES,
    PASSWORD_MIN: PASSWORD_MIN,
    SAVING_GOAL: SAVING_GOAL,
    AVATARS: AVATARS,
    INTEREST_LABEL: INTEREST_LABEL,
    MULTI_FAMILY_PENDING: MULTI_FAMILY_PENDING,
    savingsRate: savingsRate,
    todayKey: todayKey,
    sb: sb,

    // auth + onboarding
    getSession: getSession,
    ensureSession: ensureSession,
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
    requestPasswordReset: requestPasswordReset,
    verifySignupCode: verifySignupCode,
    resendSignupCode: resendSignupCode,
    completeSignupIntent: completeSignupIntent,
    resetPasswordWithCode: resetPasswordWithCode,
    changeEmail: changeEmail,
    onAuthChange: onAuthChange,
    rotateLinkingCode: rotateLinkingCode,
    isMultiFamily: function () { return isMultiCtx(); },
    isParent: isParentCtx,
    setActiveFamily: setActiveFamily,
    createAdditionalFamily: createAdditionalFamily,
    joinAdditionalFamily: joinAdditionalFamily,
    leaveFamily: leaveFamily,
    renameFamily: renameFamily,
    setPocketLabel: setPocketLabel,
    listMyMemberships: listMyMemberships,
    loadPockets: loadPockets,
    removeMember: removeMember,
    deleteMyAccount: deleteMyAccount,
    deleteChildAccount: deleteChildAccount,
    removeCoparent: removeCoparent,
    isAdmin: isAdminCtx,

    // economy
    loadSnapshot: loadSnapshot,
    moveToSavings: function (childId, amount, familyId) { return moveSavings(childId, amount, 'in', familyId); },
    moveFromSavings: function (childId, amount, familyId) { return moveSavings(childId, amount, 'out', familyId); },
    updateMyProfile: updateMyProfile,
    setVaultCap: setVaultCap,
    earn: earn,
    giftBucks: giftBucks,
    payoutPending: payoutPending,
    loadMyGifts: loadMyGifts,
    PAYDAY_PENDING: PAYDAY_PENDING,
    unearn: unearn,
    addStrike: addStrike,
    resetStrikes: resetStrikes,
    createRequest: createRequest,
    loadMyRequestStatuses: loadMyRequestStatuses,
    loadMyRequestDetails: loadMyRequestDetails,
    listPendingRequests: listPendingRequests,
    countPendingRequests: countPendingRequests,
    approveRequest: approveRequest,
    denyRequest: denyRequest,

    // family members + link requests
    listFamilyMembers: listFamilyMembers,
    listPendingMembers: listPendingMembers,
    listPendingChildren: listPendingChildren,
    confirmMember: confirmMember,
    declineMember: declineMember,
    confirmChild: confirmChild,
    declineChild: declineChild,

    // catalog admin
    addTask: addTask,
    updateTask: updateTask,
    deleteTask: deleteTask,
    reorderTasks: reorderTasks,
    addSpendItem: addSpendItem,
    updateSpendItem: updateSpendItem,
    deleteSpendItem: deleteSpendItem,

    resetEconomy: resetEconomy,
    subscribe: subscribe
  };

  // Expose globally (plain script tag — no modules/build step by design).
  window.Store = Store;
})();
