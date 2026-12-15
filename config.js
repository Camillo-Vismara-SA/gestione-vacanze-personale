// Configurazione Supabase (progetto gestione-vacanze).
// La chiave publishable/anon è pubblica per design: la sicurezza è data
// dalle policy RLS nel database.
//
// ⚠️ NON inserire MAI qui la chiave "secret"/"service_role": quella bypassa
// la sicurezza e deve restare segreta, fuori dal frontend.
window.APP_CONFIG = {
  SUPABASE_URL: "https://mzlhcnckzpqgykvhcpgq.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_YdkZhdQWUlDukyk6hYgesg_yltBgVtd",
};
