// ============================================================================
// Edge Function "invite-employee" — invito dipendenti dall'interfaccia app.
//
// Perché serve: invitare un utente (auth.admin.inviteUserByEmail) richiede la
// chiave service_role, che NON deve mai stare nel frontend pubblicato su
// GitHub Pages. Questa funzione gira sui server Supabase, verifica che chi
// chiama sia l'amministratore e solo allora invia l'invito.
//
// Deploy una tantum dalla dashboard Supabase:
//   Edge Functions -> Deploy a new function -> nome: invite-employee
//   -> incolla tutto questo file -> Deploy.
// Le variabili SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY sono fornite
// automaticamente da Supabase alle Edge Functions: non vanno inserite a mano
// e la service_role non va mai copiata nel frontend o su GitHub.
// ============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

const SITE_URL = "https://camillo-vismara-sa.github.io/gestione-vacanze-personale/";

const DEPARTMENTS = [
  "Autisti",
  "Autogruisti",
  "Meccanici",
  "Ufficio tecnico",
  "Amministrazione",
  "Direzione",
];

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://camillo-vismara-sa.github.io",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ ok: false, error: message }, status);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return errorResponse("Metodo non consentito.", 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return errorResponse(
      "Configurazione del server incompleta. Contatta chi gestisce la piattaforma.",
      500,
    );
  }

  // Client con service role: usato SOLO qui sul server, mai esposto al browser.
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // 1) Verifica il JWT del chiamante.
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return errorResponse("Devi accedere alla piattaforma per invitare dipendenti.", 401);
  }
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData?.user) {
    return errorResponse("Sessione non valida o scaduta: esci e accedi di nuovo.", 401);
  }

  // 2) Solo un amministratore attivo può invitare.
  const { data: callerProfile, error: callerError } = await admin
    .from("profiles")
    .select("id, role, is_active")
    .eq("id", userData.user.id)
    .maybeSingle();
  if (callerError) {
    return errorResponse("Impossibile verificare il tuo profilo. Riprova tra poco.", 500);
  }
  if (!callerProfile || callerProfile.role !== "admin" || !callerProfile.is_active) {
    return errorResponse(
      "Solo l'amministratore può invitare nuovi dipendenti.",
      403,
    );
  }

  // 3) Valida i dati ricevuti dal form.
  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return errorResponse("Dati non validi: ricarica la pagina e riprova.", 400);
  }

  const email = String(payload.email || "").trim().toLowerCase();
  const fullName = String(payload.full_name || "").trim();
  const department = String(payload.department || "").trim();
  const annualLeaveDays = Number(payload.annual_leave_days);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return errorResponse("Inserisci un indirizzo email valido.", 400);
  }
  if (!fullName) {
    return errorResponse("Inserisci nome e cognome del dipendente.", 400);
  }
  if (!DEPARTMENTS.includes(department)) {
    return errorResponse(
      `Reparto non valido. Scegli tra: ${DEPARTMENTS.join(", ")}.`,
      400,
    );
  }
  if (!Number.isFinite(annualLeaveDays) || annualLeaveDays < 0 || annualLeaveDays > 366) {
    return errorResponse(
      "I giorni di ferie annuali devono essere un numero tra 0 e 366.",
      400,
    );
  }

  // 4) Se esiste già un profilo con questa email, non inviare un doppione.
  const { data: existing, error: existingError } = await admin
    .from("profiles")
    .select("id, email")
    .ilike("email", email)
    .maybeSingle();
  if (existingError) {
    return errorResponse("Impossibile controllare l'elenco dipendenti. Riprova tra poco.", 500);
  }
  if (existing) {
    return errorResponse(
      `Esiste già un dipendente con l'email ${email}. Controlla l'elenco in Impostazioni → Dipendenti.`,
      409,
    );
  }

  // 5) Invia l'invito: il dipendente riceve un'email e sceglie la password.
  const { data: invited, error: inviteError } = await admin.auth.admin
    .inviteUserByEmail(email, {
      redirectTo: SITE_URL,
      data: { full_name: fullName },
    });

  if (inviteError || !invited?.user) {
    const msg = inviteError?.message || "";
    if (/already.*registered|already exists|duplicate/i.test(msg)) {
      return errorResponse(
        `Esiste già un utente con l'email ${email}. Se non lo vedi tra i dipendenti, ` +
          "controlla in Supabase → Authentication → Users.",
        409,
      );
    }
    if (/rate limit|too many/i.test(msg)) {
      return errorResponse(
        "Troppi inviti in poco tempo: aspetta qualche minuto e riprova.",
        429,
      );
    }
    return errorResponse(
      "Invito non riuscito. Controlla che l'email sia corretta e riprova tra poco.",
      502,
    );
  }

  // 6) Completa la scheda dipendente. Il trigger su auth.users crea già il
  // profilo (ruolo employee): qui impostiamo nome, reparto e giorni annuali.
  // Upsert per coprire l'eventuale race con il trigger.
  const { error: profileError } = await admin
    .from("profiles")
    .upsert(
      {
        id: invited.user.id,
        email,
        full_name: fullName,
        department,
        annual_leave_days: annualLeaveDays,
        role: "employee",
        is_active: true,
      },
      { onConflict: "id" },
    );

  if (profileError) {
    // L'invito è partito e il profilo base esiste (trigger): segnaliamo che
    // la scheda va completata a mano in Impostazioni → Dipendenti.
    return jsonResponse({
      ok: true,
      warning:
        "Invito inviato, ma la scheda non è stata completata automaticamente: " +
        "imposta reparto e giorni annuali in Impostazioni → Dipendenti.",
      user_id: invited.user.id,
      email,
    });
  }

  return jsonResponse({
    ok: true,
    user_id: invited.user.id,
    email,
    full_name: fullName,
    department,
    annual_leave_days: annualLeaveDays,
  });
});
