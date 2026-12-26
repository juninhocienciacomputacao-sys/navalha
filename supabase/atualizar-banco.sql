-- Gerado por "npm run db:bundle". Atualiza um banco do Navalha que já está no ar, sem apagar dados.
-- Cole este arquivo inteiro no SQL Editor do Supabase e clique em Run. Pode rodar mais de uma vez.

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

-- Avisa a API do Supabase que as tabelas e funções mudaram.
notify pgrst, 'reload schema';
