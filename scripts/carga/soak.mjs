// Uso misto pesado: muitas pessoas usando o sistema ao mesmo tempo por alguns minutos, em 201 barbearias.
// Clientes agendando e desmarcando, recepção marcando e fechando horários, donos abrindo o Financeiro,
// estoque e caixa sendo lançados. Mede o tempo de resposta e conta os erros.
import pg from 'pg';
const DB = process.argv[2] || 'nav', USERS = +(process.argv[3] || 150), SECONDS = +(process.argv[4] || 120), THINK = +(process.argv[5] || 0);
const pool = new pg.Pool({ host: process.env.PGHOST || '/tmp/pg', port: +(process.env.PGPORT || 5433), user: process.env.PGUSER || 'postgres', database: DB, max: Math.min(USERS + 10, +(process.argv[6] || 250)) });
const uid = (i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;

async function as(claims, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role authenticated; set local statement_timeout = '8s'`); // limite do Supabase para quem está logado
    await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`, [claims.sub ?? '', JSON.stringify(claims)]);
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}
const shops = (await pool.query(`select s.id, s.slug, array_agg(distinct b.id) barbers, array_agg(distinct v.id) services,
  (select array_agg(phone_e164) from (select phone_e164 from clients where shop_id = s.id order by random() limit 300) x) phones,
  (select array_agg(id) from stock_items where shop_id = s.id) items, m.user_id owner
  from shops s join barbers b on b.shop_id = s.id join services v on v.shop_id = s.id join shop_members m on m.shop_id = s.id and m.role = 'owner'
  group by s.id, s.slug, m.user_id`)).rows;
const mega = shops.find((s) => s.slug === 'mega');
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const shopPick = () => (Math.random() < 0.3 ? mega : pick(shops));
const slot = () => { const d = new Date(Date.now() + (1 + Math.floor(Math.random() * 20)) * 86400000); d.setUTCHours(12 + Math.floor(Math.random() * 10), pick([0, 10, 20, 30, 40, 50]), 0, 0); return d; };

const stats = {}; const unexpected = {};
const EXPECTED = /slot_taken|booking_limit|plan_rule|stock_not_enough|exclusion constraint|cannot_cancel|cancel_too_late|slot_in_past/;
async function op(name, fn) {
  const t = performance.now();
  try { await fn(); } catch (e) {
    if (!EXPECTED.test(e.message)) { const k = `${name}: ${e.message.slice(0, 70)}`; unexpected[k] = (unexpected[k] || 0) + 1; }
  }
  (stats[name] ??= []).push(performance.now() - t);
}
const pages = async (c, sql, p) => { for (let off = 0; ; off += 1000) { const r = await c.query(`${sql} limit 1000 offset ${off}`, p); if (r.rowCount < 1000) return; } };

