-- Gerado por "npm run db:bundle". ATENÇÃO: apaga tudo o que está no schema public e recria o banco do Navalha.
-- Use só enquanto o banco ainda não tem dados de verdade. Cole o arquivo inteiro no SQL Editor do Supabase e clique em Run.

drop schema if exists public cascade;
create schema public;
grant usage on schema public to postgres, anon, authenticated, service_role;
grant all on schema public to postgres, service_role;
alter default privileges in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to postgres, anon, authenticated, service_role;
set search_path = public, extensions;

-- ===== 0001_init.sql =====
-- Navalha: esquema inicial (multi-barbearia).
-- Cada linha pertence a uma barbearia (shop_id). Funcionários veem só a própria barbearia;
-- clientes entram pelo WhatsApp (telefone verificado) e veem só os próprios dados.

create extension if not exists btree_gist;

-- ---------- tipos ----------
create type member_role as enum ('owner', 'manager', 'reception', 'barber');
create type pay_kind as enum ('commission', 'chair_rent');
create type appointment_status as enum ('pending', 'confirmed', 'in_service', 'done', 'no_show', 'cancelled');
create type appointment_source as enum ('app', 'whatsapp', 'ai', 'reception', 'walk_in', 'rebook');
create type plan_commission_model as enum ('usage_split', 'quota_split', 'list_price', 'fixed');
create type payout_period as enum ('weekly', 'biweekly', 'monthly');
create type message_trigger as enum ('before_appointment', 'after_appointment', 'plan_expiring', 'plan_expired', 'client_absent', 'birthday', 'campaign');
create type payment_method as enum ('pix', 'card', 'cash');
create type payment_status as enum ('pending', 'paid', 'failed', 'refunded');
create type queue_status as enum ('waiting', 'served', 'left');

-- ---------- barbearia e equipe ----------
create table shops (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  country char(2) not null default 'BR',
  currency char(3) not null default 'BRL',
  default_lang text not null default 'pt' check (default_lang in ('pt', 'en', 'es')),
  timezone text not null default 'America/Sao_Paulo',
  address text,
  -- horário por dia da semana: {"1": {"open": "09:00", "close": "20:00"}, ...}; dia ausente = fechado
  opening_hours jsonb not null default '{}'::jsonb,
  slot_step_min int not null default 15 check (slot_step_min between 5 and 60),
  plan_alert_days int not null default 5,
  block_expired_plans boolean not null default true,
  created_at timestamptz not null default now()
);

