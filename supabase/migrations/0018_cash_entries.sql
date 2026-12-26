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
