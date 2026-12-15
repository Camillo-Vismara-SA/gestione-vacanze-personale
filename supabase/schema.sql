-- ============================================================================
-- Gestione Vacanze Personale — schema Supabase (Postgres + Auth + RLS)
-- Esegui questo file UNA volta in Supabase Dashboard > SQL Editor > Run.
-- È idempotente per quanto possibile: rieseguirlo non cancella i dati.
--
-- Modello di sicurezza:
--   * Il dipendente vede SOLO il proprio profilo e le proprie richieste.
--   * Il dipendente può creare/modificare/eliminare SOLO le proprie richieste
--     ancora "pending" (in attesa) e non può cambiare stato/origine/dipendente.
--   * Dopo l'approvazione il dipendente può solo visualizzare.
--   * Solo l'admin (approvatore) vede tutto, approva/rifiuta, inserisce
--     assenze (origine "admin", mostrate in rosso) e gestisce le impostazioni.
--   * Le regole sono applicate da Row Level Security + trigger, non solo da UI.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- Tabelle
-- ----------------------------------------------------------------------------

create table if not exists public.profiles (
  id                uuid primary key references auth.users (id) on delete cascade,
  email             text not null default '',
  full_name         text not null default '',
  department        text not null default '',
  role              text not null default 'employee' check (role in ('admin', 'employee')),
  annual_leave_days numeric(6,2) not null default 25 check (annual_leave_days >= 0),
  is_active         boolean not null default true,
  custom_fields     jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create table if not exists public.absence_types (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  code            text not null unique,
  color           text not null default '#64748b',
  deducts_balance boolean not null default true,
  is_active       boolean not null default true,
  sort_order      integer not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table if not exists public.holidays (
  id           uuid primary key default gen_random_uuid(),
  holiday_date date not null unique,
  name         text not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists public.custom_field_definitions (
  id          uuid primary key default gen_random_uuid(),
  label       text not null,
  field_key   text not null unique,
  field_type  text not null default 'text'
              check (field_type in ('text', 'number', 'date', 'select', 'boolean')),
  options     jsonb not null default '[]'::jsonb,
  is_required boolean not null default false,
  is_active   boolean not null default true,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.leave_requests (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references public.profiles (id) on delete cascade,
  absence_type_id uuid not null references public.absence_types (id) on delete restrict,
  start_date      date not null,
  end_date        date not null,
  start_half      boolean not null default false,
  end_half        boolean not null default false,
  status          text not null default 'pending'
                  check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  origin          text not null default 'employee'
                  check (origin in ('employee', 'admin')),
  employee_note   text not null default '',
  admin_note      text not null default '',
  created_by      uuid references public.profiles (id) on delete set null,
  reviewed_by     uuid references public.profiles (id) on delete set null,
  reviewed_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (end_date >= start_date)
);

create index if not exists leave_requests_employee_idx
  on public.leave_requests (employee_id, start_date);
create index if not exists leave_requests_status_idx
  on public.leave_requests (status, start_date);

create table if not exists public.activity_log (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid references public.profiles (id) on delete set null,
  action      text not null,
  entity_type text not null default 'leave_request',
  entity_id   uuid,
  details     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

create table if not exists public.app_settings (
  id                        integer primary key check (id = 1),
  company_name              text not null default 'Gestione Vacanze Personale',
  default_annual_leave_days numeric(6,2) not null default 25 check (default_annual_leave_days >= 0),
  allow_half_days           boolean not null default true,
  updated_at                timestamptz not null default now()
);

insert into public.app_settings (id) values (1)
on conflict (id) do nothing;

-- Tipi di assenza di base (modificabili dall'admin nelle Impostazioni)
insert into public.absence_types (name, code, color, deducts_balance, sort_order) values
  ('Ferie',        'ferie',    '#16a34a', true,  1),
  ('Permesso',     'permesso', '#0ea5e9', true,  2),
  ('Malattia',     'malattia', '#a855f7', false, 3),
  ('Smart working','smart',    '#f59e0b', false, 4),
  ('Altro',        'altro',    '#64748b', false, 5)
on conflict (code) do nothing;

-- ----------------------------------------------------------------------------
-- Funzioni helper (security definer: leggono profiles senza ricorsione RLS)
-- ----------------------------------------------------------------------------

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and is_active
  );
$$;

create or replace function public.is_active_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and is_active
  );
$$;

revoke all on function public.is_admin() from public, anon;
revoke all on function public.is_active_user() from public, anon;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.is_active_user() to authenticated;

-- ----------------------------------------------------------------------------
-- Trigger: updated_at automatico
-- ----------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['profiles','absence_types','holidays',
                           'custom_field_definitions','leave_requests','app_settings']
  loop
    execute format('drop trigger if exists trg_%s_updated_at on public.%I', t, t);
    execute format(
      'create trigger trg_%s_updated_at before update on public.%I
       for each row execute function public.set_updated_at()', t, t);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- Trigger: crea automaticamente il profilo quando nasce un utente Auth.
-- Il ruolo è SEMPRE "employee": il primo admin si promuove a mano via SQL
-- (vedi README), così nessuno può auto-promuoversi registrandosi.
-- ----------------------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(
      nullif(new.raw_user_meta_data ->> 'full_name', ''),
      split_part(coalesce(new.email, 'Dipendente'), '@', 1)
    ),
    'employee'
  )
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Profili mancanti per utenti Auth già esistenti (es. creati prima di questo SQL)
insert into public.profiles (id, email, full_name, role)
select u.id,
       coalesce(u.email, ''),
       coalesce(nullif(u.raw_user_meta_data ->> 'full_name', ''),
                split_part(coalesce(u.email, 'Dipendente'), '@', 1)),
       'employee'
from auth.users u
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- Trigger di protezione sulle richieste.
-- Difesa in profondità oltre alla RLS: anche se un client provasse a inviare
-- campi manipolati, il database li corregge/rifiuta.
-- ----------------------------------------------------------------------------

create or replace function public.guard_leave_request_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then
    -- L'admin può inserire per chiunque. Se l'origine è "admin" la richiesta
    -- nasce già approvata (casella rossa nel planning).
    new.created_by := auth.uid();
    if new.origin = 'admin' then
      new.status := 'approved';
      new.reviewed_by := auth.uid();
      new.reviewed_at := now();
    end if;
  else
    -- Dipendente: solo per sé, solo in attesa, solo origine "employee".
    if new.employee_id <> auth.uid() then
      raise exception 'Puoi creare richieste solo per te stesso.';
    end if;
    new.status := 'pending';
    new.origin := 'employee';
    new.created_by := auth.uid();
    new.reviewed_by := null;
    new.reviewed_at := null;
    new.admin_note := '';
  end if;
  return new;
end;
$$;

create or replace function public.guard_leave_request_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then
    if new.status in ('approved', 'rejected')
       and (old.status <> new.status or new.reviewed_by is null) then
      new.reviewed_by := auth.uid();
      new.reviewed_at := now();
    end if;
    if new.status = 'pending' then
      new.reviewed_by := null;
      new.reviewed_at := null;
    end if;
  else
    -- Dipendente: può toccare solo le proprie richieste ancora in attesa
    -- e non può cambiare dipendente, stato, origine o campi di revisione.
    if old.employee_id <> auth.uid() then
      raise exception 'Non puoi modificare richieste di altri dipendenti.';
    end if;
    if old.status <> 'pending' or old.origin <> 'employee' then
      raise exception 'Questa richiesta non è più modificabile: è già stata gestita dall''approvatore.';
    end if;
    if new.employee_id <> old.employee_id
       or new.status <> 'pending'
       or new.origin <> 'employee'
       or new.created_by is distinct from old.created_by
       or new.admin_note <> old.admin_note then
      raise exception 'Non puoi cambiare stato, origine o dipendente della richiesta.';
    end if;
    new.reviewed_by := old.reviewed_by;
    new.reviewed_at := old.reviewed_at;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_leave_guard_insert on public.leave_requests;
create trigger trg_leave_guard_insert
  before insert on public.leave_requests
  for each row execute function public.guard_leave_request_insert();

drop trigger if exists trg_leave_guard_update on public.leave_requests;
create trigger trg_leave_guard_update
  before update on public.leave_requests
  for each row execute function public.guard_leave_request_update();

-- Storico attività automatico sulle richieste (scritto dal database)
create or replace function public.log_leave_request_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.activity_log (actor_id, action, entity_type, entity_id, details)
    values (auth.uid(), 'created', 'leave_request', new.id,
            jsonb_build_object('employee_id', new.employee_id, 'status', new.status,
                               'origin', new.origin, 'start_date', new.start_date,
                               'end_date', new.end_date));
    return new;
  elsif tg_op = 'UPDATE' then
    insert into public.activity_log (actor_id, action, entity_type, entity_id, details)
    values (auth.uid(),
            case when old.status <> new.status then 'status_' || new.status else 'updated' end,
            'leave_request', new.id,
            jsonb_build_object('employee_id', new.employee_id,
                               'old_status', old.status, 'new_status', new.status,
                               'origin', new.origin, 'start_date', new.start_date,
                               'end_date', new.end_date));
    return new;
  elsif tg_op = 'DELETE' then
    insert into public.activity_log (actor_id, action, entity_type, entity_id, details)
    values (auth.uid(), 'deleted', 'leave_request', old.id,
            jsonb_build_object('employee_id', old.employee_id, 'status', old.status,
                               'origin', old.origin, 'start_date', old.start_date,
                               'end_date', old.end_date));
    return old;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_leave_activity on public.leave_requests;
create trigger trg_leave_activity
  after insert or update or delete on public.leave_requests
  for each row execute function public.log_leave_request_change();

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------

alter table public.profiles                 enable row level security;
alter table public.absence_types            enable row level security;
alter table public.holidays                 enable row level security;
alter table public.custom_field_definitions enable row level security;
alter table public.leave_requests           enable row level security;
alter table public.activity_log             enable row level security;
alter table public.app_settings             enable row level security;

-- Privilegi di base: niente per anon, operazioni per authenticated
-- (la RLS decide poi riga per riga chi può fare cosa).
revoke all on public.profiles, public.absence_types, public.holidays,
              public.custom_field_definitions, public.leave_requests,
              public.activity_log, public.app_settings
  from anon, public;
grant select, insert, update, delete
  on public.profiles, public.absence_types, public.holidays,
     public.custom_field_definitions, public.leave_requests, public.app_settings
  to authenticated;
grant select on public.activity_log to authenticated;

-- profiles: ognuno vede solo sé stesso; l'admin vede e modifica tutti.
-- Nessun insert da client: il profilo nasce dal trigger su auth.users.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists profiles_update_admin on public.profiles;
create policy profiles_update_admin on public.profiles
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists profiles_delete_admin on public.profiles;
create policy profiles_delete_admin on public.profiles
  for delete to authenticated
  using (public.is_admin() and id <> auth.uid());

-- Tabelle di configurazione: lettura per gli utenti attivi, scrittura admin.
do $$
declare t text;
begin
  foreach t in array array['absence_types','holidays','custom_field_definitions']
  loop
    execute format('drop policy if exists %s_select on public.%I', t, t);
    execute format(
      'create policy %s_select on public.%I for select to authenticated
       using (public.is_active_user())', t, t);
    execute format('drop policy if exists %s_write_admin on public.%I', t, t);
    execute format(
      'create policy %s_write_admin on public.%I for all to authenticated
       using (public.is_admin()) with check (public.is_admin())', t, t);
  end loop;
end $$;

-- app_settings: lettura utenti attivi, modifica admin (mai insert/delete da client)
drop policy if exists app_settings_select on public.app_settings;
create policy app_settings_select on public.app_settings
  for select to authenticated
  using (public.is_active_user());

drop policy if exists app_settings_update_admin on public.app_settings;
create policy app_settings_update_admin on public.app_settings
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- leave_requests: il cuore delle regole.
drop policy if exists leave_select on public.leave_requests;
create policy leave_select on public.leave_requests
  for select to authenticated
  using (public.is_admin() or employee_id = auth.uid());

drop policy if exists leave_insert on public.leave_requests;
create policy leave_insert on public.leave_requests
  for insert to authenticated
  with check (
    public.is_admin()
    or (
      public.is_active_user()
      and employee_id = auth.uid()
      and status = 'pending'
      and origin = 'employee'
    )
  );

-- Update dipendente: SOLO proprie richieste pending di origine employee,
-- e il risultato deve restare tale (il trigger blocca anche i singoli campi).
drop policy if exists leave_update on public.leave_requests;
create policy leave_update on public.leave_requests
  for update to authenticated
  using (
    public.is_admin()
    or (employee_id = auth.uid() and status = 'pending' and origin = 'employee')
  )
  with check (
    public.is_admin()
    or (employee_id = auth.uid() and status = 'pending' and origin = 'employee')
  );

drop policy if exists leave_delete on public.leave_requests;
create policy leave_delete on public.leave_requests
  for delete to authenticated
  using (
    public.is_admin()
    or (employee_id = auth.uid() and status = 'pending' and origin = 'employee')
  );

-- activity_log: solo l'admin lo legge; lo scrive solo il trigger.
drop policy if exists activity_select_admin on public.activity_log;
create policy activity_select_admin on public.activity_log
  for select to authenticated
  using (public.is_admin());

-- ============================================================================
-- DOPO aver creato il tuo utente in Authentication > Users, promuoviti admin
-- eseguendo (con la TUA email) una riga come questa — vedi README:
--
--   update public.profiles set role = 'admin', full_name = 'Sacha'
--   where email = 'tua-email@esempio.it';
-- ============================================================================