create table shop_members (
  shop_id uuid not null references shops(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role member_role not null,
  primary key (shop_id, user_id)
);

create table barbers (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  display_name text not null,
  role_title text,
  color text,
  active boolean not null default true,
  pay pay_kind not null default 'commission',
  commission_pct numeric(5,2) not null default 40 check (commission_pct between 0 and 100),
  chair_rent numeric(10,2) not null default 0,
  monthly_goal numeric(12,2),
  sort int not null default 0
);
create index on barbers (shop_id);

-- ---------- serviços e planos ----------
create table services (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  name jsonb not null,                -- {"pt": "Corte social", "en": "...", "es": "..."}
  duration_min int not null check (duration_min > 0),
  price numeric(10,2) not null check (price >= 0),
  commission_override_pct numeric(5,2) check (commission_override_pct between 0 and 100),
  active boolean not null default true,
  sort int not null default 0
);
create index on services (shop_id);

create table plans (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  name text not null,
  description jsonb,
  price numeric(10,2) not null check (price >= 0),
  quota_uses int check (quota_uses > 0),   -- null = ilimitado
  period_days int not null default 30,
  active boolean not null default true
);

create table plan_services (
  plan_id uuid not null references plans(id) on delete cascade,
  service_id uuid not null references services(id) on delete cascade,
  primary key (plan_id, service_id)
);

-- ---------- clientes ----------
create table clients (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  phone_e164 text not null,           -- o cadastro é o número do WhatsApp
  name text not null,
  lang text not null default 'pt' check (lang in ('pt', 'en', 'es')),
  birthdate date,
  preferred_barber_id uuid references barbers(id) on delete set null,
  preferences text,
  photo_consent_at timestamptz,       -- LGPD: fotos só com consentimento registrado
  no_shows int not null default 0,
  referred_by uuid references clients(id) on delete set null,
  referral_code text,
  created_at timestamptz not null default now(),
  unique (shop_id, phone_e164)
);

create table subscriptions (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  client_id uuid not null references clients(id) on delete cascade,
  plan_id uuid not null references plans(id),
  sold_by_barber_id uuid references barbers(id) on delete set null,
  period_start date not null,
  period_end date not null,
  uses_in_period int not null default 0,
  cancelled_at timestamptz,
  created_at timestamptz not null default now()
);
create index on subscriptions (shop_id, period_end);

-- ---------- agenda ----------
create table appointments (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  barber_id uuid not null references barbers(id),
  client_id uuid references clients(id) on delete set null,
  walk_in_name text,                  -- cliente sem cadastro encaixado na hora
  service_id uuid not null references services(id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status appointment_status not null default 'confirmed',
  source appointment_source not null default 'app',
  subscription_id uuid references subscriptions(id) on delete set null,
  price numeric(10,2) not null default 0,   -- 0 quando coberto pelo plano
  actual_minutes int,
  notes text,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at),
  -- o mesmo barbeiro não pode ter dois atendimentos ao mesmo tempo
  exclude using gist (barber_id with =, tstzrange(starts_at, ends_at) with &&)
    where (status not in ('cancelled', 'no_show'))
);
create index on appointments (shop_id, starts_at);

-- encaixes de pico guardados para quem chega sem horário
create table walk_in_policy (
  shop_id uuid primary key references shops(id) on delete cascade,
  enabled boolean not null default true,
  per_peak_hour int not null default 2 check (per_peak_hour between 0 and 10),
  peak_starts time[] not null default array['11:00','17:00','18:00','19:00']::time[],
  block_min int not null default 45
);

create table walk_in_queue (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  client_id uuid references clients(id) on delete set null,
  name text not null,
  service_id uuid references services(id),
  joined_at timestamptz not null default now(),
  via text not null default 'reception' check (via in ('reception', 'app', 'qr')),
  status queue_status not null default 'waiting',
  appointment_id uuid references appointments(id)
);

-- ---------- dinheiro ----------
create table payments (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  client_id uuid references clients(id) on delete set null,
  subscription_id uuid references subscriptions(id) on delete set null,
  appointment_id uuid references appointments(id) on delete set null,
  amount numeric(10,2) not null,
  method payment_method not null,
  status payment_status not null default 'pending',
  provider text,
  provider_ref text,
  split jsonb,                        -- partes do Pix dividido: [{"barber_id": ..., "amount": ...}]
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

create table commission_rules (
  shop_id uuid primary key references shops(id) on delete cascade,
  plan_model plan_commission_model not null default 'usage_split',
  plan_pct numeric(5,2) not null default 45,
  list_price_pct numeric(5,2) not null default 40,
  fixed_per_visit numeric(10,2) not null default 18,
  product_pct numeric(5,2) not null default 10,
  plan_sale_bonus_pct numeric(5,2) not null default 10,
  deduct_card_fee boolean not null default true,
  card_fee_pct numeric(5,2) not null default 3.2,
  supplies_per_visit numeric(10,2) not null default 0,
  tiers jsonb not null default '[]'::jsonb,     -- [{"above": 15000, "extra_pct": 3}]
  monthly_floor numeric(10,2) not null default 0,
  payout payout_period not null default 'weekly',
  pix_split boolean not null default false
);

-- ---------- mensagens ----------
create table message_templates (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  name text not null,
  trigger message_trigger not null,
  "offset" numeric(6,2) not null default 0,
  enabled boolean not null default true,
  body jsonb not null                 -- {"pt": "...", "en": "...", "es": "..."}
);

create table message_log (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  template_id uuid references message_templates(id) on delete set null,
  client_id uuid references clients(id) on delete set null,
  appointment_id uuid references appointments(id) on delete set null,
  channel text not null default 'whatsapp',
  status text not null default 'queued',  -- queued, sent, delivered, read, failed
  provider_ref text,
  send_at timestamptz not null,
  sent_at timestamptz,
  unique (template_id, appointment_id)    -- nunca manda o mesmo lembrete duas vezes
);

-- ---------- recursos liga/desliga ----------
create table shop_features (
  shop_id uuid not null references shops(id) on delete cascade,
  key text not null,                  -- ai_receptionist, style_passport, autofill, qr_checkin, referral, shopping, ideal_cut, rebook, no_show_deposit, network
  enabled boolean not null default false,
  config jsonb not null default '{}'::jsonb,
  primary key (shop_id, key)
);

-- ---------- estilo ----------
create table style_passports (
  client_id uuid primary key references clients(id) on delete cascade,
  shop_id uuid not null references shops(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,   -- máquina, pente, medidas, produto
  shared_with_network boolean not null default false,
  updated_at timestamptz not null default now()
);

create table style_projects (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  client_id uuid not null references clients(id) on delete cascade,
  barber_id uuid references barbers(id) on delete set null,
  goal text not null,
  steps jsonb not null default '[]'::jsonb,
  photo_paths text[] not null default '{}',
  created_at timestamptz not null default now()
);

-- ---------- segurança (RLS) ----------
create or replace function is_member(target uuid, roles member_role[] default null)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from shop_members
    where shop_id = target and user_id = auth.uid()
      and (roles is null or role = any(roles))
  );
$$;

-- cliente logado pelo WhatsApp: o telefone verificado no token liga ao cadastro na barbearia
create or replace function my_client_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select id from clients where phone_e164 = '+' || ltrim(coalesce(auth.jwt() ->> 'phone', ''), '+');
$$;

do $$
declare t text;
begin
  foreach t in array array['barbers','services','plans','clients','subscriptions','appointments','walk_in_queue',
                           'payments','message_templates','message_log','style_passports','style_projects']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy staff_all on %I for all using (is_member(shop_id)) with check (is_member(shop_id))', t);
  end loop;
end $$;

alter table shops enable row level security;
create policy staff_read on shops for select using (is_member(id));
create policy owner_write on shops for update using (is_member(id, array['owner','manager']::member_role[]));
create policy public_read on shops for select using (true);  -- nome, endereço e horário aparecem no app de agendamento

alter table shop_members enable row level security;
create policy see_own_team on shop_members for select using (is_member(shop_id));
create policy owner_manage on shop_members for all using (is_member(shop_id, array['owner']::member_role[]));

alter table commission_rules enable row level security;
create policy owner_only on commission_rules for all using (is_member(shop_id, array['owner','manager']::member_role[]));
alter table shop_features enable row level security;
create policy staff_read on shop_features for select using (is_member(shop_id));
create policy owner_write on shop_features for all using (is_member(shop_id, array['owner','manager']::member_role[]));
alter table walk_in_policy enable row level security;
create policy staff_read on walk_in_policy for select using (is_member(shop_id));
create policy owner_write on walk_in_policy for all using (is_member(shop_id, array['owner','manager']::member_role[]));
alter table plan_services enable row level security;
create policy public_read on plan_services for select using (true);

-- o app do cliente lê o catálogo da barbearia e só os próprios dados
create policy public_catalog on services for select using (active);
create policy public_catalog on plans for select using (active);
create policy public_team on barbers for select using (active);
create policy client_self on clients for select using (id in (select my_client_ids()));
create policy client_self on subscriptions for select using (client_id in (select my_client_ids()));
create policy client_self on appointments for select using (client_id in (select my_client_ids()));
create policy client_self on style_passports for select using (client_id in (select my_client_ids()));
create policy client_self on style_projects for select using (client_id in (select my_client_ids()));
create policy client_self on payments for select using (client_id in (select my_client_ids()));
-- agendar, cancelar e pagar passam por funções no servidor, que checam horário livre, plano e regras do dono.

-- ===== 0002_booking.sql =====
-- Agendamento pelo cliente. O cliente não escreve direto nas tabelas:
-- passa por estas funções, que validam tudo no servidor.

-- Horários ocupados de um dia, sem nomes de clientes (para o app público montar a grade).
create or replace function busy_slots(p_shop uuid, p_from timestamptz, p_to timestamptz)
returns table (barber_id uuid, starts_at timestamptz, ends_at timestamptz)
language sql stable security definer set search_path = public as $$
  select a.barber_id, a.starts_at, a.ends_at
  from appointments a
  where a.shop_id = p_shop
    and a.status not in ('cancelled', 'no_show')
    and a.starts_at < p_to and a.ends_at > p_from;
$$;

-- Telefone verificado do usuário logado, no formato +5511...
create or replace function my_phone()
returns text language sql stable as $$
  select nullif('+' || ltrim(coalesce(auth.jwt() ->> 'phone', ''), '+'), '+');
$$;

-- Cria (ou atualiza o nome do) cadastro do cliente na barbearia e marca o horário.
create or replace function book_appointment(
  p_shop uuid, p_barber uuid, p_service uuid, p_starts timestamptz,
  p_name text default null, p_lang text default 'pt'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_phone text := my_phone();
  v_client uuid;
  v_service services%rowtype;
  v_sub uuid;
  v_id uuid;
begin
  if v_phone is null then raise exception 'not_logged_in'; end if;
  if p_starts < now() then raise exception 'slot_in_past'; end if;

  select * into v_service from services where id = p_service and shop_id = p_shop and active;
  if not found then raise exception 'service_not_found'; end if;
  perform 1 from barbers where id = p_barber and shop_id = p_shop and active;
  if not found then raise exception 'barber_not_found'; end if;

  insert into clients (shop_id, phone_e164, name, lang)
  values (p_shop, v_phone, coalesce(nullif(trim(p_name), ''), 'Cliente'), coalesce(p_lang, 'pt'))
  on conflict (shop_id, phone_e164) do update
    set name = coalesce(nullif(trim(excluded.name), ''), clients.name)
  returning id into v_client;

  -- plano ativo que cobre o serviço (o preço fica 0 e a visita entra no rateio da comissão)
  select s.id into v_sub
  from subscriptions s join plan_services ps on ps.plan_id = s.plan_id and ps.service_id = p_service
  where s.client_id = v_client and s.cancelled_at is null
    and current_date between s.period_start and s.period_end
  limit 1;

  begin
    insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, source, subscription_id, price)
    values (p_shop, p_barber, v_client, p_service, p_starts,
            p_starts + make_interval(mins => v_service.duration_min), 'app', v_sub,
            case when v_sub is null then v_service.price else 0 end)
    returning id into v_id;
  exception when exclusion_violation then
    raise exception 'slot_taken';
  end;
  return v_id;
end $$;

-- O cliente cancela o próprio horário (até o início).
create or replace function cancel_my_appointment(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update appointments set status = 'cancelled'
  where id = p_id and client_id in (select my_client_ids()) and starts_at > now()
    and status in ('pending', 'confirmed');
  if not found then raise exception 'cannot_cancel'; end if;
end $$;

revoke all on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) from public;
revoke all on function cancel_my_appointment(uuid) from public;
grant execute on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) to authenticated;
grant execute on function cancel_my_appointment(uuid) to authenticated;
grant execute on function busy_slots(uuid, timestamptz, timestamptz) to anon, authenticated;

-- ===== 0003_onboarding.sql =====
-- Cadastro da barbearia pelo próprio dono, logo depois de entrar pelo WhatsApp.
create or replace function create_shop(
  p_name text, p_slug text,
  p_timezone text default 'America/Sao_Paulo', p_currency text default 'BRL', p_lang text default 'pt'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_slug text := trim(both '-' from lower(regexp_replace(trim(p_slug), '[^a-zA-Z0-9-]+', '-', 'g')));
begin
  if auth.uid() is null then raise exception 'not_logged_in'; end if;
  if length(trim(p_name)) < 2 then raise exception 'invalid_name'; end if;
  if v_slug !~ '^[a-z0-9][a-z0-9-]{2,40}$' then raise exception 'invalid_slug'; end if;
  -- limite simples contra abuso: até 5 barbearias por conta
  if (select count(*) from shop_members where user_id = auth.uid() and role = 'owner') >= 5 then
    raise exception 'too_many_shops';
  end if;

  begin
    insert into shops (name, slug, timezone, currency, default_lang, opening_hours)
    values (trim(p_name), v_slug, p_timezone, upper(p_currency), p_lang,
      '{"1":{"open":"09:00","close":"19:00"},"2":{"open":"09:00","close":"19:00"},"3":{"open":"09:00","close":"19:00"},
        "4":{"open":"09:00","close":"19:00"},"5":{"open":"09:00","close":"19:00"},"6":{"open":"09:00","close":"17:00"}}')
    returning id into v_id;
  exception when unique_violation then
    raise exception 'slug_taken';
  end;

  insert into shop_members (shop_id, user_id, role) values (v_id, auth.uid(), 'owner');
  insert into commission_rules (shop_id) values (v_id);
  insert into walk_in_policy (shop_id) values (v_id);
  return v_id;
end $$;

revoke all on function create_shop(text, text, text, text, text) from public;
grant execute on function create_shop(text, text, text, text, text) to authenticated;

-- ===== 0004_finance.sql =====
-- Financeiro: contas da barbearia (despesas) e fechamento de comissões.
-- Só dono e gerente enxergam e mexem em dinheiro da barbearia.

create type expense_kind as enum ('fixed', 'variable');

create table expenses (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  category text not null default 'Outros',
  kind expense_kind not null default 'fixed',
  amount numeric(12,2) not null check (amount >= 0),
  -- recorrente: repete todo mês no dia `due_day` a partir de `starts_on`;
  -- avulsa: vence uma vez em `due_date`
  recurring boolean not null default true,
  due_day int check (due_day between 1 and 31),
  due_date date,
  starts_on date not null default current_date,
  -- avulsa: paga quando `paid_at` existe. Recorrente: paga até o mês de `paid_through` (1º dia do mês).
  paid_at timestamptz,
  paid_through date,
  notes text,
  created_at timestamptz not null default now(),
  check ((recurring and due_day is not null) or (not recurring and due_date is not null))
);
create index on expenses (shop_id);

-- comissão já paga a cada profissional, por período fechado
create table commission_payouts (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  barber_id uuid not null references barbers(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  amount numeric(12,2) not null,
  paid_at timestamptz not null default now(),
  check (period_end >= period_start),
  unique (barber_id, period_start, period_end)
);
create index on commission_payouts (shop_id, period_start);

alter table expenses enable row level security;
create policy owner_manager on expenses for all
  using (is_member(shop_id, array['owner','manager']::member_role[]))
  with check (is_member(shop_id, array['owner','manager']::member_role[]));

alter table commission_payouts enable row level security;
create policy owner_manager on commission_payouts for all
  using (is_member(shop_id, array['owner','manager']::member_role[]))
  with check (is_member(shop_id, array['owner','manager']::member_role[]));

-- ===== 0005_messages.sql =====
-- Mensagens automáticas: modelos padrão para toda barbearia.
-- Um gatilho em `shops` cria os modelos quando a barbearia é cadastrada (por create_shop ou por qualquer outro caminho),
-- e as barbearias que já existem e ainda não têm nenhum modelo recebem os mesmos.
-- O texto é o mesmo de src/modules/messages/defaults.ts.
--
-- "offset" segue src/core/messages.ts: o gatilho dá a direção e o número é sempre positivo
-- (antes do horário: horas antes; depois do atendimento: horas depois; plano: dias; cliente sumido: fator do intervalo).

create index if not exists message_templates_shop_idx on message_templates (shop_id);
create index if not exists message_log_shop_send_idx on message_log (shop_id, send_at);

alter table message_templates
  add constraint message_templates_body_pt check (body ? 'pt' and length(body ->> 'pt') between 1 and 2000),
  add constraint message_templates_name_len check (length(trim(name)) between 1 and 80),
  add constraint message_templates_offset_range check ("offset" between 0 and 720);

create or replace function insert_default_message_templates(p_shop uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into message_templates (shop_id, name, trigger, "offset", enabled, body) values
    (p_shop, E'Lembrete 1 dia antes', 'before_appointment', 24, true,
     jsonb_build_object('pt', E'Olá, {nome}! Passando para lembrar do seu horário amanhã, {data}, às {hora}, com {barbeiro} ({servico}).\n\nSe precisar remarcar: {link}',
                        'en', E'Hi {nome}! Just a reminder of your visit tomorrow, {data}, at {hora}, with {barbeiro} ({servico}).\n\nNeed to reschedule? {link}',
                        'es', E'¡Hola, {nome}! Te recordamos tu turno de mañana, {data}, a las {hora}, con {barbeiro} ({servico}).\n\nSi necesitas cambiarlo: {link}')),
    (p_shop, E'Lembrete 2 horas antes', 'before_appointment', 2, true,
     jsonb_build_object('pt', E'{nome}, falta pouco! Seu {servico} com {barbeiro} é hoje às {hora}.\nEstamos na {endereco}. Até já! 💈',
                        'en', E'{nome}, almost time! Your {servico} with {barbeiro} is today at {hora}.\nWe are at {endereco}. See you soon! 💈',
                        'es', E'¡{nome}, falta poco! Tu {servico} con {barbeiro} es hoy a las {hora}.\nEstamos en {endereco}. ¡Hasta pronto! 💈')),
    (p_shop, E'Obrigado e avaliação', 'after_appointment', 1, true,
     jsonb_build_object('pt', E'Valeu pela visita, {nome}! De 0 a 10, quanto você indicaria a {barbearia}? Sua nota ajuda o {barbeiro} a crescer.',
                        'en', E'Thanks for coming, {nome}! From 0 to 10, how likely are you to recommend {barbearia}? Your score helps {barbeiro} grow.',
                        'es', E'¡Gracias por venir, {nome}! Del 0 al 10, ¿cuánto recomendarías {barbearia}? Tu nota ayuda a {barbeiro} a crecer.')),
    (p_shop, E'Plano vencendo', 'plan_expiring', 5, true,
     jsonb_build_object('pt', E'Oi, {nome}! Seu plano {plano} vence em {dias} dias ({vencimento}).\nRenove e mantenha seus horários garantidos: {link}',
                        'en', E'Hi {nome}! Your {plano} plan renews in {dias} days ({vencimento}).\nRenew now and keep your visits: {link}',
                        'es', E'¡Hola, {nome}! Tu plan {plano} vence en {dias} días ({vencimento}).\nRenuévalo y mantén tus turnos: {link}')),
    (p_shop, E'Plano vencido', 'plan_expired', 1, true,
     jsonb_build_object('pt', E'Oi, {nome}. Seu plano {plano} venceu em {vencimento}.\nPague pelo link e ele volta a valer na hora: {link}',
                        'en', E'Hi {nome}. Your {plano} plan expired on {vencimento}.\nPay through the link and it works again right away: {link}',
                        'es', E'Hola, {nome}. Tu plan {plano} venció el {vencimento}.\nPaga por el enlace y vuelve a valer al instante: {link}')),
    (p_shop, E'Cliente sumido', 'client_absent', 1.5, false,
     jsonb_build_object('pt', E'{nome}, faz {dias} dias desde seu último corte com {barbeiro}. Bora deixar o visual em dia? Agende aqui: {link}',
                        'en', E'{nome}, it has been {dias} days since your last cut with {barbeiro}. Time for a fresh look? Book here: {link}',
                        'es', E'{nome}, ya son {dias} días desde tu último corte con {barbeiro}. ¿Renovamos el look? Reserva aquí: {link}')),
    (p_shop, E'Aniversário', 'birthday', 0, true,
     jsonb_build_object('pt', E'Feliz aniversário, {nome}! 🎉 A {barbearia} deseja um ótimo dia. Passa aqui para ficar no estilo: {link}',
                        'en', E'Happy birthday, {nome}! 🎉 Everyone at {barbearia} wishes you a great day. Come by for a fresh look: {link}',
                        'es', E'¡Feliz cumpleaños, {nome}! 🎉 {barbearia} te desea un gran día. Pasa a renovar tu estilo: {link}'));
end $$;

revoke all on function insert_default_message_templates(uuid) from public;

create or replace function shops_default_messages()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform insert_default_message_templates(new.id);
  return new;
end $$;

drop trigger if exists shops_default_messages on shops;
create trigger shops_default_messages after insert on shops
  for each row execute function shops_default_messages();

-- barbearias já cadastradas
do $$
declare s uuid;
begin
  for s in select id from shops where not exists (select 1 from message_templates m where m.shop_id = shops.id) loop
    perform insert_default_message_templates(s);
  end loop;
end $$;

-- ===== 0006_clients_plans.sql =====
-- Telas de Clientes e Planos.

-- Observações internas da equipe sobre o cliente (separadas das preferências de corte).
alter table clients add column if not exists notes text;

-- Quais serviços cada plano cobre: o dono e o gerente editam pelo painel.
-- (A leitura pública do catálogo continua valendo pela política public_read da 0001.)
create policy owner_write on plan_services for all
  using (exists (select 1 from plans p where p.id = plan_id and is_member(p.shop_id, array['owner','manager']::member_role[])))
  with check (
    exists (select 1 from plans p where p.id = plan_id and is_member(p.shop_id, array['owner','manager']::member_role[]))
    and exists (select 1 from services s join plans p on p.shop_id = s.shop_id where s.id = service_id and p.id = plan_id)
  );

create index if not exists subscriptions_client_idx on subscriptions (client_id);
create index if not exists appointments_client_idx on appointments (client_id, starts_at);
create index if not exists payments_subscription_idx on payments (subscription_id);

-- ===== 0008_shopping.sql =====
-- Shopping: catálogo global de lojas parceiras (cuidados masculinos) com link de afiliado.
-- Lojas e produtos são da plataforma: leitura pública, e só o service role grava (nenhuma policy de escrita).
-- Cada barbearia escolhe quais lojas aparecem no app dela e quais produtos destacar.

create table partner_stores (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  category jsonb not null default '{}'::jsonb,     -- {"pt": "Barba e cabelo", "en": "...", "es": "..."}
  commission_pct numeric(5,2) not null check (commission_pct between 0 and 100),  -- comissão que a loja paga por venda indicada
  rating numeric(2,1) check (rating between 0 and 5),
  currency char(3) not null default 'BRL',          -- a vitrine só mostra lojas na moeda da barbearia
  countries char(2)[] not null default array['BR']::char(2)[],
  site_url text,
  active boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

create table partner_products (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references partner_stores(id) on delete cascade,
  name jsonb not null,                              -- {"pt": "...", "en": "...", "es": "..."}
  category text not null check (category in ('beard', 'hair', 'skin', 'kits')),
  price numeric(10,2) not null check (price >= 0),
  rating numeric(2,1) check (rating between 0 and 5),
  art text not null default 'bottle' check (art in ('bottle', 'jar', 'tube', 'kit')),  -- desenho simples no app, sem imagem externa
  color text not null default '#64748b' check (color ~ '^#[0-9a-fA-F]{6}$'),
  affiliate_url text not null check (affiliate_url ~ '^https://'),
  active boolean not null default true,
  sort int not null default 0
);
create index on partner_products (store_id);

create table shop_partner_settings (
  shop_id uuid not null references shops(id) on delete cascade,
  store_id uuid not null references partner_stores(id) on delete cascade,
  enabled boolean not null default true,
  featured_product_ids uuid[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (shop_id, store_id)
);

alter table partner_stores enable row level security;
create policy public_catalog on partner_stores for select using (active);
alter table partner_products enable row level security;
create policy public_catalog on partner_products for select using (active);

-- quais lojas a barbearia mostra também é catálogo: o app do cliente precisa ler para montar a vitrine
alter table shop_partner_settings enable row level security;
create policy public_read on shop_partner_settings for select using (true);
create policy owner_insert on shop_partner_settings for insert
  with check (is_member(shop_id, array['owner','manager']::member_role[]));
create policy owner_update on shop_partner_settings for update
  using (is_member(shop_id, array['owner','manager']::member_role[]))
  with check (is_member(shop_id, array['owner','manager']::member_role[]));
create policy owner_delete on shop_partner_settings for delete
  using (is_member(shop_id, array['owner','manager']::member_role[]));

-- ===== 0009_client_app.sql =====
-- App do cliente: pagar o plano, consentimento de foto (LGPD) e projeto de visual.
-- O cliente continua sem gravar direto nas tabelas: tudo passa por estas funções, que conferem quem é.

-- ---------- pagamento do plano ----------

-- O cliente pede para pagar (Pix ou cartão) o próprio plano. Cria a cobrança "pending".
-- Quem cria a cobrança no provedor (Asaas, Mercado Pago ou Stripe) é o servidor do app,
-- que depois grava provider/provider_ref com set_payment_provider_ref.
create or replace function start_plan_payment(p_subscription uuid, p_method payment_method)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_sub subscriptions%rowtype;
  v_price numeric(10,2);
  v_id uuid;
begin
  if my_phone() is null then raise exception 'not_logged_in'; end if;
  if p_method not in ('pix', 'card') then raise exception 'invalid_method'; end if;
  select * into v_sub from subscriptions
  where id = p_subscription and client_id in (select my_client_ids()) and cancelled_at is null;
  if not found then raise exception 'subscription_not_found'; end if;
  select price into v_price from plans where id = v_sub.plan_id;

  -- dois toques seguidos não geram duas cobranças
  select id into v_id from payments
  where subscription_id = v_sub.id and status = 'pending' and method = p_method
    and created_at > now() - interval '1 hour'
  order by created_at desc limit 1;
  if v_id is not null then return v_id; end if;

  insert into payments (shop_id, client_id, subscription_id, amount, method, status)
  values (v_sub.shop_id, v_sub.client_id, v_sub.id, v_price, p_method, 'pending')
  returning id into v_id;
  return v_id;
end $$;

-- Guarda o id da cobrança no provedor (chamada pelo servidor com a chave service_role).
create or replace function set_payment_provider_ref(p_payment uuid, p_provider text, p_provider_ref text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') in ('anon', 'authenticated') then raise exception 'forbidden'; end if;
  update payments set provider = p_provider, provider_ref = p_provider_ref where id = p_payment and status = 'pending';
end $$;

-- Pagamento confirmado pelo provedor (webhook): marca pago e o plano volta a valer sozinho.
-- Mesma regra de src/core/plans.ts (applyPayment): plano vencido recomeça no dia do pagamento,
-- plano em dia estende a partir do fim atual; os usos do ciclo zeram.
-- Pode ser chamada mais de uma vez (webhooks repetem): a segunda não faz nada.
-- Devolve o novo fim do ciclo.
create or replace function confirm_plan_payment(
  p_payment uuid, p_provider text default null, p_provider_ref text default null,
  p_amount numeric default null, p_paid_at timestamptz default now()
) returns date
language plpgsql security definer set search_path = public as $$
declare
  v_pay payments%rowtype;
  v_sub subscriptions%rowtype;
  v_days int;
  v_tz text;
  v_paid_day date;
  v_base date;
  v_end date;
begin
  -- só o servidor (service_role ou dono do banco); nunca o navegador do cliente
  if coalesce(auth.jwt() ->> 'role', '') in ('anon', 'authenticated') then raise exception 'forbidden'; end if;

  select * into v_pay from payments where id = p_payment for update;
  if not found then raise exception 'payment_not_found'; end if;
  if v_pay.status = 'paid' then
    return (select period_end from subscriptions where id = v_pay.subscription_id);
  end if;
  if v_pay.status <> 'pending' then raise exception 'payment_not_pending'; end if;
  if p_amount is not null and p_amount < v_pay.amount then raise exception 'amount_mismatch'; end if;
  if v_pay.subscription_id is null then raise exception 'not_a_plan_payment'; end if;

  select * into v_sub from subscriptions where id = v_pay.subscription_id for update;
  select period_days into v_days from plans where id = v_sub.plan_id;
  select timezone into v_tz from shops where id = v_pay.shop_id;
  v_paid_day := (p_paid_at at time zone v_tz)::date;
  v_base := case when v_sub.period_end < v_paid_day then v_paid_day else v_sub.period_end end;
  v_end := v_base + v_days;

  update payments
  set status = 'paid', paid_at = p_paid_at,
      provider = coalesce(p_provider, provider), provider_ref = coalesce(p_provider_ref, provider_ref)
  where id = v_pay.id;
  update subscriptions
  set period_start = case when v_sub.period_end < v_paid_day then v_paid_day else period_start end,
      period_end = v_end, uses_in_period = 0, cancelled_at = null
  where id = v_sub.id;
  return v_end;
end $$;

-- Pagamento recusado ou expirado no provedor.
create or replace function fail_plan_payment(p_payment uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') in ('anon', 'authenticated') then raise exception 'forbidden'; end if;
  update payments set status = 'failed' where id = p_payment and status = 'pending';
end $$;

-- ---------- foto e LGPD ----------

-- O cliente autoriza (ou retira a autorização) o uso das fotos dele nesta barbearia.
create or replace function set_my_photo_consent(p_shop uuid, p_consent boolean)
returns timestamptz language plpgsql security definer set search_path = public as $$
declare v_at timestamptz;
begin
  if my_phone() is null then raise exception 'not_logged_in'; end if;
  update clients
  set photo_consent_at = case when p_consent then coalesce(photo_consent_at, now()) else null end
  where shop_id = p_shop and id in (select my_client_ids())
  returning photo_consent_at into v_at;
  if not found then raise exception 'client_not_found'; end if;
  return v_at;
end $$;

-- ---------- projeto de visual ----------

-- O cliente cria o próprio projeto a partir da sugestão de corte. O barbeiro acompanha e marca as etapas.
create or replace function create_my_style_project(
  p_shop uuid, p_goal text, p_steps jsonb, p_photo_path text default null, p_barber uuid default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_client clients%rowtype;
  v_barber uuid;
  v_id uuid;
begin
  if my_phone() is null then raise exception 'not_logged_in'; end if;
  select * into v_client from clients where shop_id = p_shop and id in (select my_client_ids()) limit 1;
  if not found then raise exception 'client_not_found'; end if;
  if length(trim(coalesce(p_goal, ''))) not between 2 and 80 then raise exception 'invalid_goal'; end if;
  if jsonb_typeof(p_steps) <> 'array' or jsonb_array_length(p_steps) not between 1 and 12 then raise exception 'invalid_steps'; end if;
  if p_photo_path is not null then
    if v_client.photo_consent_at is null then raise exception 'no_photo_consent'; end if;
    -- a foto precisa estar na pasta do próprio cliente: <shop>/<client>/arquivo
    if p_photo_path not like p_shop::text || '/' || v_client.id::text || '/%' then raise exception 'invalid_photo'; end if;
  end if;
  select id into v_barber from barbers
  where shop_id = p_shop and active and id = coalesce(p_barber, v_client.preferred_barber_id);

  insert into style_projects (shop_id, client_id, barber_id, goal, steps, photo_paths)
  values (p_shop, v_client.id, v_barber, trim(p_goal), p_steps,
          case when p_photo_path is null then '{}'::text[] else array[p_photo_path] end)
  returning id into v_id;
  return v_id;
end $$;

-- ---------- permissões ----------
-- O Supabase dá EXECUTE a anon/authenticated por padrão: as funções do servidor tiram isso explicitamente.
revoke all on function start_plan_payment(uuid, payment_method) from public, anon;
revoke all on function set_my_photo_consent(uuid, boolean) from public, anon;
revoke all on function create_my_style_project(uuid, text, jsonb, text, uuid) from public, anon;
grant execute on function start_plan_payment(uuid, payment_method) to authenticated;
grant execute on function set_my_photo_consent(uuid, boolean) to authenticated;
grant execute on function create_my_style_project(uuid, text, jsonb, text, uuid) to authenticated;

revoke all on function confirm_plan_payment(uuid, text, text, numeric, timestamptz) from public, anon, authenticated;
revoke all on function set_payment_provider_ref(uuid, text, text) from public, anon, authenticated;
revoke all on function fail_plan_payment(uuid) from public, anon, authenticated;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function confirm_plan_payment(uuid, text, text, numeric, timestamptz) to service_role;
    grant execute on function set_payment_provider_ref(uuid, text, text) to service_role;
    grant execute on function fail_plan_payment(uuid) to service_role;
  end if;
end $$;

-- ---------- fotos (Supabase Storage) ----------
-- Bucket privado "client-photos". Caminho: <shop_id>/<client_id>/<arquivo>.
-- O cliente só envia e lê na própria pasta, e só depois de autorizar o uso da foto; a equipe da barbearia lê.
-- Fica condicional porque o Postgres local de teste não tem o schema storage.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public) values ('client-photos', 'client-photos', false)
    on conflict (id) do nothing;

    execute 'drop policy if exists client_photos_own_insert on storage.objects';
    execute 'drop policy if exists client_photos_own_read on storage.objects';
    execute 'drop policy if exists client_photos_own_delete on storage.objects';
    execute 'drop policy if exists client_photos_staff_read on storage.objects';
    execute $p$
      create policy client_photos_own_insert on storage.objects for insert to authenticated
      with check (bucket_id = 'client-photos' and exists (
        select 1 from public.clients c
        where c.id in (select public.my_client_ids()) and c.photo_consent_at is not null
          and c.shop_id::text = (storage.foldername(name))[1] and c.id::text = (storage.foldername(name))[2]))
    $p$;
    execute $p$
      create policy client_photos_own_read on storage.objects for select to authenticated
      using (bucket_id = 'client-photos' and (storage.foldername(name))[2] in (select id::text from public.my_client_ids()))
    $p$;
    execute $p$
      create policy client_photos_own_delete on storage.objects for delete to authenticated
      using (bucket_id = 'client-photos' and (storage.foldername(name))[2] in (select id::text from public.my_client_ids()))
    $p$;
    execute $p$
      create policy client_photos_staff_read on storage.objects for select to authenticated
      using (bucket_id = 'client-photos' and exists (
        select 1 from public.shops s where s.id::text = (storage.foldername(name))[1] and public.is_member(s.id)))
    $p$;
  end if;
end $$;

-- ===== 0010_plan_uses.sql =====
-- Mantém o contador de usos do plano certo sozinho: conta os atendimentos do ciclo
-- que usaram o plano (sem cancelados e faltas), seja pelo app, recepção ou encaixe.
create or replace function refresh_plan_uses(p_sub uuid)
returns void language sql security definer set search_path = public as $$
  update subscriptions s set uses_in_period = (
    select count(*) from appointments a
    where a.subscription_id = s.id
      and a.status not in ('cancelled', 'no_show')
      and a.starts_at::date between s.period_start and s.period_end
  ) where s.id = p_sub;
$$;

create or replace function appointments_plan_uses()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('INSERT', 'UPDATE') and new.subscription_id is not null then
    perform refresh_plan_uses(new.subscription_id);
  end if;
  if tg_op in ('UPDATE', 'DELETE') and old.subscription_id is not null
     and (tg_op = 'DELETE' or old.subscription_id is distinct from new.subscription_id) then
    perform refresh_plan_uses(old.subscription_id);
  end if;
  return null;
end $$;

create trigger appointments_plan_uses
after insert or update of status, subscription_id, starts_at or delete on appointments
for each row execute function appointments_plan_uses();

-- ao renovar o ciclo, recalcula também
create or replace function subscriptions_period_changed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform refresh_plan_uses(new.id);
  return null;
end $$;

create trigger subscriptions_period_changed
after update of period_start, period_end on subscriptions
for each row execute function subscriptions_period_changed();

-- ===== 0011_barber_photo.sql =====
-- Foto do barbeiro (enviada pelo dono em Equipe). Guardada pequena (256 px, JPEG) direto na linha,
-- para aparecer no painel, na TV e no app do cliente sem precisar de outro serviço.
alter table barbers add column if not exists photo text
  check (photo is null or (photo like 'data:image/%' and length(photo) <= 300000));

-- ===== 0012_team_access.sql =====
-- Níveis de acesso da equipe (dono, gerente, recepção, barbeiro), configuráveis pelo dono.
-- Pode rodar mais de uma vez: cola no SQL Editor do Supabase e clica em Run.

-- O que cada nível vê. Vazio = padrão de access_defaults(). O dono sempre vê tudo.
alter table shops add column if not exists role_access jsonb not null default '{}'::jsonb;

-- Telefone e nome de quem é da equipe (para o dono saber quem é quem na tela de acessos).
alter table shop_members add column if not exists phone_e164 text;
alter table shop_members add column if not exists display_name text;
alter table shop_members add column if not exists added_at timestamptz not null default now();

-- Convites: o dono cadastra o WhatsApp da pessoa e o nível. Quando ela entra com esse número, vira da equipe.
create table if not exists staff_invites (
  shop_id uuid not null references shops(id) on delete cascade,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  role member_role not null,
  barber_id uuid references barbers(id) on delete set null,
  display_name text,
  created_at timestamptz not null default now(),
  primary key (shop_id, phone_e164)
);
alter table staff_invites enable row level security;
drop policy if exists owner_manage on staff_invites;
create policy owner_manage on staff_invites for all
  using (is_member(shop_id, array['owner']::member_role[]))
  with check (is_member(shop_id, array['owner']::member_role[]));

-- Padrão de cada nível. Igual a DEFAULT_ACCESS em src/core/access.ts (um teste confere).
create or replace function access_defaults()
returns jsonb language sql immutable as $$
  select '{"manager":{"sections":["painel","clientes","planos","financeiro","comissoes","equipe","servicos","mensagens","shopping","recursos"],"agenda":"all"},"reception":{"sections":["clientes","planos"],"agenda":"all"},"barber":{"sections":[],"agenda":"own_free"}}'::jsonb;
$$;

-- Acesso de quem está logado nesta barbearia: {"role", "agenda", "sections"}. Null se não for da equipe.
create or replace function my_access(target uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when m.role = 'owner'
    then '{"role":"owner","agenda":"all","sections":["painel","clientes","planos","financeiro","comissoes","equipe","servicos","mensagens","shopping","recursos"]}'::jsonb
    else (access_defaults() -> m.role::text) || coalesce(s.role_access -> m.role::text, '{}'::jsonb) || jsonb_build_object('role', m.role)
  end
  from shop_members m join shops s on s.id = m.shop_id
  where m.shop_id = target and m.user_id = auth.uid();
$$;

-- Só o dono muda os acessos (o gerente pode mexer nos Recursos, mas não nos níveis).
create or replace function shops_guard_access()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.role_access is distinct from old.role_access and auth.uid() is not null
     and not is_member(old.id, array['owner']::member_role[]) then
    raise exception 'forbidden';
  end if;
  return new;
end $$;
drop trigger if exists shops_guard_access on shops;
create trigger shops_guard_access before update on shops
  for each row execute function shops_guard_access();

-- Pode abrir/alterar uma tela do painel?
create or replace function can_section(target uuid, section text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select (a -> 'sections') ? section from (select my_access(target) as a) x where a is not null), false);
$$;

-- Pode ver e mexer nos atendimentos deste barbeiro? (agenda de todos, ou o barbeiro é a própria pessoa)
create or replace function sees_barber(target uuid, p_barber uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select a ->> 'agenda' = 'all'
        or exists (select 1 from barbers b where b.id = p_barber and b.shop_id = target and b.user_id = auth.uid())
    from (select my_access(target) as a) x where a is not null
  ), false);
$$;

-- Guarda o telefone de quem entra na equipe (inclusive o dono, ao criar a barbearia).
create or replace function shop_members_fill_phone()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.phone_e164 is null and new.user_id = auth.uid() then new.phone_e164 := my_phone(); end if;
  return new;
end $$;
drop trigger if exists shop_members_fill_phone on shop_members;
create trigger shop_members_fill_phone before insert on shop_members
  for each row execute function shop_members_fill_phone();

-- equipe já cadastrada: copia o telefone do login
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'auth' and table_name = 'users' and column_name = 'phone') then
    update shop_members m set phone_e164 = '+' || ltrim(u.phone, '+')
    from auth.users u where u.id = m.user_id and m.phone_e164 is null and coalesce(u.phone, '') <> '';
  end if;
end $$;

-- Chamado depois do login: aceita os convites feitos para o WhatsApp de quem entrou.
create or replace function claim_staff_invites()
returns int language plpgsql security definer set search_path = public as $$
declare
  v_phone text := my_phone();
  v_n int := 0;
  r record;
begin
  if v_phone is null or auth.uid() is null then return 0; end if;
  for r in select * from staff_invites where phone_e164 = v_phone loop
    insert into shop_members (shop_id, user_id, role, phone_e164, display_name)
    values (r.shop_id, auth.uid(), r.role, v_phone, r.display_name)
    on conflict (shop_id, user_id) do update
      set role = case when shop_members.role = 'owner' then 'owner'::member_role else excluded.role end,
          phone_e164 = excluded.phone_e164,
          display_name = coalesce(excluded.display_name, shop_members.display_name);
    if r.barber_id is not null then
      update barbers set user_id = null where shop_id = r.shop_id and user_id = auth.uid() and id <> r.barber_id;
      update barbers set user_id = auth.uid() where id = r.barber_id and shop_id = r.shop_id;
    end if;
    delete from staff_invites where shop_id = r.shop_id and phone_e164 = v_phone;
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- O dono muda o nível de alguém da equipe e liga (ou desliga) o perfil de barbeiro dessa pessoa.
create or replace function set_member_access(p_shop uuid, p_user uuid, p_role member_role, p_barber uuid default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_member(p_shop, array['owner']::member_role[]) then raise exception 'forbidden'; end if;
  perform 1 from shop_members where shop_id = p_shop and user_id = p_user;
  if not found then raise exception 'not_found'; end if;
  if p_role <> 'owner' and not exists (
    select 1 from shop_members where shop_id = p_shop and role = 'owner' and user_id <> p_user
  ) then raise exception 'last_owner'; end if;
  if p_barber is not null then
    perform 1 from barbers where id = p_barber and shop_id = p_shop;
    if not found then raise exception 'barber_not_found'; end if;
  end if;
  update shop_members set role = p_role where shop_id = p_shop and user_id = p_user;
  update barbers set user_id = null where shop_id = p_shop and user_id = p_user and id is distinct from p_barber;
  if p_barber is not null then update barbers set user_id = p_user where id = p_barber; end if;
end $$;

-- O dono tira alguém da equipe (nunca o último dono).
create or replace function remove_member(p_shop uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_member(p_shop, array['owner']::member_role[]) then raise exception 'forbidden'; end if;
  if not exists (select 1 from shop_members where shop_id = p_shop and role = 'owner' and user_id <> p_user) then
    raise exception 'last_owner';
  end if;
  update barbers set user_id = null where shop_id = p_shop and user_id = p_user;
  delete from shop_members where shop_id = p_shop and user_id = p_user;
end $$;

revoke all on function claim_staff_invites() from public;
revoke all on function set_member_access(uuid, uuid, member_role, uuid) from public;
revoke all on function remove_member(uuid, uuid) from public;
grant execute on function claim_staff_invites() to authenticated;
grant execute on function set_member_access(uuid, uuid, member_role, uuid) to authenticated;
grant execute on function remove_member(uuid, uuid) to authenticated;
grant execute on function my_access(uuid) to authenticated;
grant execute on function can_section(uuid, text) to authenticated;
grant execute on function sees_barber(uuid, uuid) to authenticated;

-- ---------- regras do banco por nível ----------

-- Agenda: cada um vê e mexe só no que o nível permite.
drop policy if exists staff_all on appointments;
drop policy if exists staff_agenda on appointments;
create policy staff_agenda on appointments for all
  using (sees_barber(shop_id, barber_id)) with check (sees_barber(shop_id, barber_id));

-- Cadastros que todo mundo da equipe lê, mas só quem tem a tela liberada altera.
do $$
declare
  t text; s text;
begin
  for t, s in select * from (values ('barbers', 'equipe'), ('services', 'servicos'), ('plans', 'planos'),
                                    ('subscriptions', 'planos'), ('message_templates', 'mensagens')) v(t, s)
  loop
    execute format('drop policy if exists staff_all on %I', t);
    execute format('drop policy if exists staff_read on %I', t);
    execute format('drop policy if exists section_insert on %I', t);
    execute format('drop policy if exists section_update on %I', t);
    execute format('drop policy if exists section_delete on %I', t);
    execute format('create policy staff_read on %I for select using (is_member(shop_id))', t);
    execute format('create policy section_insert on %I for insert with check (can_section(shop_id, %L))', t, s);
    execute format('create policy section_update on %I for update using (can_section(shop_id, %L)) with check (can_section(shop_id, %L))', t, s, s);
    execute format('create policy section_delete on %I for delete using (can_section(shop_id, %L))', t, s);
  end loop;
end $$;

-- Telas que antes eram só do dono e do gerente passam a seguir a escolha do dono.
drop policy if exists owner_write on shops;
create policy owner_write on shops for update using (can_section(id, 'recursos'));

drop policy if exists owner_only on commission_rules;
create policy owner_only on commission_rules for all
  using (can_section(shop_id, 'comissoes')) with check (can_section(shop_id, 'comissoes'));

drop policy if exists owner_write on shop_features;
create policy owner_write on shop_features for all
  using (can_section(shop_id, 'recursos')) with check (can_section(shop_id, 'recursos'));

drop policy if exists owner_write on walk_in_policy;
create policy owner_write on walk_in_policy for all
  using (can_section(shop_id, 'recursos')) with check (can_section(shop_id, 'recursos'));

drop policy if exists owner_manager on expenses;
create policy owner_manager on expenses for all
  using (can_section(shop_id, 'financeiro')) with check (can_section(shop_id, 'financeiro'));

drop policy if exists owner_manager on commission_payouts;
create policy owner_manager on commission_payouts for all
  using (can_section(shop_id, 'comissoes') or can_section(shop_id, 'financeiro'))
  with check (can_section(shop_id, 'comissoes'));

drop policy if exists owner_write on plan_services;
create policy owner_write on plan_services for all
  using (exists (select 1 from plans p where p.id = plan_id and (can_section(p.shop_id, 'planos') or can_section(p.shop_id, 'servicos'))))
  with check (
    exists (select 1 from plans p where p.id = plan_id and (can_section(p.shop_id, 'planos') or can_section(p.shop_id, 'servicos')))
    and exists (select 1 from services s join plans p on p.shop_id = s.shop_id where s.id = service_id and p.id = plan_id)
  );

drop policy if exists owner_insert on shop_partner_settings;
drop policy if exists owner_update on shop_partner_settings;
drop policy if exists owner_delete on shop_partner_settings;
create policy owner_insert on shop_partner_settings for insert with check (can_section(shop_id, 'shopping'));
create policy owner_update on shop_partner_settings for update
  using (can_section(shop_id, 'shopping')) with check (can_section(shop_id, 'shopping'));
create policy owner_delete on shop_partner_settings for delete using (can_section(shop_id, 'shopping'));

notify pgrst, 'reload schema';

-- ===== 0013_modules_and_audit.sql =====
-- Módulos por barbearia (pacote "Só agendamento" ou "Completo") e correções da auditoria.
-- Pode rodar mais de uma vez.

-- ---------- módulos ----------
-- { "financeiro": false, ... }; chave ausente = ligado (ver src/core/modules.ts).
-- Fica em shops, que o app do cliente já pode ler, para esconder as abas desligadas.
alter table shops add column if not exists modules jsonb not null default '{}'::jsonb;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'shops_modules_object') then
    alter table shops add constraint shops_modules_object check (jsonb_typeof(modules) = 'object');
  end if;
end $$;

-- O app do cliente precisa saber se "sugerir o próximo horário" está ligado (só esse liga/desliga, sem as outras configurações).
drop policy if exists public_client_flags on shop_features;
create policy public_client_flags on shop_features for select using (key in ('rebook'));

-- ---------- funções internas não podem ser chamadas pelo app ----------
-- No Supabase, "revoke ... from public" não basta: anon e authenticated recebem permissão direta.
-- Sem isto, qualquer pessoa podia encher outra barbearia de modelos de mensagem repetidos.
revoke all on function insert_default_message_templates(uuid) from public, anon, authenticated;
revoke all on function refresh_plan_uses(uuid) from public, anon, authenticated;
revoke all on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) from public, anon;
revoke all on function cancel_my_appointment(uuid) from public, anon;
revoke all on function create_shop(text, text, text, text, text) from public, anon;

-- ---------- agendamento pelo app: regras que faltavam ----------
-- 1) só dentro do horário de funcionamento do dia (antes dava para marcar às 3 da manhã chamando a função direto);
-- 2) o plano vale pela data do horário (não pela data de hoje) e respeita a cota de usos;
-- 3) com o módulo Planos desligado, o horário é cobrado normalmente.
create or replace function book_appointment(
  p_shop uuid, p_barber uuid, p_service uuid, p_starts timestamptz,
  p_name text default null, p_lang text default 'pt'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_phone text := my_phone();
  v_shop shops%rowtype;
  v_client uuid;
  v_service services%rowtype;
  v_sub uuid;
  v_id uuid;
  v_local timestamp;
  v_hours jsonb;
  v_start int;
  v_end int;
begin
  if v_phone is null then raise exception 'not_logged_in'; end if;
  if p_starts < now() then raise exception 'slot_in_past'; end if;

  select * into v_shop from shops where id = p_shop;
  if not found then raise exception 'shop_not_found'; end if;
  select * into v_service from services where id = p_service and shop_id = p_shop and active;
  if not found then raise exception 'service_not_found'; end if;
  perform 1 from barbers where id = p_barber and shop_id = p_shop and active;
  if not found then raise exception 'barber_not_found'; end if;

  v_local := p_starts at time zone v_shop.timezone;
  v_hours := v_shop.opening_hours -> (extract(dow from v_local)::int)::text;
  v_start := extract(hour from v_local)::int * 60 + extract(minute from v_local)::int;
  v_end := v_start + v_service.duration_min;
  if v_hours is null
     or v_start < split_part(v_hours ->> 'open', ':', 1)::int * 60 + split_part(v_hours ->> 'open', ':', 2)::int
     or v_end > split_part(v_hours ->> 'close', ':', 1)::int * 60 + split_part(v_hours ->> 'close', ':', 2)::int then
    raise exception 'slot_taken';
  end if;

  insert into clients (shop_id, phone_e164, name, lang)
  values (p_shop, v_phone, coalesce(nullif(trim(p_name), ''), 'Cliente'), coalesce(p_lang, 'pt'))
  on conflict (shop_id, phone_e164) do update
    set name = coalesce(nullif(trim(excluded.name), ''), clients.name)
  returning id into v_client;

  -- plano ativo no dia do horário, que cobre o serviço e ainda tem uso (o preço fica 0 e a visita entra no rateio da comissão)
  if coalesce(v_shop.modules ->> 'planos', 'true') <> 'false' then
    select s.id into v_sub
    from subscriptions s
    join plan_services ps on ps.plan_id = s.plan_id and ps.service_id = p_service
    join plans pl on pl.id = s.plan_id
    where s.client_id = v_client and s.cancelled_at is null
      and v_local::date between s.period_start and s.period_end
      and (pl.quota_uses is null or s.uses_in_period < pl.quota_uses)
    limit 1;
  end if;

  begin
    insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, source, subscription_id, price)
    values (p_shop, p_barber, v_client, p_service, p_starts,
            p_starts + make_interval(mins => v_service.duration_min), 'app', v_sub,
            case when v_sub is null then v_service.price else 0 end)
    returning id into v_id;
  exception when exclusion_violation then
    raise exception 'slot_taken';
  end;
  return v_id;
end $$;

revoke all on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) from public, anon;
grant execute on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) to authenticated;

-- ---------- desempenho ----------
-- telas de clientes e planos buscam por barbearia e por cliente
create index if not exists appointments_client_idx on appointments (client_id, starts_at);
create index if not exists subscriptions_client_idx on subscriptions (client_id);
create index if not exists clients_shop_idx on clients (shop_id, name);
create index if not exists plans_shop_idx on plans (shop_id);

-- ===== 0014_plan_rules.sql =====
-- Planos exclusivos com regras de uso e limite de agendamentos por cliente.
-- Pode rodar mais de uma vez.

-- ---------- regras de uso do plano (o dono escolhe no painel) ----------
alter table plans add column if not exists min_days_between int;            -- dias mínimos entre dois usos (null = sem intervalo)
alter table plans add column if not exists weekdays int[];                  -- dias da semana em que vale, 0 = domingo (null = todos)
alter table plans add column if not exists hours_start int;                 -- faixa de horário em minutos do dia (null = qualquer)
alter table plans add column if not exists hours_end int;
alter table plans add column if not exists barber_ids uuid[];               -- só estes barbeiros atendem pelo plano (null = todos)
alter table plans add column if not exists on_limit text not null default 'charge'; -- regra não cumprida: 'charge' cobra avulso, 'block' não deixa marcar
alter table plans add column if not exists exclusive boolean not null default false; -- não aparece no app, só a equipe vende
alter table plans add column if not exists max_subscribers int;             -- vagas (null = sem limite)
alter table plans add column if not exists tagline text;                    -- frase curta para o cliente

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'plans_rules_valid') then
    alter table plans add constraint plans_rules_valid check (
      (min_days_between is null or min_days_between between 1 and 365)
      and (weekdays is null or (cardinality(weekdays) between 1 and 7 and weekdays <@ array[0,1,2,3,4,5,6]))
      and ((hours_start is null and hours_end is null) or (hours_start between 0 and 1439 and hours_end between 1 and 1440 and hours_end > hours_start))
      and (barber_ids is null or cardinality(barber_ids) >= 1)
      and on_limit in ('charge', 'block')
      and (max_subscribers is null or max_subscribers >= 1)
      and (tagline is null or length(tagline) <= 120)
    );
  end if;
