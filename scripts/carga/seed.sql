-- Uso: psql -d <banco criado por mkdb.sh> -f scripts/carga/seed.sql  (só em Postgres local)
-- Carga sintética: 1 barbearia gigante + N barbearias comuns, anos de histórico.
\set ON_ERROR_STOP 1
set session_replication_role = replica; -- pula gatilhos na carga em massa (recalcula depois)
set synchronous_commit = off;

create temp table cfg as select 201 as nshops;

-- donos (auth.users) e barbearias
insert into auth.users (id, phone)
select ('00000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, '+55119' || lpad(i::text, 8, '0')
from generate_series(1, 201) i;

insert into shops (id, name, slug, opening_hours)
select ('10000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid,
       case when i = 1 then 'Mega Barbearia' else 'Barbearia ' || i end,
       case when i = 1 then 'mega' else 'shop-' || i end,
       (select jsonb_object_agg(d::text, jsonb_build_object('open', '09:00', 'close', '20:00')) from generate_series(1, 6) d)
from generate_series(1, 201) i;

insert into shop_members (shop_id, user_id, role)
select ('10000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, ('00000000-0000-0000-0000-' || lpad(i::text, 12, '0'))::uuid, 'owner'
from generate_series(1, 201) i;

-- barbeiros: gigante 20, comuns 2..6
insert into barbers (id, shop_id, display_name, sort)
select gen_random_uuid(), s.id, 'Barbeiro ' || b, b
from shops s, lateral generate_series(1, case when s.slug = 'mega' then 20 else 2 + (abs(hashtext(s.slug)) % 5) end) b;

-- serviços: 4 por barbearia, 40 min
insert into services (id, shop_id, name, duration_min, price, sort)
select gen_random_uuid(), s.id, jsonb_build_object('pt', n), 40, p, k
from shops s, (values (1, 'Corte', 50), (2, 'Barba', 35), (3, 'Corte + Barba', 80), (4, 'Pezinho', 20)) v(k, n, p);

-- clientes: gigante 30 mil, comuns 1.500
insert into clients (id, shop_id, phone_e164, name, created_at)
select gen_random_uuid(), s.id, '+5521' || lpad(((abs(hashtext(s.slug)) % 1000) * 100000 + c)::text, 9, '0'), 'Cliente ' || c,
       now() - (c % 1500) * interval '1 day'
from shops s, lateral generate_series(1, case when s.slug = 'mega' then 30000 else 1500 end) c;

create temp table cl as select id, shop_id, row_number() over (partition by shop_id order by id) - 1 as n,
  count(*) over (partition by shop_id) as tot from clients;
create index on cl (shop_id, n);
create temp table sv as select id, shop_id, sort, price from services;
create index on sv (shop_id, sort);

-- agendamentos: até 9 por barbeiro por dia útil, horários de 50 em 50 min a partir das 9h (sem sobreposição)
-- gigante: 5 anos; comuns: 1 ano e meio. Inclui 30 dias no futuro.
insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, status, source, price, created_at)
select b.shop_id, b.id, c.id, v.id, t, t + interval '40 minutes',
  (case when t > now() then 'confirmed'
        when h % 20 = 0 then 'cancelled' when h % 25 = 1 then 'no_show' else 'done' end)::appointment_status,
  'app', v.price, t - interval '2 days'
from barbers b
join shops s on s.id = b.shop_id
cross join lateral generate_series(current_date - case when s.slug = 'mega' then 1825 else 545 end, current_date + 30, interval '1 day') d
cross join lateral generate_series(0, 8) k
cross join lateral (select ((d::date + time '09:00') + k * interval '50 minutes') at time zone 'America/Sao_Paulo' as t,
                           abs(hashtext(b.id::text || d::text || k)) as h) x
cross join lateral (select case when s.slug = 'mega' then 30000 else 1500 end as tot) ct
join cl c on c.shop_id = b.shop_id and c.n = x.h % ct.tot
join sv v on v.shop_id = b.shop_id and v.sort = 1 + x.h % 4
where extract(dow from d) between 1 and 6
  and x.h % 10 < case when s.slug = 'mega' then 8 else 6 end;  -- ocupação 80% (gigante) / 60%

-- pagamentos dos atendimentos feitos
insert into payments (shop_id, client_id, appointment_id, amount, method, status, paid_at, created_at)
select shop_id, client_id, id, price, (array['pix','card','cash'])[1 + abs(hashtext(id::text)) % 3]::payment_method, 'paid', ends_at, ends_at
from appointments where status = 'done';

-- planos: 1 por barbearia (4 cortes/mês), 8% dos clientes assinam, com mensalidades
insert into plans (id, shop_id, name, price, quota_uses, period_days)
select gen_random_uuid(), id, 'Clube', 120, 4, 30 from shops;
insert into plan_services select p.id, v.id from plans p join sv v on v.shop_id = p.shop_id and v.sort = 1;
insert into subscriptions (shop_id, client_id, plan_id, period_start, period_end, uses_in_period)
select c.shop_id, c.id, p.id, current_date - 10, current_date + 19, 0
from cl c join plans p on p.shop_id = c.shop_id where c.n % 12 = 0;
insert into payments (shop_id, client_id, subscription_id, amount, method, status, paid_at, created_at)
select s.shop_id, s.client_id, s.id, 120, 'pix', 'paid', now() - m * interval '30 days', now() - m * interval '30 days'
from subscriptions s, generate_series(0, 11) m;

-- caixa: 4 lançamentos por dia
insert into cash_entries (shop_id, kind, description, category, amount, on_date)
select s.id, case when k % 2 = 0 then 'in' else 'out' end, 'Lançamento ' || k, 'outros', 10 + k * 7, d::date
from shops s cross join lateral generate_series(current_date - case when s.slug = 'mega' then 1825 else 545 end, current_date, interval '1 day') d
cross join generate_series(1, 4) k;

-- despesas fixas
insert into expenses (shop_id, name, category, kind, amount, recurring, due_day)
select s.id, 'Despesa ' || k, 'aluguel', 'fixed', 100 * k, true, k from shops s, generate_series(1, 12) k;

-- estoque: 60 produtos, 3 saídas por dia
insert into stock_items (id, shop_id, name, unit, qty, min_qty, cost)
select gen_random_uuid(), s.id, 'Produto ' || k, 'un', 100000, 5, 10 from shops s, generate_series(1, 60) k;
insert into stock_moves (shop_id, item_id, kind, qty, delta, qty_after, reason, unit_cost, at)
select i.shop_id, i.id, 'out', 1, -1, 99999, 'uso', 10, d
from stock_items i join shops s on s.id = i.shop_id
cross join lateral generate_series(now() - case when s.slug = 'mega' then interval '1825 days' else interval '545 days' end, now(), interval '20 days') d;

-- lembretes dos próximos 30 dias
insert into message_log (shop_id, client_id, appointment_id, channel, status, send_at)
select shop_id, client_id, id, 'whatsapp', 'queued', starts_at - interval '1 day' from appointments where starts_at > now();

set session_replication_role = origin;
update subscriptions s set uses_in_period = (select count(*) from appointments a where a.subscription_id = s.id);
analyze;
select (select count(*) from shops) shops, (select count(*) from barbers) barbers, (select count(*) from clients) clients,
       (select count(*) from appointments) appts, (select count(*) from payments) pays, (select count(*) from cash_entries) cash,
       (select count(*) from stock_moves) moves, pg_size_pretty(pg_database_size(current_database())) size;
