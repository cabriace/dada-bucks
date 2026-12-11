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

### 1. Apply the database schema, then the security migration

In the Supabase dashboard: **SQL Editor → New query**, paste the whole of
[`supabase/schema.sql`](supabase/schema.sql), and **Run**. That creates all
tables, the linking-code helpers, Row Level Security policies (every row
scoped to the signed-in user's own family), and the realtime publication.

Then run [`supabase/migration-2026-12-10-accounts-security.sql`](supabase/migration-2026-12-10-accounts-security.sql)
the same way (paste whole file → **Run**; success = "Success. No rows
returned"). That installs the hardened model described under
[Security model](#security-model): role-aware RLS, atomic RPCs for every
economy/account write, 8-character linking codes for new families
(existing 6-character codes keep working), join-attempt throttling,
code rotation, and account-deletion RPCs. It runs in one transaction —
if anything fails, nothing is applied. **Until it is run**, the client
automatically falls back to the original direct-write paths (and the
rotate-code / delete-account buttons say so plainly instead of faking
success). After running it, hard-refresh the app on each device.
(The older `migration-2026-12-09-savings.sql` is only for databases
created before Savings existed; `schema.sql` already includes it.)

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
| **Landing page** | Logged-out visitors see what Dada Bucks is, with **Sign in** and **Create account**. Signed-in users skip it entirely and land on their dashboard. Sign-out returns to the landing page. |
| **Sign-in** | ONE email + password form for everyone (with a forgot-password link); the app routes by role: grown-ups → `parent.html`, confirmed kids → `kid.html`, pending members → the waiting screen. |
| **Parent sign-up** | Create account → "I'm a Parent" → name + email + password (8+ characters, typed twice) + optional phone. Creates a **family**, generates its **linking code** (8 characters for new families), seeds the starter tasks/treats and a full 1000 DB vault. The code is shown BIG on the success screen — and lives in Settings afterwards, where a grown-up can also rotate it (old code stops working immediately). |
| **Co-Parent sign-up** | Name + email + password + the family's linking code → **pending** until the **family admin** (the founding parent) says yes in Settings → Link requests. A leaked code alone grants nothing; pending co-parents see only a waiting screen. |
| **Child sign-up** | Create account → "I'm a Child" → name + avatar + email + password (8+, typed twice) + the parent linking code → profile created in that family as **pending**. The child sees a "a grown-up needs to say yes" screen and cannot use the app yet. |
| **Confirming members** | Pending children AND co-parents appear in **Settings → Link requests** (badged Child / Co-Parent; banner on Home). Children need any grown-up's yes; co-parents need the **admin's** yes. **Say yes** → active (+ child stash created for kids). **No** → profile row deleted; they would need the code and another yes to re-apply. |
| **Email confirmation code** | If Confirm email is ON in the dashboard (setup step 2), sign-up pauses at "type the 6-digit code we emailed you" (with resend), then onboarding finishes automatically. If OFF, no code screen. |
| **Forgot password** | Sign-in form → "Forgot password?" → emailed 6-digit code → type code + new password. The reset **link** also still works. The form always answers the same way, so it can't probe which emails have accounts. |
| **Email change** | Settings → Account & security (grown-ups) / Me → My account (kids): current email shown, new email + confirmation link(s) by email; the address changes only once clicked. |
| **Family members / remove** | Settings → **Family members** lists everyone with Admin / Co-Parent / Child badges. Grown-ups can remove a child (Bucks return to the vault); the **admin** can also remove a co-parent — both permanently delete that account (password re-check + type DELETE), then offer to rotate the linking code since they knew it. Built for the leaked-code / accepted-by-mistake case. Needs the Dec 10 security migration; fails plainly before it. |
| **Delete account** | Grown-up Settings → Account & security → Danger zone (password re-check + type DELETE). Refused while other family members are linked to a founding parent, or while kids would be left with no grown-up. No delete button on the kid page. Needs the Dec 10 security migration. |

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

## The pages

| Page          | Who it's for | What's in it |
|---------------|--------------|--------------|
| `index.html`  | Everyone     | Landing page (logged-out) + entry/onboarding: single sign-in form, forgot-password by emailed code (+ recovery link), email-confirmation code screen, Create account → role question ("I'm a Parent" / "I'm a Child") → sign-up, linking-code + waiting success screens, finish-setup fallback. Signed-in users skip the landing page. |
| `parent.html` | Grown-ups    | **Home** (vault + child stash + savings, today's earnings, strikes, pending requests, link-request banner) · **Earn** (task tracker with + / −) · **Requests** (approve / deny spends from any child) · **Settings** (native-style hub: profile header card, then grouped icon rows with chevrons — General: Account Details (name/picture/phone/email), Security (password, danger zone at the bottom: reset Bucks & history — admin only, password + type RESET — then delete account), Family (linking code + rotate, link requests with count badge, members + remove); Family & Bucks: Vault & Rules, Tasks & Payouts, Edit Treats, Transaction History — recent 5 with expand/collapse to the latest 50; Reset group at the very bottom: reset today's strikes (asks "are you sure?" first). Rows tap through to sub-pages with a ‹ Settings back button; tapping the Settings tab returns to the hub). A **Managing** dropdown at the top picks which child you're looking at (all children share the one family linking code). |
| `kid.html`    | Kids only    | **💰 My Bucks** (giant balance + a savings card that taps through to…) · **🛒 Shop** (build a treat request) · **🐷 Savings** (savings balance, how interest grows, Deposit/Withdraw buttons, then 🏆 Savings Achievements — the 100→+1/day ladder with reached tiers checked/crossed off as Completed) · **😀 Me** (hub: balance/savings header card, then My Profile / My Account / My History rows tapping through to sub-pages with a ‹ Me back button; history is recent 5 with expand/collapse) |

Both app pages require a signed-in session of the right role and bounce
everyone else back to `index.html`. `kid.html` deliberately contains **no**
parent controls, settings or strike controls — a child holding that link
cannot reach grown-up functions.

## How it works (the rules, enforced in code)

- The family **Vault** starts full at **1000 DB**. A parent can change
  the family's max in Settings (raising it mints the difference into the
  vault; it can't go below the Bucks already in circulation). Earning
  pays a child *from* the vault; approved spending returns Bucks *to*
  the vault — so vault + all child stashes + savings always total the cap.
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
- **Strikes:** 3 per day. On strike #3, **all of today's earnings are
  forfeited** back to the vault (recorded as a transaction) and earning
  is blocked until a grown-up resets strikes.
- **Spending:** the child builds one request in the Shop and taps
  *Complete*. The balance is locked for spending while a request is
  pending (only one at a time, and never more than the child's balance,
  with per-treat qty caps). A grown-up approves (Bucks move child → vault)
  or denies (nothing moves).
- Every earn, spend, forfeit and undo writes a **timestamped transaction**.
- Pages update **live**: the parent page hears about new requests and
  link requests as they happen, and the kid page hears about approvals
  and balance changes (Supabase realtime, with a refetch on window focus
  as a fallback).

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

`families` (linking code) · `profiles` (one per auth user: role
parent/coparent/child, display name, avatar, phone, link_status) ·
`family_state` (the vault) · `child_state` (each child's stash) ·
`tasks` / `spend_items` (per-family catalog) · `task_progress` +
`daily_state` (per child, per day) · `spend_requests` +
`spend_request_lines` · `transactions`.

### Security model

**Target state (after the Dec 10, 2026 migration is run):**

- **Family admin model:** the founding parent is the admin. Co-parents
  join pending and need the admin's yes; children need any grown-up's.
  The admin can remove a co-parent account entirely
  (`dada_remove_coparent`); grown-ups can remove a child. Removal
  deletes the auth account (not just unlinking), and the UI then offers
  to rotate the linking code. **Co-parent permissions** (see the matrix
  under Accounts): vault max and Reset Bucks & history are admin-only
  RPCs; tasks/treats are creator-or-admin for edit/delete via
  `created_by` (backfilled to the admin; NULL = admin-owned).
- Row Level Security is enabled on **every** table and is **role-aware**:
  a pending member (child or co-parent) can read only their own profile;
  an active child reads
  only their own state/requests/history plus the family catalog and
  vault; the linking code and the family profile list (including phone
  numbers) are grown-up-only; anonymous users see nothing.
- **All writes go through security-definer RPCs** (`dada_*` functions)
  that check the caller's role server-side and run as single Postgres
  transactions with row locks — earn/unearn/strikes/spend
  create-approve-deny/savings/interest/catalog/vault-cap/reset,
  family create/join, confirm/decline member, code rotation, account
  deletion, admin remove-co-parent.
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

- **Cesar's future ideas (noted Dec 9, 2026 — NOT built yet, he likes
  the current behavior for now):**
  - **9 PM payout model:** instead of Bucks landing instantly, the day's
    earnings would pay out at 9:00 PM that same day — and 3 strikes
    before 9 PM means no Bucks for that day at all.
  - **Strike fines:** a strike could carry a small fine/fee the child
    pays, as an additional consequence alongside the strike-3 forfeit.
- Optional future polish: a PIN gate on the parent page, push
  notifications to the optional phone number. (Email change and
  password reset flows are built; delivery needs custom SMTP — see
  Security model decisions.)