end $$;

-- ---------- o app do cliente lê o limite de agendamentos (para avisar antes de tentar) ----------
drop policy if exists public_client_flags on shop_features;
create policy public_client_flags on shop_features for select using (key in ('rebook', 'booking_limit'));

-- ---------- agendamento pelo app ----------
-- Além do que a 0013 já conferia:
-- 1) limite de agendamentos do cliente (Recursos → "Um horário por vez"): nunca dois ao mesmo tempo,
--    no máximo N horários em aberto e, se o dono quiser, um por dia. Ligado por padrão (1 horário).
-- 2) regras do plano: cota, intervalo mínimo entre usos, dias da semana, faixa de horário e barbeiros.
--    Regra não cumprida: cobra avulso, ou recusa o horário se o dono escolheu "não deixar marcar".
create or replace function book_appointment(
  p_shop uuid, p_barber uuid, p_service uuid, p_starts timestamptz,
  p_name text default null, p_lang text default 'pt'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_phone text := my_phone();
  v_shop shops%rowtype;
  v_client uuid;
  v_service services%rowtype;
  v_ends timestamptz;
  v_sub uuid;
  v_plan plans%rowtype;
  v_uses int;
  v_reason text;
  v_id uuid;
  v_local timestamp;
  v_hours jsonb;
  v_start int;
  v_end int;
  v_lim record;
  v_max int;
  v_one_day boolean;
begin
  if v_phone is null then raise exception 'not_logged_in'; end if;
  if p_starts < now() then raise exception 'slot_in_past'; end if;

  select * into v_shop from shops where id = p_shop;
  if not found then raise exception 'shop_not_found'; end if;
  select * into v_service from services where id = p_service and shop_id = p_shop and active;
  if not found then raise exception 'service_not_found'; end if;
  perform 1 from barbers where id = p_barber and shop_id = p_shop and active;
  if not found then raise exception 'barber_not_found'; end if;

  v_ends := p_starts + make_interval(mins => v_service.duration_min);
  v_local := p_starts at time zone v_shop.timezone;
  v_hours := v_shop.opening_hours -> (extract(dow from v_local)::int)::text;
  v_start := extract(hour from v_local)::int * 60 + extract(minute from v_local)::int;
  v_end := v_start + v_service.duration_min;
  if v_hours is null
     or v_start < split_part(v_hours ->> 'open', ':', 1)::int * 60 + split_part(v_hours ->> 'open', ':', 2)::int
     or v_end > split_part(v_hours ->> 'close', ':', 1)::int * 60 + split_part(v_hours ->> 'close', ':', 2)::int then
    raise exception 'slot_taken';
  end if;

  insert into clients (shop_id, phone_e164, name, lang)
  values (p_shop, v_phone, coalesce(nullif(trim(p_name), ''), 'Cliente'), coalesce(p_lang, 'pt'))
  on conflict (shop_id, phone_e164) do update
    set name = coalesce(nullif(trim(excluded.name), ''), clients.name)
  returning id into v_client;

  -- um pedido de cada vez por cliente: dois toques ao mesmo tempo não furam o limite
  perform pg_advisory_xact_lock(hashtext('navalha-client-' || v_client::text));

  -- plano ativo no dia do horário que cobre o serviço (o preço fica 0 e a visita entra no rateio da comissão)
  if coalesce(v_shop.modules ->> 'planos', 'true') <> 'false' then
    select s.id, s.uses_in_period into v_sub, v_uses
    from subscriptions s
    join plan_services ps on ps.plan_id = s.plan_id and ps.service_id = p_service
    where s.client_id = v_client and s.cancelled_at is null
      and v_local::date between s.period_start and s.period_end
    order by s.period_end desc
    limit 1;
    if v_sub is not null then
      select pl.* into v_plan from plans pl join subscriptions s on s.plan_id = pl.id where s.id = v_sub;
      v_reason := case
        when v_plan.quota_uses is not null and v_uses >= v_plan.quota_uses then 'quota_used'
        when v_plan.weekdays is not null and not (extract(dow from v_local)::int = any (v_plan.weekdays)) then 'weekday'
        when v_plan.hours_start is not null and (v_start < v_plan.hours_start or v_start >= v_plan.hours_end) then 'hours'
        when v_plan.barber_ids is not null and not (p_barber = any (v_plan.barber_ids)) then 'barber'
        when v_plan.min_days_between is not null and exists (
          select 1 from appointments a
          where a.subscription_id = v_sub and a.status not in ('cancelled', 'no_show')
            and abs((a.starts_at at time zone v_shop.timezone)::date - v_local::date) < v_plan.min_days_between
        ) then 'too_soon'
      end;
      if v_reason is not null then
        if v_plan.on_limit = 'block' then raise exception 'plan_rule_%', v_reason; end if;
        v_sub := null;
      end if;
    end if;
  end if;

  begin
    insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, source, subscription_id, price)
    values (p_shop, p_barber, v_client, p_service, p_starts, v_ends, 'app', v_sub,
            case when v_sub is null then v_service.price else 0 end)
    returning id into v_id;
  exception when exclusion_violation then
    raise exception 'slot_taken';
  end;

  -- limite de agendamentos (depois do insert: horário ocupado continua respondendo slot_taken; o erro desfaz o insert)
  select enabled, config into v_lim from shop_features where shop_id = p_shop and key = 'booking_limit';
  if coalesce(v_lim.enabled, true) then
    v_max := greatest(1, coalesce((v_lim.config ->> 'maxUpcoming')::int, 1));
    v_one_day := coalesce((v_lim.config ->> 'onePerDay')::boolean, true);
    if exists (select 1 from appointments a where a.client_id = v_client and a.id <> v_id
               and a.status in ('pending', 'confirmed') and a.starts_at < v_ends and a.ends_at > p_starts) then
      raise exception 'booking_limit_overlap';
    end if;
    if v_one_day and exists (select 1 from appointments a where a.client_id = v_client and a.id <> v_id
               and a.status in ('pending', 'confirmed') and (a.starts_at at time zone v_shop.timezone)::date = v_local::date) then
      raise exception 'booking_limit_same_day';
    end if;
    if (select count(*) from appointments a where a.client_id = v_client and a.id <> v_id
        and a.status in ('pending', 'confirmed') and a.starts_at > now()) >= v_max then
      raise exception 'booking_limit_max_upcoming';
    end if;
  end if;
  return v_id;
