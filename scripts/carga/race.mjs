// Testes de disputa (concorrência) num Postgres de verdade, com conexões separadas.
// Cada "pessoa" é uma conexão própria, logada como no Supabase (papel authenticated + JWT).
import pg from 'pg';
const DB = process.argv[2] || 'nav_c';
const pool = new pg.Pool({ host: process.env.PGHOST || '/tmp/pg', port: +(process.env.PGPORT || 5433), user: process.env.PGUSER || 'postgres', database: DB, max: 120 });
const admin = (sql, p) => pool.query(sql, p);

// roda fn dentro de uma transação como o usuário dado (como faz o PostgREST)
async function as(claims, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${claims.role ?? 'authenticated'}`);
    await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`,
      [claims.sub ?? '', JSON.stringify(claims)]);
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
const settle = (ps) => Promise.allSettled(ps).then((rs) => ({
  ok: rs.filter((r) => r.status === 'fulfilled').length,
  errors: rs.filter((r) => r.status === 'rejected').reduce((m, r) => { const k = r.reason.message.slice(0, 40); m[k] = (m[k] || 0) + 1; return m; }, {}),
}));
const results = [];
const report = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(pass ? '✓' : '✗', name, '-', JSON.stringify(detail)); };

const SHOP = '10000000-0000-0000-0000-000000000001', SHOP2 = '10000000-0000-0000-0000-000000000002';
const OWNER = '00000000-0000-0000-0000-000000000001';
const MGR = '00000000-0000-0000-0000-000000000013';
const REC1 = '00000000-0000-0000-0000-000000000011', REC2 = '00000000-0000-0000-0000-000000000012';
const B1 = '20000000-0000-0000-0000-000000000001', B2 = '20000000-0000-0000-0000-000000000002';
const SVC = '30000000-0000-0000-0000-000000000001';
const PLAN = '50000000-0000-0000-0000-000000000001';

await admin(`
insert into auth.users values ('${OWNER}', '+5511900000001'), ('${REC1}', '+5511900000011'), ('${REC2}', '+5511900000012');
insert into shops (id, name, slug, opening_hours) values
 ('${SHOP}', 'Teste', 'teste', (select jsonb_object_agg(d::text, '{"open":"00:00","close":"23:59"}'::jsonb) from generate_series(0,6) d)),
 ('${SHOP2}', 'Outra', 'outra', '{}');
insert into auth.users values ('${MGR}', '+5511900000013');
insert into shop_members (shop_id, user_id, role) values ('${SHOP}', '${OWNER}', 'owner'), ('${SHOP}', '${REC1}', 'reception'), ('${SHOP}', '${REC2}', 'reception'), ('${SHOP}', '${MGR}', 'manager');
insert into barbers (id, shop_id, display_name) values ('${B1}', '${SHOP}', 'A'), ('${B2}', '${SHOP}', 'B');
insert into services (id, shop_id, name, duration_min, price) values ('${SVC}', '${SHOP}', '{"pt":"Corte"}', 40, 50);
insert into plans (id, shop_id, name, price, quota_uses, period_days, on_limit) values ('${PLAN}', '${SHOP}', 'Clube', 100, 4, 30, 'charge');
insert into plan_services values ('${PLAN}', '${SVC}');
insert into shop_features (shop_id, key, enabled) values ('${SHOP}', 'booking_limit', false);
`);
const day = (n, h = 10, m = 0) => { const d = new Date(Date.now() + n * 86400000); d.setUTCHours(h + 3, m, 0, 0); return d.toISOString(); };
const phone = (i) => '55119' + String(70000000 + i);
const client = (i) => ({ sub: `00000000-0000-0000-0000-${String(900000 + i).padStart(12, '0')}`, phone: phone(i) });

