// ============================================================================
// Edge Function "notify-leave-request" — notifiche email sulle richieste.
//
// Viene chiamata da un Database Webhook Supabase sulla tabella
// public.leave_requests (eventi INSERT e UPDATE):
//   * INSERT di una richiesta del dipendente (origin='employee',
//     status='pending')  -> email a tutti gli amministratori attivi.
//   * UPDATE con cambio stato pending -> approved/rejected
//     -> email al dipendente con l'esito.
// Tutti gli altri eventi vengono ignorati (200 "skipped"), così non partono
// doppioni: niente email per le assenze inserite dall'admin (origin='admin')
// e niente email se lo stato non cambia.
//
// Sicurezza:
//   * Il webhook deve mandare l'header x-webhook-secret uguale al secret
//     WEBHOOK_SECRET impostato su Supabase. Se il secret non è configurato,
//     la funzione rifiuta tutto (fail closed).
//   * I dati della richiesta vengono ri-letti dal database con la service
//     role: del payload del webhook ci si fida solo per l'id e per lo stato
//     precedente (old_record), mai per nomi/date/email.
//   * Nessun segreto in questo file: BREVO_API_KEY, RESEND_API_KEY, WEBHOOK_SECRET e gli
//     altri valori stanno nei Secrets delle Edge Functions su Supabase.
//
// Invio email: Brevo se è impostato il secret BREVO_API_KEY
//   (mittente verificato sacha@vismara.ch, consegna anche ai
//   colleghi), altrimenti fallback Resend con RESEND_API_KEY.
//   * NOTIFY_FROM_EMAIL (opzionale) mittente "Nome <email>";
//     default Brevo: "Gestione Vacanze <sacha@vismara.ch>".
//   * NOTIFY_REPLY_TO   (opzionale) indirizzo per le risposte.
//
// Deploy una tantum dalla dashboard Supabase (vedi README, passo 9):
//   Edge Functions -> Deploy a new function -> nome: notify-leave-request
//   -> incolla tutto questo file -> Deploy, con "Verify JWT" DISATTIVATO
//   (il webhook si autentica con x-webhook-secret, non con un JWT utente).
// ============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

const SITE_URL = "https://camillo-vismara-sa.github.io/gestione-vacanze-personale/";
const DEFAULT_FROM = "Gestione Vacanze <onboarding@resend.dev>";

interface LeaveRequestRow {
  id: string;
  employee_id: string;
  absence_type_id: string;
  start_date: string;
  end_date: string;
  start_half: boolean;
  end_half: boolean;
  status: string;
  origin: string;
  employee_note: string;
  admin_note: string;
}