end $$;

revoke all on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) from public, anon;
grant execute on function book_appointment(uuid, uuid, uuid, timestamptz, text, text) to authenticated;

-- ===== 0015_style_gallery.sql =====
-- Galeria de cortes e barbas: o cliente vê os modelos no app para decidir, e o dono troca as imagens no painel.
-- Toda barbearia já nasce com os modelos iniciais (desenhos em public/galeria). Pode rodar mais de uma vez.

create table if not exists style_looks (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  kind text not null check (kind in ('cut', 'beard')),               -- corte ou barba
  name jsonb not null,                                               -- {"pt": "...", "en": "...", "es": "..."}
  description jsonb,
  art text check (art is null or art ~ '^[a-z0-9-]{1,60}$'),         -- desenho padrão: public/galeria/<art>.svg
  photo text check (photo is null or (length(photo) <= 400000 and photo ~ '^data:image/(jpeg|png|webp);base64,')), -- foto enviada pelo dono
  has_photo boolean generated always as (photo is not null) stored, -- a lista lê só isto; a foto vem à parte, com cache
  service_id uuid references services(id) on delete set null,       -- serviço para agendar este modelo
  sort int not null default 0,
  updated_at timestamptz not null default now()
);
create index if not exists style_looks_shop on style_looks (shop_id, kind, sort);

