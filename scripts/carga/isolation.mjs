// Uma barbearia consegue ver ou mexer nos dados de outra? Testa todas as tabelas com donos, equipe e clientes,
// com 60 conexões ao mesmo tempo atacando barbearias alheias.
import pg from 'pg';
const pool = new pg.Pool({ host: process.env.PGHOST || '/tmp/pg', port: +(process.env.PGPORT || 5433), user: process.env.PGUSER || 'postgres', database: process.argv[2] || 'nav', max: 60 });
async function as(claims, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin'); await c.query('set local role authenticated');
    await c.query(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`, [claims.sub ?? '', JSON.stringify(claims)]);
    return await fn(c);
  } finally { await c.query('rollback').catch(() => {}); c.release(); }
}
const uid = (i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
const sid = (i) => `10000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
const tables = (await pool.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attname = 'shop_id' where n.nspname = 'public' and c.relkind = 'r' order by 1`)).rows.map((r) => r.relname);
const PUBLIC_READ = new Set(['plans', 'services', 'shop_features', 'style_looks', 'shop_partner_settings', 'plan_services']); // catálogo público do app

let leaks = 0, checks = 0;
const leak = (msg) => { leaks++; if (leaks < 20) console.log('VAZOU:', msg); };

// 1) donos de 60 barbearias, ao mesmo tempo, tentam ler/alterar/apagar/inserir na barbearia seguinte
async function attack(i) {
  const me = uid(i), other = sid(i === 201 ? 2 : i + 1);
  for (const t of tables) {
    await as({ sub: me }, async (c) => {
      checks++;
      const r = await c.query(`select count(*)::int n from ${t} where shop_id = $1`, [other]);
      if (r.rows[0].n > 0 && !PUBLIC_READ.has(t)) leak(`dono ${i} leu ${r.rows[0].n} linhas de ${t} da outra barbearia`);
      await c.query('savepoint s');
      const u = await c.query(`update ${t} set shop_id = shop_id where shop_id = $1`, [other]).catch(() => ({ rowCount: 0 }));
      if (u.rowCount > 0) leak(`dono ${i} alterou ${u.rowCount} linhas de ${t}`);
      await c.query('rollback to savepoint s');
      const d = await c.query(`delete from ${t} where shop_id = $1`, [other]).catch(() => ({ rowCount: 0 }));
      if (d.rowCount > 0) leak(`dono ${i} apagou ${d.rowCount} linhas de ${t}`);
      await c.query('rollback to savepoint s');
    });
  }
  // inserir na outra barbearia
  for (const [t, sql] of [
    ['clients', `insert into clients (shop_id, phone_e164, name) values ($1, '+5599999999999', 'Invasor')`],
    ['cash_entries', `insert into cash_entries (shop_id, kind, description, amount, on_date) values ($1, 'in', 'x', 1, current_date)`],
    ['expenses', `insert into expenses (shop_id, name, amount) values ($1, 'x', 1)`],
    ['stock_items', `insert into stock_items (shop_id, name) values ($1, 'x')`],
    ['appointments', `insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at) select $1, b.id, s.id, now() + interval '400 days', now() + interval '401 days' from barbers b, services s where b.shop_id = $1 and s.shop_id = $1 limit 1`],
    ['payments', `insert into payments (shop_id, amount, method, status) values ($1, 1, 'pix', 'paid')`],
  ]) {
    checks++;
    const ok = await as({ sub: me }, (c) => c.query(sql, [other]).then((r) => r.rowCount > 0, () => false));
    if (ok) leak(`dono ${i} inseriu em ${t} da outra barbearia`);
  }
  // usar o próprio barbeiro/serviço dentro de outra barbearia (mistura de dados)
  checks++;
  const mix = await as({ sub: me }, (c) => c.query(`insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at)
    select $2, b.id, s.id, now() + interval '500 days', now() + interval '500 days 40 min' from barbers b, services s where b.shop_id = $1 and s.shop_id = $1 limit 1`, [sid(i), other])
    .then((r) => r.rowCount > 0, () => false));
  if (mix) leak(`dono ${i} criou horário na outra barbearia com o próprio barbeiro`);
  // ligar, na própria barbearia, barbeiro / serviço / cliente de outra (códigos conhecidos pelo app público)
  const ids = (await pool.query(`select (select id from barbers where shop_id = $1 limit 1) b, (select id from services where shop_id = $1 limit 1) s,
    (select id from clients where shop_id = $1 limit 1) c, (select id from barbers where shop_id = $2 limit 1) mb, (select id from services where shop_id = $2 limit 1) ms`, [other, sid(i)])).rows[0];
  for (const [what, b, s, c] of [['barbeiro', ids.b, ids.ms, null], ['serviço', ids.mb, ids.s, null], ['cliente', ids.mb, ids.ms, ids.c]]) {
    checks++;
    const ok = await as({ sub: me }, (cx) => cx.query(`insert into appointments (shop_id, barber_id, service_id, client_id, starts_at, ends_at)
      values ($1, $2, $3, $4, now() + interval '600 days' + $5 * interval '1 hour', now() + interval '600 days 40 min' + $5 * interval '1 hour')`, [sid(i), b, s, c, i])
      .then((r) => r.rowCount > 0, () => false));
    if (ok) leak(`dono ${i} ligou ${what} de outra barbearia num horário seu`);
  }
  // funções que recebem a barbearia
  for (const [name, sql] of [
    ['export_my_data', `select export_my_data($1) j`],
    ['client_list_stats', `select client_list_stats($1) j`],
    ['forget_client', `select forget_client($1, (select id from clients where shop_id = $1 limit 1))`],
    ['set_member_access', `select set_member_access($1, (select user_id from shop_members where shop_id = $1 limit 1), 'barber', null)`],
    ['remove_member', `select remove_member($1, (select user_id from shop_members where shop_id = $1 limit 1))`],
  ]) {
    checks++;
    const r = await as({ sub: me }, (c) => c.query(sql, [other]).then((x) => x.rows[0], (e) => ({ err: e.message })));
    const j = r?.j;
    if (!r?.err && name === 'client_list_stats' && Array.isArray(j) && j.length) leak(`dono ${i}: ${name} devolveu ${j.length} clientes da outra`);
    else if (!r?.err && name !== 'client_list_stats' && name !== 'export_my_data') leak(`dono ${i}: ${name} funcionou na outra barbearia`);
    else if (!r?.err && name === 'export_my_data' && j && JSON.stringify(j).length > 50) leak(`dono ${i}: export_my_data devolveu dados da outra`);
  }
}
const t0 = Date.now();
await Promise.all(Array.from({ length: 60 }, (_, k) => attack(2 + k)));
console.log(`donos: ${checks} tentativas em ${tables.length} tabelas, ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// 2) equipe com nível menor e cliente
const mega = sid(1);
await pool.query(`insert into auth.users values ('${uid(9001)}', '+5511999990001'), ('${uid(9002)}', '+5511999990002') on conflict do nothing;
  insert into shop_members (shop_id, user_id, role) values ('${mega}', '${uid(9001)}', 'reception'), ('${mega}', '${uid(9002)}', 'barber') on conflict do nothing;
  update barbers set user_id = '${uid(9002)}' where id = (select id from barbers where shop_id = '${mega}' order by sort limit 1);`);
const count = (claims, sql) => as(claims, (c) => c.query(sql, sql.includes('$1') ? [mega] : []).then((r) => r.rows[0].n));
const tests = [
  ['recepção não vê o caixa', { sub: uid(9001) }, `select count(*)::int n from cash_entries where shop_id = $1`, (n) => n === 0],
  ['recepção não vê despesas', { sub: uid(9001) }, `select count(*)::int n from expenses where shop_id = $1`, (n) => n === 0],
  ['recepção não vê estoque', { sub: uid(9001) }, `select count(*)::int n from stock_moves where shop_id = $1`, (n) => n === 0],
  ['recepção vê a agenda de todos', { sub: uid(9001) }, `select count(distinct barber_id)::int n from appointments where shop_id = $1`, (n) => n === 20],
  ['barbeiro vê só a própria agenda', { sub: uid(9002) }, `select count(distinct barber_id)::int n from appointments where shop_id = $1`, (n) => n === 1],
  ['barbeiro não vê o caixa', { sub: uid(9002) }, `select count(*)::int n from cash_entries where shop_id = $1`, (n) => n === 0],
];
const { rows: [cl] } = await pool.query(`select phone_e164, id from clients where shop_id = $1 offset 500 limit 1`, [mega]);
const me = { sub: uid(9100), phone: cl.phone_e164.slice(1) };
tests.push(['cliente vê só os próprios horários', me, `select count(*)::int n from appointments where client_id <> '${cl.id}'`, (n) => n === 0]);
tests.push(['cliente vê só o próprio cadastro', me, `select count(*)::int n from clients where id <> '${cl.id}'`, (n) => n === 0]);
tests.push(['cliente vê só os próprios pagamentos', me, `select count(*)::int n from payments where client_id is distinct from '${cl.id}'`, (n) => n === 0]);
tests.push(['cliente não vê o caixa', me, `select count(*)::int n from cash_entries`, (n) => n === 0]);
tests.push(['visitante sem login não vê clientes', { role: 'anon' }, `select count(*)::int n from clients`, (n) => n === 0]);
for (const [name, claims, sql, ok] of tests) {
  checks++;
  const n = claims.role === 'anon'
    ? await (async () => { const c = await pool.connect(); try { await c.query('begin; set local role anon'); return (await c.query(sql)).rows[0].n; } finally { await c.query('rollback'); c.release(); } })()
    : await count(claims, sql);
  if (!ok(n)) leak(`${name}: ${n}`); else console.log('✓', name, `(${n})`);
}
console.log(`\n${checks} tentativas, ${leaks} vazamento(s)`);
await pool.end();
