"use strict";

/* ============================================================================
   Gestione Vacanze Personale — frontend statico (GitHub Pages) + Supabase.
   La sicurezza vera è nel database (RLS + trigger in supabase/schema.sql):
   qui la UI nasconde solo ciò che l'utente non può fare comunque.
   ============================================================================ */

const COMPANY_NAME = "Camillo Vismara SA";
const APP_SUBTITLE = "Gestione vacanze e ferie del personale";

const $app = document.getElementById("app");
const $modalRoot = document.getElementById("modal-root");
const $toastRoot = document.getElementById("toast-root");

const state = {
  supabase: null,
  session: null,
  profile: null,          // profilo dell'utente loggato
  profiles: [],           // admin: tutti; dipendente: solo sé stesso (RLS)
  absenceTypes: [],
  holidays: [],
  customFields: [],
  requests: [],           // admin: tutte; dipendente: solo le proprie (RLS)
  activity: [],
  settings: { company_name: "Gestione Vacanze Personale", default_annual_leave_days: 25, allow_half_days: true },
  view: "planning",
  monthCursor: startOfMonth(new Date()),
  balanceYear: new Date().getFullYear(),
  requestFilter: "all",
  requestSearch: "",
  needsPasswordSetup: false,
  booting: true,
};

const MONTHS_IT = ["Gennaio","Febbraio","Marzo","Aprile","Maggio","Giugno",
                   "Luglio","Agosto","Settembre","Ottobre","Novembre","Dicembre"];
const DOW_IT = ["Dom","Lun","Mar","Mer","Gio","Ven","Sab"];

// Reparti dell'azienda: usati nel form di invito, nelle schede dipendente
// e per raggruppare il planning. La Edge Function invite-employee valida
// gli stessi valori lato server.
const DEPARTMENTS = [
  "Autisti",
  "Autogruisti",
  "Meccanici",
  "Ufficio tecnico",
  "Amministrazione",
  "Direzione",
];

/* ------------------------------ Utility ------------------------------ */

function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function parseISODate(iso) {
  const [y, m, d] = String(iso).split("-").map(Number);
  return new Date(y, m - 1, d);
}

function toISODate(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = parseISODate(iso);
  return `${d.getDate()} ${MONTHS_IT[d.getMonth()].slice(0, 3).toLowerCase()} ${d.getFullYear()}`;
}

function fmtDays(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return Number.isInteger(v) ? String(v) : String(v).replace(".", ",");
}

function initials(name, email) {
  const base = (name || email || "?").trim();
  const parts = base.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return base.slice(0, 2).toUpperCase();
}

function isAdmin() { return state.profile && state.profile.role === "admin"; }

// Ordinamento dipendenti: prima per reparto (nell'ordine di DEPARTMENTS,
// eventuali reparti personalizzati dopo, "senza reparto" in fondo), poi nome.
function departmentRank(department) {
  const dept = String(department || "").trim();
  if (!dept) return DEPARTMENTS.length + 1;
  const idx = DEPARTMENTS.indexOf(dept);
  return idx === -1 ? DEPARTMENTS.length : idx;
}

function compareProfiles(a, b) {
  const rankDiff = departmentRank(a.department) - departmentRank(b.department);
  if (rankDiff !== 0) return rankDiff;
  const deptDiff = String(a.department || "").localeCompare(String(b.department || ""), "it");
  if (deptDiff !== 0) return deptDiff;
  return (a.full_name || a.email).localeCompare(b.full_name || b.email, "it");
}

function departmentLabel(profile) {
  return String(profile.department || "").trim() || "Senza reparto";
}

// Opzioni del menu a tendina Reparto. Un valore personalizzato già presente
// in scheda (non tra le categorie standard) viene preservato come opzione.
function departmentOptionsHTML(selected) {
  const current = String(selected || "").trim();
  const options = [...DEPARTMENTS];
  if (current && !options.includes(current)) options.push(current);
  return `<option value="" ${current === "" ? "selected" : ""}>— Seleziona reparto —</option>` +
    options.map((d) => `<option value="${esc(d)}" ${d === current ? "selected" : ""}>${esc(d)}</option>`).join("");
}