interface ProfileRow {
  id: string;
  email: string;
  full_name: string;
  department: string;
  role: string;
  is_active: boolean;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** "2026-12-24" -> "24/12/2026" (senza passare da Date, niente fusi orari). */
function formatDate(isoDate: string): string {
  const [year, month, day] = String(isoDate || "").slice(0, 10).split("-");
  if (!year || !month || !day) return String(isoDate || "");
  return `${day}/${month}/${year}`;
}

/** Periodo leggibile, con le mezze giornate segnalate. */
function formatPeriod(req: LeaveRequestRow): string {
  const start = formatDate(req.start_date);
  const end = formatDate(req.end_date);
  if (req.start_date === req.end_date) {
    const half = req.start_half || req.end_half ? " (mezza giornata)" : "";
    return `${start}${half}`;
  }
  const parts: string[] = [];
  if (req.start_half) parts.push("primo giorno: mezza giornata");
  if (req.end_half) parts.push("ultimo giorno: mezza giornata");
  const suffix = parts.length ? ` (${parts.join("; ")})` : "";
  return `dal ${start} al ${end}${suffix}`;
}

/** Confronto a tempo (quasi) costante per il secret del webhook. */
function secretMatches(provided: string, expected: string): boolean {
  if (!provided || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

interface EmailMessage {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

/** Estrae nome/email da "Nome <email>" o da una email semplice. */
function parseSender(
  value: string | undefined,
  defaultName: string,
  defaultEmail: string,
): { name: string; email: string } {
  const raw = (value || "").trim();
  const match = raw.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  if (match) return { name: match[1].trim() || defaultName, email: match[2].trim() };
  if (/^[^\s@]+@[^\s@]+$/.test(raw)) return { name: defaultName, email: raw };
  return { name: defaultName, email: defaultEmail };
}

/**
 * Invia una email: Brevo se BREVO_API_KEY è configurata (mittente
 * verificato, consegna anche ai colleghi), altrimenti fallback Resend.
 * Ritorna un errore leggibile o null se ok. Nessun segreto nei log.
 */
async function sendEmail(message: EmailMessage): Promise<string | null> {
  const brevoKey = Deno.env.get("BREVO_API_KEY")?.trim();
  if (brevoKey) return sendEmailBrevo(message, brevoKey);
  return sendEmailResend(message);
}

async function sendEmailBrevo(
  message: EmailMessage,
  apiKey: string,
): Promise<string | null> {
  const sender = parseSender(
    Deno.env.get("NOTIFY_FROM_EMAIL"),
    "Gestione Vacanze",
    "sacha@vismara.ch",
  );
  const replyTo = Deno.env.get("NOTIFY_REPLY_TO")?.trim();
  const body: Record<string, unknown> = {
    sender,
    to: message.to.map((email) => ({ email })),
    subject: message.subject,
    htmlContent: message.html,
  };
  if (message.text) body.textContent = message.text;
  if (replyTo) body.replyTo = { email: replyTo };

  let response: Response;
  try {
    response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error("Brevo: errore di rete", err);
    return "Impossibile contattare il servizio email (Brevo).";
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    console.error(`Brevo: HTTP ${response.status}`, detail);
    return `Invio email non riuscito (Brevo HTTP ${response.status}). ` +
      "Controlla BREVO_API_KEY e che il mittente sia verificato su Brevo.";
  }
  return null;
}

/** Fallback storico Resend, usato solo senza BREVO_API_KEY. */
async function sendEmailResend(message: EmailMessage): Promise<string | null> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) {
    return "Nessun servizio email configurato: imposta BREVO_API_KEY " +
      "(consigliato) oppure RESEND_API_KEY nei Secrets delle Edge Functions.";
  }
  const from = Deno.env.get("NOTIFY_FROM_EMAIL")?.trim() || DEFAULT_FROM;
  const replyTo = Deno.env.get("NOTIFY_REPLY_TO")?.trim();
  const body: Record<string, unknown> = {
    from,
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  };
  if (replyTo) body.reply_to = replyTo;
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error("Resend: errore di rete", err);
    return "Impossibile contattare il servizio email (Resend).";
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    console.error(`Resend: HTTP ${response.status}`, detail);
    return `Invio email non riuscito (Resend HTTP ${response.status}). ` +
      "Controlla API key e mittente/dominio verificato su Resend.";
  }
  return null;
}

function emailHtml(title: string, lines: string[]): string {
  const paragraphs = lines
    .map((line) => `<p style="margin:0 0 12px">${escapeHtml(line)}</p>`)
    .join("");
  return `<!doctype html>
<html lang="it"><body style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.5">
<h2 style="margin:0 0 16px">${escapeHtml(title)}</h2>
${paragraphs}
<p style="margin:20px 0 0"><a href="${SITE_URL}" style="background:#2563eb;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none">Apri la piattaforma ferie</a></p>
<p style="margin:16px 0 0;color:#6b7280;font-size:13px">${SITE_URL}</p>
</body></html>`;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "Metodo non consentito." }, 405);
  }

  // 1) Autenticazione del webhook: secret obbligatorio (fail closed).
  const webhookSecret = Deno.env.get("WEBHOOK_SECRET");
  if (!webhookSecret) {
    console.error("WEBHOOK_SECRET non configurata: notifiche disattivate.");
    return jsonResponse(
      {
        ok: false,
        error:
          "WEBHOOK_SECRET non configurata nei Secrets delle Edge Functions: " +
          "notifiche email disattivate finché non viene impostata.",
      },
      500,
    );
  }
  const providedSecret = req.headers.get("x-webhook-secret") || "";
  if (!secretMatches(providedSecret, webhookSecret)) {
    return jsonResponse({ ok: false, error: "Webhook non autorizzato." }, 401);
  }

  // 2) Payload del Database Webhook: { type, table, record, old_record }.
  let payload: {
    type?: string;
    record?: Partial<LeaveRequestRow> | null;
    old_record?: Partial<LeaveRequestRow> | null;
  };
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "Payload non valido." }, 400);
  }

  const eventType = String(payload.type || "").toUpperCase();
  const requestId = payload.record?.id;
  if (!requestId || (eventType !== "INSERT" && eventType !== "UPDATE")) {
    return jsonResponse({ ok: true, skipped: "evento non gestito" });
  }
  const oldStatus = payload.old_record?.status;

  // 3) Ri-legge la richiesta dal database (service role, solo lato server).
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(
      { ok: false, error: "Configurazione del server incompleta." },
      500,
    );
  }
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: request, error: requestError } = await admin
    .from("leave_requests")
    .select(
      "id, employee_id, absence_type_id, start_date, end_date, start_half, " +
        "end_half, status, origin, employee_note, admin_note",
    )
    .eq("id", requestId)
    .maybeSingle<LeaveRequestRow>();
  if (requestError) {
    console.error("Lettura richiesta fallita", requestError);
    return jsonResponse(
      { ok: false, error: "Impossibile leggere la richiesta." },
      500,
    );
  }
  if (!request) {
    // Richiesta già eliminata: niente da notificare.
    return jsonResponse({ ok: true, skipped: "richiesta non trovata" });
  }

  // 4) Decide se questo evento va notificato.
  const isNewEmployeeRequest = eventType === "INSERT" &&
    request.origin === "employee" &&
    request.status === "pending";
  const isDecision = eventType === "UPDATE" &&
    oldStatus === "pending" &&
    (request.status === "approved" || request.status === "rejected");

  if (!isNewEmployeeRequest && !isDecision) {
    return jsonResponse({
      ok: true,
      skipped: `nessuna notifica per ${eventType} ` +
        `(origin=${request.origin}, status=${request.status}` +
        `${oldStatus ? `, prima=${oldStatus}` : ""})`,
    });
  }

  // 5) Dati per comporre l'email: dipendente, tipo assenza, amministratori.
  const [{ data: employee }, { data: absenceType }, { data: admins }] =
    await Promise.all([
      admin
        .from("profiles")
        .select("id, email, full_name, department, role, is_active")
        .eq("id", request.employee_id)
        .maybeSingle<ProfileRow>(),
      admin
        .from("absence_types")
        .select("name")
        .eq("id", request.absence_type_id)
        .maybeSingle<{ name: string }>(),
      admin
        .from("profiles")
        .select("id, email, full_name, department, role, is_active")
        .eq("role", "admin")
        .eq("is_active", true)
        .returns<ProfileRow[]>(),
    ]);

  const employeeName = employee?.full_name?.trim() ||
    employee?.email ||
    "Un dipendente";
  const department = employee?.department?.trim() || "";
  const absenceName = absenceType?.name || "Assenza";
  const period = formatPeriod(request);

  if (isNewEmployeeRequest) {
    const recipients = (admins || [])
      .map((a) => a.email?.trim())
      .filter((email): email is string => Boolean(email));
    if (!recipients.length) {
      console.error("Nessun amministratore attivo con email: notifica saltata.");
      return jsonResponse({ ok: true, skipped: "nessun admin da avvisare" });
    }

    const subject = `Nuova richiesta ferie: ${employeeName}` +
      (department ? ` (${department})` : "");
    const lines = [
      `${employeeName}${department ? ` (${department})` : ""} ha creato una nuova richiesta.`,
      `Tipo: ${absenceName}`,
      `Periodo: ${period}`,
    ];
    if (request.employee_note?.trim()) {
      lines.push(`Nota del dipendente: ${request.employee_note.trim()}`);
    }
    lines.push(
      "La richiesta è in attesa (arancione nel planning): aprila nella " +
        "piattaforma per approvarla o rifiutarla.",
    );

    const error = await sendEmail({
      to: recipients,
      subject,
      text: `${lines.join("\n")}\n\nPiattaforma: ${SITE_URL}`,
      html: emailHtml("Nuova richiesta ferie", lines),
    });
    if (error) return jsonResponse({ ok: false, error }, 502);
    return jsonResponse({ ok: true, notified: "admin", recipients });
  }

  // Esito al dipendente.
  const employeeEmail = employee?.email?.trim();
  if (!employeeEmail) {
    console.error("Dipendente senza email: notifica esito saltata.");
    return jsonResponse({ ok: true, skipped: "dipendente senza email" });
  }

  const approved = request.status === "approved";
  const subject = approved
    ? `Richiesta approvata: ${absenceName} ${period}`
    : `Richiesta non approvata: ${absenceName} ${period}`;
  const lines = [
    `Ciao ${employeeName},`,
    approved
      ? `la tua richiesta di ${absenceName.toLowerCase()} per il periodo ${period} è stata approvata. ✅`
      : `la tua richiesta di ${absenceName.toLowerCase()} per il periodo ${period} non è stata approvata.`,
  ];
  if (request.admin_note?.trim()) {
    lines.push(`Nota dell'approvatore: ${request.admin_note.trim()}`);
  }
  lines.push(
    approved
      ? "Nel planning la vedrai in verde. Dopo l'approvazione non è più modificabile: per cambiamenti contatta l'approvatore."
      : "Per qualsiasi chiarimento contatta l'approvatore.",
  );

  const error = await sendEmail({
    to: [employeeEmail],
    subject,
    text: `${lines.join("\n")}\n\nPiattaforma: ${SITE_URL}`,
    html: emailHtml(
      approved ? "Richiesta approvata ✅" : "Richiesta non approvata",
      lines,
    ),
  });
  if (error) return jsonResponse({ ok: false, error }, 502);
  return jsonResponse({ ok: true, notified: "employee", status: request.status });
});