-- Projetos novos do Supabase podem não liberar tabelas novas para a API sozinhos: libera aqui (as regras abaixo continuam valendo).
grant select, insert, update, delete on style_looks to anon, authenticated;

-- O app do cliente mostra a galeria até para quem ainda não entrou. Quem mexe é quem pode abrir Serviços.
alter table style_looks enable row level security;
drop policy if exists public_read on style_looks;
create policy public_read on style_looks for select using (true);
drop policy if exists staff_insert on style_looks;
create policy staff_insert on style_looks for insert with check (can_section(shop_id, 'servicos'));
drop policy if exists staff_update on style_looks;
create policy staff_update on style_looks for update using (can_section(shop_id, 'servicos')) with check (can_section(shop_id, 'servicos'));
drop policy if exists staff_delete on style_looks;
create policy staff_delete on style_looks for delete using (can_section(shop_id, 'servicos'));

-- Modelos iniciais. Igual a DEFAULT_LOOKS em src/modules/gallery/defaults.ts (um teste confere).
-- Só coloca os que a barbearia ainda não tem (pelo desenho), então serve também para "restaurar".
create or replace function insert_default_style_looks(p_shop uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if to_regclass('public.style_looks') is null then return; end if;
  insert into style_looks (shop_id, kind, art, sort, name, description)
  select p_shop, d.kind, d.art, d.sort, d.name, d.description
  from (values
    ('cut', 'corte-low-fade', 0, '{"pt":"Degradê baixo","en":"Low fade","es":"Degradado bajo"}'::jsonb,
     '{"pt":"Laterais esfumadas só perto da orelha. Discreto e fácil de manter.","en":"Sides fade out just above the ear. Subtle and easy to keep.","es":"Laterales difuminados solo cerca de la oreja. Discreto y fácil de mantener."}'::jsonb),
    ('cut', 'corte-mid-fade', 1, '{"pt":"Degradê médio","en":"Mid fade","es":"Degradado medio"}'::jsonb,
     '{"pt":"O degradê sobe até o meio da lateral. O mais pedido.","en":"The fade goes up to the middle of the sides. The most requested.","es":"El degradado sube hasta la mitad del lateral. El más pedido."}'::jsonb),
    ('cut', 'corte-skin-fade', 2, '{"pt":"Navalhado com risca","en":"Skin fade with hard part","es":"Degradado a navaja con raya"}'::jsonb,
     '{"pt":"Laterais zeradas na navalha e risca desenhada. Visual marcante.","en":"Sides taken down to the skin with a razor-drawn part. A bold look.","es":"Laterales a piel con navaja y raya marcada. Look llamativo."}'::jsonb),
    ('cut', 'corte-crew', 3, '{"pt":"Social","en":"Crew cut","es":"Corte clásico"}'::jsonb,
     '{"pt":"Curto e alinhado, do trabalho ao fim de semana.","en":"Short and neat, from the office to the weekend.","es":"Corto y prolijo, de la oficina al fin de semana."}'::jsonb),
    ('cut', 'corte-side-part', 4, '{"pt":"Social com risca","en":"Side part","es":"Raya al costado"}'::jsonb,
     '{"pt":"Risca lateral marcada e topo penteado. Clássico e elegante.","en":"Sharp side part with a combed top. Classic and elegant.","es":"Raya lateral marcada y parte superior peinada. Clásico y elegante."}'::jsonb),
    ('cut', 'corte-textured-crop', 5, '{"pt":"Crop texturizado","en":"Textured crop","es":"Crop texturizado"}'::jsonb,
     '{"pt":"Franja curta com textura e laterais baixas. Moderno e prático.","en":"Short textured fringe with low sides. Modern and low effort.","es":"Flequillo corto con textura y laterales bajos. Moderno y práctico."}'::jsonb),
    ('cut', 'corte-pompadour', 6, '{"pt":"Topete","en":"Pompadour","es":"Tupé"}'::jsonb,
     '{"pt":"Volume no alto da cabeça penteado para trás. Pede pomada.","en":"Volume on top combed back. Needs a little pomade.","es":"Volumen arriba peinado hacia atrás. Pide pomada."}'::jsonb),
    ('cut', 'corte-undercut', 7, '{"pt":"Undercut","en":"Undercut","es":"Undercut"}'::jsonb,
     '{"pt":"Topo comprido e laterais raspadas, com contraste forte.","en":"Long top with shaved sides for strong contrast.","es":"Parte superior larga y laterales rapados, con mucho contraste."}'::jsonb),
    ('cut', 'corte-buzz', 8, '{"pt":"Máquina (buzz cut)","en":"Buzz cut","es":"Rapado (buzz cut)"}'::jsonb,
     '{"pt":"Máquina por igual. Zero trabalho de manhã.","en":"Same clipper length all over. Zero effort in the morning.","es":"Máquina pareja. Cero trabajo por la mañana."}'::jsonb),
    ('cut', 'corte-curly-top', 9, '{"pt":"Cacheado com degradê","en":"Curly top fade","es":"Rizos con degradado"}'::jsonb,
     '{"pt":"Cachos definidos no topo e laterais baixas.","en":"Defined curls on top with low sides.","es":"Rizos definidos arriba y laterales bajos."}'::jsonb),
    ('cut', 'corte-afro', 10, '{"pt":"Black power","en":"Afro","es":"Afro"}'::jsonb,
     '{"pt":"Volume natural e arredondado, com contorno alinhado.","en":"Natural rounded volume with a clean outline.","es":"Volumen natural y redondeado, con contorno prolijo."}'::jsonb),
    ('cut', 'corte-mullet', 11, '{"pt":"Mullet moderno","en":"Modern mullet","es":"Mullet moderno"}'::jsonb,
     '{"pt":"Curto na frente e nas laterais, comprido atrás.","en":"Short at the front and sides, long at the back.","es":"Corto adelante y a los lados, largo atrás."}'::jsonb),
    ('beard', 'barba-stubble', 12, '{"pt":"Barba por fazer","en":"Stubble","es":"Barba de pocos días"}'::jsonb,
     '{"pt":"Barba bem curtinha e uniforme, com contorno limpo.","en":"Very short, even beard with a clean outline.","es":"Barba muy corta y pareja, con contorno limpio."}'::jsonb),
    ('beard', 'barba-short', 13, '{"pt":"Barba curta desenhada","en":"Short boxed beard","es":"Barba corta perfilada"}'::jsonb,
     '{"pt":"Curta, com linhas da bochecha e do pescoço bem marcadas.","en":"Short, with sharp cheek and neck lines.","es":"Corta, con líneas de mejilla y cuello bien marcadas."}'::jsonb),
    ('beard', 'barba-full', 14, '{"pt":"Barba cheia","en":"Full beard","es":"Barba completa"}'::jsonb,
     '{"pt":"Barba média e volumosa, aparada por igual.","en":"Medium, full beard trimmed evenly.","es":"Barba media y tupida, recortada pareja."}'::jsonb),
    ('beard', 'barba-fade-beard', 15, '{"pt":"Barba com degradê","en":"Faded beard","es":"Barba con degradado"}'::jsonb,
     '{"pt":"A barba vai sumindo até o cabelo, sem corte seco.","en":"The beard blends smoothly into the haircut.","es":"La barba se difumina hasta el pelo, sin corte seco."}'::jsonb),
    ('beard', 'barba-long', 16, '{"pt":"Barba lenhador","en":"Long beard","es":"Barba leñador"}'::jsonb,
     '{"pt":"Longa e volumosa. Pede óleo e escova toda semana.","en":"Long and full. Needs oil and brushing every week.","es":"Larga y tupida. Pide aceite y cepillo cada semana."}'::jsonb),
    ('beard', 'barba-goatee', 17, '{"pt":"Cavanhaque","en":"Goatee","es":"Perilla"}'::jsonb,
     '{"pt":"Bigode e queixo ligados, bochechas lisas.","en":"Moustache joined to the chin, clean cheeks.","es":"Bigote unido al mentón, mejillas lisas."}'::jsonb),
    ('beard', 'barba-van-dyke', 18, '{"pt":"Van Dyke","en":"Van Dyke","es":"Van Dyke"}'::jsonb,
     '{"pt":"Bigode separado do queixo em ponta.","en":"Moustache separate from a pointed chin beard.","es":"Bigote separado de la barba en punta del mentón."}'::jsonb),
    ('beard', 'barba-mustache', 19, '{"pt":"Bigode","en":"Moustache","es":"Bigote"}'::jsonb,
     '{"pt":"Bigode marcante com o resto do rosto liso.","en":"A bold moustache with the rest of the face clean.","es":"Bigote marcado con el resto de la cara lisa."}'::jsonb)

  ) as d(kind, art, sort, name, description)
  where not exists (select 1 from style_looks l where l.shop_id = p_shop and l.art = d.art);
end $$;
revoke all on function insert_default_style_looks(uuid) from public;

create or replace function shops_default_looks()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform insert_default_style_looks(new.id);
  return new;
end $$;

drop trigger if exists shops_default_looks on shops;
create trigger shops_default_looks after insert on shops
  for each row execute function shops_default_looks();

-- galeria inicial para as barbearias que já existem (só as que ainda não têm nenhum modelo)
do $$
declare s uuid;
begin
  for s in select id from shops where not exists (select 1 from style_looks l where l.shop_id = shops.id) loop
    perform insert_default_style_looks(s);
  end loop;
end $$;

-- ===== 0016_cancel_window.sql =====
-- Prazo para o cliente desmarcar pelo app (Recursos → "Prazo para desmarcar").
-- O dono escolhe até quantas horas antes o cliente pode desmarcar. Padrão: ligado, 2 horas.
-- Pode rodar mais de uma vez.

-- o app do cliente lê o prazo para avisar antes de tentar
drop policy if exists public_client_flags on shop_features;
create policy public_client_flags on shop_features for select using (key in ('rebook', 'booking_limit', 'cancel_window'));

create or replace function cancel_my_appointment(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_appt appointments%rowtype;
  v_on boolean;
  v_cfg jsonb;
  v_hours int := 2;
begin
  select * into v_appt from appointments
  where id = p_id and client_id in (select my_client_ids()) and starts_at > now()
    and status in ('pending', 'confirmed');
  if not found then raise exception 'cannot_cancel'; end if;

  select enabled, config into v_on, v_cfg from shop_features where shop_id = v_appt.shop_id and key = 'cancel_window';
  if not found then v_on := true; end if;
  if v_cfg ? 'hours' and coalesce(v_cfg->>'hours', '') ~ '^[0-9]+(\.[0-9]+)?$' then
    v_hours := least(72, greatest(0, round((v_cfg->>'hours')::numeric)::int));
  end if;
  if v_on and now() > v_appt.starts_at - make_interval(hours => v_hours) then
    raise exception 'cancel_too_late';
  end if;

  update appointments set status = 'cancelled' where id = v_appt.id;
end $$;

revoke all on function cancel_my_appointment(uuid) from public, anon;
grant execute on function cancel_my_appointment(uuid) to authenticated;

-- ===== 0017_stock.sql =====
-- Controle de estoque dos produtos usados na barbearia (lâminas, pomadas, coloração, toalhas...).
-- Cada produto tem um tipo, um estoque mínimo (abaixo dele = estoque crítico) e, se quiser, o código de barras.
-- Toda entrada (compra) e saída (uso, venda, perda) fica registrada; a quantidade do produto é a soma delas.
-- A tela é "Estoque" no painel; quem pode abrir é o dono e quem ele liberar em Acessos. Pode rodar mais de uma vez.

create table if not exists stock_items (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  category text not null default 'outros'
    check (category in ('laminas', 'cosmeticos', 'quimica', 'higiene', 'descartaveis', 'limpeza', 'copa', 'outros')),
  unit text not null default 'un' check (unit in ('un', 'frasco', 'caixa', 'pacote', 'rolo', 'tubo', 'ml', 'l', 'g', 'kg')),
  barcode text check (barcode is null or barcode ~ '^[0-9A-Za-z\-\.]{4,40}$'),
  qty numeric(12, 3) not null default 0,            -- quanto tem agora (só muda por entrada/saída)
  min_qty numeric(12, 3) not null default 0 check (min_qty >= 0), -- igual ou abaixo disto = estoque crítico
  cost numeric(12, 2) check (cost is null or cost >= 0), -- custo de uma unidade (a última compra)
  lead_days int not null default 3 check (lead_days between 0 and 180), -- dias que o fornecedor leva para entregar
  active boolean not null default true,             -- produto arquivado some da lista, mas o histórico fica
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists stock_items_barcode on stock_items (shop_id, barcode) where barcode is not null;
create index if not exists stock_items_shop on stock_items (shop_id, active, name);

create table if not exists stock_moves (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  item_id uuid not null references stock_items(id) on delete cascade,
  kind text not null check (kind in ('in', 'out', 'adjust')),      -- entrada, saída ou contagem
  qty numeric(12, 3) not null check (qty >= 0),                     -- quanto entrou/saiu (na contagem: quanto tem)
  delta numeric(12, 3) not null default 0,                          -- quanto o estoque mudou (preenchido pelo banco)
  qty_after numeric(12, 3) not null default 0,                      -- quanto ficou depois (preenchido pelo banco)
  reason text not null default 'uso'
    check (reason in ('compra', 'inicial', 'devolucao', 'uso', 'venda', 'perda', 'vencido', 'contagem')),
  unit_cost numeric(12, 2) check (unit_cost is null or unit_cost >= 0),
  barber_id uuid references barbers(id) on delete set null,         -- quem usou (opcional)
  note text check (note is null or length(note) <= 200),
  at timestamptz not null default now(),
  created_by uuid default auth.uid()
);
create index if not exists stock_moves_shop_at on stock_moves (shop_id, at);
create index if not exists stock_moves_item_at on stock_moves (item_id, at);

-- Projetos novos do Supabase podem não liberar tabelas novas para a API sozinhos: libera aqui (as regras abaixo continuam valendo).
grant select, insert, update, delete on stock_items to authenticated;
grant select, insert on stock_moves to authenticated;

-- Só quem tem a tela Estoque liberada vê e mexe. As movimentações não se apagam nem se editam: errou, faz uma contagem.
alter table stock_items enable row level security;
drop policy if exists section_read on stock_items;
create policy section_read on stock_items for select using (can_section(shop_id, 'estoque'));
drop policy if exists section_insert on stock_items;
create policy section_insert on stock_items for insert with check (can_section(shop_id, 'estoque'));
drop policy if exists section_update on stock_items;
create policy section_update on stock_items for update using (can_section(shop_id, 'estoque')) with check (can_section(shop_id, 'estoque'));
drop policy if exists section_delete on stock_items;
create policy section_delete on stock_items for delete using (can_section(shop_id, 'estoque'));

alter table stock_moves enable row level security;
drop policy if exists section_read on stock_moves;
create policy section_read on stock_moves for select using (can_section(shop_id, 'estoque'));
drop policy if exists section_insert on stock_moves;
create policy section_insert on stock_moves for insert with check (can_section(shop_id, 'estoque'));

-- A quantidade do produto só muda por movimentação: produto novo começa em zero e ninguém edita a quantidade direto.
create or replace function stock_items_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.qty := 0;
  elsif new.qty is distinct from old.qty and pg_trigger_depth() <= 1 then
    raise exception 'stock_qty_by_moves';
  end if;
  if tg_op = 'UPDATE' and new.shop_id is distinct from old.shop_id then raise exception 'forbidden'; end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists stock_items_guard on stock_items;
create trigger stock_items_guard before insert or update on stock_items
  for each row execute function stock_items_guard();

-- Cada movimentação atualiza o produto. Saída maior do que o que tem é recusada (a contagem acerta o estoque).
create or replace function stock_moves_apply()
returns trigger language plpgsql security definer set search_path = public as $$
declare it stock_items;
begin
  select * into it from stock_items where id = new.item_id for update;
  if it.id is null or it.shop_id <> new.shop_id then raise exception 'not_found'; end if;
  if new.barber_id is not null and not exists (select 1 from barbers b where b.id = new.barber_id and b.shop_id = new.shop_id) then
    raise exception 'not_found';
  end if;
  if new.kind = 'in' then
    if new.qty <= 0 then raise exception 'stock_qty_zero'; end if;
    if new.reason not in ('compra', 'inicial', 'devolucao') then new.reason := 'compra'; end if;
    new.delta := new.qty;
  elsif new.kind = 'out' then
    if new.qty <= 0 then raise exception 'stock_qty_zero'; end if;
    if new.qty > it.qty then raise exception 'stock_not_enough'; end if;
    if new.reason not in ('uso', 'venda', 'perda', 'vencido') then new.reason := 'uso'; end if;
    new.delta := -new.qty;
  else
    new.reason := 'contagem';
    new.delta := new.qty - it.qty;
  end if;
  new.qty_after := it.qty + new.delta;
  new.created_by := auth.uid();
  if new.at > now() + interval '5 minutes' then new.at := now(); end if;
  -- custo: a compra com preço atualiza o custo do produto; nas outras vale o custo que o produto tem
  if new.kind = 'in' and new.unit_cost is not null then
    update stock_items set qty = new.qty_after, cost = new.unit_cost where id = it.id;
  else
    new.unit_cost := coalesce(new.unit_cost, it.cost);
    update stock_items set qty = new.qty_after where id = it.id;
  end if;
  return new;
end $$;
revoke all on function stock_moves_apply() from public;

drop trigger if exists stock_moves_apply on stock_moves;
create trigger stock_moves_apply before insert on stock_moves
  for each row execute function stock_moves_apply();

-- ---------- nova tela "estoque" nos níveis de acesso ----------
-- Padrão de cada nível. Igual a DEFAULT_ACCESS em src/core/access.ts (um teste confere).
create or replace function access_defaults()
returns jsonb language sql immutable as $$
  select '{"manager":{"sections":["painel","clientes","planos","financeiro","comissoes","estoque","equipe","servicos","mensagens","shopping","recursos"],"agenda":"all"},"reception":{"sections":["clientes","planos"],"agenda":"all"},"barber":{"sections":[],"agenda":"own_free"}}'::jsonb;
$$;

create or replace function my_access(target uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select case when m.role = 'owner'
    then '{"role":"owner","agenda":"all","sections":["painel","clientes","planos","financeiro","comissoes","estoque","equipe","servicos","mensagens","shopping","recursos"]}'::jsonb
    else (access_defaults() -> m.role::text) || coalesce(s.role_access -> m.role::text, '{}'::jsonb) || jsonb_build_object('role', m.role)
  end
  from shop_members m join shops s on s.id = m.shop_id
  where m.shop_id = target and m.user_id = auth.uid();
$$;

-- ===== 0018_cash_entries.sql =====
-- Extrato do caixa: lançamentos feitos à mão pelo dono (venda de produto, retirada, compra avulsa)
-- e o saldo em caixa informado no começo de um mês. O resto do extrato sai dos pagamentos, contas e comissões.
-- Pode rodar mais de uma vez.

create table if not exists cash_entries (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops(id) on delete cascade,
  kind text not null check (kind in ('in', 'out', 'opening')),  -- entrada, saída ou saldo em caixa informado
  description text not null check (length(trim(description)) between 1 and 80),
  category text not null default 'Outros' check (length(category) <= 40),
  amount numeric(12,2) not null check (amount >= 0 and amount <= 100000000),
  on_date date not null,
  created_at timestamptz not null default now()
);
create index if not exists cash_entries_shop_date on cash_entries (shop_id, on_date);

-- Projetos novos do Supabase podem não liberar tabelas novas para a API sozinhos: libera aqui (as regras abaixo continuam valendo).
grant select, insert, update, delete on cash_entries to authenticated;

-- Só quem pode abrir o Financeiro vê e mexe no caixa.
alter table cash_entries enable row level security;
drop policy if exists section_select on cash_entries;
create policy section_select on cash_entries for select using (can_section(shop_id, 'financeiro'));
drop policy if exists section_insert on cash_entries;
create policy section_insert on cash_entries for insert with check (can_section(shop_id, 'financeiro'));
drop policy if exists section_update on cash_entries;
create policy section_update on cash_entries for update using (can_section(shop_id, 'financeiro')) with check (can_section(shop_id, 'financeiro'));
drop policy if exists section_delete on cash_entries;
create policy section_delete on cash_entries for delete using (can_section(shop_id, 'financeiro'));

-- ===== 0019_privacy.sql =====
-- Privacidade (LGPD no Brasil, GDPR na Europa) e correções da auditoria de segurança de 2026-10-31.
-- Pode rodar mais de uma vez.

-- ---------- 1) Equipe na vitrine ----------
-- O app de agendamento e a TV só precisam de nome, cargo, cor e foto de cada barbeiro.
-- Antes, qualquer pessoa com a chave pública conseguia ler também a comissão, o aluguel de cadeira
-- e a meta de cada barbeiro direto na tabela. Agora a tabela é só da equipe e a vitrine vem desta função.
drop policy if exists public_team on barbers;

create or replace function public_team(p_shop uuid)
returns table (id uuid, display_name text, role_title text, color text, photo text, sort int)
language sql stable security definer set search_path = public as $$
  select b.id, b.display_name, b.role_title, b.color, b.photo, b.sort
  from barbers b where b.shop_id = p_shop and b.active
  order by b.sort, b.display_name
$$;
revoke all on function public_team(uuid) from public;
grant execute on function public_team(uuid) to anon, authenticated;

-- ---------- 2) Direitos do titular: ver e apagar os próprios dados ----------

-- Apaga o cadastro de um cliente numa barbearia.
-- Horários futuros são cancelados (o barbeiro fica livre). Atendimentos passados e pagamentos continuam,
-- sem nome e sem observações, porque a barbearia precisa deles na contabilidade (obrigação legal).
-- Plano, passaporte de estilo e projetos de visual são apagados junto.
-- Devolve os caminhos das fotos, que o app apaga do armazenamento.
create or replace function erase_client(p_client uuid)
returns text[] language plpgsql security definer set search_path = public as $$
declare v_photos text[];
begin
  select coalesce(array_agg(p), '{}') into v_photos
    from style_projects sp, unnest(sp.photo_paths) p where sp.client_id = p_client;
  update appointments set status = 'cancelled'
    where client_id = p_client and starts_at > now() and status in ('pending', 'confirmed');
  update appointments set notes = null where client_id = p_client;
  update walk_in_queue set name = 'Cliente removido' where client_id = p_client;
  delete from clients where id = p_client;
  return v_photos;
end $$;
revoke all on function erase_client(uuid) from public, anon, authenticated;

-- O cliente (logado pelo WhatsApp) baixa tudo o que a barbearia guarda sobre ele.
create or replace function export_my_data(p_shop uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_client uuid;
begin
  select id into v_client from clients where shop_id = p_shop and phone_e164 = my_phone();
  if v_client is null then return null; end if;
  return jsonb_build_object(
    'exported_at', now(),
    'shop', (select jsonb_build_object('name', s.name, 'address', s.address) from shops s where s.id = p_shop),
    'client', (select to_jsonb(c) - 'shop_id' - 'id' - 'referred_by' - 'preferred_barber_id' from clients c where c.id = v_client),
    'appointments', coalesce((
      select jsonb_agg(jsonb_build_object('starts_at', a.starts_at, 'status', a.status, 'price', a.price,
        'service', sv.name, 'barber', b.display_name, 'via_plan', a.subscription_id is not null) order by a.starts_at)
      from appointments a left join services sv on sv.id = a.service_id left join barbers b on b.id = a.barber_id
      where a.client_id = v_client), '[]'::jsonb),
    'plans', coalesce((
      select jsonb_agg(jsonb_build_object('plan', p.name, 'period_start', x.period_start, 'period_end', x.period_end,
        'uses_in_period', x.uses_in_period, 'cancelled_at', x.cancelled_at) order by x.created_at)
      from subscriptions x join plans p on p.id = x.plan_id where x.client_id = v_client), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('amount', y.amount, 'method', y.method, 'status', y.status, 'paid_at', y.paid_at,
        'created_at', y.created_at) order by y.created_at)
      from payments y where y.client_id = v_client), '[]'::jsonb),
    'style_passport', (select sp.data from style_passports sp where sp.client_id = v_client),
    'style_projects', coalesce((
      select jsonb_agg(jsonb_build_object('goal', sp.goal, 'steps', sp.steps, 'photos', cardinality(sp.photo_paths),
        'created_at', sp.created_at) order by sp.created_at)
      from style_projects sp where sp.client_id = v_client), '[]'::jsonb),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object('channel', m.channel, 'status', m.status, 'send_at', m.send_at, 'sent_at', m.sent_at)
        order by m.send_at)
      from message_log m where m.client_id = v_client), '[]'::jsonb)
  );
