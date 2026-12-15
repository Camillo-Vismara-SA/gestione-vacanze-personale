# Gestione Vacanze Personale

Piattaforma condivisa per gestire ferie e assenze del personale, in stile
planning (griglia mensile dipendenti × giorni):

- 🟠 **Arancione** = richiesta del dipendente in attesa di approvazione
- 🟢 **Verde** = ferie approvate
- 🔴 **Rosso** = assenza inserita direttamente dall'approvatore
- Ogni dipendente accede con **email e password personali** e vede **solo il
  proprio profilo** e le proprie richieste.
- Dopo l'approvazione il dipendente può **solo visualizzare**: il blocco è
  applicato dal database (Row Level Security), non solo dall'interfaccia.
- L'approvatore (admin) vede tutti, approva/rifiuta, inserisce assenze e
  gestisce impostazioni: dipendenti, reparti, giorni annuali, tipi di
  assenza, festività e campi profilo personalizzati.
- Saldo giorni, mezze giornate, avvisi di sovrapposizione, coda approvazioni
  e storico attività inclusi. Interfaccia in italiano, responsive.

## Architettura

| Pezzo | Servizio | Costo per partire |
|---|---|---|
| Interfaccia (HTML/CSS/JS statici, nessun build) | **GitHub Pages** | Gratis |
| Login, database e permessi (RLS) | **Supabase** (Postgres + Auth) | Piano gratuito |

> ⚠️ GitHub da solo **non** può gestire login e dati condivisi: GitHub Pages
> pubblica solo file statici. Per questo il backend è Supabase. Nel frontend
> va solo la chiave pubblica `anon`: la sicurezza è data dalle policy RLS.
> **Non inserire mai la chiave `service_role` nel codice pubblicato.**

## Struttura del progetto

```
index.html            Pagina principale
styles.css            Stili
app.js                Logica dell'applicazione
config.js             URL Supabase + chiave anon (da compilare, passo 4)
supabase/schema.sql   Database completo: tabelle, trigger, RLS, seed
README.md             Questa guida
```

---

## Passo 1 — Crea il progetto Supabase