function profileById(id) { return state.profiles.find((p) => p.id === id) || null; }
function typeById(id) { return state.absenceTypes.find((t) => t.id === id) || null; }
function holidaySet() { return new Set(state.holidays.map((h) => h.holiday_date)); }
function holidayName(iso) {
  const h = state.holidays.find((x) => x.holiday_date === iso);
  return h ? h.name : "";
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $toastRoot.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function friendlyError(error) {
  const msg = (error && error.message) || String(error || "Errore sconosciuto");
  if (/duplicate key|unique/i.test(msg)) return "Esiste già un elemento con lo stesso codice/valore univoco.";
  if (/foreign key/i.test(msg)) return "Non è possibile eliminare: l'elemento è usato da richieste esistenti. Disattivalo invece.";
  if (/row-level security|permission denied/i.test(msg)) return "Operazione non consentita dal database per il tuo profilo.";
  if (/invalid login credentials/i.test(msg)) return "Email o password non corretti.";
  if (/email not confirmed/i.test(msg)) return "Email non ancora confermata: controlla la posta e clicca il link di conferma.";
  return msg;
}

/* --------------------------- Calcoli ferie --------------------------- */

// Giorni lavorativi conteggiati: esclude weekend e festività, gestisce mezze giornate.
function requestDays(req) {
  if (!req.start_date || !req.end_date) return 0;
  const holidays = holidaySet();
  let total = 0;
  const cur = parseISODate(req.start_date);
  const end = parseISODate(req.end_date);
  if (end < cur) return 0;
  const sameDay = req.start_date === req.end_date;
  while (cur <= end) {
    const iso = toISODate(cur);
    const dow = cur.getDay();
    const isWorkday = dow !== 0 && dow !== 6 && !holidays.has(iso);
    if (isWorkday) {
      if (sameDay && (req.start_half || req.end_half)) total += 0.5;
      else {
        total += 1;
        if (iso === req.start_date && req.start_half) total -= 0.5;
        if (iso === req.end_date && req.end_half) total -= 0.5;
      }
    }
    cur.setDate(cur.getDate() + 1);
  }
  return Math.max(0, total);
}

function balanceFor(profile, year = new Date().getFullYear()) {
  let approved = 0, pending = 0;
  for (const req of state.requests) {
    if (req.employee_id !== profile.id) continue;
    if (parseISODate(req.start_date).getFullYear() !== year) continue;
    const type = typeById(req.absence_type_id);
    if (type && !type.deducts_balance) continue;
    if (req.status === "approved") approved += requestDays(req);
    else if (req.status === "pending") pending += requestDays(req);
  }
  const annual = Number(profile.annual_leave_days || 0);
  return { annual, approved, pending, remaining: annual - approved };
}

// Sovrapposizioni con richieste attive (in attesa/approvate) nello stesso periodo.
// Per l'admin controlla tutto il team; per il dipendente solo le proprie
// (le altre non sono visibili per privacy, la RLS le nasconde).
function findOverlaps(candidate, excludeId = null) {
  return state.requests.filter((r) => {
    if (excludeId && r.id === excludeId) return false;
    if (!["pending", "approved"].includes(r.status)) return false;
    return r.start_date <= candidate.end_date && candidate.start_date <= r.end_date;
  });
}

function requestClass(req) {
  if (req.origin === "admin" && req.status === "approved") return "admin";
  if (req.status === "pending") return "pending";
  if (req.status === "approved") return "approved";
  return "rejected";
}

function statusLabel(req) {
  if (req.origin === "admin" && req.status === "approved") return "Inserita dall'approvatore";
  return { pending: "In attesa", approved: "Approvata", rejected: "Rifiutata", cancelled: "Annullata" }[req.status] || req.status;
}

function canEmployeeEdit(req) {
  return !isAdmin() && req.employee_id === state.profile.id
    && req.status === "pending" && req.origin === "employee";
}

/* ------------------------------ Avvio ------------------------------ */

function isConfigured() {
  const cfg = window.APP_CONFIG || {};
  return Boolean(
    cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY
    && !cfg.SUPABASE_URL.includes("TUO-PROGETTO")
    && !cfg.SUPABASE_ANON_KEY.includes("INSERISCI_QUI")
    && /^https:\/\/.+\.supabase\.co\/?$/.test(cfg.SUPABASE_URL.trim())
  );
}

async function init() {
  // Link di invito / reset password: dopo il login via link, l'utente
  // deve impostare la propria password.
  const hash = window.location.hash || "";
  if (/type=(invite|recovery)/.test(hash)) state.needsPasswordSetup = true;

  if (!isConfigured()) { renderSetup(); return; }
  if (!window.supabase || !window.supabase.createClient) {
    renderFatal("Impossibile caricare la libreria Supabase. Controlla la connessione e ricarica la pagina.");
    return;
  }

  state.supabase = window.supabase.createClient(
    window.APP_CONFIG.SUPABASE_URL.trim(),
    window.APP_CONFIG.SUPABASE_ANON_KEY.trim()
  );

  const { data } = await state.supabase.auth.getSession();
  state.session = data.session;

  state.supabase.auth.onAuthStateChange(async (event, session) => {
    if (state.booting) return;
    if (event === "PASSWORD_RECOVERY") state.needsPasswordSetup = true;
    const wasLogged = Boolean(state.session);
    state.session = session;
    if (session && !wasLogged) await loadAndRender();
    if (!session && wasLogged) { state.profile = null; renderLogin(); }
  });

  state.booting = false;
  if (!state.session) { renderLogin(); return; }
  await loadAndRender();
}

async function loadAndRender() {
  renderLoading();
  try {
    await loadData();
  } catch (error) {
    renderFatal(friendlyError(error));
    return;
  }
  if (state.needsPasswordSetup) { renderSetPassword(); return; }
  if (!state.profile) { renderNoProfile(); return; }
  if (!state.profile.is_active) { renderInactive(); return; }
  renderApp();
}

async function loadData() {
  const sb = state.supabase;
  const userId = state.session.user.id;

  const [profileRes, profilesRes, typesRes, holidaysRes, fieldsRes, requestsRes, settingsRes] =
    await Promise.all([
      sb.from("profiles").select("*").eq("id", userId).maybeSingle(),
      sb.from("profiles").select("*").order("full_name"),
      sb.from("absence_types").select("*").order("sort_order").order("name"),
      sb.from("holidays").select("*").order("holiday_date"),
      sb.from("custom_field_definitions").select("*").order("sort_order").order("label"),
      sb.from("leave_requests").select("*").order("start_date", { ascending: false }),
      sb.from("app_settings").select("*").eq("id", 1).maybeSingle(),
    ]);

  for (const res of [profileRes, profilesRes, typesRes, holidaysRes, fieldsRes, requestsRes, settingsRes]) {
    if (res.error) throw res.error;
  }

  state.profile = profileRes.data;
  state.profiles = profilesRes.data || [];
  state.absenceTypes = typesRes.data || [];
  state.holidays = holidaysRes.data || [];
  state.customFields = fieldsRes.data || [];
  state.requests = requestsRes.data || [];
  if (settingsRes.data) state.settings = settingsRes.data;

  if (isAdmin()) {
    const act = await sb.from("activity_log").select("*")
      .order("created_at", { ascending: false }).limit(150);
    state.activity = act.error ? [] : (act.data || []);
  } else {
    state.activity = [];
  }
}

async function refresh() {
  await loadData();
  renderApp();
}

/* ------------------------- Schermate speciali ------------------------- */

function renderLoading() {
  $app.innerHTML = `<div class="boot"><div class="boot-card">
    <div class="spinner"></div><p>Caricamento…</p></div></div>`;
}

function renderFatal(message) {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card">
    <div class="logo-badge">⚠️</div>
    <h1>Qualcosa non va</h1>
    <p class="subtitle">${esc(message)}</p>
    <button class="btn btn-primary btn-block" data-action="reload">Ricarica la pagina</button>
  </div></div>`;
}

function renderSetup() {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card wide">
    <div class="logo-badge">V</div>
    <h1 style="text-align:center">Configurazione da completare</h1>
    <p class="subtitle" style="text-align:center">
      La piattaforma è pronta, ma mancano i dati di collegamento a Supabase
      (login e database condiviso).
    </p>
    <ol class="setup-steps">
      <li>Crea un progetto gratuito su <strong>supabase.com</strong>.</li>
      <li>In <strong>SQL Editor</strong> esegui il file <code>supabase/schema.sql</code> di questo progetto.</li>
      <li>Crea il tuo utente in <strong>Authentication → Users</strong> e promuovilo admin (istruzioni nel README).</li>
      <li>Apri <code>config.js</code> e inserisci <strong>Project URL</strong> e chiave <strong>anon public</strong>
          (Supabase → Project Settings → API).</li>
      <li>Pubblica su GitHub Pages e invia il link ai dipendenti via email.</li>
    </ol>
    <p class="small muted">Guida completa passo-passo nel file <code>README.md</code>.
    Non inserire mai la chiave <code>service_role</code> nel frontend.</p>
    <button class="btn btn-primary btn-block" data-action="reload">Ho configurato, ricarica</button>
  </div></div>`;
}

function renderLogin(errorMsg = "", okMsg = "") {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card">
    <div class="logo-badge">V</div>
    <h1>${COMPANY_NAME}</h1>
    <p class="brand-subtitle">${APP_SUBTITLE}</p>
    <p class="subtitle">Accedi con il tuo account personale per gestire le tue ferie.</p>
    ${errorMsg ? `<div class="form-error">${esc(errorMsg)}</div>` : ""}
    ${okMsg ? `<div class="form-ok">${esc(okMsg)}</div>` : ""}
    <form id="login-form">
      <div class="field">
        <label for="login-email">Email</label>
        <input class="input" id="login-email" type="email" autocomplete="email" required placeholder="nome@azienda.it" />
      </div>
      <div class="field">
        <label for="login-password">Password</label>
        <input class="input" id="login-password" type="password" autocomplete="current-password" required placeholder="La tua password" />
      </div>
      <button class="btn btn-primary btn-block" type="submit">Accedi</button>
    </form>
    <div class="mt">
      <button class="link-btn" data-action="forgot-password">Password dimenticata?</button>
    </div>
    <p class="small muted mt">Non hai un account? Chiedi all'amministratore di invitarti via email.</p>
  </div></div>`;
}

function renderSetPassword(errorMsg = "") {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card">
    <div class="logo-badge">🔐</div>
    <h1>Imposta la tua password</h1>
    <p class="subtitle">Scegli la password con cui accederai alla piattaforma ferie di ${COMPANY_NAME}.</p>
    ${errorMsg ? `<div class="form-error">${esc(errorMsg)}</div>` : ""}
    <form id="set-password-form">
      <div class="field">
        <label for="new-password">Nuova password</label>
        <input class="input" id="new-password" type="password" autocomplete="new-password" required minlength="8" placeholder="Almeno 8 caratteri" />
      </div>
      <div class="field">
        <label for="new-password-2">Ripeti password</label>
        <input class="input" id="new-password-2" type="password" autocomplete="new-password" required minlength="8" />
      </div>
      <button class="btn btn-primary btn-block" type="submit">Salva password ed entra</button>
    </form>
  </div></div>`;
}

function renderNoProfile() {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card">
    <div class="logo-badge">👤</div>
    <h1>Profilo non ancora attivo</h1>
    <p class="subtitle">Il tuo account esiste ma il profilo dipendente non risulta collegato.
    Contatta l'amministratore e riprova tra qualche minuto.</p>
    <button class="btn btn-ghost btn-block" data-action="logout">Esci</button>
  </div></div>`;
}

function renderInactive() {
  $app.innerHTML = `<div class="auth-wrap"><div class="auth-card">
    <div class="logo-badge">⛔</div>
    <h1>Account disattivato</h1>
    <p class="subtitle">Il tuo profilo è stato disattivato dall'amministratore.
    Se pensi sia un errore, contattalo direttamente.</p>
    <button class="btn btn-ghost btn-block" data-action="logout">Esci</button>
  </div></div>`;
}

/* ------------------------------ Layout app ------------------------------ */

function pendingCount() {
  return state.requests.filter((r) => r.status === "pending").length;
}

function renderApp() {
  const me = state.profile;
  const tabs = [
    ["planning", "📅 Planning"],
    ["requests", isAdmin() ? "📥 Richieste" : "📥 Le mie richieste"],
    ["new", isAdmin() ? "➕ Inserisci assenza" : "➕ Nuova richiesta"],
    ["profile", "👤 Profilo e saldo"],
  ];
  if (isAdmin()) tabs.push(["balances", "📊 Riepilogo saldi"], ["settings", "⚙️ Impostazioni"], ["activity", "🕘 Storico"]);

  $app.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <div class="brand"><span class="logo-badge">V</span><span class="brand-text"><span class="brand-name">${COMPANY_NAME}</span><span class="brand-sub">${APP_SUBTITLE}</span></span></div>
        <div class="spacer"></div>
        <div class="user-chip">
          <span class="avatar">${esc(initials(me.full_name, me.email))}</span>
          <span class="user-name"><strong>${esc(me.full_name || me.email)}</strong></span>
          <span class="role-badge ${isAdmin() ? "role-admin" : "role-employee"}">
            ${isAdmin() ? "Approvatore" : "Dipendente"}</span>
          <button class="btn btn-ghost btn-sm" data-action="logout">Esci</button>
        </div>
      </div>
      <nav class="tabs">
        ${tabs.map(([view, label]) => `
          <button class="tab ${state.view === view ? "active" : ""}" data-action="goto" data-view="${view}">
            ${label}${view === "requests" && pendingCount() ? `<span class="count">${pendingCount()}</span>` : ""}
          </button>`).join("")}
      </nav>
    </header>
    <main class="page">${renderView()}</main>`;
}

function renderView() {
  switch (state.view) {
    case "requests": return viewRequests();
    case "new": return viewNewRequest();
    case "profile": return viewProfile();
    case "balances": return isAdmin() ? viewBalances() : viewPlanning();
    case "settings": return isAdmin() ? viewSettings() : viewPlanning();
    case "activity": return isAdmin() ? viewActivity() : viewPlanning();
    default: return viewPlanning();
  }
}

/* ------------------------------ Planning ------------------------------ */

function viewPlanning() {
  const cursor = state.monthCursor;
  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayIso = toISODate(new Date());
  const holidays = holidaySet();

  const employees = (isAdmin()
    ? state.profiles.filter((p) => p.is_active)
    : [state.profile]
  ).slice().sort(compareProfiles);

  // Mappa dipendente -> data -> richiesta (priorità: rosso > arancione > verde)
  const priority = { admin: 3, pending: 2, approved: 1, rejected: 0 };
  const cellMap = new Map();
  for (const req of state.requests) {
    if (!["pending", "approved"].includes(req.status)) continue;
    const cur = parseISODate(req.start_date);
    const end = parseISODate(req.end_date);
    while (cur <= end) {
      const iso = toISODate(cur);
      const key = `${req.employee_id}|${iso}`;
      const existing = cellMap.get(key);
      if (!existing || priority[requestClass(req)] > priority[requestClass(existing)]) {
        cellMap.set(key, req);
      }
      cur.setDate(cur.getDate() + 1);
    }
  }

  const headCells = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const date = new Date(year, month, d);
    const iso = toISODate(date);
    const title = holidays.has(iso) ? ` title="Festività: ${esc(holidayName(iso))}"` : "";
    headCells.push(`<th class="${iso === todayIso ? "today" : ""}"${title}>
      <span class="dow">${DOW_IT[date.getDay()]}</span>${d}</th>`);
  }

  const rows = employees.map((emp, empIndex) => {
    // Intestazione di gruppo quando cambia il reparto (solo vista admin).
    const showDeptHeader = isAdmin()
      && (empIndex === 0 || departmentLabel(employees[empIndex - 1]) !== departmentLabel(emp));
    const deptHeader = showDeptHeader
      ? `<tr class="dept-row"><td class="emp-col">${esc(departmentLabel(emp))}</td><td colspan="${daysInMonth}"></td></tr>`
      : "";
    const bal = balanceFor(emp, year);
    const cells = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(year, month, d);
      const iso = toISODate(date);
      const dow = date.getDay();
      const classes = ["day-cell"];
      if (dow === 0 || dow === 6) classes.push("weekend");
      if (holidays.has(iso)) classes.push("holiday");
      if (iso === todayIso) classes.push("today");
      const req = cellMap.get(`${emp.id}|${iso}`);
      if (req) {
        const type = typeById(req.absence_type_id);
        const half = (iso === req.start_date && req.start_half) || (iso === req.end_date && req.end_half);
        const label = `${emp.full_name || emp.email} — ${type ? type.name : "Assenza"} ` +
          `(${fmtDate(req.start_date)} → ${fmtDate(req.end_date)}), ${statusLabel(req)}`;
        cells.push(`<td class="${classes.join(" ")}">
          <button class="cell-block ${requestClass(req)}${half ? " half" : ""}"
            data-action="open-request" data-id="${req.id}" title="${esc(label)}"
            aria-label="${esc(label)}">${half ? "½" : ""}</button></td>`);
      } else {
        cells.push(`<td class="${classes.join(" ")}">
          <button class="empty-add" data-action="new-on-date" data-employee="${emp.id}" data-date="${iso}"
            title="Nuova ${isAdmin() ? "assenza" : "richiesta"} il ${fmtDate(iso)}" aria-label="Nuova richiesta il ${fmtDate(iso)}">+</button></td>`);
      }
    }
    return `${deptHeader}<tr>
      <td class="emp-col">
        <div class="emp-name">${esc(emp.full_name || emp.email)}</div>
        <div class="emp-meta">${esc(emp.department || "—")} · residui ${fmtDays(bal.remaining)} gg</div>
      </td>${cells.join("")}</tr>`;
  }).join("");

  const stats = isAdmin()
    ? `<div class="stats">
         <div class="stat orange"><div class="value">${pendingCount()}</div><div class="label">Richieste in attesa di approvazione</div></div>
         <div class="stat green"><div class="value">${state.requests.filter((r) => r.status === "approved" && r.origin === "employee").length}</div><div class="label">Ferie approvate</div></div>
         <div class="stat red"><div class="value">${state.requests.filter((r) => r.origin === "admin" && r.status === "approved").length}</div><div class="label">Inserite da te (approvatore)</div></div>
         <div class="stat blue"><div class="value">${employees.length}</div><div class="label">Dipendenti attivi</div></div>
       </div>`
    : (() => { const b = balanceFor(state.profile, year); return `<div class="stats">
         <div class="stat blue"><div class="value">${fmtDays(b.annual)}</div><div class="label">Giorni annuali ${year}</div></div>
         <div class="stat green"><div class="value">${fmtDays(b.approved)}</div><div class="label">Già approvati</div></div>
         <div class="stat orange"><div class="value">${fmtDays(b.pending)}</div><div class="label">In attesa di approvazione</div></div>
         <div class="stat"><div class="value">${fmtDays(b.remaining)}</div><div class="label">Giorni residui</div></div>
       </div>`; })();

  return `
    <h2>Planning ${isAdmin() ? "del personale" : "delle mie ferie"}</h2>
    <p class="lead">${isAdmin()
      ? "Vista mensile di tutto il team. Clicca una casella colorata per gestire la richiesta, o una casella vuota per inserire un'assenza."
      : "Le tue richieste e ferie. Clicca una casella vuota per chiedere un nuovo periodo."}</p>
    ${stats}
    <div class="card">
      <div class="planning-head">
        <button class="btn btn-ghost btn-sm" data-action="month-prev">← Mese prec.</button>
        <div class="month-title">${MONTHS_IT[month]} ${year}</div>
        <button class="btn btn-ghost btn-sm" data-action="month-next">Mese succ. →</button>
        <button class="btn btn-ghost btn-sm" data-action="month-today">Oggi</button>
        <div class="spacer" style="flex:1"></div>
        <div class="legend">
          <span><span class="swatch sw-pending"></span>In attesa</span>
          <span><span class="swatch sw-approved"></span>Approvata</span>
          <span><span class="swatch sw-admin"></span>Inserita dall'approvatore</span>
          <span><span class="swatch sw-holiday"></span>Festività</span>
        </div>
      </div>
      <div class="planning-scroll">
        <table class="planning">
          <thead><tr><th class="emp-col">Dipendente</th>${headCells.join("")}</tr></thead>
          <tbody>${rows || `<tr><td class="emp-col" colspan="${daysInMonth + 1}">Nessun dipendente attivo.</td></tr>`}</tbody>
        </table>
      </div>
      <p class="small muted mt">Le caselle ½ indicano mezze giornate. Weekend e festività non vengono conteggiati nel saldo.</p>
    </div>`;
}