end $$;

-- O cliente apaga o próprio cadastro nesta barbearia.
create or replace function delete_my_data(p_shop uuid)
returns text[] language plpgsql security definer set search_path = public as $$
declare v_client uuid;
begin
  select id into v_client from clients where shop_id = p_shop and phone_e164 = my_phone();
  if v_client is null then return null; end if;
  return erase_client(v_client);
end $$;

-- O dono apaga o cadastro de um cliente que pediu (por WhatsApp, no balcão...). Só o dono.
create or replace function forget_client(p_shop uuid, p_client uuid)
returns text[] language plpgsql security definer set search_path = public as $$
begin
  if not is_member(p_shop, array['owner']::member_role[]) then raise exception 'forbidden'; end if;
  if not exists (select 1 from clients where id = p_client and shop_id = p_shop) then raise exception 'not_found'; end if;
  return erase_client(p_client);
end $$;

revoke all on function export_my_data(uuid) from public, anon;
revoke all on function delete_my_data(uuid) from public, anon;
revoke all on function forget_client(uuid, uuid) from public, anon;
grant execute on function export_my_data(uuid) to authenticated;
grant execute on function delete_my_data(uuid) to authenticated;
grant execute on function forget_client(uuid, uuid) to authenticated;

-- O dono apaga as fotos de um cliente que pediu para ser esquecido (o cliente já apaga as próprias).
-- Condicional porque o Postgres local de teste não tem o schema storage.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute 'drop policy if exists client_photos_owner_delete on storage.objects';
    execute $p$
      create policy client_photos_owner_delete on storage.objects for delete to authenticated
      using (bucket_id = 'client-photos' and exists (
        select 1 from public.shops s where s.id::text = (storage.foldername(name))[1]
          and public.is_member(s.id, array['owner']::public.member_role[])))
    $p$;
  end if;
