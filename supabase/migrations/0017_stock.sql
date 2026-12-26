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
