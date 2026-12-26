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