end $$;

-- ===== 0020_concurrency.sql =====
-- Correções achadas no teste de carga (muita gente usando ao mesmo tempo). Pode rodar mais de uma vez.
--
-- 1. Horário: uma marcação por barbeiro de cada vez. Antes, quando muitos clientes disputavam horários que se
--    sobrepõem, o banco às vezes respondia "deadlock" em vez de "horário ocupado" (nunca duplicava, mas dava erro).
-- 2. Plano: o limite de usos vale também quando a recepção marca pelo painel ao mesmo tempo que outra pessoa
--    (antes duas telas podiam usar o mesmo saldo do plano) e o contador de usos fica sempre certo, contado no
--    fuso da barbearia.
-- 3. Faltas: o contador de "não veio" do cliente é somado pelo próprio banco (antes duas telas ao mesmo tempo
--    perdiam faltas).
-- 4. Saldo de abertura do caixa: fica um só por mês, mesmo se duas telas gravarem ao mesmo tempo.

-- ---------------------------------------------------------------- 1 e 2: travas e limite do plano
-- Ordem das travas, sempre a mesma em todo lugar (evita que uma espere a outra para sempre):
-- primeiro o cliente (a mesma de book_appointment), depois o barbeiro.
create or replace function appointments_serialize() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_quota int;
  v_tz text;
  v_start date;
  v_end date;
  v_used int;
  v_price numeric;
begin
  if tg_op = 'DELETE' then
    if old.subscription_id is not null and old.client_id is not null then
      perform pg_advisory_xact_lock(hashtext('navalha-client-' || old.client_id::text));
    end if;
    return old;
  end if;

  if new.client_id is not null
     and (new.subscription_id is not null or (tg_op = 'UPDATE' and old.subscription_id is not null)) then
    perform pg_advisory_xact_lock(hashtext('navalha-client-' || new.client_id::text));
  end if;

  if new.status not in ('cancelled', 'no_show')
     and (tg_op = 'INSERT' or new.barber_id is distinct from old.barber_id or new.starts_at is distinct from old.starts_at
          or new.ends_at is distinct from old.ends_at or old.status in ('cancelled', 'no_show')) then
    perform pg_advisory_xact_lock(hashtext('navalha-barber-' || new.barber_id::text));
  end if;

  -- usou o plano: confere o saldo com a trava do cliente na mão (ninguém mais está gravando para ele agora)
  if new.subscription_id is not null and new.status not in ('cancelled', 'no_show')
     and (tg_op = 'INSERT' or new.subscription_id is distinct from old.subscription_id
          or old.status in ('cancelled', 'no_show') or new.starts_at is distinct from old.starts_at) then
    select p.quota_uses, sh.timezone, s.period_start, s.period_end into v_quota, v_tz, v_start, v_end
    from subscriptions s join plans p on p.id = s.plan_id join shops sh on sh.id = s.shop_id
    where s.id = new.subscription_id;
    if v_quota is not null and (new.starts_at at time zone v_tz)::date between v_start and v_end then
      select count(*) into v_used from appointments a
      where a.subscription_id = new.subscription_id and a.id <> new.id
        and a.status not in ('cancelled', 'no_show')
        and (a.starts_at at time zone v_tz)::date between v_start and v_end;
      if v_used >= v_quota then
        -- saldo acabou: vira atendimento avulso com o preço do serviço (o mesmo que o painel faz quando vê o saldo zerado)
        new.subscription_id := null;
        select price into v_price from services where id = new.service_id;
        new.price := coalesce(v_price, new.price);
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function appointments_serialize() from public, anon, authenticated;

drop trigger if exists appointments_serialize on appointments;
create trigger appointments_serialize before insert or update or delete on appointments
  for each row execute function appointments_serialize();

-- contador de usos no fuso da barbearia (antes contava pelo dia em UTC: um horário das 22h do último dia do
-- período ficava de fora no Brasil)
create or replace function refresh_plan_uses(p_sub uuid) returns void
language sql security definer set search_path = public as $$
  update subscriptions s set uses_in_period = (
    select count(*) from appointments a
    where a.subscription_id = s.id
      and a.status not in ('cancelled', 'no_show')
      and (a.starts_at at time zone sh.timezone)::date between s.period_start and s.period_end
  ) from shops sh where sh.id = s.shop_id and s.id = p_sub;
$$;
revoke all on function refresh_plan_uses(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------- 3: faltas
create or replace function appointments_count_no_show() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.client_id is not null and (new.status = 'no_show') is distinct from (old.status = 'no_show') then
    update clients set no_shows = greatest(0, no_shows + case when new.status = 'no_show' then 1 else -1 end)
    where id = new.client_id;
  end if;
  return null;
end $$;
revoke all on function appointments_count_no_show() from public, anon, authenticated;

drop trigger if exists appointments_count_no_show on appointments;
create trigger appointments_count_no_show after update of status on appointments
  for each row execute function appointments_count_no_show();

-- ---------------------------------------------------------------- 4: um saldo de abertura por mês
create or replace function cash_entries_one_opening() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'opening' then
    perform pg_advisory_xact_lock(hashtext('navalha-opening-' || new.shop_id::text || to_char(new.on_date, 'YYYY-MM')));
    delete from cash_entries
    where shop_id = new.shop_id and kind = 'opening' and id <> new.id
      and on_date >= date_trunc('month', new.on_date)::date
      and on_date < (date_trunc('month', new.on_date) + interval '1 month')::date;
  end if;
  return new;
end $$;
revoke all on function cash_entries_one_opening() from public, anon, authenticated;

drop trigger if exists cash_entries_one_opening on cash_entries;
create trigger cash_entries_one_opening before insert on cash_entries
  for each row execute function cash_entries_one_opening();

-- limpa repetidos que já existam (fica o mais novo de cada mês)
delete from cash_entries c
where c.kind = 'opening' and exists (
  select 1 from cash_entries o
  where o.shop_id = c.shop_id and o.kind = 'opening'
    and date_trunc('month', o.on_date) = date_trunc('month', c.on_date)
    and (o.created_at, o.id) > (c.created_at, c.id));

-- ===== 0021_speed.sql =====
-- Velocidade com barbearias grandes e anos de histórico (achado no teste de carga). Pode rodar mais de uma vez.
--
-- 1. Regras de segurança (RLS) mais rápidas: antes o banco perguntava "esta pessoa pode ver?" linha por linha
--    (uma consulta para cada horário). Numa barbearia grande, o Financeiro do mês levava 13 segundos e a lista de
--    Clientes não terminava. Agora a pergunta é feita uma vez só por pedido. As regras são as mesmas de antes:
--    quem vê o quê não mudou.
-- 2. Índices que faltavam (busca do plano, do cliente pelo WhatsApp e dos pagamentos do mês).
-- 3. Números da lista de Clientes calculados no banco (antes o app baixava todos os atendimentos de todos os anos).

-- ---------------------------------------------------------------- 1. quem pode ver o quê, calculado uma vez
-- Barbearias de quem está logado (opcionalmente só com certos níveis). Mesma regra de is_member().
create or replace function my_shop_ids(roles member_role[] default null) returns setof uuid
language sql stable security definer set search_path = public as $$
  select shop_id from shop_members where user_id = auth.uid() and (roles is null or role = any(roles));
$$;

-- Barbearias onde quem está logado abre a seção. Mesma regra de can_section().
create or replace function my_section_shops(section text) returns setof uuid
language sql stable security definer set search_path = public as $$
  select m.shop_id from shop_members m
  where m.user_id = auth.uid() and coalesce((my_access(m.shop_id) -> 'sections') ? section, false);
$$;

-- Barbearias onde quem está logado vê a agenda de todos. Parte da regra de sees_barber().
create or replace function my_agenda_shops() returns setof uuid
language sql stable security definer set search_path = public as $$
  select m.shop_id from shop_members m
  where m.user_id = auth.uid() and my_access(m.shop_id) ->> 'agenda' = 'all';
$$;

-- Barbeiro ligado a quem está logado (para ver a própria agenda). Outra parte da regra de sees_barber().
create or replace function my_barbers() returns table (shop_id uuid, barber_id uuid)
language sql stable security definer set search_path = public as $$
  select b.shop_id, b.id from barbers b
  where b.user_id = auth.uid()
    and exists (select 1 from shop_members m where m.shop_id = b.shop_id and m.user_id = auth.uid());
$$;

-- As regras abaixo são as mesmas de antes, trocando a função chamada linha a linha pela lista calculada uma vez:
--   is_member(x)        -> x in (select my_shop_ids())
--   can_section(x, 's') -> x in (select my_section_shops('s'))
--   sees_barber(x, b)   -> x in (select my_agenda_shops()) or (x, b) in (select shop_id, barber_id from my_barbers())
alter policy staff_agenda on appointments
  using (((shop_id IN (SELECT my_agenda_shops())) OR ((shop_id, barber_id) IN (SELECT shop_id, barber_id FROM my_barbers()))))
  with check (((shop_id IN (SELECT my_agenda_shops())) OR ((shop_id, barber_id) IN (SELECT shop_id, barber_id FROM my_barbers()))));
alter policy section_delete on barbers
  using ((shop_id IN (SELECT my_section_shops('equipe'))));
alter policy section_insert on barbers
  with check ((shop_id IN (SELECT my_section_shops('equipe'))));
alter policy section_update on barbers
  using ((shop_id IN (SELECT my_section_shops('equipe'))))
  with check ((shop_id IN (SELECT my_section_shops('equipe'))));
alter policy staff_read on barbers
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy section_delete on cash_entries
  using ((shop_id IN (SELECT my_section_shops('financeiro'))));
alter policy section_insert on cash_entries
  with check ((shop_id IN (SELECT my_section_shops('financeiro'))));
alter policy section_select on cash_entries
  using ((shop_id IN (SELECT my_section_shops('financeiro'))));
alter policy section_update on cash_entries
  using ((shop_id IN (SELECT my_section_shops('financeiro'))))
  with check ((shop_id IN (SELECT my_section_shops('financeiro'))));
alter policy staff_all on clients
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_manager on commission_payouts
  using (((shop_id IN (SELECT my_section_shops('comissoes'))) OR (shop_id IN (SELECT my_section_shops('financeiro')))))
  with check ((shop_id IN (SELECT my_section_shops('comissoes'))));
alter policy owner_only on commission_rules
  using ((shop_id IN (SELECT my_section_shops('comissoes'))))
  with check ((shop_id IN (SELECT my_section_shops('comissoes'))));
alter policy owner_manager on expenses
  using ((shop_id IN (SELECT my_section_shops('financeiro'))))
  with check ((shop_id IN (SELECT my_section_shops('financeiro'))));
alter policy staff_all on message_log
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));
alter policy section_delete on message_templates
  using ((shop_id IN (SELECT my_section_shops('mensagens'))));
