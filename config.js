// Configurazione Supabase.
// Sostituisci i due valori qui sotto con quelli del tuo progetto:
// Supabase Dashboard > Project Settings > API
//   - SUPABASE_URL:      "Project URL"        (es. https://abcdefgh.supabase.co)
//   - SUPABASE_ANON_KEY: chiave "anon public" (è pubblica per design: la
//                        sicurezza è data dalle policy RLS nel database)
//
// ⚠️ NON inserire MAI qui la chiave "service_role": quella bypassa la
// sicurezza e deve restare segreta, fuori dal frontend.
window.APP_CONFIG = {
  SUPABASE_URL: "https://TUO-PROGETTO.supabase.co",
  SUPABASE_ANON_KEY: "INSERISCI_QUI_LA_CHIAVE_ANON_PUBLIC",
};