const actions = [
  [45, async () => { // cliente: vê horários livres e agenda
    const s = shopPick(), phone = pick(s.phones).slice(1), me = { sub: uid(500000 + Math.floor(Math.random() * 1e6)), phone };
    const from = new Date(); const to = new Date(+from + 7 * 86400000);
    await op('App: horários livres', () => as(me, (c) => c.query('select * from busy_slots($1,$2,$3)', [s.id, from, to])));
    await op('App: agendar', () => as(me, (c) => c.query('select book_appointment($1,$2,$3,$4,$5)', [s.id, pick(s.barbers), pick(s.services), slot(), 'Cliente'])));
    if (Math.random() < 0.3) await op('App: desmarcar', () => as(me, async (c) => {
      const r = await c.query(`select id from appointments where client_id in (select my_client_ids()) and starts_at > now() + interval '1 day' and status = 'confirmed' limit 1`);
      if (r.rowCount) await c.query('select cancel_my_appointment($1)', [r.rows[0].id]);
    }));
  }],
  [20, async () => { // recepção: abre a agenda do dia, marca um encaixe e fecha um horário
    const s = shopPick(), me = { sub: s.owner };
    await op('Painel: agenda do dia', () => as(me, (c) => c.query(`select a.*, (select row_to_json(x) from (select name, phone_e164 from clients where id = a.client_id) x) cl
      from appointments a where shop_id = $1 and starts_at < now() + interval '1 day' and ends_at > now() order by starts_at, id limit 1000`, [s.id])));
    await op('Painel: marcar horário', () => as(me, (c) => c.query(`insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at, status, source, walk_in_name)
      values ($1,$2,$3,$4,$4::timestamptz + interval '40 min','confirmed','reception','Encaixe')`, [s.id, pick(s.barbers), pick(s.services), slot()])));
    await op('Painel: concluir/faltou', () => as(me, (c) => c.query(`update appointments set status = $2 where id = (select id from appointments
      where shop_id = $1 and status = 'confirmed' and starts_at > now() + random() * interval '20 days' order by starts_at limit 1)`, [s.id, Math.random() < 0.8 ? 'done' : 'no_show'])));
  }],
  [+(process.env.REPORTS ?? 10), async () => { // dono: Financeiro do mês e painel inicial
    const s = Math.random() < 0.5 ? mega : pick(shops), me = { sub: s.owner };
    await op('Painel: financeiro do mês', () => as(me, async (c) => {
      await pages(c, `select id, barber_id, service_id, starts_at, price, subscription_id from appointments where shop_id = $1 and status = 'done'
        and starts_at >= date_trunc('month', now()) - interval '62 days' and starts_at < now() order by starts_at, id`, [s.id]);
      await pages(c, `select id, amount, method, paid_at from payments where shop_id = $1 and status = 'paid'
        and ((paid_at >= date_trunc('month', now()) - interval '62 days') or (paid_at is null and created_at >= date_trunc('month', now()) - interval '62 days')) order by created_at, id`, [s.id]);
    }));
    await op('Painel: lista de clientes', () => as(me, async (c) => {
      await pages(c, `select id, name, phone_e164 from clients where shop_id = $1 order by name, id`, [s.id]);
      await c.query('select client_list_stats($1)', [s.id]);
    }));
  }],
  [12, async () => { // estoque
    const s = shopPick(), me = { sub: s.owner };
    await op('Estoque: saída', () => as(me, (c) => c.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ($1,$2,'out',1)`, [s.id, pick(s.items)])));
  }],
  [13, async () => { // caixa
    const s = shopPick(), me = { sub: s.owner };
    await op('Caixa: lançamento', () => as(me, (c) => c.query(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ($1,$2,'x',10,current_date)`, [s.id, Math.random() < 0.5 ? 'in' : 'out'])));
    await op('Caixa: extrato do mês', () => as(me, (c) => c.query(`select * from cash_entries where shop_id = $1 and on_date >= date_trunc('month', now())::date order by on_date, created_at, id limit 1000`, [s.id])));
  }],
];
const total = actions.reduce((t, a) => t + a[0], 0);
const end = Date.now() + SECONDS * 1000;
const dl0 = (await pool.query(`select deadlocks from pg_stat_database where datname = current_database()`)).rows[0].deadlocks;
const a0 = (await pool.query(`select count(*)::int n from appointments`)).rows[0].n;
await Promise.all(Array.from({ length: USERS }, async () => {
  while (Date.now() < end) {
    let r = Math.random() * total;
    for (const [w, f] of actions) { if ((r -= w) < 0) { await f(); break; } }
    if (THINK) await new Promise((ok) => setTimeout(ok, THINK * (0.5 + Math.random())));
  }
}));
const dl = (await pool.query(`select deadlocks from pg_stat_database where datname = current_database()`)).rows[0].deadlocks - dl0;
const a1 = (await pool.query(`select count(*)::int n from appointments`)).rows[0].n;
const ov = (await pool.query(`select count(*)::int n from appointments a join appointments b on a.barber_id = b.barber_id and a.id < b.id
  and a.status not in ('cancelled','no_show') and b.status not in ('cancelled','no_show') and tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at)
  where a.starts_at > now() - interval '1 day' and b.starts_at > now() - interval '1 day'`)).rows[0].n;
const neg = (await pool.query(`select count(*)::int n from stock_items where qty < 0`)).rows[0].n;
const pct = (a, p) => Math.round(a[Math.min(a.length - 1, Math.floor(a.length * p))]);
let ops = 0;
console.log(`\n${USERS} pessoas ao mesmo tempo por ${SECONDS} s` + (THINK ? `, cada uma esperando ~${THINK / 1000} s entre uma ação e outra` : ', sem pausa nenhuma (teste de esforço máximo)'));
console.log('operação'.padEnd(30), 'vezes'.padStart(7), 'metade até'.padStart(11), '95% até'.padStart(9), 'pior'.padStart(8));
for (const [k, v] of Object.entries(stats)) {
  v.sort((a, b) => a - b); ops += v.length;
  console.log(k.padEnd(30), String(v.length).padStart(7), `${pct(v, 0.5)} ms`.padStart(11), `${pct(v, 0.95)} ms`.padStart(9), `${Math.round(v[v.length - 1])} ms`.padStart(8));
}
console.log(`\ntotal: ${ops} operações (${(ops / SECONDS).toFixed(0)} por segundo); horários novos gravados: ${a1 - a0}`);
console.log(`travamentos (deadlocks): ${dl}; horários encavalados: ${ov}; estoque negativo: ${neg}`);
console.log('erros inesperados:', Object.keys(unexpected).length ? unexpected : 'nenhum');
await pool.end();
