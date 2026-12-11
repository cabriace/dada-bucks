# Multi-family / two households — BUILDING v1 from 2026-12-11 (Cesar's call to start today; he'll edit after seeing it)

## Cesar's situation
- Cesar: admin of his family. Sophia: child. Christa (fiancée/stepmom): co-parent.
- Sophia's mom: co-parent at her household; mom's boyfriend may join too.
- Mom has another young child who may someday join the app — but NOT in
  Cesar's family account. Mom should be able to be admin of her own
  separate family.

## Working design (agreed shape in main chat, 2026-12-10)
- **Memberships model:** a person belongs to multiple families, with a
  role per family (admin here, co-parent there). Replaces today's
  one-profile-one-family tie (profiles.family_id + role).
- **Family switcher** in Settings/Family section; families can be named.
  Each family has its own vault, tasks, treats, linking code, members.
- Mom's other child lives only in mom's family — invisible to Cesar's
  family. Privacy boundary holds both ways.

## DECISION LOCKED (Cesar, 2026-12-10 11:37 PM MT)
**Separate economies per household — two pockets, one screen.**
- Each household runs its own vault, tasks, treats, and rules.
- Sophia's kid view shows both pockets side by side, labeled by house
  (e.g. "Dad's house" / "Mom's house") — not two bank accounts, just
  two clearly labeled pockets on one screen.
- Grown-up-approved transfers between pockets: possible later addition,
  NOT v1.
- The shared-economy option (one balance across houses) is CLOSED.

## Implementation notes (when phased in)
- Data-model change: memberships join table (user × family × role ×
  link_status) + RLS/RPC rework everywhere family_id is derived from
  the caller's profile. Child state is per family (separate economies,
  per the locked decision above); kid UI aggregates both pockets.
- Cesar moved this up 2026-12-11: build v1 now, fold into the pending
  security migration so he runs ONE paste; app keeps working
  single-family until he runs it. Pocket labels: default = family name,
  customizable per child in kid view only (e.g. "Dad's house").

## v1 BUILT 2026-12-11 (activates on the one migration paste)
- Folded into supabase/migration-2026-12-10-accounts-security.sql (same
  filename): memberships authoritative, profiles = identity + legacy
  mirror, families.name (backfill "<admin>'s family"), child_state /
  daily_state / task_progress keyed per family, pocket_label on the
  child membership, all RPCs take p_family_id validated against
  membership+role, RLS membership-aware, removal = membership removal
  (account deleted only if no memberships remain).
- Client: probes dada_my_memberships(); pre-migration = exact
  single-family app + plain notes. Post-migration: grown-up family
  switcher (header + Settings → Family: My families switch/rename/
  create/join-as-co-parent), kid two pockets side by side with
  customizable labels + join-another-family in Me, dual-role routing
  (parent default, Kid/Grown-up view links).
- Validated: scratch Postgres 16 (backfill/RLS/multi-family assertions,
  re-run, fresh schema equivalence), 86-assertion client harness, live
  throwaway single-family regression pre-migration. NOT yet live-tested
  post-migration (needs Cesar's paste; then verify family name,
  balances, Christa co-parent, Sophia pocket label).
- Phased/later: pocket transfers (grown-up-approved), grown-up-set
  pocket labels, learning section (separate design doc).
