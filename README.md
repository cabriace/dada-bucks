# Dada Bucks 🪙

A children's behavior & habit-building web app built around **100% fake,
virtual currency**. Kids earn **Dada Bucks** for chores and routines and
spend them on fun treats — with a grown-up approving every spend.

> 🚫 No real money · 🚫 No banking · 🚫 No debit cards · 🚫 No SSN / DOB / KYC ·
> 🚫 No identity verification — an email + password is the whole account.

It's a behavior-first reward system, not a financial product. Playful
vocabulary only: **Vault** (where Bucks live), **Earn**, **Spend**, **Save**.

Dada Bucks now has **real accounts and cross-device sync**, powered by
[Supabase](https://supabase.com) (free plan): a parent on their phone and a
kid on their iPad see the same live numbers.

## One-time setup

### 1. Database: ONE paste (existing project) — security + multi-family

**Existing project (Cesar's live one): run exactly ONE file.**
Supabase dashboard → **SQL Editor → New query**, paste the whole of
[`supabase/migration-2026-12-10-accounts-security.sql`](supabase/migration-2026-12-10-accounts-security.sql),
and **Run** (success = "Success. No rows returned", no red error).
Despite the Dec 10 filename, this single migration now contains BOTH
the accounts/security hardening AND multi-family v1 (Dec 11) — there is
no second paste. It installs: memberships model (one account, several
families, role per family), named families, kid "pockets" (separate
economy per household), role-aware RLS, atomic RPCs for every
economy/account write, 8-character linking codes for new families
(existing 6-character codes keep working), join throttling, code
rotation, removal/account-deletion RPCs. Existing profiles become
memberships; balances, savings, strikes, history, tasks and treats are
preserved exactly; the existing family gets a default name
("<admin name>'s family", renameable by the admin in Settings → Family).
It runs in one transaction — if anything fails, nothing is applied and
the app keeps working as before. It is also safe to re-run.
**Until it is run**, the client detects the missing memberships RPC and
runs exactly the single-family app (direct-write fallback; multi-family
buttons are replaced by a plain note, rotate/remove/delete fail plainly
instead of faking success). After running it, close/reopen (hard-refresh)
the app on each device, then check: family name in Settings → Family,
balances/history unchanged, Christa still co-parent, Sophia's pocket
label editable in her view. Do NOT re-run `schema.sql` on the existing
project afterwards — it would undo the hardening.

**Small follow-up paste (Dec 14, strike-reset restore):** existing
projects also paste
[`supabase/repair-2026-12-14-strike-restore.sql`](supabase/repair-2026-12-14-strike-restore.sql)
once (idempotent). It makes Reset strikes restore forfeited pending
(see Strikes below). Until pasted, reset still works the old way
(strikes zeroed, nothing restored); after pasting, tap Reset strikes
again to recover any amount still forfeited that day.

**Small follow-up paste (Dec 13, 9 PM Payday + gifts):**
existing projects also paste
[`supabase/repair-2026-12-13-payday-gifts.sql`](supabase/repair-2026-12-13-payday-gifts.sql)
once (same SQL Editor steps; idempotent, existing balances/history
untouched). It switches earning to the 9 PM paycheck model and adds
gift transfers (below). Until it is pasted, Earn/undo/strike/gift
refuse plainly and say so — the old instant-pay model never mixes in.
`schema.sql` and the migration file already contain it for fresh
installs / re-runs.

**Small follow-up paste (Dec 11, leave-family + instant strikes):**
existing projects also paste
[`supabase/repair-2026-12-11-leave-family-realtime.sql`](supabase/repair-2026-12-11-leave-family-realtime.sql)
once (same SQL Editor steps; idempotent, touches no family data).
It adds `dada_leave_family` and puts strikes/vault/catalog/history
tables into the realtime publication. `schema.sql` and the migration
file already contain both for fresh installs / re-runs.

**Fresh project only:** paste [`supabase/schema.sql`](supabase/schema.sql)
instead (it already contains the final hardened multi-family state);
do not run both files. (The older `migration-2026-12-09-savings.sql` is
only for databases created before Savings existed.)

### 2. Email confirmation + reset codes (dashboard steps — Cesar's to flip)

The client supports **sign-up confirmation by emailed 6-digit code** and
**password reset by emailed code** (the reset link keeps working too).
They only activate when the Supabase dashboard is set up for them.
**Do these in order** — templates/SMTP first, confirmation last — or new
sign-ups will wait for codes that never arrive. Existing accounts
(including Sophia's) are unaffected either way.

1. **Custom SMTP** (needed for real delivery): Dashboard →
   **Authentication → Emails → SMTP Settings** → enable custom SMTP with
   a provider (free tiers exist, e.g. Resend/Brevo/SES; needs an account
   + a sending domain with SPF/DKIM DNS records). Supabase's built-in
   sender only delivers to the project's own team addresses, max
   2 emails/hour — fine for testing with your own email, not for users.
2. **URL configuration**: Dashboard → **Authentication → URL
   Configuration** → Site URL `https://cabriace.github.io/dada-bucks/`,
   and add redirect URL `https://cabriace.github.io/dada-bucks/index.html`.
3. **Email templates must include the code**: Dashboard →
   **Authentication → Email Templates**. In **Confirm signup**, make the
   body include the token, e.g.:

   ```html
   <h2>Welcome to Dada Bucks! 🪙</h2>
   <p>Your confirmation code is:</p>
   <p style="font-size:32px; letter-spacing:6px;"><strong>{{ .Token }}</strong></p>
   <p>Type it into Dada Bucks to finish creating your account.</p>
   ```

   In **Reset password**, likewise:

   ```html
   <h2>Reset your Dada Bucks password 🔑</h2>
   <p>Your password-reset code is:</p>
   <p style="font-size:32px; letter-spacing:6px;"><strong>{{ .Token }}</strong></p>
   <p>Type it into Dada Bucks with your new password. Didn't ask for this? Ignore this email.</p>
   ```

   (Keeping the default `{{ .ConfirmationURL }}` link in the templates
   as well is fine — both paths work.)
4. **Turn confirmation ON**: Dashboard → **Authentication → Providers →
   Email → "Confirm email" → ON**, then Save. From then on, every new
   sign-up (parent, co-parent, child) pauses for the emailed code, then
   onboarding finishes automatically. **Kids will need access to that
   email inbox** for the code — a parent-managed address/alias works.
   Until this is flipped, sign-up works exactly as before with no code.

That's it — the project URL and publishable key are already baked into
`js/config.js`. The publishable key is safe in client code: RLS does the
real guarding. **Never** add a `service_role`/secret key to this project.

## How to run it

No build step, no bundler — plain HTML, CSS and JavaScript, with the
Supabase JS client loaded from CDN.

- **Serve it locally** (recommended; auth + realtime behave best over http):

  ```bash
  cd dada-bucks
  python3 -m http.server 8000
  # then visit http://localhost:8000
  ```

- **Hosting:** live on **GitHub Pages** at
  https://cabriace.github.io/dada-bucks/ (fully static; the Supabase
  backend works the same from any origin).

## Accounts & onboarding (how linking works)

| Step | What happens |
|------|--------------|
| **Landing page** | Logged-out visitors see what Dada Bucks is, with **Sign in** and **Create account**. Signed-in users skip it entirely and land on their dashboard. Sign out lives at the very bottom of Settings (grown-ups) / Me (kids) — and at the bottom of the waiting and finish-setup screens — as its own centered button; it returns to the landing page. |
| **Sign-in** | ONE email + password form for everyone (with a forgot-password link); the app routes by role: grown-ups → `parent.html`, confirmed kids → `kid.html`, pending members → the waiting screen. |
| **Parent sign-up** | Create account → "I'm a Parent" → name + email + password (8+ characters, typed twice) + optional phone. Creates a **family**, generates its **linking code** (8 characters for new families), seeds the starter tasks/treats and a full 1000 DB vault. The code is shown BIG on the success screen — and lives in Settings afterwards, where a grown-up can also rotate it (old code stops working immediately). |
| **Co-Parent sign-up** | Name + email + password + the family's linking code → **pending** until the **family admin** (the founding parent) says yes in Settings → Link requests. A leaked code alone grants nothing; pending co-parents see only a waiting screen. |
| **Child sign-up** | Create account → "I'm a Child" → name + avatar + email + password (8+, typed twice) + the parent linking code → profile created in that family as **pending**. The child sees a "a grown-up needs to say yes" screen and cannot use the app yet. |
| **Confirming members** | Pending children AND co-parents appear in **Settings → Link requests** (badged Child / Co-Parent; banner on Home). Children need any grown-up's yes; co-parents need the **admin's** yes. **Say yes** → active (+ child stash created for kids). **No** → profile row deleted; they would need the code and another yes to re-apply. |
| **Email confirmation code** | If Confirm email is ON in the dashboard (setup step 2), sign-up pauses at "type the 6-digit code we emailed you" (with resend), then onboarding finishes automatically. If OFF, no code screen. |
| **Forgot password** | Sign-in form → "Forgot password?" → emailed 6-digit code → type code + new password. The reset **link** also still works. The form always answers the same way, so it can't probe which emails have accounts. |
| **Email change** | Settings → Account & security (grown-ups) / Me → My account (kids): current email shown, new email + confirmation link(s) by email; the address changes only once clicked. |
| **Family members / remove** | Settings → **Family** lists the active family's members with Admin / Co-Parent / Child badges. Grown-ups can remove a child (that pocket's Bucks return to that family's vault); the **admin** can also remove a co-parent (password re-check + type DELETE), then offer to rotate the linking code since they knew it. Removal removes the **membership in this family**; the account itself is deleted only if they belong to no other family. Built for the leaked-code / accepted-by-mistake case. Needs the migration; fails plainly before it. |
| **Delete account** | Grown-up Settings → Security → Danger zone (password re-check + type DELETE). Refused if you're admin of a family with other members, or the sole grown-up where children are linked in any family. No delete button on the kid page. Needs the migration. |
| **Multi-family** | After the migration: one account can belong to several families with a role in each (admin here, co-parent there, child elsewhere). Grown-ups switch families in the header / Settings → Family, create a new family (becoming its admin), or join another family as co-parent by code (that family's admin approves). Kids join another family by code from Me → My Pockets (pending until a grown-up there says yes). See [Multi-family](#multi-family-two-pockets-one-screen-dec-11-v1). |

Notes on declining: deleting the profile is the whole block. The declined person's
Supabase *auth account* still exists (deleting it would need an admin
API), so if they sign in again they land on "finish setup" and would need
the linking code to re-apply — a grown-up still has to say yes.

### Who can do what (co-parent permissions, Dec 10)

Cesar's principle: **anything the admin set up, a co-parent cannot
change or delete — they'd ask the admin.**

| Action | Admin (founding parent) | Co-Parent | Child |
|--------|------------------------|-----------|-------|
| Change vault max / Vault & Rules | ✅ | 👁️ read-only | — |
| Reset Bucks & history (danger zone) | ✅ password + type RESET | 🔒 ask the admin | — |
| Add a task / treat | ✅ | ✅ their own | — |
| Edit / delete a task / treat | ✅ all of them | ✅ only ones they made | — |
| Reset today's strikes | ✅ | ✅ | — |
| Earn / strikes / approve spends | ✅ | ✅ | — |
| Gift Bucks (custom transfer) | ✅ | ✅ | — |
| Confirm a pending child | ✅ | ✅ | — |
| Confirm a pending co-parent | ✅ | 🔒 admin only | — |
| Remove a child | ✅ | ✅ | — |
| Remove a co-parent | ✅ | 🔒 admin only | — |
| Delete own account | ✅ (guards apply) | ✅ (guards apply) | no button |

How ownership works: tasks/treats carry `created_by` (the grown-up who
made them). The migration adds the column and **backfills existing
rows to the family admin**, so the seeded lists — and anything added
before the migration — count as admin-owned. If a creator is later
removed, `created_by` becomes NULL and the item counts as admin-owned
(removing a co-parent never deletes their tasks/treats). In Settings,
locked rows show 🔒 "Made by Admin" (or the maker's name) and are
read-only; a co-parent's own rows say "Made by you" and stay editable.

**Enforcement honesty:** the client Store + UI enforce all of this
today, including before the migration (existing items have no creator
stamp yet, so co-parents see them locked; items a co-parent adds
pre-migration get no stamp either and will also look admin-owned until
the admin re-creates them — add co-parent items after the migration
for clean ownership). But pre-migration, a determined co-parent could
still bypass the app and write directly through the API under the
Dec 9 family-wide policies. The migration's RPCs
(`dada_set_vault_cap` / `dada_reset_economy` require admin; catalog
update/delete check creator-or-admin) plus revoked direct writes are
what make it airtight server-side.

## Multi-family: two pockets, one screen (Dec 11, v1)

Separate economies per household — the shared-economy option is closed;
transfers between pockets are a possible later addition, not v1.

- **Memberships:** `memberships` (user × family × role × link_status) is
  authoritative after the migration; `profiles` is identity (name,
  avatar, phone) with legacy family/role columns mirrored for
  back-compat. Roles are per family: admin (`parent`) / co-parent /
  child. A co-parent in one family can create and admin a new family,
  or join another as co-parent; a child can join another household as
  child. Joining always needs that family's yes (co-parents: admin;
  children: any grown-up), throttled like sign-up joins.
- **Named families + switcher:** `families.name`, admin-renameable.
  Grown-ups see the active family name in the header switcher (a select
  when they belong to 2+ grown-up families) and manage families in
  Settings → Family (**My families**: switch, rename, create, join).
  Every parent action — vault, tasks, treats, requests, members, code —
  is scoped to the active family, persisted per user/device.
- **Kid pockets:** a child in two families sees both pockets side by
  side on My Bucks (label, balance, savings, strikes), taps to select,
  and Shop/Savings/History scope to the selected pocket with its label
  shown. Pocket label defaults to the family name and is customizable
  by the child ("Dad's house") — display-only for that child
  (`memberships.pocket_label`), renames nothing for anyone else.
  Pending membership shows a waiting pocket with no family name or
  numbers. Single-pocket kids see the same UI as before.
- **Routing:** any active grown-up membership → parent view; else any
  active child → kid view; else pending → waiting screen (family count
  only); else finish setup. Dual-role people land on parent view with a
  🧒 Kid view link; the kid page shows 🧑 Grown-up view only when they
  hold a grown-up membership.
- **Permissions are per family** (matrix below applies within each):
  vault max + Reset Bucks + rename + remove co-parent + approve
  co-parents are that family's admin only; tasks/treats creator-owned;
  co-parents reset strikes and remove children. Removing a member
  removes that family's membership (child pocket Bucks return to that
  vault; resolved history kept while the account exists); the auth
  account is deleted only when no memberships remain. Account deletion
  is refused when it would strand any family.
- **Isolation:** RLS + RPC membership validation mean a member of
  family A sees nothing of family B except their own memberships;
  pending members see only their own profile/membership; linking codes
  are active-grown-up-only (children get the family name via
  `dada_my_memberships()`, never the code row). RPCs take `p_family_id`
  and validate the caller's membership+role in that family; null means
  the caller's primary (earliest) family, for back-compat.
- **Leave family (Dec 11):** Settings → Family → My families has a
  **Leave** button next to each family where you are co-parent, and
  **Cancel request** next to a pending one; kids leave a pocket from
  Me → My Pockets (balance warning first — pocket Bucks return to
  that vault, exactly like removal). Admins cannot leave (adminship
  stays with the founding parent; admin-transfer is still a later
  phase). Leaving never deletes the account — leaving your last
  family lands on finish-setup. Needs
  `supabase/repair-2026-12-11-leave-family-realtime.sql` pasted once
  (below); until then Leave fails plainly and says so.
- **v1 limits (accepted, later phase):** no admin-transfer yet.
  No pocket transfers. Rotating a linking code
  does not cancel already-pending link requests from the old code
  (decline them in Link requests). Consider rotating the original
  6-character code to 8 characters after the migration.
- **Pre-migration:** none of this exists yet — the client probes
  `dada_my_memberships()`, and while it's missing the app is exactly
  the single-family version, with a quiet note where multi-family
  controls will appear. It activates on first load after the one paste.
- **Troubleshooting — "permission denied for function
  dada_join_additional_family" (Dec 11):** the grant is fine
  (authenticated joins verified live); that error means the request
  went out anonymously because the sign-in on that device/tab had
  expired — common after switching accounts in the same browser.
  Fix: sign out, sign back in, retry the join. The client now checks
  the session before joining and says so in plain words.
  `supabase/repair-2026-12-11-join-additional-grant.sql` re-asserts
  the grants + reloads the PostgREST schema cache if it ever persists
  after re-signing in (idempotent, harmless).

## The pages

| Page          | Who it's for | What's in it |
|---------------|--------------|--------------|
| `index.html`  | Everyone     | Landing page (logged-out) + entry/onboarding: single sign-in form, forgot-password by emailed code (+ recovery link), email-confirmation code screen, Create account → role question ("I'm a Parent" / "I'm a Child") → sign-up, linking-code + waiting success screens, finish-setup fallback. Signed-in users skip the landing page. |
| `parent.html` | Grown-ups    | **Home** (vault + child stash + savings, today's earnings, strikes, pending requests, link-request banner) · **Earn** (task tracker with + / −, pending payday, Gift Bucks) · **Requests** (approve / deny spends from any child) · **Learning** (Buck Education placeholder). Home/Earn/Requests/Learning got the kid-page treatment Dec 15: centered page titles and card titles/amounts, circled-i info pop-ups in each card's top-right corner holding the tutorial wording (vault cap, 9 PM payday, strikes forfeit/restore, gift, approve/deny); task/request rows stay left-aligned and functional; Home strikes show badges only (no "x of 3") and Gift Bucks is a centered amount/note/Send Bucks stack (Dec 15); **Settings hub unchanged**, sub-pages centered Dec 15 — Security password form stacked Current/New/Confirm new password with current-password verification, danger zone stacked, Family create/join sections get bigger headings + circled-i explanations, Vault & Rules centered with the redundant strikes card removed, Tasks/Treats editors use 3-row rows (icon+name / fields / Save+Delete); admin drags the ≡ handle in Tasks & Payouts to reorder tasks (Dec 15, admin-only; order in `tasks.sort`, Earn + kid Ways to Earn follow; needs `supabase/repair-2026-12-15-task-order.sql` paste on the existing project, pre-paste drags snap back with guidance), Transaction History unchanged, and reset-today's-strikes lives only in the Settings Reset group · **Settings** (native-style hub: profile header card, then grouped icon rows with chevrons — General: Account Details (name/picture/phone/email), Security (password, danger zone at the bottom: reset Bucks & history — admin only, password + type RESET — then delete account), Family (linking code + rotate, link requests with count badge, members + remove); Family & Bucks: Vault & Rules, Tasks & Payouts, Edit Treats, Transaction History — recent 5 with expand/collapse to the latest 50; Reset group at the very bottom: reset today's strikes (asks "are you sure?" first). Rows tap through to sub-pages with a ‹ Settings back button; tapping the Settings tab returns to the hub). Header shows the **active family** (switcher select when in 2+ grown-up families, post-migration) and a **Managing** dropdown picks which child of that family you're looking at (children of a family share its linking code). Settings → Family also holds My families (switch/rename/create/join). |
| `kid.html`    | Kids only    | **💰 My Bucks** (Checking card, pink 🐷 Savings card right underneath with balance + daily growth, then strikes, Pending payday, ⭐ Ways to Earn with circled-i info pop-up; savings taps through to…) · **🛒 Shop** (big price pills, checking-balance line with circled-i info pop-up, floating Complete · total button above the tab bar; build a treat request) · **🐷 Savings** (savings balance, how interest grows, Deposit/Withdraw buttons, then 🏆 Savings Achievements — the 100→+1/day ladder with reached tiers checked/crossed off as Completed; circled-i info pop-ups in the top-right corner of the green growth box, Deposit/Withdraw and Achievements cards hold the explanations, titles centered, Dec 15; growth box splits into two centered lines "Savings grow: +$1/day per $100" / "You earn now +$N DB/day", Deposit or Withdraw title has no emoji, My Bucks Savings card fully centered with growth pill underneath the amount, prominent amounts show a visual $ prefix with DB suffix and the coin emoji is removed app-wide, Dec 15) · **😀 Me** (hub: balance/savings header card with circled-i info pop-up, then My Profile / My Account / My History rows tapping through to sub-pages with a ‹ Me back button — account/history/pockets explanations live behind circled-i pop-ups, Dec 15; history is recent 5 with expand/collapse; post-migration multi-pocket kids also get pocket cards on My Bucks + My Pockets in Me for labels/joining another family) |

Both app pages use a **fixed bottom tab bar** (mobile-app style,
Dec 12): icon + label tabs pinned to the bottom with safe-area
padding for the iPhone home indicator — parent 🏠 Home · ⭐ Earn ·
🙋 Requests (badge = pending spend requests) · 🎓 Learning (placeholder — **Buck Education** "Under
Construction" page with Buck the piggy-bank mascot; lessons not
built yet) · ⚙️ Settings (badge = pending link
requests); kid 💰 My Bucks · 🛒 Shop · 🐷 Savings · 🎓 Learning
(same placeholder, kid copy) · 😀 Me. The active tab is yellow; content gets bottom padding so
nothing (including the bottom Sign out button) hides behind the
bar, and the decision pop-up renders above it. On desktop the bar
stays bottom-centered at the 880px app-shell width. The header is
compact — logo, truncated name, icon-only ↻ refresh — so it never
wraps on phone widths.

Both app pages require a signed-in session of the right role and bounce
everyone else back to `index.html`. `kid.html` deliberately contains **no**
parent controls, settings or strike controls — a child holding that link
cannot reach grown-up functions.

## How it works (the rules, enforced in code)

- The family **Vault** starts full at **1000 DB**. A parent can change
  the family's max in Settings (raising it mints the difference into the
  vault; it can't go below the Bucks already in circulation). Approved
  spending returns Bucks *to* the vault.
- **9 PM Payday (Dec 13, Cesar's paycheck model):** task earnings do
  NOT land instantly and do NOT write per-task transactions. Each earn
  *reserves* Bucks out of the vault into that day's **pending**
  (`daily_state.pending`, per child per pocket; shown on parent
  Home/Earn and kid My Bucks as "Pending payday — pays at 9 PM").
  At/after **9:00 PM family-local time** (`families.timezone`, default
  `America/Denver`; not yet admin-editable in UI) each unpaid day's
  pending pays into the spendable balance as **one** `Payday 💸`
  transaction, with catch-up (one transaction per missed day, dated
  in the label). Since Dec 15 a **pg_cron job** (`dada-payday-hourly`,
  hourly at minute 0; paste
  `supabase/repair-2026-12-15-cron-payday.sql` on the existing
  project) runs internal `dada_cron_payday()` so payday + savings
  interest post on schedule even if nobody opens the app (stale days
  at the other household); the lazy next-load path remains as backup
  and locks/zeroing make double-pay impossible. Check runs:
  `select start_time, status, return_message from
  cron.job_run_details order by start_time desc limit 5;` Turn off:
  `select cron.unschedule('dada-payday-hourly');` Earnings after
  9 PM form a new pending batch that pays on the next load or cron
  run. No pay stub. Invariant at all times:
  vault + pending + balances + savings = cap, so gifts/earns can never
  spend Bucks already reserved for payday. Transition: balances and
  history from before the paste stay exactly as they were; only earns
  after the paste go pending. There is deliberately no "pay now"
  button — 9 PM is the rule (to test without waiting, see below).
- **Gift Bucks (Dec 13):** any active grown-up (admin or co-parent)
  can send a custom amount + optional note (≤80 chars) from the Earn
  tab straight into the selected child's balance, out of the vault —
  birthday/cash-Bucks/just-because, separate from earning. Its own
  transaction, sender named in the label; the kid gets a 🎁 pop-up
  (once, no replays). Refused plainly if the vault can't cover it.
- **Ways to earn (kid, Dec 13):** My Bucks lists the active pocket's
  jobs read-only (icon, name, +N DB, max/day, today's ✅ progress,
  first 5 + Show all) under the pending-payday card — no new tab.
  Big centered title + circled-i info pop-up in the card's top-right corner explains it (Dec 14; corner placement app-wide Dec 15).
- **Savings & interest:** a child can move Bucks into Savings. Every full
  **100 DB saved earns 1 DB per day**, paid from the vault into Savings so
  it compounds (200 → +2/day, 300 → +3/day…). Interest is credited lazily
  whenever a page loads (`Store.applyInterest`), tracked per child by
  `child_state.interest_through`. Moves are blocked while a spend request
  is pending. Database columns: `child_state.savings`,
  `child_state.interest_through`, `family_state.vault_cap` (see
  `supabase/migration-2026-12-09-savings.sql`).
- **Tasks** have a payout and a daily max. Progress is keyed by calendar
  date (`task_progress.day` / `daily_state.day`): a new day resets counts
  **and** strikes automatically.
- **Strikes:** 3 per day. On strike #3, **today's pending payday is
  forfeited** back to the vault and earning is blocked until a grown-up
  resets strikes. Bucks already paid (payday, gifts, balance) are never
  clawed back. Resetting strikes **restores** the forfeited pending
  back into pending payday (Dec 14 — accidental strike case), so tasks
  can then be undone (−) or earned again (+); a second strike-3 can
  forfeit again, and resetting again restores again. Undo before payday shrinks pending silently; undo
  after payday deducts the paid part from balance with an Undo
  transaction, refused if those Bucks were already spent.
- **Spending:** the child builds one request in the Shop and taps
  *Complete*. The balance is locked for spending while a request is
  pending (only one at a time, and never more than the child's balance,
  with per-treat qty caps). A grown-up approves (Bucks move child → vault)
  or denies (nothing moves). The moment a grown-up decides, a big
  kid-friendly **pop-up** lands on the child's screen — 🎉 "Request
  approved!" with the treats and cost (emoji burst, **Yay!** button),
  or a gentle 💛 "Not this time — your Bucks are still yours"
  (**Okay** button); tap-outside/Escape also dismiss, and it stays
  until tapped. Multi-pocket kids see which pocket it was for.
  Decisions queue one at a time and never repeat: notified request
  ids persist per child (localStorage/sessionStorage), a fresh device
  baselines silently instead of replaying history, and a decision
  made while the app was closed shows once on next open.
- Payday, spend, gift and paid-undo write **timestamped transactions**
  (`transactions.kind` = payday/gift/undo); pending earns don't.
- Pages update **live** (Supabase realtime): requests, approvals,
  balances, **strikes and task counts**, vault, task/treat edits,
  history, membership changes (confirm/decline/remove/leave) and
  pocket labels land on the other device without a reload — events
  are debounced into one refetch that preserves the open tab/sub-page,
  unsaved typing and scroll position. Refetch on window focus /
  tab-visible and a header icon-only **↻** refresh button (home-screen apps have
  no reload button) are the fallbacks. Strikes/vault/catalog/history
  tables joined the realtime publication in
  `supabase/repair-2026-12-11-leave-family-realtime.sql` — paste it
  once (SQL Editor → Run) or those specific updates stay reload-only;
  everything else is already live. RLS scopes realtime events, so no
  family hears another family's changes. (A family *rename* reaches
  grown-ups live; a child's pocket label catches up on next refresh,
  since children never read the families row.)

## Architecture

```
index.html / parent.html / kid.html   page shells (structure only)
css/style.css                         the shared design system
js/config.js                          Supabase project URL + publishable key
js/store.js                           ★ the data layer — auth, ALL state + rules
js/auth.js                            onboarding screens + routing (index.html)
js/parent.js / js/kid.js              page rendering + events (no rules here)
supabase/schema.sql                   tables + RLS + helper functions
```

**`js/store.js` is the single source of truth.** UI code never talks to
Supabase directly and never re-implements a rule — it calls
`Store.earn()`, `Store.addStrike()`, `Store.createRequest()`,
`Store.confirmChild()`, etc., and renders whatever comes back. It exposes
a render-ready "snapshot" per child (the same shape the original
localStorage version used), so the page code stayed almost unchanged when
the backend arrived.

### Data model (Postgres, see `supabase/schema.sql`)

`families` (name + linking code) · `profiles` (identity per auth user:
display name, avatar, phone; legacy family/role mirrored) ·
`memberships` (user × family × role parent/coparent/child ×
link_status × pocket_label — authoritative post-migration) ·
`family_state` (per-family vault) · `child_state` (per family+child
pocket: stash + savings) · `tasks` / `spend_items` (per-family catalog,
`created_by` ownership) · `task_progress` + `daily_state` (per family,
child, day) · `spend_requests` + `spend_request_lines` · `transactions`
(per family+child).

### Security model

**Target state (after the one migration paste is run — Dec 10 security + Dec 11 multi-family, same file):**

- **Family admin model (per family):** the founding parent is that
  family's admin. Co-parents join pending and need the admin's yes;
  children need any grown-up's. The admin can remove a co-parent;
  grown-ups can remove a child (`dada_remove_member`). Removal deletes
  the membership in that family — and the auth account too when no
  other memberships remain (leaked-code stranger case) — and the UI
  then offers to rotate that family's linking code. **Co-parent permissions** (see the matrix
  under Accounts): vault max and Reset Bucks & history are admin-only
  RPCs; tasks/treats are creator-or-admin for edit/delete via
  `created_by` (backfilled to the admin; NULL = admin-owned).
- Row Level Security is enabled on **every** table and is
  **membership-aware**: a pending member reads only their own
  profile/membership; an active child reads only their own pockets'
  state/requests/history plus those families' catalogs and vaults; a
  member of family A sees nothing of family B except their own
  memberships; linking codes and member profile lists (including phone
  numbers) are active-grown-up-only per family; anonymous users see
  nothing.
- **All writes go through security-definer RPCs** (`dada_*` functions)
  that check the caller's role server-side and run as single Postgres
  transactions with row locks — earn/unearn/strikes/spend
  create-approve-deny/savings/interest/catalog/vault-cap/reset,
  family create/join (sign-up + additional), confirm/decline member,
  rename family, pocket label, code rotation, member removal, account
  deletion. Every family-scoped RPC validates `p_family_id` against
  the caller's membership and role in that family.
  Spend-request prices always come from the catalog server-side, never
  from the client. A partial unique index enforces one pending spend
  request per child. Direct INSERT/UPDATE/DELETE on economy tables is
  revoked from `authenticated`; profile edits are own-row-only with a
  trigger forbidding role/family/link-status changes.
- Linking codes are 8 characters for new families (existing 6-character
  codes keep working), join attempts are throttled per account
  (10 wrong tries/hour → 1-hour lock), and grown-ups can rotate the
  code. The old client-callable code-lookup RPC is revoked so it can't
  be used as a guessing oracle.
- Passwords: 8+ characters for new sign-ups and password changes
  (existing shorter passwords keep working until changed).
- The Supabase JS CDN script is pinned to an exact version with an SRI
  hash, and every page carries a Content-Security-Policy meta tag.

**Before the migration is run** the client detects the missing RPCs and
falls back to the original Dec 9 direct-write paths, so the family app
keeps working — with the Dec 9 limits: RLS isolates families but does
not re-check parent-vs-child on every write, and economy mutations are
client-side read-modify-write. Running the migration is what closes
those gaps; nothing else needs to change afterwards.

**Decisions still open (flagged, not silently changed):**

- *Email confirmation codes are built* (sign-up + password reset by
  emailed 6-digit code) but activate only when Cesar flips the dashboard
  steps in setup §2 (custom SMTP + `{{ .Token }}` templates + Confirm
  email ON, in that order). Until then confirmation stays OFF and
  sign-up is unchanged; existing accounts are unaffected either way.
- *Custom SMTP:* Supabase's built-in auth email sender is rate-limited
  (2/hour) and only delivers to the project's own team addresses, so
  password-reset / email-change mail won't reliably reach real users
  until a custom SMTP provider is configured (free tiers exist; needs
  an account + sending domain). The code flows are built and waiting on
  it — exact dashboard steps, including Site URL / redirect allow-list
  (`https://cabriace.github.io/dada-bucks/index.html`), are in setup §2.
- *Whole-family deletion:* a founding parent with linked members cannot
  delete their account (by design, so kids are never stranded). Whether
  to offer "delete the entire family" is a product decision.
- *CAPTCHA (e.g. Cloudflare Turnstile, free)* on sign-up/sign-in/reset
  before public launch, to blunt account-creation spam (which also
  weakens per-account join throttling).
- *Password minimum 8 for kids* is a usability/security trade-off to
  confirm with real kid use.

**Roadmap notes (Dec 10 direction):** website first for easy access
everywhere; eventual publishable iOS app, one step at a time. Supabase
Auth + RLS + RPCs carry over to native unchanged; account deletion
(App Store requirement) is already in scope above. Before publishing:
Sign in with Apple if social login is ever added, and a kids-privacy /
parental-gate review. Settings is now a native-style hub (built Dec 10
from Cesar's reference screenshots — structure borrowed, V3 look kept):
profile header card, grouped icon rows with chevrons, tap-through
sub-pages with back buttons, strike reset (with confirmation) at the
hub bottom, reset Bucks &amp; history + delete account in Security's
danger zone (password + typed confirmation each). Kid "Me" uses the same pattern, kept
simple: profile, email/password, history — no danger zone, no family
controls.

**Installable PWA (approved Dec 10, 2026):** `manifest.webmanifest` +
coin icons (`icons/`, incl. maskable + apple-touch) make the site
Add-to-Home-Screen installable, opening full-screen (standalone) with
the purple theme. Deliberately NO service worker: iOS install doesn't
need one, and skipping it avoids stale-version pinning — every open
loads the freshest deploy. To install on iPhone/iPad Safari: open
https://cabriace.github.io/dada-bucks/ → Share → Add to Home Screen →
Add. Install from the page each person uses (Sophia from the kid view
after sign-in, Cesar from the parent view); each device keeps its own
signed-in session.

## What remains

- **Cesar's future ideas:**
  - ~~9 PM payout model~~ — **built Dec 13, 2026** (see rules above;
    needs the Dec 13 repair paste on the existing project). Testing
    payday without waiting for 9 PM: earn a task (pending, balance
    unchanged), then either wait for 9 PM and reopen the app, or —
    on a throwaway/test family only — set that family's timezone in
    Supabase Table Editor to a zone where it is already past 9 PM and
    reopen; pending pays as one Payday transaction. Set it back after.
  - **Strike fines:** a strike could carry a small fine/fee the child
    pays, as an additional consequence alongside the strike-3 forfeit.
    Not built.
- Optional future polish: a PIN gate on the parent page, push
  notifications to the optional phone number. (Email change and
  password reset flows are built; delivery needs custom SMTP — see
  Security model decisions.)