/* ------------------------------ Richieste ------------------------------ */

function requestActions(req) {
  const buttons = [`<button class="btn btn-ghost btn-sm" data-action="open-request" data-id="${req.id}">Dettagli</button>`];
  if (isAdmin() && req.status === "pending") {
    buttons.push(`<button class="btn btn-green btn-sm" data-action="approve" data-id="${req.id}">✓ Approva</button>`);
    buttons.push(`<button class="btn btn-red btn-sm" data-action="reject" data-id="${req.id}">✕ Rifiuta</button>`);
  }
  if (isAdmin() || canEmployeeEdit(req)) {
    buttons.push(`<button class="btn btn-ghost btn-sm" data-action="edit-request" data-id="${req.id}">Modifica</button>`);
    buttons.push(`<button class="btn btn-ghost btn-sm" data-action="delete-request" data-id="${req.id}">Elimina</button>`);
  }
  return `<div class="request-row-actions">${buttons.join("")}</div>`;
}

function viewRequests() {
  const filter = state.requestFilter;
  const search = state.requestSearch.trim().toLowerCase();
  let list = state.requests.slice();
  if (filter === "admin") list = list.filter((r) => r.origin === "admin");
  else if (filter !== "all") list = list.filter((r) => r.status === filter);
  if (search) {
    list = list.filter((r) => {
      const emp = profileById(r.employee_id);
      const type = typeById(r.absence_type_id);
      return `${emp ? emp.full_name + " " + emp.email : ""} ${type ? type.name : ""}`.toLowerCase().includes(search);
    });
  }
  list.sort((a, b) => {
    const rank = (r) => (r.status === "pending" ? 0 : 1);
    return rank(a) - rank(b) || a.start_date.localeCompare(b.start_date);
  });

  const rows = list.map((req) => {
    const emp = profileById(req.employee_id);
    const type = typeById(req.absence_type_id);
    return `<tr>
      ${isAdmin() ? `<td><strong>${esc(emp ? (emp.full_name || emp.email) : "—")}</strong>
        <div class="small muted">${esc(emp ? emp.department : "")}</div></td>` : ""}
      <td><span class="color-dot" style="background:${esc(type ? type.color : "#94a3b8")}"></span>${esc(type ? type.name : "—")}</td>
      <td class="nowrap">${fmtDate(req.start_date)} → ${fmtDate(req.end_date)}
        ${(req.start_half || req.end_half) ? `<div class="small muted">con mezze giornate</div>` : ""}</td>
      <td>${fmtDays(requestDays(req))} gg</td>
      <td><span class="status-pill status-${requestClass(req)}">${esc(statusLabel(req))}</span></td>
      <td>${requestActions(req)}</td>
    </tr>`;
  }).join("");

  return `
    <h2>${isAdmin() ? "Richieste del personale" : "Le mie richieste"}</h2>
    <p class="lead">${isAdmin()
      ? "Le richieste in attesa sono in cima: approvando, il dipendente non potrà più modificarle."
      : "Puoi modificare o eliminare solo le richieste ancora in attesa. Quelle approvate sono di sola lettura."}</p>
    <div class="card">
      <div class="inline-form">
        <div class="field narrow">
          <label for="filter-status">Stato</label>
          <select class="input" id="filter-status" data-change="filter-status">
            ${[["all","Tutte"],["pending","In attesa"],["approved","Approvate"],["admin","Inserite da me"],["rejected","Rifiutate"],["cancelled","Annullate"]]
              .map(([v, l]) => `<option value="${v}" ${filter === v ? "selected" : ""}>${l}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label for="filter-search">Cerca</label>
          <input class="input" id="filter-search" type="search" placeholder="Nome o tipo di assenza…"
                 value="${esc(state.requestSearch)}" data-change="filter-search" />
        </div>
      </div>
      ${list.length ? `<div class="table-scroll"><table class="list">
        <thead><tr>${isAdmin() ? "<th>Dipendente</th>" : ""}<th>Tipo</th><th>Periodo</th><th>Giorni</th><th>Stato</th><th>Azioni</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`
      : `<div class="empty"><div class="big">🌴</div>Nessuna richiesta da mostrare.</div>`}
    </div>`;
}

/* --------------------------- Form richiesta --------------------------- */

function requestFormHTML({ req = null, presetEmployee = null, presetDate = null } = {}) {
  const today = toISODate(new Date());
  const employeeId = req ? req.employee_id : (presetEmployee || state.profile.id);
  const start = req ? req.start_date : (presetDate || today);
  const end = req ? req.end_date : (presetDate || today);
  const activeTypes = state.absenceTypes.filter((t) => t.is_active || (req && t.id === req.absence_type_id));
  const employees = state.profiles.filter((p) => p.is_active || (req && p.id === req.employee_id))
    .slice().sort(compareProfiles);

  return `
    ${isAdmin() ? `<div class="field">
      <label for="req-employee">Dipendente</label>
      <select class="input" id="req-employee">
        ${employees.map((p) => `<option value="${p.id}" ${p.id === employeeId ? "selected" : ""}>
          ${esc(p.full_name || p.email)}${p.department ? ` — ${esc(p.department)}` : ""}</option>`).join("")}
      </select>
    </div>` : `<input type="hidden" id="req-employee" value="${state.profile.id}" />`}
    <div class="field">
      <label for="req-type">Tipo di assenza</label>
      <select class="input" id="req-type">
        ${activeTypes.map((t) => `<option value="${t.id}" ${req && t.id === req.absence_type_id ? "selected" : ""}>
          ${esc(t.name)}${t.deducts_balance ? "" : " (non scala dal saldo)"}</option>`).join("")}
      </select>
    </div>
    <div class="form-grid">
      <div class="field">
        <label for="req-start">Dal</label>
        <input class="input" id="req-start" type="date" value="${start}" required />
      </div>
      <div class="field">
        <label for="req-end">Al</label>
        <input class="input" id="req-end" type="date" value="${end}" required />
      </div>
    </div>
    ${state.settings.allow_half_days ? `<div class="form-grid">
      <label class="checkline"><input type="checkbox" id="req-start-half" ${req && req.start_half ? "checked" : ""} /> Primo giorno: mezza giornata</label>
      <label class="checkline"><input type="checkbox" id="req-end-half" ${req && req.end_half ? "checked" : ""} /> Ultimo giorno: mezza giornata</label>
    </div>` : ""}
    <div class="field">
      <label for="req-note">${isAdmin() ? "Nota (visibile al dipendente)" : "Nota per l'approvatore (facoltativa)"}</label>
      <textarea class="input" id="req-note" placeholder="Es. vacanze in famiglia">${esc(req ? (isAdmin() ? req.admin_note : req.employee_note) : "")}</textarea>
    </div>
    ${isAdmin() && req ? `<div class="form-grid">
      <div class="field">
        <label for="req-status">Stato</label>
        <select class="input" id="req-status">
          ${[["pending","In attesa"],["approved","Approvata"],["rejected","Rifiutata"],["cancelled","Annullata"]]
            .map(([v, l]) => `<option value="${v}" ${req.status === v ? "selected" : ""}>${l}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label for="req-origin">Origine</label>
        <select class="input" id="req-origin">
          <option value="employee" ${req.origin === "employee" ? "selected" : ""}>Richiesta del dipendente</option>
          <option value="admin" ${req.origin === "admin" ? "selected" : ""}>Inserita dall'approvatore (rossa)</option>
        </select>
      </div>
    </div>` : ""}
    <div id="req-summary"></div>`;
}

function readRequestForm() {
  const get = (id) => document.getElementById(id);
  return {
    employee_id: get("req-employee").value,
    absence_type_id: get("req-type").value,
    start_date: get("req-start").value,
    end_date: get("req-end").value,
    start_half: Boolean(get("req-start-half") && get("req-start-half").checked),
    end_half: Boolean(get("req-end-half") && get("req-end-half").checked),
    note: get("req-note").value.trim(),
    status: get("req-status") ? get("req-status").value : null,
    origin: get("req-origin") ? get("req-origin").value : null,
  };
}

function updateRequestSummary(excludeId = null) {
  const box = document.getElementById("req-summary");
  if (!box) return;
  let data;
  try { data = readRequestForm(); } catch { return; }
  if (!data.start_date || !data.end_date) { box.innerHTML = ""; return; }
  if (data.end_date < data.start_date) {
    box.innerHTML = `<div class="form-error">La data di fine è prima della data di inizio.</div>`;
    return;
  }
  const days = requestDays(data);
  const type = typeById(data.absence_type_id);
  const emp = profileById(data.employee_id);
  const overlaps = findOverlaps(data, excludeId);
  const samePerson = overlaps.filter((r) => r.employee_id === data.employee_id);
  const colleagues = overlaps.filter((r) => r.employee_id !== data.employee_id);

  let html = `<div class="form-ok">Periodo: <strong>${fmtDays(days)} giorni lavorativi</strong>
    (weekend e festività esclusi)${type && !type.deducts_balance ? " · questo tipo non scala dal saldo ferie" : ""}.</div>`;
  if (emp && type && type.deducts_balance) {
    const bal = balanceFor(emp, parseISODate(data.start_date).getFullYear());
    if (days > bal.remaining) {
      html += `<div class="form-warn">⚠️ Attenzione: ${esc(emp.full_name || emp.email)} ha
        <strong>${fmtDays(bal.remaining)} giorni residui</strong>, meno dei ${fmtDays(days)} richiesti.</div>`;
    }
  }
  if (samePerson.length) {
    html += `<div class="form-warn">⚠️ Si sovrappone a ${samePerson.length} altra/e assenza/e dello stesso dipendente nello stesso periodo.</div>`;
  }
  if (isAdmin() && colleagues.length) {
    const names = [...new Set(colleagues.map((r) => {
      const p = profileById(r.employee_id);
      return p ? (p.full_name || p.email) : "?";
    }))];
    html += `<div class="form-warn">⚠️ Nello stesso periodo risultano assenti anche: <strong>${esc(names.join(", "))}</strong>.</div>`;
  }
  box.innerHTML = html;
}

function viewNewRequest() {
  const presetEmployee = state._presetEmployee || null;
  const presetDate = state._presetDate || null;
  state._presetEmployee = null;
  state._presetDate = null;
  return `
    <h2>${isAdmin() ? "Inserisci assenza" : "Nuova richiesta di ferie"}</h2>
    <p class="lead">${isAdmin()
      ? "Le assenze inserite da te appaiono in rosso nel planning e sono subito approvate: il dipendente potrà solo visualizzarle."
      : "La richiesta apparirà in arancione finché l'approvatore non la approva (verde). Fino ad allora puoi modificarla o eliminarla."}</p>
    <div class="card" style="max-width:680px">
      <form id="new-request-form">
        ${requestFormHTML({ presetEmployee, presetDate })}
        <div class="btn-row">
          <button class="btn ${isAdmin() ? "btn-red" : "btn-primary"}" type="submit">
            ${isAdmin() ? "Inserisci (casella rossa)" : "Invia richiesta"}</button>
          <button class="btn btn-ghost" type="button" data-action="goto" data-view="planning">Annulla</button>
        </div>
      </form>
    </div>`;
}

/* ------------------------------ Profilo ------------------------------ */

function customFieldDisplay(def, value) {
  if (value === undefined || value === null || value === "") return "—";
  if (def.field_type === "boolean") return value ? "Sì" : "No";
  if (def.field_type === "date") return fmtDate(value);
  return String(value);
}

function viewProfile() {
  const me = state.profile;
  const year = new Date().getFullYear();
  const bal = balanceFor(me, year);
  const activeFields = state.customFields.filter((f) => f.is_active);
  const mine = state.requests.filter((r) => r.employee_id === me.id)
    .sort((a, b) => b.start_date.localeCompare(a.start_date)).slice(0, 8);

  return `
    <h2>Profilo e saldo</h2>
    <p class="lead">I tuoi dati personali e la situazione ferie ${year}.</p>
    <div class="stats">
      <div class="stat blue"><div class="value">${fmtDays(bal.annual)}</div><div class="label">Giorni annuali</div></div>
      <div class="stat green"><div class="value">${fmtDays(bal.approved)}</div><div class="label">Approvati / utilizzati</div></div>
      <div class="stat orange"><div class="value">${fmtDays(bal.pending)}</div><div class="label">In attesa</div></div>
      <div class="stat"><div class="value">${fmtDays(bal.remaining)}</div><div class="label">Residui</div></div>
    </div>
    <div class="card" style="max-width:680px">
      <h3>I miei dati</h3>
      <dl class="detail-grid">
        <dt>Nome</dt><dd>${esc(me.full_name || "—")}</dd>
        <dt>Email</dt><dd>${esc(me.email)}</dd>
        <dt>Reparto</dt><dd>${esc(me.department || "—")}</dd>
        <dt>Ruolo</dt><dd>${isAdmin() ? "Approvatore / amministratore" : "Dipendente"}</dd>
        ${activeFields.map((f) => `<dt>${esc(f.label)}</dt><dd>${esc(customFieldDisplay(f, (me.custom_fields || {})[f.field_key]))}</dd>`).join("")}
      </dl>
      <p class="small muted">Per correggere questi dati contatta l'amministratore.</p>
    </div>
    <div class="card" style="max-width:680px">
      <h3>Cambia password</h3>
      <form id="change-password-form">
        <div class="field">
          <label for="chg-password">Nuova password</label>
          <input class="input" id="chg-password" type="password" autocomplete="new-password" required minlength="8" placeholder="Almeno 8 caratteri" />
        </div>
        <button class="btn btn-primary" type="submit">Aggiorna password</button>
      </form>
    </div>
    <div class="card">
      <h3>Le mie ultime assenze</h3>
      ${mine.length ? `<div class="table-scroll"><table class="list">
        <thead><tr><th>Tipo</th><th>Periodo</th><th>Giorni</th><th>Stato</th><th></th></tr></thead>
        <tbody>${mine.map((req) => {
          const type = typeById(req.absence_type_id);
          return `<tr>
            <td>${esc(type ? type.name : "—")}</td>
            <td class="nowrap">${fmtDate(req.start_date)} → ${fmtDate(req.end_date)}</td>
            <td>${fmtDays(requestDays(req))} gg</td>
            <td><span class="status-pill status-${requestClass(req)}">${esc(statusLabel(req))}</span></td>
            <td>${requestActions(req)}</td></tr>`;
        }).join("")}</tbody></table></div>`
      : `<div class="empty"><div class="big">🌴</div>Nessuna assenza registrata.</div>`}
    </div>`;
}

/* --------------------------- Riepilogo saldi --------------------------- */
// Solo admin: saldo ferie di tutti i dipendenti, raggruppato per reparto.

function viewBalances() {
  const year = state.balanceYear;
  const employees = state.profiles.slice().sort(compareProfiles);
  const rowsData = employees.map((emp) => ({ emp, bal: balanceFor(emp, year) }));

  const sum = (list, key) => list.reduce((acc, r) => acc + r.bal[key], 0);
  const activeRows = rowsData.filter((r) => r.emp.is_active);
  const totals = {
    annual: sum(activeRows, "annual"),
    approved: sum(activeRows, "approved"),
    pending: sum(activeRows, "pending"),
    remaining: sum(activeRows, "remaining"),
  };

  const remainingCell = (bal) => {
    const cls = bal.remaining < 0 ? "balance-negative"
      : bal.remaining <= 5 ? "balance-low" : "balance-ok";
    return `<span class="balance-remaining ${cls}">${fmtDays(bal.remaining)} gg</span>`;
  };

  // Raggruppa per reparto mantenendo l'ordinamento di compareProfiles.
  const groups = [];
  for (const row of rowsData) {
    const label = departmentLabel(row.emp);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.rows.push(row);
    else groups.push({ label, rows: [row] });
  }

  const bodyRows = groups.map((group) => {
    const groupActive = group.rows.filter((r) => r.emp.is_active);
    const employeeRows = group.rows.map(({ emp, bal }) => `
      <tr class="${emp.is_active ? "" : "row-inactive"}">
        <td>
          <div class="emp-name">${esc(emp.full_name || emp.email)}</div>
          <div class="emp-meta">${esc(emp.email)}${emp.role === "admin" ? " · Approvatore" : ""}</div>
        </td>
        <td>${esc(departmentLabel(emp))}${emp.is_active ? "" : ` <span class="status-pill status-rejected">Disattivato</span>`}</td>
        <td class="num">${fmtDays(bal.annual)} gg</td>
        <td class="num">${fmtDays(bal.approved)} gg</td>
        <td class="num">${bal.pending > 0
          ? `<span class="balance-pending">${fmtDays(bal.pending)} gg</span>`
          : `${fmtDays(bal.pending)} gg`}</td>
        <td class="num">${remainingCell(bal)}</td>
      </tr>`).join("");
    return `
      <tr class="dept-row"><td colspan="6">${esc(group.label)}</td></tr>
      ${employeeRows}
      <tr class="subtotal-row">
        <td colspan="2">Totale ${esc(group.label)} (${groupActive.length} attivi)</td>
        <td class="num">${fmtDays(sum(groupActive, "annual"))} gg</td>
        <td class="num">${fmtDays(sum(groupActive, "approved"))} gg</td>
        <td class="num">${fmtDays(sum(groupActive, "pending"))} gg</td>
        <td class="num">${remainingCell({ remaining: sum(groupActive, "remaining") })}</td>
      </tr>`;
  }).join("");

  return `
    <h2>Riepilogo saldi ${year}</h2>
    <p class="lead">Saldo ferie di tutti i dipendenti, raggruppato per reparto.
      I residui sono i giorni annuali meno quelli già approvati; le richieste in attesa non sono ancora scalate.</p>
    <div class="stats">
      <div class="stat blue"><div class="value">${activeRows.length}</div><div class="label">Dipendenti attivi</div></div>
      <div class="stat green"><div class="value">${fmtDays(totals.approved)}</div><div class="label">Giorni approvati ${year}</div></div>
      <div class="stat orange"><div class="value">${fmtDays(totals.pending)}</div><div class="label">Giorni in attesa</div></div>
      <div class="stat"><div class="value">${fmtDays(totals.remaining)}</div><div class="label">Giorni residui totali</div></div>
    </div>
    <div class="card">
      <div class="planning-head">
        <button class="btn btn-ghost btn-sm" data-action="balance-year-prev">← Anno prec.</button>
        <div class="month-title">${year}</div>
        <button class="btn btn-ghost btn-sm" data-action="balance-year-next">Anno succ. →</button>
        <button class="btn btn-ghost btn-sm" data-action="balance-year-today">Anno corrente</button>
      </div>
      ${rowsData.length ? `<div class="table-scroll"><table class="list balances">
        <thead><tr>
          <th>Dipendente</th><th>Reparto</th>
          <th class="num">Giorni annuali</th><th class="num">Approvati / usati</th>
          <th class="num">In attesa</th><th class="num">Residui</th>
        </tr></thead>
        <tbody>${bodyRows}</tbody>
        <tfoot><tr class="total-row">
          <td colspan="2">Totale generale (${activeRows.length} dipendenti attivi)</td>
          <td class="num">${fmtDays(totals.annual)} gg</td>
          <td class="num">${fmtDays(totals.approved)} gg</td>
          <td class="num">${fmtDays(totals.pending)} gg</td>
          <td class="num">${remainingCell(totals)}</td>
        </tr></tfoot>
      </table></div>
      <p class="small muted mt">I totali includono solo i dipendenti attivi.
        Residui in <strong>arancione</strong> se sono 5 giorni o meno, in <strong>rosso</strong> se negativi.
        Weekend e festività non vengono conteggiati.</p>`
      : `<div class="empty"><div class="big">📊</div>Nessun dipendente presente.</div>`}
    </div>`;
}

/* ----------------------------- Impostazioni ----------------------------- */

function customFieldInput(def, value, empId) {
  const id = `cf-${empId}-${def.field_key}`;
  const common = `class="input" id="${id}" data-custom-field="${esc(def.field_key)}"`;
  if (def.field_type === "boolean") {
    return `<select ${common}>
      <option value="" ${value === undefined || value === null || value === "" ? "selected" : ""}>—</option>
      <option value="true" ${value === true ? "selected" : ""}>Sì</option>
      <option value="false" ${value === false ? "selected" : ""}>No</option></select>`;
  }
  if (def.field_type === "select") {
    const options = Array.isArray(def.options) ? def.options : [];
    return `<select ${common}><option value="">—</option>
      ${options.map((o) => `<option value="${esc(o)}" ${String(value ?? "") === String(o) ? "selected" : ""}>${esc(o)}</option>`).join("")}
    </select>`;
  }
  const type = def.field_type === "number" ? "number" : def.field_type === "date" ? "date" : "text";
  return `<input ${common} type="${type}" value="${esc(value ?? "")}" />`;
}

function viewSettings() {
  const s = state.settings;
  const activeFields = state.customFields.filter((f) => f.is_active);
  const employees = state.profiles.slice().sort(compareProfiles);

  const employeeCards = employees.map((p) => `
    <div class="card" data-employee-card="${p.id}">
      <h3>${esc(p.full_name || p.email)}
        <span class="role-badge ${p.role === "admin" ? "role-admin" : "role-employee"}">
          ${p.role === "admin" ? "Approvatore" : "Dipendente"}</span>
        ${p.is_active ? "" : `<span class="status-pill status-rejected">Disattivato</span>`}
      </h3>
      <p class="card-sub">${esc(p.email)}</p>
      <div class="form-grid">
        <div class="field"><label>Nome e cognome</label>
          <input class="input" id="emp-name-${p.id}" value="${esc(p.full_name)}" /></div>
        <div class="field"><label>Reparto</label>
          <select class="input" id="emp-dept-${p.id}">${departmentOptionsHTML(p.department)}</select></div>
        <div class="field"><label>Giorni ferie annuali</label>
          <input class="input" id="emp-days-${p.id}" type="number" min="0" step="0.5" value="${esc(p.annual_leave_days)}" /></div>
        <div class="field"><label>Ruolo</label>
          <select class="input" id="emp-role-${p.id}">
            <option value="employee" ${p.role === "employee" ? "selected" : ""}>Dipendente</option>
            <option value="admin" ${p.role === "admin" ? "selected" : ""}>Approvatore / admin</option>
          </select></div>
        ${activeFields.map((f) => `<div class="field"><label>${esc(f.label)}${f.is_required ? " *" : ""}</label>
          ${customFieldInput(f, (p.custom_fields || {})[f.field_key], p.id)}</div>`).join("")}
      </div>
      <label class="checkline"><input type="checkbox" id="emp-active-${p.id}" ${p.is_active ? "checked" : ""} />
        Account attivo (se disattivato, il dipendente non può usare la piattaforma)</label>
      <div class="btn-row">
        <button class="btn btn-primary btn-sm" data-action="save-employee" data-id="${p.id}">Salva dipendente</button>
      </div>
    </div>`).join("");

  const typeRows = state.absenceTypes.map((t) => `
    <tr data-type-row="${t.id}">
      <td><input class="input" id="type-name-${t.id}" value="${esc(t.name)}" /></td>
      <td><span class="mono">${esc(t.code)}</span></td>
      <td><input class="input" id="type-color-${t.id}" type="color" value="${esc(t.color)}" /></td>
      <td><label class="checkline"><input type="checkbox" id="type-deducts-${t.id}" ${t.deducts_balance ? "checked" : ""} /> Scala</label></td>
      <td><label class="checkline"><input type="checkbox" id="type-active-${t.id}" ${t.is_active ? "checked" : ""} /> Attivo</label></td>
      <td><input class="input" id="type-sort-${t.id}" type="number" value="${esc(t.sort_order)}" style="width:76px" /></td>
      <td><div class="request-row-actions">
        <button class="btn btn-primary btn-sm" data-action="save-type" data-id="${t.id}">Salva</button>
        <button class="btn btn-ghost btn-sm" data-action="delete-type" data-id="${t.id}">Elimina</button>
      </div></td>
    </tr>`).join("");

  const holidayRows = state.holidays.map((h) => `
    <tr><td class="nowrap">${fmtDate(h.holiday_date)}</td><td>${esc(h.name)}</td>
      <td><button class="btn btn-ghost btn-sm" data-action="delete-holiday" data-id="${h.id}">Elimina</button></td></tr>`).join("");

  const fieldRows = state.customFields.map((f) => `
    <tr data-field-row="${f.id}">
      <td><input class="input" id="field-label-${f.id}" value="${esc(f.label)}" />
        <div class="small muted mono">${esc(f.field_key)}</div></td>
      <td><select class="input" id="field-type-${f.id}">
        ${[["text","Testo"],["number","Numero"],["date","Data"],["select","Scelta"],["boolean","Sì/No"]]
          .map(([v, l]) => `<option value="${v}" ${f.field_type === v ? "selected" : ""}>${l}</option>`).join("")}
      </select></td>
      <td><input class="input" id="field-options-${f.id}"
           value="${esc(Array.isArray(f.options) ? f.options.join(", ") : "")}"
           placeholder="Solo per tipo Scelta: A, B, C" /></td>
      <td><label class="checkline"><input type="checkbox" id="field-required-${f.id}" ${f.is_required ? "checked" : ""} /> Obbl.</label></td>
      <td><label class="checkline"><input type="checkbox" id="field-active-${f.id}" ${f.is_active ? "checked" : ""} /> Attivo</label></td>
      <td><div class="request-row-actions">
        <button class="btn btn-primary btn-sm" data-action="save-field" data-id="${f.id}">Salva</button>
        <button class="btn btn-ghost btn-sm" data-action="delete-field" data-id="${f.id}">Elimina</button>
      </div></td>
    </tr>`).join("");

  return `
    <h2>Impostazioni</h2>
    <p class="lead">Solo tu, come approvatore, vedi e modifichi questa sezione.</p>

    <div class="card">
      <h3>Regole generali</h3>
      <form id="settings-form">
        <div class="form-grid">
          <div class="field"><label for="set-company">Nome azienda / piattaforma</label>
            <input class="input" id="set-company" value="${esc(s.company_name)}" /></div>
          <div class="field"><label for="set-default-days">Giorni ferie annuali predefiniti</label>
            <input class="input" id="set-default-days" type="number" min="0" step="0.5" value="${esc(s.default_annual_leave_days)}" />
            <div class="hint">Valore di riferimento per i nuovi dipendenti (impostalo poi sul singolo profilo).</div></div>
        </div>
        <label class="checkline"><input type="checkbox" id="set-half-days" ${s.allow_half_days ? "checked" : ""} />
          Consenti mezze giornate</label>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Salva regole</button></div>
      </form>
    </div>

    <div class="card">
      <h3>Invita nuovo dipendente</h3>
      <p class="card-sub">Compila i dati e clicca <strong>Invia invito</strong>: il dipendente riceverà
        un'email con un link per scegliere la propria password (tu non la conosci e non devi crearla).
        La sua scheda, già con reparto e giorni annuali, comparirà qui sotto tra i dipendenti.</p>
      ${state._inviteSuccess ? `<div class="form-ok">${esc(state._inviteSuccess)}</div>` : ""}
      <form id="invite-employee-form">
        <div class="form-grid">
          <div class="field"><label for="invite-name">Nome e cognome</label>
            <input class="input" id="invite-name" type="text" required placeholder="Es. Mario Rossi" /></div>
          <div class="field"><label for="invite-email">Email del dipendente</label>
            <input class="input" id="invite-email" type="email" required placeholder="nome@azienda.it" /></div>
          <div class="field"><label for="invite-dept">Reparto</label>
            <select class="input" id="invite-dept" required>${departmentOptionsHTML("")}</select></div>
          <div class="field"><label for="invite-days">Giorni ferie annuali</label>
            <input class="input" id="invite-days" type="number" min="0" step="0.5"
              value="${esc(s.default_annual_leave_days)}" required /></div>
        </div>
        <div id="invite-result"></div>
        <div class="btn-row">
          <button class="btn btn-primary" type="submit" id="invite-submit">✉️ Invia invito</button>
        </div>
      </form>
    </div>

    <div class="card">
      <h3>Dipendenti</h3>
      <p class="card-sub">Schede dei dipendenti, raggruppate per reparto. Da qui puoi correggere
        nome, reparto, giorni annuali, ruolo e campi extra, oppure disattivare un account.</p>
    </div>
    ${employeeCards || `<div class="card"><div class="empty">Nessun dipendente.</div></div>`}

    <div class="card">
      <h3>Tipi di assenza</h3>
      <p class="card-sub">“Scala” = i giorni vengono sottratti dal saldo ferie.</p>
      <form id="add-type-form" class="inline-form">
        <div class="field"><label for="new-type-name">Nuovo tipo</label>
          <input class="input" id="new-type-name" required placeholder="Es. Congedo parentale" /></div>
        <div class="field narrow"><label for="new-type-color">Colore</label>
          <input class="input" id="new-type-color" type="color" value="#0ea5e9" /></div>
        <label class="checkline"><input type="checkbox" id="new-type-deducts" checked /> Scala dal saldo</label>
        <button class="btn btn-primary" type="submit">Aggiungi</button>
      </form>
      <div class="table-scroll"><table class="list">
        <thead><tr><th>Nome</th><th>Codice</th><th>Colore</th><th>Saldo</th><th>Stato</th><th>Ordine</th><th></th></tr></thead>
        <tbody>${typeRows}</tbody></table></div>
    </div>

    <div class="card">
      <h3>Festività</h3>
      <p class="card-sub">I giorni festivi non vengono conteggiati nel saldo e appaiono evidenziati nel planning.</p>
      <form id="add-holiday-form" class="inline-form">
        <div class="field narrow"><label for="new-holiday-date">Data</label>
          <input class="input" id="new-holiday-date" type="date" required /></div>
        <div class="field"><label for="new-holiday-name">Nome</label>
          <input class="input" id="new-holiday-name" required placeholder="Es. Ferragosto" /></div>
        <button class="btn btn-primary" type="submit">Aggiungi</button>
      </form>
      ${state.holidays.length
        ? `<div class="table-scroll"><table class="list"><thead><tr><th>Data</th><th>Nome</th><th></th></tr></thead>
           <tbody>${holidayRows}</tbody></table></div>`
        : `<div class="empty">Nessuna festività inserita.</div>`}
    </div>

    <div class="card">
      <h3>Campi profilo personalizzati</h3>
      <p class="card-sub">Campi extra che compaiono nel profilo di ogni dipendente
        (es. matricola, sede, tipo di contratto). I valori si compilano nelle schede dipendente qui sopra.</p>
      <form id="add-field-form" class="inline-form">
        <div class="field"><label for="new-field-label">Nome campo</label>
          <input class="input" id="new-field-label" required placeholder="Es. Matricola" /></div>
        <div class="field narrow"><label for="new-field-type">Tipo</label>
          <select class="input" id="new-field-type">
            <option value="text">Testo</option><option value="number">Numero</option>
            <option value="date">Data</option><option value="select">Scelta</option>
            <option value="boolean">Sì/No</option>
          </select></div>
        <div class="field"><label for="new-field-options">Opzioni (solo Scelta)</label>
          <input class="input" id="new-field-options" placeholder="Tempo pieno, Part-time" /></div>
        <label class="checkline"><input type="checkbox" id="new-field-required" /> Obbligatorio</label>
        <button class="btn btn-primary" type="submit">Aggiungi campo</button>
      </form>
      ${state.customFields.length
        ? `<div class="table-scroll"><table class="list">
           <thead><tr><th>Campo</th><th>Tipo</th><th>Opzioni</th><th>Obbl.</th><th>Stato</th><th></th></tr></thead>
           <tbody>${fieldRows}</tbody></table></div>`
        : `<div class="empty">Nessun campo personalizzato.</div>`}
    </div>`;
}

/* ------------------------------- Storico ------------------------------- */

function viewActivity() {
  const labels = {
    created: "Richiesta creata", updated: "Richiesta modificata", deleted: "Richiesta eliminata",
    status_approved: "Approvata", status_rejected: "Rifiutata",
    status_pending: "Riportata in attesa", status_cancelled: "Annullata",
  };
  const rows = state.activity.map((a) => {
    const actor = profileById(a.actor_id);
    const emp = a.details && a.details.employee_id ? profileById(a.details.employee_id) : null;
    const when = new Date(a.created_at);
    return `<tr>
      <td class="nowrap">${when.toLocaleDateString("it-IT")} ${when.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })}</td>
      <td>${esc(actor ? (actor.full_name || actor.email) : "Sistema")}</td>
      <td>${esc(labels[a.action] || a.action)}</td>
      <td>${esc(emp ? (emp.full_name || emp.email) : "—")}
        ${a.details && a.details.start_date ? `<div class="small muted">${fmtDate(a.details.start_date)} → ${fmtDate(a.details.end_date)}</div>` : ""}</td>
    </tr>`;
  }).join("");
  return `
    <h2>Storico attività</h2>
    <p class="lead">Registro automatico di creazioni, modifiche e decisioni sulle richieste (solo approvatore).</p>
    <div class="card">
      ${state.activity.length
        ? `<div class="table-scroll"><table class="list">
           <thead><tr><th>Quando</th><th>Chi</th><th>Azione</th><th>Dipendente / periodo</th></tr></thead>
           <tbody>${rows}</tbody></table></div>`
        : `<div class="empty"><div class="big">🕘</div>Nessuna attività registrata.</div>`}
    </div>`;
}

/* ------------------------------- Modali ------------------------------- */

function openModal(html) {
  $modalRoot.innerHTML = `<div class="modal-backdrop" data-action="close-modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
}

function closeModal() { $modalRoot.innerHTML = ""; }

function openRequestDetail(id) {
  const req = state.requests.find((r) => r.id === id);
  if (!req) return;
  const emp = profileById(req.employee_id);
  const type = typeById(req.absence_type_id);
  const reviewer = profileById(req.reviewed_by);
  const lockedForEmployee = !isAdmin() && !canEmployeeEdit(req);

  openModal(`
    <h3>${esc(type ? type.name : "Assenza")} — ${esc(emp ? (emp.full_name || emp.email) : "")}</h3>
    <p class="modal-sub"><span class="status-pill status-${requestClass(req)}">${esc(statusLabel(req))}</span></p>
    <dl class="detail-grid">
      <dt>Periodo</dt><dd>${fmtDate(req.start_date)} → ${fmtDate(req.end_date)}
        ${(req.start_half || req.end_half) ? " (con mezze giornate)" : ""}</dd>
      <dt>Giorni conteggiati</dt><dd>${fmtDays(requestDays(req))} giorni lavorativi</dd>
      <dt>Origine</dt><dd>${req.origin === "admin" ? "Inserita dall'approvatore" : "Richiesta del dipendente"}</dd>
      ${req.employee_note ? `<dt>Nota dipendente</dt><dd>${esc(req.employee_note)}</dd>` : ""}
      ${req.admin_note ? `<dt>Nota approvatore</dt><dd>${esc(req.admin_note)}</dd>` : ""}
      ${reviewer ? `<dt>Gestita da</dt><dd>${esc(reviewer.full_name || reviewer.email)}
        ${req.reviewed_at ? ` · ${new Date(req.reviewed_at).toLocaleDateString("it-IT")}` : ""}</dd>` : ""}
    </dl>
    ${lockedForEmployee ? `<div class="form-warn">🔒 Questa assenza è già stata approvata/gestita:
      puoi solo visualizzarla. Per modifiche contatta l'approvatore.</div>` : ""}
    <div class="btn-row">
      ${isAdmin() && req.status === "pending" ? `
        <button class="btn btn-green" data-action="approve" data-id="${req.id}">✓ Approva</button>
        <button class="btn btn-red" data-action="reject" data-id="${req.id}">✕ Rifiuta</button>` : ""}
      ${isAdmin() || canEmployeeEdit(req) ? `
        <button class="btn btn-ghost" data-action="edit-request" data-id="${req.id}">Modifica</button>
        <button class="btn btn-ghost" data-action="delete-request" data-id="${req.id}">Elimina</button>` : ""}
      <button class="btn btn-primary" data-action="close-modal">Chiudi</button>
    </div>`);
}

function openRequestEdit(id) {
  const req = state.requests.find((r) => r.id === id);
  if (!req) return;
  openModal(`
    <h3>Modifica ${req.origin === "admin" ? "assenza" : "richiesta"}</h3>
    <p class="modal-sub">${esc(statusLabel(req))} · ${fmtDate(req.start_date)} → ${fmtDate(req.end_date)}</p>
    <form id="edit-request-form" data-id="${req.id}">
      ${requestFormHTML({ req })}
      <div class="btn-row">
        <button class="btn btn-primary" type="submit">Salva modifiche</button>
        <button class="btn btn-ghost" type="button" data-action="close-modal">Annulla</button>
      </div>
    </form>`);
  updateRequestSummary(req.id);
}

/* --------------------------- Azioni sui dati --------------------------- */

async function runMutation(fn, successMsg) {
  try {
    const { error } = await fn();
    if (error) throw error;
    closeModal();
    if (successMsg) toast(successMsg, "success");
    await refresh();
    return true;
  } catch (error) {
    toast(friendlyError(error), "error");
    return false;
  }
}

// Estrae il messaggio (in italiano) restituito dalla Edge Function
// invite-employee; se la funzione non è ancora stata creata su Supabase,
// spiega il prerequisito una tantum.
async function inviteErrorMessage(error, data) {
  if (data && data.error) return data.error;
  const context = error && error.context;
  if (context && typeof context.json === "function") {
    try {
      const body = await context.clone().json();
      if (body && body.error) return body.error;
    } catch { /* corpo non JSON: si passa al messaggio generico */ }
  }
  const msg = (error && error.message) || "";
  if (/failed to send|not found|404|fetch/i.test(msg)) {
    return "La funzione di invito non è ancora attiva su Supabase: va creata una volta sola " +
      "(Supabase → Edge Functions → Deploy a new function → nome “invite-employee”, incolla il codice " +
      "di supabase/functions/invite-employee/index.ts). Istruzioni nella guida.";
  }
  return friendlyError(error);
}

function slugify(text) {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "campo";
}

async function handleAction(action, el) {
  const id = el.dataset.id;
  switch (action) {
    case "reload": window.location.reload(); break;
    case "goto":
      state.view = el.dataset.view;
      renderApp();
      if (state.view === "new") updateRequestSummary();
      break;
    case "logout":
      await state.supabase.auth.signOut();
      state.session = null; state.profile = null; state.needsPasswordSetup = false;
      renderLogin();
      break;
    case "forgot-password": {
      const email = (document.getElementById("login-email") || {}).value || "";
      if (!email) { renderLogin("Inserisci prima la tua email, poi clicca “Password dimenticata?”."); break; }
      const { error } = await state.supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin + window.location.pathname,
      });
      if (error) renderLogin(friendlyError(error));
      else renderLogin("", `Ti abbiamo inviato un'email a ${email} per reimpostare la password.`);
      break;
    }
    case "month-prev":
      state.monthCursor = new Date(state.monthCursor.getFullYear(), state.monthCursor.getMonth() - 1, 1);
      renderApp(); break;
    case "month-next":
      state.monthCursor = new Date(state.monthCursor.getFullYear(), state.monthCursor.getMonth() + 1, 1);
      renderApp(); break;
    case "month-today":
      state.monthCursor = startOfMonth(new Date());
      renderApp(); break;
    case "balance-year-prev":
      state.balanceYear -= 1;
      renderApp(); break;
    case "balance-year-next":
      state.balanceYear += 1;
      renderApp(); break;
    case "balance-year-today":
      state.balanceYear = new Date().getFullYear();
      renderApp(); break;
    case "new-on-date":
      state._presetEmployee = el.dataset.employee;
      state._presetDate = el.dataset.date;
      state.view = "new";
      renderApp();
      updateRequestSummary();
      break;
    case "open-request": openRequestDetail(id); break;
    case "edit-request": openRequestEdit(id); break;
    case "close-modal": closeModal(); break;
    case "close-modal-backdrop":
      if (el === eventTargetBackdrop) closeModal();
      break;
    case "approve":
      await runMutation(
        () => state.supabase.from("leave_requests").update({ status: "approved" }).eq("id", id),
        "Richiesta approvata (casella verde). Il dipendente non potrà più modificarla.");
      break;
    case "reject":
      if (!confirm("Rifiutare questa richiesta? Il dipendente la vedrà come rifiutata.")) break;
      await runMutation(
        () => state.supabase.from("leave_requests").update({ status: "rejected" }).eq("id", id),
        "Richiesta rifiutata.");
      break;
    case "delete-request":
      if (!confirm("Eliminare definitivamente questa assenza/richiesta?")) break;
      await runMutation(
        () => state.supabase.from("leave_requests").delete().eq("id", id),
        "Eliminata.");
      break;
    case "save-employee": {
      const card = document.querySelector(`[data-employee-card="${id}"]`);
      const custom = {};
      card.querySelectorAll("[data-custom-field]").forEach((input) => {
        const key = input.dataset.customField;
        const def = state.customFields.find((f) => f.field_key === key);
        let value = input.value;
        if (value === "") { custom[key] = null; return; }
        if (def && def.field_type === "boolean") value = value === "true";
        else if (def && def.field_type === "number") value = Number(value);
        custom[key] = value;
      });
      const payload = {
        full_name: document.getElementById(`emp-name-${id}`).value.trim(),
        department: document.getElementById(`emp-dept-${id}`).value.trim(),
        annual_leave_days: Number(document.getElementById(`emp-days-${id}`).value || 0),
        role: document.getElementById(`emp-role-${id}`).value,
        is_active: document.getElementById(`emp-active-${id}`).checked,
        custom_fields: custom,
      };
      if (id === state.profile.id && payload.role !== "admin") {
        toast("Non puoi toglierti da solo il ruolo di approvatore.", "error");
        break;
      }
      if (id === state.profile.id && !payload.is_active) {
        toast("Non puoi disattivare il tuo stesso account.", "error");
        break;
      }
      await runMutation(
        () => state.supabase.from("profiles").update(payload).eq("id", id),
        "Dipendente aggiornato.");
      break;
    }
    case "save-type":
      await runMutation(() => state.supabase.from("absence_types").update({
        name: document.getElementById(`type-name-${id}`).value.trim(),
        color: document.getElementById(`type-color-${id}`).value,
        deducts_balance: document.getElementById(`type-deducts-${id}`).checked,
        is_active: document.getElementById(`type-active-${id}`).checked,
        sort_order: Number(document.getElementById(`type-sort-${id}`).value || 0),
      }).eq("id", id), "Tipo di assenza aggiornato.");
      break;
    case "delete-type":
      if (!confirm("Eliminare questo tipo di assenza? Se è usato da richieste, disattivalo invece.")) break;
      await runMutation(
        () => state.supabase.from("absence_types").delete().eq("id", id),
        "Tipo di assenza eliminato.");
      break;
    case "delete-holiday":
      await runMutation(
        () => state.supabase.from("holidays").delete().eq("id", id),
        "Festività eliminata.");
      break;
    case "save-field": {
      const optionsRaw = document.getElementById(`field-options-${id}`).value;
      await runMutation(() => state.supabase.from("custom_field_definitions").update({
        label: document.getElementById(`field-label-${id}`).value.trim(),
        field_type: document.getElementById(`field-type-${id}`).value,
        options: optionsRaw.split(",").map((o) => o.trim()).filter(Boolean),
        is_required: document.getElementById(`field-required-${id}`).checked,
        is_active: document.getElementById(`field-active-${id}`).checked,
      }).eq("id", id), "Campo personalizzato aggiornato.");
      break;
    }
    case "delete-field":
      if (!confirm("Eliminare questo campo personalizzato? I valori già inseriti nei profili resteranno nel database ma non saranno più mostrati.")) break;
      await runMutation(
        () => state.supabase.from("custom_field_definitions").delete().eq("id", id),
        "Campo eliminato.");
      break;
  }
}

