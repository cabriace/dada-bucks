-- Dada Bucks repair (2026-12-11): "permission denied for function
-- dada_join_additional_family" when joining another family by code.
--
-- Diagnosis: the grant below already exists in the Dec 10/11 migration
-- and authenticated joins were verified working live with throwaway
-- accounts. The error reproduces exactly when the request goes out
-- ANONYMOUSLY (expired/stale sign-in on that device/tab — e.g. after
-- switching accounts in the same browser), because anon correctly has
-- no EXECUTE on this function. The real fix is client-side (shipped
-- same day): the app now checks/refreshes the session before joining
-- and translates the raw error into "sign out, sign back in".
--
-- This file is belt-and-suspenders only: it re-asserts the EXECUTE
-- grants for the multi-family join/create RPCs and asks PostgREST to
-- reload its schema cache. Idempotent and harmless to run; paste the
-- whole file into Supabase SQL Editor and Run if joining still fails
-- after signing out and back in on that device. Success = "Success.
-- No rows returned".

begin;

grant execute on function
  public.dada_create_additional_family(text),
  public.dada_join_additional_family(text, text),
  public.dada_my_memberships()
  to authenticated;

-- Never grant these to anon/PUBLIC: joining requires a signed-in
-- account, and the linking code must not be probeable anonymously.
revoke execute on function
  public.dada_create_additional_family(text),
  public.dada_join_additional_family(text, text),
  public.dada_my_memberships()
  from public, anon;

commit;

-- Refresh PostgREST's schema cache (outside the transaction).
notify pgrst, 'reload schema';
