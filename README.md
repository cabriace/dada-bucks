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

### 1. Apply the database schema

In the Supabase dashboard: **SQL Editor → New query**, paste the whole of
[`supabase/schema.sql`](supabase/schema.sql), and **Run**. That creates all
tables, the linking-code helpers, Row Level Security policies (every row
scoped to the signed-in user's own family), and the realtime publication.

### 2. Turn OFF email confirmation

**Dashboard → Authentication → Providers → Email → "Confirm email" → OFF**,
then Save. The product spec says no identity verification, so accounts
should work the moment they're created. (The app still behaves politely
if this is left on: sign-up shows a "check your email" screen, and after
confirming, a one-time "finish setup" screen completes onboarding.)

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

- **Hosting (still to do):** push this folder to GitHub and enable
  **GitHub Pages** — it's a fully static site, so it deploys as-is. The
  Supabase backend works the same from any origin.

## Accounts & onboarding (how linking works)

| Step | What happens |
|------|--------------|
| **Parent sign-up** | Email + password (+ optional phone, notifications only). Creates a **family**, generates its **linking code**, seeds the starter tasks/treats and a full 1000 DB vault. The code is shown BIG on the success screen — and lives in Settings afterwards. |
| **Co-Parent sign-up** | Email + password + the family's linking code → joins that family as a grown-up, active immediately. |
| **Child sign-up** | Name + avatar + email + password + the parent linking code → profile created in that family as **pending**. The child sees a "a grown-up needs to say yes" screen and cannot use the app yet. |
| **Parent confirms** | Pending children appear in **Settings → Link requests** (and as a banner on Home). **Say yes** → profile becomes active + a child stash (0 DB) is created. **No** → the profile row is deleted. |
| **Sign-in** | Email + password for everyone; the app routes by role: grown-ups → `parent.html`, confirmed kids → `kid.html`, pending kids → the waiting screen. |

Notes on declining: deleting the profile is the whole block. The child's
Supabase *auth account* still exists (deleting it would need an admin
API), so if they sign in again they land on "finish setup" and would need
the linking code to re-apply — a grown-up still has to say yes.

## The pages

| Page          | Who it's for | What's in it |
|---------------|--------------|--------------|
| `index.html`  | Everyone     | Entry + onboarding: role selection ("I'm a Parent" / "I'm a Child"), sign-in, sign-up, linking-code + waiting success screens, finish-setup fallback |
| `parent.html` | Grown-ups    | **Home** (vault + child stash + savings, today's earnings, strikes, pending requests, link-request banner) · **Earn** (task tracker with + / −) · **Requests** (approve / deny spends from any child) · **Settings** (family linking code, link requests, my-profile editor, vault max editor, manage tasks & treats, reset strikes, transaction history). A **Managing** dropdown at the top picks which child you're looking at (all children share the one family linking code). |
| `kid.html`    | Kids only    | **💰 My Bucks** (giant balance + a savings card that taps through to…) · **🛒 Shop** (build a treat request) · **🐷 Savings** (savings balance, how interest grows, the 100→+1/day ladder, move Bucks in/out) · **😀 Me** (profile editor: name + avatar, balance, history) |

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

- Row Level Security is enabled on **every** table. Policies resolve the
  signed-in user's family through a `current_family_id()` helper and only
  ever expose that family's rows; anonymous users see nothing.
- Two deliberate simplifications (fine for a family app, noted here so
  they're a choice, not a surprise):
  1. Within a family, any member's session can perform family actions —
     RLS isolates *families*, it doesn't re-check "is this specific user
     a parent" on every write. The grown-up/kid split is enforced by the
     app's pages and routing.
  2. Economy mutations are client-side read-modify-write sequences in
     `store.js` rather than single Postgres transactions. If Dada Bucks
     ever grows beyond one family per household, those methods are the
     ones to move into RPC functions.
- Linking codes are looked up through a `security definer` RPC that
  returns only the family id — a joining user can't read the family table
  itself.

## What remains

- **Cesar's future ideas (noted Dec 9, 2026 — NOT built yet, he likes
  the current behavior for now):**
  - **9 PM payout model:** instead of Bucks landing instantly, the day's
    earnings would pay out at 9:00 PM that same day — and 3 strikes
    before 9 PM means no Bucks for that day at all.
  - **Strike fines:** a strike could carry a small fine/fee the child
    pays, as an additional consequence alongside the strike-3 forfeit.
- Optional future polish: a PIN gate on the parent page, push
  notifications to the optional phone number, email change (needs a
  confirmation-email flow; password change is built — profile editors
  on both pages).