1. Vai su [supabase.com](https://supabase.com), registrati e clicca
   **New project**.
2. Scegli nome (es. `gestione-vacanze`), una password database robusta
   (conservala) e la region più vicina (es. **Frankfurt / eu-central**).
3. Attendi che il progetto sia pronto (un paio di minuti).

## Passo 2 — Crea il database

1. Nel menu di sinistra apri **SQL Editor → New query**.
2. Apri il file [`supabase/schema.sql`](supabase/schema.sql) di questo
   progetto, copia **tutto** il contenuto e incollalo nell'editor.
3. Clicca **Run**. Deve comparire “Success. No rows returned”.
   Lo script crea tabelle, trigger, policy di sicurezza (RLS) e i tipi di
   assenza di base (Ferie, Permesso, Malattia, Smart working, Altro).
   È rieseguibile senza cancellare i dati.

## Passo 3 — Crea il tuo utente e promuovilo approvatore (admin)

1. Vai in **Authentication → Users → Add user → Create new user**.
2. Inserisci la **tua email** e una password robusta, spunta
   **Auto Confirm User** e crea l'utente.
   (In automatico viene creato anche il tuo profilo dipendente.)
3. Torna in **SQL Editor** ed esegui, sostituendo la tua email:

   ```sql
   update public.profiles
   set role = 'admin', full_name = 'Sacha'
   where email = 'tua-email@esempio.it';
   ```

   Da ora sei l'approvatore: vedrai tutti i dipendenti e le Impostazioni.

> Consiglio di sicurezza: in **Authentication → Providers → Email** disattiva
> “Allow new users to sign up”, così gli account li crei/inviti solo tu.
> Gli inviti via email (passo 7) continuano a funzionare.

## Passo 4 — Collega il frontend a Supabase

1. In Supabase vai in **Project Settings → API**.
2. Copia **Project URL** e la chiave **`anon` `public`**.
3. Apri [`config.js`](config.js) e sostituisci i placeholder:

   ```js
   window.APP_CONFIG = {
     SUPABASE_URL: "https://abcdefgh.supabase.co",
     SUPABASE_ANON_KEY: "eyJhbGciOi...",
   };
   ```

   La chiave `anon` è pubblica per design (serve al browser): i dati restano
   protetti dalle policy RLS. La chiave `service_role`, invece, **non va mai**
   messa in questo file né pubblicata su GitHub.

## Passo 5 — Pubblica su GitHub Pages

1. Crea un repository su GitHub (es. `gestione-vacanze-personale`).
   Può essere pubblico: nel codice non ci sono segreti.
2. Carica tutti i file di questa cartella nel repository
   (da interfaccia web: **Add file → Upload files**, oppure con git):

   ```bash
   git init
   git add .
   git commit -m "Gestione vacanze personale"
   git branch -M main
   git remote add origin https://github.com/TUO-UTENTE/gestione-vacanze-personale.git
   git push -u origin main
   ```

3. Nel repository vai in **Settings → Pages**.
4. In **Build and deployment** scegli **Deploy from a branch**,
   branch **`main`**, cartella **`/ (root)`**, poi **Save**.
5. Dopo circa un minuto la piattaforma sarà online a un indirizzo tipo:

   ```
   https://TUO-UTENTE.github.io/gestione-vacanze-personale/
   ```

   Questo è il link da inviare ai dipendenti via email.

## Passo 6 — Configura gli URL di redirect in Supabase Auth

Perché i link di invito e di reset password riportino alla piattaforma:

1. In Supabase vai in **Authentication → URL Configuration**.
2. **Site URL**: incolla l'indirizzo GitHub Pages del passo 5.
3. **Redirect URLs**: aggiungi lo stesso indirizzo (e, se vuoi provare in
   locale, anche `http://localhost:8000/`).

## Passo 7 — Invita i dipendenti e invia loro il link via email

Per ogni dipendente:

1. In Supabase vai in **Authentication → Users → Invite user** e inserisci la
   sua email. Riceverà un'email di invito: cliccando il link arriverà sulla
   piattaforma e imposterà **la propria password** (tu non la conosci).
2. Apri la piattaforma con il tuo account admin → **Impostazioni →
   Dipendenti**: il nuovo dipendente comparirà nell'elenco. Completa nome,
   reparto, giorni ferie annuali ed eventuali campi personalizzati, poi
   **Salva dipendente**.
3. Inviagli anche una tua email con il link della piattaforma, ad esempio:

   > Ciao, da oggi le ferie si richiedono sulla nuova piattaforma:
   > https://TUO-UTENTE.github.io/gestione-vacanze-personale/
   > Ti ho inviato un invito via email per impostare la password.
   > Accedi, clicca “Nuova richiesta”, scegli le date e invia:
   > la richiesta apparirà in arancione finché non la approvo (verde).

> Non creare mai account/password per conto dei dipendenti dal frontend:
> l'invito da Supabase è il flusso sicuro (la password la sceglie solo loro).

## Come si usa

**Dipendente**

- **Planning**: vede solo le proprie caselle (arancioni in attesa, verdi
  approvate, rosse inserite dall'approvatore). Clicca una casella vuota per
  chiedere un periodo.
- **Nuova richiesta**: tipo di assenza, date, eventuali mezze giornate, nota.
  Vede subito giorni conteggiati (weekend/festività esclusi), saldo residuo
  ed eventuali sovrapposizioni con le proprie assenze.
- Può modificare/eliminare solo le richieste **in attesa**. Dopo
  l'approvazione: sola lettura.
- **Profilo e saldo**: dati personali, saldo annuale, cambio password.

**Approvatore (admin)**

- **Planning**: griglia mensile di tutto il team; clic su casella colorata
  per dettagli/azioni, su casella vuota per inserire un'assenza (rossa).
- **Richieste**: coda con le attese in cima, approva/rifiuta con un clic,
  filtri per stato e ricerca.
- **Inserisci assenza**: per qualsiasi dipendente; nasce approvata e rossa.
- **Impostazioni**: regole generali, schede dipendenti (reparto, giorni
  annuali, ruolo, attivo/disattivo, campi extra), tipi di assenza,
  festività, definizioni campi profilo personalizzati.
- **Storico**: registro automatico di creazioni, modifiche e decisioni.

## Note di sicurezza

- Le regole sono applicate nel database con **Row Level Security** e trigger:
  un dipendente non può vedere/modificare dati altrui né ferie approvate,
  nemmeno manipolando le richieste dal browser.
- Solo l'admin può cambiare ruoli e impostazioni; il primo admin si crea via
  SQL (passo 3), nessuno può auto-promuoversi.
- Disattiva la registrazione libera (passo 3) e invita solo chi deve entrare.
- Per disattivare un dipendente: Impostazioni → scheda dipendente →
  togli “Account attivo”. Per rimuoverlo del tutto elimina anche l'utente in
  Supabase → Authentication → Users.
- Tieni la password del database Supabase e l'account GitHub protetti
  (consigliata l'autenticazione a due fattori su entrambi).

## Backup

- **Database**: Supabase → **Database → Backups** (sul piano gratuito sono
  disponibili backup giornalieri limitati; in alternativa esporta le tabelle
  da **Table Editor → Export** o con `pg_dump` usando la connection string in
  Project Settings → Database).
- **Codice**: è su GitHub, quindi già versionato; ogni modifica a
  `config.js` o agli altri file va committata e GitHub Pages si aggiorna da
  solo in circa un minuto.

## Prova in locale (facoltativa)

Dalla cartella del progetto:

```bash
python3 -m http.server 8000
```

poi apri <http://localhost:8000>. Senza `config.js` compilato vedrai la
schermata di configurazione con le istruzioni.
