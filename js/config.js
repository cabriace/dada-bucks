/**
 * Dada Bucks — configuration (js/config.js)
 * ---------------------------------------------------------------------------
 * Connection details for the Supabase backend.
 *
 * The publishable (anon) key below is DESIGNED to be embedded in client
 * code: it only grants whatever the Row Level Security policies in
 * supabase/schema.sql allow, and those policies scope every row to the
 * signed-in user's own family. Never put a service_role / secret key here
 * (or anywhere in this project) — that key would bypass all security.
 */
window.DADA_CONFIG = {
  SUPABASE_URL: 'https://kswbnliwvyhojtadrcxq.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_WKDR9HaUiUclzyTZOxXClQ_ah0ZU_jX'
};
