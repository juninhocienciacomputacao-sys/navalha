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