// 1) 200 clientes tocam no MESMO horário do mesmo barbeiro ao mesmo tempo
{
  const r = await settle(Array.from({ length: 200 }, (_, i) =>
    as(client(i), (c) => c.query('select book_appointment($1,$2,$3,$4,$5)', [SHOP, B1, SVC, day(3), 'Cliente ' + i]))));
  const n = (await admin(`select count(*)::int n from appointments where barber_id=$1 and starts_at=$2`, [B1, day(3)])).rows[0].n;
  report('200 clientes no mesmo horário: só 1 agendamento sai', r.ok === 1 && n === 1, { aceitos: r.ok, recusados: r.errors, no_banco: n });
}
// 1b) 150 clientes em horários que se sobrepõem (minuto a minuto, mesmo barbeiro)
{
  const r = await settle(Array.from({ length: 150 }, (_, i) =>
    as(client(1000 + i), (c) => c.query('select book_appointment($1,$2,$3,$4,$5)', [SHOP, B1, SVC, day(4, 10, 0) .replace('T13:00', `T13:${String(i % 60).padStart(2, '0')}`), 'C']))));
  const ov = (await admin(`select count(*)::int n from appointments a join appointments b on a.barber_id=b.barber_id and a.id<b.id
     and a.status not in ('cancelled','no_show') and b.status not in ('cancelled','no_show') and a.starts_at<b.ends_at and b.starts_at<a.ends_at`)).rows[0].n;
  report('150 clientes em horários sobrepostos: nenhum encavalado', ov === 0, { aceitos: r.ok, recusados: r.errors, sobrepostos: ov });
}
// 2) Cliente com plano de 4 usos toca 30 vezes ao mesmo tempo em dias diferentes (app)
{
  const me = client(5000);
  await as(me, (c) => c.query('select book_appointment($1,$2,$3,$4,$5)', [SHOP, B2, SVC, day(30), 'Plano'])); // cria o cliente
  const cid = (await admin(`select id from clients where phone_e164=$1`, ['+' + me.phone])).rows[0].id;
  await admin(`delete from appointments where client_id=$1`, [cid]);
  const sub = (await admin(`insert into subscriptions (shop_id, client_id, plan_id, period_start, period_end) values ($1,$2,$3,current_date,current_date+29) returning id`, [SHOP, cid, PLAN])).rows[0].id;
  const r = await settle(Array.from({ length: 30 }, (_, i) =>
    as(me, (c) => c.query('select book_appointment($1,$2,$3,$4,$5)', [SHOP, i % 2 ? B1 : B2, SVC, day(1 + (i % 25), 15 + (i % 3)), 'Plano']))));
  const u = (await admin(`select uses_in_period u, (select count(*)::int from appointments where subscription_id=s.id) n from subscriptions s where id=$1`, [sub])).rows[0];
  report('Plano de 4 usos, 30 toques ao mesmo tempo no app: no máximo 4 pelo plano', u.n <= 4 && u.u === u.n, { agendados: r.ok, pelo_plano: u.n, contador: u.u, erros: r.errors });
  globalThis.planClient = { cid, sub };
}
// 2b) Mesmo plano, mas duas recepcionistas marcam pelo PAINEL ao mesmo tempo (lógica do painel: lê usos, decide, grava)
{
  const cid2 = (await admin(`insert into clients (shop_id, phone_e164, name) values ($1,'+5511955550000','Plano Painel') returning id`, [SHOP])).rows[0].id;
  const sub = (await admin(`insert into subscriptions (shop_id, client_id, plan_id, period_start, period_end) values ($1,$2,$3,current_date,current_date+29) returning id`, [SHOP, cid2, PLAN])).rows[0].id;
  const panelCreate = (user, i) => as({ sub: user }, async (c) => {
    const s = (await c.query(`select id, uses_in_period from subscriptions where shop_id=$1 and client_id=$2 and cancelled_at is null`, [SHOP, cid2])).rows[0];
    const subId = s && s.uses_in_period < 4 ? s.id : null;
    await c.query(`insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, status, source, subscription_id, price)
      values ($1,$2,$3,$4,$5,$5::timestamptz + interval '40 min','confirmed','reception',$6,$7)`, [SHOP, i % 2 ? B1 : B2, cid2, SVC, day(2 + i, 18), subId, subId ? 0 : 50]);
  });
  const r = await settle(Array.from({ length: 12 }, (_, i) => panelCreate(i % 2 ? REC1 : REC2, i)));
  const u = (await admin(`select uses_in_period u, (select count(*)::int from appointments where subscription_id=s.id) n from subscriptions s where id=$1`, [sub])).rows[0];
  report('Plano de 4 usos, 12 marcações ao mesmo tempo pelo PAINEL: no máximo 4 pelo plano', u.n <= 4, { marcados: r.ok, pelo_plano: u.n, contador: u.u, erros: r.errors });
}
// 3) Estoque: produto com 50 unidades, 200 saídas de 1 ao mesmo tempo
{
  const it = (await admin(`insert into stock_items (shop_id, name, qty) values ($1,'Pomada',0) returning id`, [SHOP])).rows[0].id;
  await as({ sub: OWNER }, (c) => c.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ($1,$2,'in',50)`, [SHOP, it]));
  const r = await settle(Array.from({ length: 200 }, () =>
    as({ sub: OWNER }, (c) => c.query(`insert into stock_moves (shop_id, item_id, kind, qty, reason) values ($1,$2,'out',1,'uso')`, [SHOP, it]))));
  const s = (await admin(`select qty::int q, (select sum(delta)::int from stock_moves where item_id=i.id) d, (select count(*)::int from stock_moves where item_id=i.id and qty_after<0) neg from stock_items i where id=$1`, [it])).rows[0];
  report('Estoque com 50, 200 saídas ao mesmo tempo: sai 50, fica 0, nunca negativo', r.ok === 50 && s.q === 0 && s.d === 0 && s.neg === 0, { saidas_aceitas: r.ok, recusadas: r.errors, estoque_final: s.q, soma_movimentos: s.d });
}
// 3b) Estoque: entradas e saídas misturadas (100 entradas de 2, 150 saídas de 1)
{
  const it = (await admin(`insert into stock_items (shop_id, name, qty) values ($1,'Shampoo',0) returning id`, [SHOP])).rows[0].id;
  const ps = [];
  for (let i = 0; i < 100; i++) ps.push(as({ sub: OWNER }, (c) => c.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ($1,$2,'in',2)`, [SHOP, it])));
  for (let i = 0; i < 150; i++) ps.push(as({ sub: MGR }, (c) => c.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ($1,$2,'out',1)`, [SHOP, it])));
  const r = await settle(ps);
  const s = (await admin(`select qty::int q, (select sum(delta)::int from stock_moves where item_id=i.id) d from stock_items i where id=$1`, [it])).rows[0];
  report('Estoque: 100 entradas e 150 saídas misturadas: saldo bate com os movimentos', s.q === s.d && s.q >= 0 && r.ok + (r.errors.stock_not_enough || 0) === 250, { aceitos: r.ok, recusados: r.errors, estoque: s.q, soma_movimentos: s.d });
}
// 4) Caixa: 500 lançamentos ao mesmo tempo de 3 pessoas
{
  const r = await settle(Array.from({ length: 500 }, (_, i) =>
    as({ sub: [OWNER, MGR][i % 2] }, (c) => c.query(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ($1,$2,'x',$3,current_date)`, [SHOP, i % 2 ? 'in' : 'out', 10]))));
  const s = (await admin(`select count(*)::int n, sum(case when kind='in' then amount else -amount end)::int saldo from cash_entries where shop_id=$1 and kind in ('in','out')`, [SHOP])).rows[0];
  report('Caixa: 500 lançamentos ao mesmo tempo: nenhum perdido', s.n === 500 && r.ok === 500, { gravados: r.ok, no_banco: s.n, recusados: r.errors, saldo: s.saldo });
}
// 4b) Saldo de abertura do mês informado ao mesmo tempo em 2 telas (o painel apaga o antigo e grava o novo, em 2 pedidos)
{
  const setOpening = (user, v) => as({ sub: user }, (c) => c.query(`delete from cash_entries where shop_id=$1 and kind='opening' and on_date between date_trunc('month',current_date) and current_date+31`, [SHOP]))
    .then(() => as({ sub: user }, (c) => c.query(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ($1,'opening','Saldo inicial',$2,date_trunc('month',current_date))`, [SHOP, v])));
  await settle(Array.from({ length: 10 }, (_, i) => setOpening(i % 2 ? OWNER : MGR, 1000 + i)));
  const n = (await admin(`select count(*)::int n from cash_entries where shop_id=$1 and kind='opening'`, [SHOP])).rows[0].n;
  report('Saldo de abertura gravado em 10 telas ao mesmo tempo: fica só 1', n === 1, { saldos_de_abertura_no_mes: n });
}
// 5) Duas recepcionistas arrastam horários diferentes para o MESMO horário livre
{
  const mk = async (h) => (await admin(`insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at, status, source) values ($1,$2,$3,$4,$4::timestamptz+interval '40 min','confirmed','reception') returning id`, [SHOP, B2, SVC, day(60, h)])).rows[0].id;
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push(await mk(i));  // vários horários do dia
  const target = day(61, 9);
  const r = await settle(ids.map((id, i) => as({ sub: i % 2 ? REC1 : REC2 }, (c) => c.query(
    `update appointments set barber_id=$2, starts_at=$3, ends_at=$3::timestamptz+interval '40 min' where id=$1`, [id, B2, target]))));
  const n = (await admin(`select count(*)::int n from appointments where barber_id=$1 and starts_at=$2`, [B2, target])).rows[0].n;
  report('20 horários arrastados para o mesmo lugar ao mesmo tempo: só 1 fica', r.ok === 1 && n === 1, { movidos: r.ok, recusados: r.errors });
}
// 6) Faltas: 10 horários do mesmo cliente marcados como "não veio" ao mesmo tempo (o painel lê o contador e grava +1)
{
  const cid = (await admin(`insert into clients (shop_id, phone_e164, name) values ($1,'+5511944440000','Faltoso') returning id`, [SHOP])).rows[0].id;
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push((await admin(`insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at, status) values ($1,$2,$3,$4,$5,$5::timestamptz+interval '40 min','confirmed') returning id`, [SHOP, B1, cid, SVC, day(-20 + i, 12)])).rows[0].id);
  const mark = (id, user) => as({ sub: user }, (c) => c.query(`update appointments set status='no_show' where id=$1`, [id]));
  await settle(ids.map((id, i) => mark(id, i % 2 ? REC1 : REC2)));
  const n = (await admin(`select no_shows from clients where id=$1`, [cid])).rows[0].no_shows;
  report('10 faltas do mesmo cliente marcadas ao mesmo tempo: contador mostra 10', n === 10, { contador_de_faltas: n });
}
// 7) Cliente desmarca enquanto a recepção remarca o mesmo horário
{
  const me = client(7000);
  const id = (await as(me, (c) => c.query('select book_appointment($1,$2,$3,$4,$5) id', [SHOP, B1, SVC, day(20, 14), 'Desmarca']))).rows[0].id;
  const r = await settle([
    as(me, (c) => c.query('select cancel_my_appointment($1)', [id])),
    as({ sub: REC1 }, (c) => c.query(`update appointments set starts_at=$2, ends_at=$2::timestamptz+interval '40 min' where id=$1`, [id, day(20, 16)])),
  ]);
  const s = (await admin(`select status from appointments where id=$1`, [id])).rows[0].status;
  report('Cliente desmarca e recepção remarca ao mesmo tempo: sem erro de banco', Object.keys(r.errors).every((k) => !/deadlock|could not serialize/.test(k)), { status_final: s, ...r });
}

const fails = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - fails}/${results.length} passaram`);
await pool.end();
