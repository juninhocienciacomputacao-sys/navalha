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