alter policy section_insert on message_templates
  with check ((shop_id IN (SELECT my_section_shops('mensagens'))));
alter policy section_update on message_templates
  using ((shop_id IN (SELECT my_section_shops('mensagens'))))
  with check ((shop_id IN (SELECT my_section_shops('mensagens'))));
alter policy staff_read on message_templates
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy staff_all on payments
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_write on plan_services
  using ((EXISTS ( SELECT 1 FROM plans p WHERE ((p.id = plan_services.plan_id) AND ((p.shop_id IN (SELECT my_section_shops('planos'))) OR (p.shop_id IN (SELECT my_section_shops('servicos'))))))))
  with check (((EXISTS ( SELECT 1 FROM plans p WHERE ((p.id = plan_services.plan_id) AND ((p.shop_id IN (SELECT my_section_shops('planos'))) OR (p.shop_id IN (SELECT my_section_shops('servicos'))))))) AND (EXISTS ( SELECT 1 FROM (services s JOIN plans p ON ((p.shop_id = s.shop_id))) WHERE ((s.id = plan_services.service_id) AND (p.id = plan_services.plan_id))))));
alter policy section_delete on plans
  using ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy section_insert on plans
  with check ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy section_update on plans
  using ((shop_id IN (SELECT my_section_shops('planos'))))
  with check ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy staff_read on plans
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy section_delete on services
  using ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy section_insert on services
  with check ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy section_update on services
  using ((shop_id IN (SELECT my_section_shops('servicos'))))
  with check ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy staff_read on services
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_write on shop_features
  using ((shop_id IN (SELECT my_section_shops('recursos'))))
  with check ((shop_id IN (SELECT my_section_shops('recursos'))));
alter policy staff_read on shop_features
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_manage on shop_members
  using ((shop_id IN (SELECT my_shop_ids('{owner}'::member_role[]))));
alter policy see_own_team on shop_members
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_delete on shop_partner_settings
  using ((shop_id IN (SELECT my_section_shops('shopping'))));
alter policy owner_insert on shop_partner_settings
  with check ((shop_id IN (SELECT my_section_shops('shopping'))));
alter policy owner_update on shop_partner_settings
  using ((shop_id IN (SELECT my_section_shops('shopping'))))
  with check ((shop_id IN (SELECT my_section_shops('shopping'))));
alter policy owner_write on shops
  using ((id IN (SELECT my_section_shops('recursos'))));
alter policy staff_read on shops
  using ((id IN (SELECT my_shop_ids())));
alter policy owner_manage on staff_invites
  using ((shop_id IN (SELECT my_shop_ids('{owner}'::member_role[]))))
  with check ((shop_id IN (SELECT my_shop_ids('{owner}'::member_role[]))));
alter policy section_delete on stock_items
  using ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy section_insert on stock_items
  with check ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy section_read on stock_items
  using ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy section_update on stock_items
  using ((shop_id IN (SELECT my_section_shops('estoque'))))
  with check ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy section_insert on stock_moves
  with check ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy section_read on stock_moves
  using ((shop_id IN (SELECT my_section_shops('estoque'))));
alter policy staff_delete on style_looks
  using ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy staff_insert on style_looks
  with check ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy staff_update on style_looks
  using ((shop_id IN (SELECT my_section_shops('servicos'))))
  with check ((shop_id IN (SELECT my_section_shops('servicos'))));
alter policy staff_all on style_passports
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));
alter policy staff_all on style_projects
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));
alter policy section_delete on subscriptions
  using ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy section_insert on subscriptions
  with check ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy section_update on subscriptions
  using ((shop_id IN (SELECT my_section_shops('planos'))))
  with check ((shop_id IN (SELECT my_section_shops('planos'))));
alter policy staff_read on subscriptions
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy owner_write on walk_in_policy
  using ((shop_id IN (SELECT my_section_shops('recursos'))))
  with check ((shop_id IN (SELECT my_section_shops('recursos'))));
alter policy staff_read on walk_in_policy
  using ((shop_id IN (SELECT my_shop_ids())));
alter policy staff_all on walk_in_queue
  using ((shop_id IN (SELECT my_shop_ids())))
  with check ((shop_id IN (SELECT my_shop_ids())));

-- ---------------------------------------------------------------- 2. índices
-- contar os usos do plano (a cada horário marcado pelo plano o banco lia a tabela de horários inteira)
create index if not exists appointments_subscription_idx on appointments (subscription_id) where subscription_id is not null;
-- achar o cliente pelo WhatsApp em qualquer barbearia (app do cliente, a cada tela)
create index if not exists clients_phone_idx on clients (phone_e164);
-- pagamentos do mês e do cliente
create index if not exists payments_shop_paid_idx on payments (shop_id, paid_at);
create index if not exists payments_shop_created_idx on payments (shop_id, created_at);
create index if not exists payments_client_idx on payments (client_id) where client_id is not null;

-- ---------------------------------------------------------------- 3. números da lista de Clientes
-- Uma linha por cliente com visitas, última visita, gasto, faltas e o barbeiro com quem mais cortou, tudo num
-- pedido só (volta como uma lista JSON: a API do Supabase corta respostas em tabela nas primeiras mil linhas).
-- Roda com as regras de quem chama (security invoker): só soma o que a pessoa já pode ver.
drop function if exists client_list_stats(uuid);
create or replace function client_list_stats(p_shop uuid) returns jsonb
language sql stable security invoker set search_path = public as $$
  with v as (
    select a.client_id, a.barber_id, a.starts_at, a.status, a.price
    from appointments a
    where a.shop_id = p_shop and a.client_id is not null and a.status in ('done', 'no_show')
  ), per_barber as (
    select distinct on (v.client_id) v.client_id, v.barber_id
    from v where v.status = 'done'
    group by v.client_id, v.barber_id
    order by v.client_id, count(*) desc, min(v.starts_at)
  ), plan_paid as (
    select p.client_id, sum(p.amount) amount from payments p
    where p.shop_id = p_shop and p.status = 'paid' and p.client_id is not null and p.appointment_id is null
    group by p.client_id
  ), agg as (
    select v.client_id,
      count(*) filter (where v.status = 'done')::int visits,
      max(v.starts_at) filter (where v.status = 'done') last_visit,
      coalesce(sum(v.price) filter (where v.status = 'done'), 0) spent,
      count(*) filter (where v.status = 'no_show')::int no_shows
    from v group by v.client_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'client_id', coalesce(agg.client_id, pp.client_id), 'visits', coalesce(agg.visits, 0), 'last_visit', agg.last_visit,
    'spent', coalesce(agg.spent, 0) + coalesce(pp.amount, 0), 'no_shows', coalesce(agg.no_shows, 0), 'top_barber', pb.barber_id)), '[]'::jsonb)
  from agg
  full join plan_paid pp on pp.client_id = agg.client_id
  left join per_barber pb on pb.client_id = coalesce(agg.client_id, pp.client_id);
$$;
revoke all on function client_list_stats(uuid) from public, anon;
grant execute on function client_list_stats(uuid) to authenticated;

-- ===== 0022_same_shop.sql =====
-- Cada barbearia só liga os próprios dados (achado no teste de isolamento). Pode rodar mais de uma vez.
--
-- Antes, a equipe de uma barbearia conseguia gravar, na própria barbearia, um horário com o barbeiro, o serviço
-- ou o cliente de OUTRA barbearia (os códigos dos barbeiros aparecem no app público). Isso não mostrava dados da
-- outra barbearia, mas permitia ocupar a agenda de um barbeiro alheio e fazer um horário aparecer no app de um
-- cliente de outra barbearia. Agora o banco recusa qualquer ligação com cadastro de outra barbearia.

-- Argumentos do gatilho, em pares: coluna, tabela de onde ela vem.
create or replace function check_same_shop() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_new jsonb := to_jsonb(new);
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else '{}'::jsonb end;
  v_col text;
  v_id uuid;
  v_ok boolean;
begin
  for i in 0 .. tg_nargs - 1 by 2 loop
    v_col := tg_argv[i];
    v_id := (v_new ->> v_col)::uuid;
    if v_id is not null and (tg_op = 'INSERT' or v_id is distinct from (v_old ->> v_col)::uuid
                             or new.shop_id is distinct from old.shop_id) then
      execute format('select exists (select 1 from %I where id = $1 and shop_id = $2)', tg_argv[i + 1])
        into v_ok using v_id, new.shop_id;
      if not v_ok then raise exception 'other_shop: % não é desta barbearia', v_col using errcode = '42501'; end if;
    end if;
  end loop;
  return new;
end $$;
revoke all on function check_same_shop() from public, anon, authenticated;

drop trigger if exists appointments_same_shop on appointments;
create trigger appointments_same_shop before insert or update on appointments for each row
  execute function check_same_shop('barber_id', 'barbers', 'service_id', 'services', 'client_id', 'clients', 'subscription_id', 'subscriptions');
drop trigger if exists subscriptions_same_shop on subscriptions;
create trigger subscriptions_same_shop before insert or update on subscriptions for each row
  execute function check_same_shop('client_id', 'clients', 'plan_id', 'plans', 'sold_by_barber_id', 'barbers');
drop trigger if exists payments_same_shop on payments;
create trigger payments_same_shop before insert or update on payments for each row
  execute function check_same_shop('client_id', 'clients', 'subscription_id', 'subscriptions', 'appointment_id', 'appointments');
drop trigger if exists clients_same_shop on clients;
create trigger clients_same_shop before insert or update on clients for each row
  execute function check_same_shop('preferred_barber_id', 'barbers', 'referred_by', 'clients');
drop trigger if exists walk_in_queue_same_shop on walk_in_queue;
create trigger walk_in_queue_same_shop before insert or update on walk_in_queue for each row
  execute function check_same_shop('client_id', 'clients', 'service_id', 'services', 'appointment_id', 'appointments');
drop trigger if exists message_log_same_shop on message_log;
create trigger message_log_same_shop before insert or update on message_log for each row
  execute function check_same_shop('template_id', 'message_templates', 'client_id', 'clients', 'appointment_id', 'appointments');
drop trigger if exists style_passports_same_shop on style_passports;
create trigger style_passports_same_shop before insert or update on style_passports for each row
  execute function check_same_shop('client_id', 'clients');
drop trigger if exists style_projects_same_shop on style_projects;
create trigger style_projects_same_shop before insert or update on style_projects for each row
  execute function check_same_shop('client_id', 'clients', 'barber_id', 'barbers');
drop trigger if exists commission_payouts_same_shop on commission_payouts;
create trigger commission_payouts_same_shop before insert or update on commission_payouts for each row
  execute function check_same_shop('barber_id', 'barbers');
drop trigger if exists staff_invites_same_shop on staff_invites;
create trigger staff_invites_same_shop before insert or update on staff_invites for each row
  execute function check_same_shop('barber_id', 'barbers');
drop trigger if exists style_looks_same_shop on style_looks;
create trigger style_looks_same_shop before insert or update on style_looks for each row
  execute function check_same_shop('service_id', 'services');

notify pgrst, 'reload schema';

-- Conferência: tudo tem que dar o número indicado e "pode_criar" = true.
select
  (select count(*) from pg_tables where schemaname = 'public') as tabelas_28,
  (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e') as tipos_11,
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f' and p.proname in (
    'is_member','my_client_ids','busy_slots','my_phone','book_appointment','cancel_my_appointment','create_shop',
    'insert_default_message_templates','shops_default_messages','start_plan_payment','set_payment_provider_ref','confirm_plan_payment',
    'fail_plan_payment','set_my_photo_consent','create_my_style_project','refresh_plan_uses','appointments_plan_uses','subscriptions_period_changed',
    'access_defaults','my_access','can_section','sees_barber','shops_guard_access','shop_members_fill_phone','claim_staff_invites','set_member_access','remove_member',
    'insert_default_style_looks','shops_default_looks','stock_items_guard','stock_moves_apply')) as funcoes_31,
  has_function_privilege('authenticated', 'public.create_shop(text,text,text,text,text)', 'execute') as pode_criar;
