// Mede as consultas que as telas fazem, do jeito que o Supabase (PostgREST) faz: logado, com as regras de
// segurança por linha (RLS) ligadas e no máximo 1000 linhas por pedido.
import pg from 'pg';
const DB = process.argv[2] || 'nav';
const pool = new pg.Pool({ host: process.env.PGHOST || '/tmp/pg', port: +(process.env.PGPORT || 5433), user: process.env.PGUSER || 'postgres', database: DB, max: 20 });
const SHOP = '10000000-0000-0000-0000-000000000001';
const OWNER = { sub: '00000000-0000-0000-0000-000000000001' };

async function as(claims, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('set local role authenticated');
    await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`, [claims.sub ?? '', JSON.stringify(claims)]);
    return await fn(c);
  } finally { await c.query('rollback').catch(() => {}); c.release(); }
}
// lê todas as páginas de 1000 (como fetchAll do app); devolve linhas e quantos pedidos foram
async function pages(c, sql, params) {
  let n = 0, rows = 0;
  for (let off = 0; ; off += 1000) {
    const r = await c.query(`${sql} limit 1000 offset ${off}`, params); n++; rows += r.rowCount;
    if (r.rowCount < 1000) return { rows, requests: n };
  }
}
const tz = 'America/Sao_Paulo';
const { rows: [d] } = await pool.query(`select (date_trunc('day', now() at time zone $1) at time zone $1) d0,
  (date_trunc('month', now() at time zone $1) at time zone $1) m0, now() n,
  (select phone_e164 from clients where shop_id = $2 order by phone_e164 offset 777 limit 1) phone`, [tz, SHOP]);
const day0 = d.d0, day1 = new Date(+d.d0 + 86400000), week1 = new Date(+d.d0 + 7 * 86400000), m0 = d.m0, now = d.n;
const since = new Date(+m0 - 62 * 86400000);
const CLIENT = { sub: '00000000-0000-0000-0000-00000000c111', phone: d.phone.slice(1) };

const APPT_EMBED = `select a.id, a.barber_id, a.walk_in_name, a.starts_at, a.ends_at, a.status, a.price, a.subscription_id,
  (select row_to_json(x) from (select c.name, c.phone_e164 from clients c where c.id = a.client_id) x) clients
  from appointments a`;
const tests = {
  'Agenda do dia (painel)': (c) => pages(c, `${APPT_EMBED} where a.shop_id = $1 and a.starts_at < $3 and a.ends_at > $2 order by a.starts_at`, [SHOP, day0, day1]),
  'Agenda da semana (painel)': (c) => pages(c, `${APPT_EMBED} where a.shop_id = $1 and a.starts_at < $3 and a.ends_at > $2 order by a.starts_at`, [SHOP, day0, week1]),
  'Painel inicial: atendimentos do mês': (c) => pages(c, `${APPT_EMBED} where a.shop_id = $1 and a.starts_at < $3 and a.ends_at > $2 order by a.starts_at`, [SHOP, m0, now]),
  'Painel inicial: pagamentos do mês': (c) => pages(c, `select amount, appointment_id, paid_at, created_at from payments where shop_id = $1 and status = 'paid'
      and (paid_at >= $2 or (paid_at is null and created_at >= $2))`, [SHOP, m0]),
  'Painel inicial: planos ativos': (c) => pages(c, `select s.period_end, (select row_to_json(x) from (select name, phone_e164 from clients where id = s.client_id) x) clients
      from subscriptions s where s.shop_id = $1 and s.cancelled_at is null`, [SHOP]),
  'Painel inicial: total de clientes': (c) => c.query(`select count(*) from clients where shop_id = $1`, [SHOP]).then(() => ({ requests: 1 })),
  'Financeiro do mês: atendimentos': (c) => pages(c, `select id, barber_id, service_id, starts_at, price, subscription_id, client_id, walk_in_name from appointments
      where shop_id = $1 and status = 'done' and starts_at >= $2 and starts_at < $3 order by starts_at`, [SHOP, since, now]),
  'Financeiro do mês: pagamentos': (c) => pages(c, `select id, amount, method, subscription_id, appointment_id, paid_at, created_at from payments
      where shop_id = $1 and status = 'paid' and ((paid_at >= $2 and paid_at < $3) or (paid_at is null and created_at >= $2 and created_at < $3)) order by created_at`, [SHOP, since, now]),
  'Extrato do caixa (mês)': (c) => pages(c, `select id, kind, description, category, amount, on_date from cash_entries
      where shop_id = $1 and on_date >= $2::date and on_date <= $3::date order by on_date, created_at`, [SHOP, m0, now]),
  'Clientes: lista com histórico (todos os anos)': async (c) => {
    const a = await pages(c, `select id, name, phone_e164, created_at, preferred_barber_id, no_shows from clients where shop_id = $1 order by name`, [SHOP]);
    const b = await pages(c, `select client_id, barber_id, starts_at, status, price from appointments where shop_id = $1 and client_id is not null
      and status in ('done', 'no_show') order by starts_at`, [SHOP]);
    const p = await pages(c, `select client_id, amount from payments where shop_id = $1 and status = 'paid' and client_id is not null and appointment_id is null order by created_at`, [SHOP]);
    return { rows: a.rows + b.rows + p.rows, requests: a.requests + b.requests + p.requests };
  },
  'Clientes: lista com números calculados no banco (novo)': async (c) => {
    const a = await pages(c, `select id, name, phone_e164, created_at, preferred_barber_id, no_shows from clients where shop_id = $1 order by name, id`, [SHOP]);
    const r = await c.query(`select client_list_stats($1) j`, [SHOP]);
    return { rows: a.rows + r.rows[0].j.length, requests: a.requests + 1 };
  },
  'Busca de cliente pelo nome': (c) => pages(c, `select id, name, phone_e164 from clients where shop_id = $1 and (name ilike '%cliente 123%' or phone_e164 like '%123%') order by name`, [SHOP]),
  'Estoque: saídas de 200 dias': (c) => pages(c, `select * from stock_moves where shop_id = $1 and at >= now() - interval '200 days' order by at`, [SHOP]),
};
const clientTests = {
  'App do cliente: horários livres da semana': (c) => c.query(`select * from busy_slots($1, $2, $3)`, [SHOP, day0, week1]).then((r) => ({ rows: r.rowCount, requests: 1 })),
  'App do cliente: meus horários': (c) => pages(c, `select a.id, a.starts_at, a.status from appointments a
      where a.client_id = (select id from clients where shop_id = $1 and phone_e164 = $2) order by a.starts_at desc`, [SHOP, d.phone]),
  'App do cliente: meus pagamentos': (c) => pages(c, `select id, amount from payments where client_id = (select id from clients where shop_id = $1 and phone_e164 = $2)`, [SHOP, d.phone]),
};

const out = [];
async function run(name, claims, fn) {
  const times = []; let info;
  for (let i = 0; i < 5; i++) { const t = performance.now(); info = await as(claims, fn); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  const ms = Math.round(times[2]);
  // no Supabase cada pedido de 1000 linhas é uma ida e volta pela internet (~30-80 ms cada)
  out.push({ tela: name, linhas: info.rows ?? '-', pedidos: info.requests, ms_no_banco: ms });
  console.log(`${String(ms).padStart(6)} ms  ${String(info.requests).padStart(4)} pedido(s)  ${String(info.rows ?? '-').padStart(7)} linhas  ${name}`);
}
const only = process.argv[3] ? new RegExp(process.argv[3]) : null;
for (const [k, f] of Object.entries(tests)) if (!only || only.test(k)) await run(k, OWNER, f);
for (const [k, f] of Object.entries(clientTests)) if (!only || only.test(k)) await run(k, CLIENT, f);
const { rows: [s] } = await pool.query(`select (select count(*) from shops) shops, (select count(*) from appointments) appts,
  (select count(*) from appointments where shop_id = $1) appts_mega, (select count(*) from clients) clients, (select count(*) from payments) pays,
  pg_size_pretty(pg_database_size(current_database())) size`, [SHOP]);
console.log(JSON.stringify(s));
await pool.end();