let eventTargetBackdrop = null;

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-action]");
  if (!el) return;
  eventTargetBackdrop = event.target.classList.contains("modal-backdrop") ? event.target : null;
  handleAction(el.dataset.action, el);
});

document.addEventListener("change", (event) => {
  const el = event.target;
  if (el.dataset && el.dataset.change === "filter-status") {
    state.requestFilter = el.value;
    renderApp();
    return;
  }
  if (el.dataset && el.dataset.change === "filter-search") {
    state.requestSearch = el.value;
    renderApp();
    const input = document.getElementById("filter-search");
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    return;
  }
  if (["req-employee","req-type","req-start","req-end","req-start-half","req-end-half"].includes(el.id)) {
    const form = document.getElementById("edit-request-form");
    updateRequestSummary(form ? form.dataset.id : null);
  }
});

document.addEventListener("input", (event) => {
  if (["req-start","req-end"].includes(event.target.id)) {
    const form = document.getElementById("edit-request-form");
    updateRequestSummary(form ? form.dataset.id : null);
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target;
  event.preventDefault();
  const sb = state.supabase;

  if (form.id === "login-form") {
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { renderLogin(friendlyError(error)); return; }
    state.session = data.session;
    await loadAndRender();
    return;
  }

  if (form.id === "set-password-form") {
    const p1 = document.getElementById("new-password").value;
    const p2 = document.getElementById("new-password-2").value;
    if (p1 !== p2) { renderSetPassword("Le due password non coincidono."); return; }
    const { error } = await sb.auth.updateUser({ password: p1 });
    if (error) { renderSetPassword(friendlyError(error)); return; }
    state.needsPasswordSetup = false;
    history.replaceState(null, "", window.location.pathname + window.location.search);
    toast("Password impostata. Benvenuto!", "success");
    await loadAndRender();
    return;
  }

  if (form.id === "change-password-form") {
    const password = document.getElementById("chg-password").value;
    const { error } = await sb.auth.updateUser({ password });
    if (error) toast(friendlyError(error), "error");
    else { toast("Password aggiornata.", "success"); form.reset(); }
    return;
  }

  if (form.id === "new-request-form") {
    const data = readRequestForm();
    if (data.end_date < data.start_date) { toast("La data di fine è prima della data di inizio.", "error"); return; }
    const payload = {
      employee_id: isAdmin() ? data.employee_id : state.profile.id,
      absence_type_id: data.absence_type_id,
      start_date: data.start_date,
      end_date: data.end_date,
      start_half: data.start_half,
      end_half: data.end_half,
      origin: isAdmin() ? "admin" : "employee",
      status: isAdmin() ? "approved" : "pending",
      employee_note: isAdmin() ? "" : data.note,
      admin_note: isAdmin() ? data.note : "",
    };
    const ok = await runMutation(
      () => sb.from("leave_requests").insert(payload),
      isAdmin() ? "Assenza inserita (casella rossa)." : "Richiesta inviata: è in attesa di approvazione (arancione).");
    if (ok) { state.view = isAdmin() ? "planning" : "requests"; renderApp(); }
    return;
  }

  if (form.id === "edit-request-form") {
    const reqId = form.dataset.id;
    const data = readRequestForm();
    if (data.end_date < data.start_date) { toast("La data di fine è prima della data di inizio.", "error"); return; }
    const payload = {
      absence_type_id: data.absence_type_id,
      start_date: data.start_date,
      end_date: data.end_date,
      start_half: data.start_half,
      end_half: data.end_half,
    };
    if (isAdmin()) {
      payload.employee_id = data.employee_id;
      payload.status = data.status;
      payload.origin = data.origin;
      payload.admin_note = data.note;
    } else {
      payload.employee_note = data.note;
    }
    await runMutation(
      () => sb.from("leave_requests").update(payload).eq("id", reqId),
      "Modifiche salvate.");
    return;
  }

  if (form.id === "invite-employee-form") {
    const fullName = document.getElementById("invite-name").value.trim();
    const email = document.getElementById("invite-email").value.trim().toLowerCase();
    const department = document.getElementById("invite-dept").value;
    const annualLeaveDays = Number(document.getElementById("invite-days").value);
    const resultBox = document.getElementById("invite-result");
    const submitBtn = document.getElementById("invite-submit");

    const showInviteError = (message) => {
      if (resultBox) resultBox.innerHTML = `<div class="form-error">${esc(message)}</div>`;
      toast(message, "error");
    };

    if (!fullName) { showInviteError("Inserisci nome e cognome del dipendente."); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showInviteError("Inserisci un indirizzo email valido."); return;
    }
    if (!DEPARTMENTS.includes(department)) {
      showInviteError("Seleziona il reparto del dipendente."); return;
    }
    if (!Number.isFinite(annualLeaveDays) || annualLeaveDays < 0 || annualLeaveDays > 366) {
      showInviteError("I giorni di ferie annuali devono essere un numero tra 0 e 366."); return;
    }
    if (state.profiles.some((p) => String(p.email || "").toLowerCase() === email)) {
      showInviteError(`Esiste già un dipendente con l'email ${email}. Controlla l'elenco qui sotto.`);
      return;
    }

    state._inviteSuccess = null;
    if (resultBox) resultBox.innerHTML = "";
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Invio in corso…"; }
    try {
      const { data, error } = await sb.functions.invoke("invite-employee", {
        body: { email, full_name: fullName, department, annual_leave_days: annualLeaveDays },
      });
      if (error || !data || data.ok !== true) {
        showInviteError(await inviteErrorMessage(error, data));
        return;
      }
      state._inviteSuccess =
        `Invito inviato a ${fullName} (${email}), reparto ${department}. ` +
        "Riceverà un'email per scegliere la propria password; la sua scheda è già qui sotto tra i dipendenti." +
        (data.warning ? ` ⚠️ ${data.warning}` : "");
      toast(`Invito inviato a ${email}.`, "success");
      await refresh();
    } catch (error) {
      showInviteError(await inviteErrorMessage(error, null));
    } finally {
      const btn = document.getElementById("invite-submit");
      if (btn) { btn.disabled = false; btn.textContent = "✉️ Invia invito"; }
    }
    return;
  }

  if (form.id === "settings-form") {
    await runMutation(() => sb.from("app_settings").update({
      company_name: document.getElementById("set-company").value.trim() || "Gestione Vacanze Personale",
      default_annual_leave_days: Number(document.getElementById("set-default-days").value || 25),
      allow_half_days: document.getElementById("set-half-days").checked,
    }).eq("id", 1), "Regole generali salvate.");
    return;
  }

  if (form.id === "add-type-form") {
    const name = document.getElementById("new-type-name").value.trim();
    await runMutation(() => sb.from("absence_types").insert({
      name,
      code: slugify(name) + "_" + Math.random().toString(36).slice(2, 6),
      color: document.getElementById("new-type-color").value,
      deducts_balance: document.getElementById("new-type-deducts").checked,
      sort_order: state.absenceTypes.length + 1,
    }), "Tipo di assenza aggiunto.");
    return;
  }

  if (form.id === "add-holiday-form") {
    await runMutation(() => sb.from("holidays").insert({
      holiday_date: document.getElementById("new-holiday-date").value,
      name: document.getElementById("new-holiday-name").value.trim(),
    }), "Festività aggiunta.");
    return;
  }

  if (form.id === "add-field-form") {
    const label = document.getElementById("new-field-label").value.trim();
    const optionsRaw = document.getElementById("new-field-options").value;
    await runMutation(() => sb.from("custom_field_definitions").insert({
      label,
      field_key: slugify(label),
      field_type: document.getElementById("new-field-type").value,
      options: optionsRaw.split(",").map((o) => o.trim()).filter(Boolean),
      is_required: document.getElementById("new-field-required").checked,
      sort_order: state.customFields.length + 1,
    }), "Campo personalizzato aggiunto.");
    return;
  }
});

init().catch((error) => {
  console.error(error);
  renderFatal(friendlyError(error));
});
