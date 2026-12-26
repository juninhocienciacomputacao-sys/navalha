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
