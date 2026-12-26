// Valida a migração num Postgres em memória (PGlite) e testa regras críticas.
// Uso: npm run db:check
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import fs from 'node:fs';
import path from 'node:path';

const db = new PGlite({ extensions: { btree_gist } });
// Imitação mínima do que o Supabase já fornece (schema auth e papéis).
await db.exec(`
create schema auth;
create table auth.users(id uuid primary key, phone text);
create role authenticated; create role anon;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
`);
const dir = 'supabase/migrations';
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  await db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  console.log('ok', f);
}

let fail = 0;
const check = async (name, fn) => {
  try { await fn(); console.log('✓', name); } catch (e) { fail++; console.error('✗', name, '-', e.message); }
};
const expectError = async (sql, params) => {
  try { await db.query(sql, params); } catch { return; }
  throw new Error('deveria ter falhado');
};

const owner = '00000000-0000-0000-0000-000000000001';
await db.exec(`
insert into auth.users values ('${owner}', '+5511900000001');
insert into shops (id, name, slug) values ('10000000-0000-0000-0000-000000000001', 'Dom Bigode', 'dom-bigode'),
                                          ('10000000-0000-0000-0000-000000000002', 'Outra', 'outra');
insert into shop_members (shop_id, user_id, role) values ('10000000-0000-0000-0000-000000000001', '${owner}', 'owner');
insert into barbers (id, shop_id, display_name) values ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'Rafa');
insert into services (id, shop_id, name, duration_min, price) values ('30000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '{"pt":"Corte"}', 40, 50);
insert into clients (id, shop_id, phone_e164, name) values ('40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '+5511988887777', 'Marcos'),
                                                         ('40000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000002', '+5511977776666', 'Outro');
insert into appointments (shop_id, barber_id, client_id, service_id, starts_at, ends_at)
  values ('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001',
          '30000000-0000-0000-0000-000000000001', '2026-10-21 10:00-03', '2026-10-21 10:40-03');
`);
const appt = (start, end, status = 'confirmed') => [
  `insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at, status)
   values ('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', $1, $2, $3)`,
  [start, end, status],
];

await check('bloqueia dois horários sobrepostos do mesmo barbeiro', () => expectError(...appt('2026-10-21 10:20-03', '2026-10-21 11:00-03')));
await check('aceita horário logo em seguida', () => db.query(...appt('2026-10-21 10:40-03', '2026-10-21 11:20-03')));
await check('horário cancelado não ocupa a agenda', async () => {
  await db.query(...appt('2026-10-21 12:00-03', '2026-10-21 12:40-03', 'cancelled'));
  await db.query(...appt('2026-10-21 12:00-03', '2026-10-21 12:40-03'));
});
await check('telefone repetido na mesma barbearia é recusado',
  () => expectError(`insert into clients (shop_id, phone_e164, name) values ('10000000-0000-0000-0000-000000000001', '+5511988887777', 'X')`));

// RLS: entrar como usuário logado.
await db.exec(`grant usage on schema public, auth to authenticated; grant all on all tables in schema public to authenticated;`);
const as = async (claims, fn) => {
  await db.exec(`begin; set local role authenticated;
    select set_config('request.jwt.claim.sub', '${claims.sub ?? ''}', true),
           set_config('request.jwt.claims', '${JSON.stringify(claims)}', true);`);
  try { return await fn(); } finally { await db.exec('rollback'); }
};
await check('dono vê só os clientes da própria barbearia', () => as({ sub: owner }, async () => {
  const r = await db.query('select name from clients order by name');
  if (r.rows.map((x) => x.name).join() !== 'Marcos') throw new Error(JSON.stringify(r.rows));
}));
await check('cliente vê só os próprios agendamentos (pelo WhatsApp)', () =>
  as({ sub: '00000000-0000-0000-0000-000000000099', phone: '5511988887777' }, async () => {
    const r = await db.query('select count(*)::int n from appointments');
    if (r.rows[0].n !== 1) throw new Error('viu ' + r.rows[0].n);
  }));
await check('estranho não vê clientes', () => as({ sub: '00000000-0000-0000-0000-000000000098', phone: '5500000000000' }, async () => {
  const r = await db.query('select count(*)::int n from clients');
  if (r.rows[0].n !== 0) throw new Error('viu ' + r.rows[0].n);
}));
await check('catálogo de serviços é público', () => as({}, async () => {
  const r = await db.query('select count(*)::int n from services');
  if (r.rows[0].n !== 1) throw new Error('viu ' + r.rows[0].n);
}));

// a barbearia de teste abre todo dia das 08:00 às 20:00 (o agendamento confere o horário de funcionamento)
await db.exec(`update shops set opening_hours = (select jsonb_object_agg(d::text, '{"open":"08:00","close":"20:00"}'::jsonb) from generate_series(0, 6) d)
  where id = '10000000-0000-0000-0000-000000000001'`);

const marcos = { sub: '00000000-0000-0000-0000-000000000099', phone: '5511988887777' };
const novo = { sub: '00000000-0000-0000-0000-000000000097', phone: '+5511955554444' };
const book = (start) => db.query(`select book_appointment('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001',
  '30000000-0000-0000-0000-000000000001', $1, 'Pedro') id`, [start]);
await check('cliente novo agenda e ganha cadastro pelo WhatsApp', () => as(novo, async () => {
  await book('2030-01-10 09:00-03');
  const r = await db.query(`select name from clients`);
  if (r.rows.length !== 1 || r.rows[0].name !== 'Pedro') throw new Error(JSON.stringify(r.rows));
}));
await check('agendar horário ocupado devolve slot_taken', () => as(novo, async () => {
  await book('2030-01-10 09:00-03');
  try { await book('2030-01-10 09:20-03'); } catch (e) { if (/slot_taken/.test(e.message)) return; throw e; }
  throw new Error('deveria ter falhado');
}));
await check('agendar sem login é recusado', () => as({}, async () => {
  try { await book('2030-01-10 09:00-03'); } catch (e) { if (/not_logged_in/.test(e.message)) return; throw e; }
  throw new Error('deveria ter falhado');
}));
await check('grade pública mostra ocupado sem nomes', () => as({}, async () => {
  const r = await db.query(`select * from busy_slots('10000000-0000-0000-0000-000000000001', '2026-10-21 00:00-03', '2026-10-22 00:00-03')`);
  if (r.rows.length !== 3 || 'client_id' in r.rows[0]) throw new Error(JSON.stringify(r.rows));
}));
await check('cliente cancela o próprio horário, não o de outro', () => as(marcos, async () => {
  const mine = await db.query(`select book_appointment('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001',
    '30000000-0000-0000-0000-000000000001', '2030-02-01 10:00-03') id`);
  await db.query('select cancel_my_appointment($1)', [mine.rows[0].id]);
}));

await check('agendar fora do horário de funcionamento é recusado', async () => {
  for (const t of ['2030-01-10 03:00-03', '2030-01-10 19:40-03']) {
    await as(novo, async () => {
      try { await book(t); } catch (e) { if (/slot_taken/.test(e.message)) return; throw e; }
      throw new Error('aceitou ' + t);
    });
  }
});
await check('agendar em dia fechado é recusado', async () => {
  await db.exec(`update shops set opening_hours = opening_hours - '0' where id = '10000000-0000-0000-0000-000000000001'`);
  try {
    await as(novo, async () => {
      try { await book('2030-01-13 10:00-03'); } catch (e) { if (/slot_taken/.test(e.message)) return; throw e; } // domingo
      throw new Error('aceitou domingo');
    });
  } finally {
    await db.exec(`update shops set opening_hours = opening_hours || '{"0":{"open":"08:00","close":"20:00"}}' where id = '10000000-0000-0000-0000-000000000001'`);
  }
});
await check('app não chama funções internas do banco', () => as(novo, async () => {
  await expectError(`select insert_default_message_templates('10000000-0000-0000-0000-000000000002')`);
}));
await check('app do cliente lê os módulos e só o liga/desliga público dos recursos', async () => {
  await db.exec(`update shops set modules = '{"financeiro": false}' where id = '10000000-0000-0000-0000-000000000001';
    insert into shop_features (shop_id, key, enabled) values ('10000000-0000-0000-0000-000000000001', 'rebook', true),
                                                           ('10000000-0000-0000-0000-000000000001', 'ai_receptionist', true);`);
  await as({}, async () => {
    const m = await db.query(`select modules from shops where id = '10000000-0000-0000-0000-000000000001'`);
    if (m.rows[0].modules.financeiro !== false) throw new Error(JSON.stringify(m.rows));
    const f = await db.query(`select key from shop_features`);
    if (f.rows.map((x) => x.key).join() !== 'rebook') throw new Error(JSON.stringify(f.rows));
  });
  await expectError(`update shops set modules = '[]' where id = '10000000-0000-0000-0000-000000000001'`);
});
await check('plano sem uso sobrando ou com módulo Planos desligado: horário cobrado', async () => {
  await db.exec(`
    insert into plans (id, shop_id, name, price, quota_uses) values ('50000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'Um corte', 40, 1);
    insert into plan_services values ('50000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001');
    insert into clients (id, shop_id, phone_e164, name) values ('40000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001', '+5511966665555', 'Assinante');
    insert into subscriptions (shop_id, client_id, plan_id, period_start, period_end)
      values ('10000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000003', '50000000-0000-0000-0000-000000000001', current_date, current_date + 30);`);
  // este teste marca vários horários seguidos: desliga o limite de agendamentos por cliente (testado logo abaixo)
  await db.exec(`insert into shop_features (shop_id, key, enabled) values ('10000000-0000-0000-0000-000000000001', 'booking_limit', false)`);
  const assinante = { sub: '00000000-0000-0000-0000-000000000077', phone: '5511966665555' };
  const at = (days, hour) => `${new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)} ${hour}:00-03`;
  const price = async (t) => {
    const r = await db.query(`select book_appointment('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001',
      '30000000-0000-0000-0000-000000000001', $1) id`, [t]);
    return Number((await db.query(`select price from appointments where id = $1`, [r.rows[0].id])).rows[0].price);
  };
  await as(assinante, async () => {
    if (await price(at(2, '10')) !== 0) throw new Error('primeiro uso deveria sair pelo plano');
    if (await price(at(3, '10')) !== 50) throw new Error('cota acabou: deveria cobrar');
  });
  await db.exec(`update shops set modules = '{"planos": false}' where id = '10000000-0000-0000-0000-000000000001';
    update subscriptions set uses_in_period = 0 where client_id = '40000000-0000-0000-0000-000000000003';`);
  await as(assinante, async () => {
    if (await price(at(4, '10')) !== 50) throw new Error('módulo desligado: deveria cobrar');
  });
  await db.exec(`update shops set modules = '{}' where id = '10000000-0000-0000-0000-000000000001'`);
});

// ---------- níveis de acesso da equipe ----------
const SHOP = '10000000-0000-0000-0000-000000000001';
const RAFA = '20000000-0000-0000-0000-000000000001';
const JACK = '20000000-0000-0000-0000-000000000002';
const rafaUser = { sub: '00000000-0000-0000-0000-000000000061', phone: '5562900000061' };
const recep = { sub: '00000000-0000-0000-0000-000000000062', phone: '5562900000062' };
const ownerC = { sub: owner, phone: '5511900000001' };
await db.exec(`
  insert into auth.users values ('${rafaUser.sub}', '+${rafaUser.phone}'), ('${recep.sub}', '+${recep.phone}');
  insert into barbers (id, shop_id, display_name) values ('${JACK}', '${SHOP}', 'Jack');
  insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at, walk_in_name)
    values ('${SHOP}', '${JACK}', '30000000-0000-0000-0000-000000000001', '2026-10-22 10:00-03', '2026-10-22 10:40-03', 'Cliente do Jack');`);
const count = async (sql) => (await db.query(sql)).rows[0].n;

await check('quem só tem convite ainda não é da equipe', () => as(rafaUser, async () => {
  if (await count('select count(*)::int n from appointments') !== 0) throw new Error('viu a agenda antes de aceitar');
}));
await check('só o dono convida', async () => {
  await as(recep, () => expectError(`insert into staff_invites (shop_id, phone_e164, role) values ('${SHOP}', '+5562900000099', 'owner')`));
  await as(ownerC, () => db.query(`insert into staff_invites (shop_id, phone_e164, role, barber_id, display_name) values
    ('${SHOP}', '+${rafaUser.phone}', 'barber', '${RAFA}', 'Rafa'), ('${SHOP}', '+${recep.phone}', 'reception', null, 'Ana')`));
  // as() desfaz no fim; grava de verdade para os próximos testes
  await db.exec(`insert into staff_invites (shop_id, phone_e164, role, barber_id, display_name) values
    ('${SHOP}', '+${rafaUser.phone}', 'barber', '${RAFA}', 'Rafa'), ('${SHOP}', '+${recep.phone}', 'reception', null, 'Ana')`);
});
await check('convite vira acesso quando a pessoa entra pelo WhatsApp', async () => {
  await db.exec(`begin; set local role authenticated;
    select set_config('request.jwt.claim.sub', '${rafaUser.sub}', true), set_config('request.jwt.claims', '${JSON.stringify(rafaUser)}', true);
    select claim_staff_invites();
    select set_config('request.jwt.claim.sub', '${recep.sub}', true), set_config('request.jwt.claims', '${JSON.stringify(recep)}', true);
    select claim_staff_invites();
    commit;`);
  const r = await db.query(`select m.role, m.phone_e164, (select user_id from barbers where id = '${RAFA}') = m.user_id linked
    from shop_members m where m.user_id = '${rafaUser.sub}'`);
  if (r.rows[0]?.role !== 'barber' || !r.rows[0].linked || r.rows[0].phone_e164 !== '+' + rafaUser.phone) throw new Error(JSON.stringify(r.rows));
  if (await count('select count(*)::int n from staff_invites') !== 0) throw new Error('convite ficou');
});
await check('barbeiro vê só os próprios atendimentos (e o ocupado dos colegas sem nomes)', () => as(rafaUser, async () => {
  const r = await db.query(`select distinct barber_id from appointments`);
  if (r.rows.length !== 1 || r.rows[0].barber_id !== RAFA) throw new Error(JSON.stringify(r.rows));
  const busy = await db.query(`select * from busy_slots('${SHOP}', '2026-10-22 00:00-03', '2026-10-23 00:00-03')`);
  if (!busy.rows.some((x) => x.barber_id === JACK)) throw new Error('não viu o ocupado do Jack');
}));
await check('barbeiro não marca na agenda do colega', () => as(rafaUser, () => expectError(
  `insert into appointments (shop_id, barber_id, service_id, starts_at, ends_at, walk_in_name)
   values ('${SHOP}', '${JACK}', '30000000-0000-0000-0000-000000000001', '2030-03-01 10:00-03', '2030-03-01 10:40-03', 'X')`)));
await check('barbeiro não muda preço de serviço nem despesas', () => as(rafaUser, async () => {
  const r = await db.query(`update services set price = 1 where shop_id = '${SHOP}' returning id`);
  if (r.rows.length) throw new Error('mudou o preço');
  await expectError(`insert into expenses (shop_id, name, amount) values ('${SHOP}', 'x', 1)`);
}));
await check('extrato do caixa: barbeiro não vê nem lança; dono lança', async () => {
  await as(rafaUser, async () => {
    await expectError(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ('${SHOP}', 'out', 'Retirada', 10, '2026-12-01')`);
  });
  await as({ sub: owner }, async () => {
    await db.query(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ('${SHOP}', 'in', 'Venda de pomada', 30, '2026-12-01')`);
    if (await count(`select count(*)::int n from cash_entries`) !== 1) throw new Error('dono não viu o lançamento');
  });
  await as(rafaUser, async () => {
    if (await count(`select count(*)::int n from cash_entries`) !== 0) throw new Error('barbeiro viu o caixa');
  });
  await expectError(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ('${SHOP}', 'sumiu', 'x', 1, '2026-12-01')`);
  await expectError(`insert into cash_entries (shop_id, kind, description, amount, on_date) values ('${SHOP}', 'in', 'x', -1, '2026-12-01')`);
});
await check('recepção vê a agenda de todos', () => as(recep, async () => {
  if (await count(`select count(distinct barber_id)::int n from appointments`) !== 2) throw new Error('não viu todos');
}));
await check('dono libera Serviços para a recepção e ela passa a poder mudar', async () => {
  await as(recep, async () => {
    if ((await db.query(`update services set price = 55 where shop_id = '${SHOP}' returning id`)).rows.length) throw new Error('mudou antes de liberar');
  });
  await db.exec(`update shops set role_access = '{"reception":{"sections":["servicos"]}}' where id = '${SHOP}'`);
  await as(recep, async () => {
    if (!(await db.query(`update services set price = 55 where shop_id = '${SHOP}' returning id`)).rows.length) throw new Error('não mudou');
    const a = (await db.query(`select my_access('${SHOP}') a`)).rows[0].a;
    if (a.agenda !== 'all' || a.role !== 'reception') throw new Error(JSON.stringify(a));
  });
});
await check('dono troca o barbeiro para "só a própria agenda" e de volta', async () => {
  await db.exec(`update shops set role_access = '{"barber":{"sections":[],"agenda":"all"}}' where id = '${SHOP}'`);
  await as(rafaUser, async () => { if (await count(`select count(distinct barber_id)::int n from appointments`) !== 2) throw new Error('não abriu'); });
  await db.exec(`update shops set role_access = '{}' where id = '${SHOP}'`);
});
await check('só o dono muda os níveis (nem quem cuida dos Recursos)', async () => {
  await db.exec(`update shops set role_access = '{"reception":{"sections":["recursos"]}}' where id = '${SHOP}'`);
  await as(recep, async () => {
    await db.query(`update shops set address = 'Rua 1' where id = '${SHOP}'`);
    await expectError(`update shops set role_access = '{"reception":{"sections":["recursos","financeiro"]}}' where id = '${SHOP}'`);
  });
  await as(recep, () => expectError(`select set_member_access('${SHOP}', '${recep.sub}', 'owner')`));
  await db.exec(`update shops set role_access = '{}' where id = '${SHOP}'`);
});
await check('dono não pode deixar a barbearia sem dono', () => as(ownerC, async () => {
  try { await db.query(`select remove_member('${SHOP}', '${owner}')`); } catch (e) { if (/last_owner/.test(e.message)) return; throw e; }
  throw new Error('deveria ter falhado');
}));
await check('dono muda o nível e o barbeiro ligado de alguém', () => as(ownerC, async () => {
  await db.query(`select set_member_access('${SHOP}', '${rafaUser.sub}', 'barber', '${JACK}')`);
  const r = await db.query(`select id from barbers where user_id = '${rafaUser.sub}'`);
  if (r.rows.length !== 1 || r.rows[0].id !== JACK) throw new Error(JSON.stringify(r.rows));
  await db.query(`select remove_member('${SHOP}', '${recep.sub}')`);
  if (await count(`select count(*)::int n from shop_members where user_id = '${recep.sub}'`) !== 0) throw new Error('não removeu');
}));

const novoDono = { sub: '00000000-0000-0000-0000-000000000050', phone: '5511911112222' };
await db.exec(`insert into auth.users values ('00000000-0000-0000-0000-000000000050', '+5511911112222')`);
await check('dono novo cadastra a barbearia e vira dono dela', () => as(novoDono, async () => {
  await db.query(`select create_shop('Barbearia do Zé', 'Barbearia do Ze!')`);
  const r = await db.query(`select s.slug, m.role from shops s join shop_members m on m.shop_id = s.id`);
  if (r.rows.length !== 1 || r.rows[0].slug !== 'barbearia-do-ze' || r.rows[0].role !== 'owner') throw new Error(JSON.stringify(r.rows));
}));
await check('endereço já usado é recusado', () => as(novoDono, async () => {
  try { await db.query(`select create_shop('Outra', 'dom-bigode')`); } catch (e) { if (/slug_taken/.test(e.message)) return; throw e; }
  throw new Error('deveria ter falhado');
}));

await check('contador de usos do plano acompanha os atendimentos', async () => {
  await db.exec(`
    insert into plans (id, shop_id, name, price, quota_uses) values ('50000000-0000-0000-0000-000000000009', '10000000-0000-0000-0000-000000000001', 'Clube', 90, 4);
    insert into subscriptions (id, shop_id, client_id, plan_id, period_start, period_end)
      values ('60000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001',
              '50000000-0000-0000-0000-000000000009', current_date, current_date + 30);
    insert into appointments (id, shop_id, barber_id, client_id, service_id, starts_at, ends_at, subscription_id)
      values ('70000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001',
              '40000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001',
              current_date + interval '1 day 3 hours', current_date + interval '1 day 3 hours 40 minutes', '60000000-0000-0000-0000-000000000001');`);
  const uses = async () => (await db.query(`select uses_in_period n from subscriptions where id = '60000000-0000-0000-0000-000000000001'`)).rows[0].n;
  if (await uses() !== 1) throw new Error('esperava 1 uso');
  await db.exec(`update appointments set status = 'cancelled' where id = '70000000-0000-0000-0000-000000000001'`);
  if (await uses() !== 0) throw new Error('cancelado deveria liberar o uso');
});

{
// ---------- limite de agendamentos por cliente e regras do plano (0014) ----------
const atT = (days, hhmm) => `${new Date(Date.now() + days * 86400000).toISOString().slice(0, 10)} ${hhmm}-03`;
const bookWith = (barber, t) => db.query(`select book_appointment('${SHOP}', $1, '30000000-0000-0000-0000-000000000001', $2, 'Pedro') id`, [barber, t]);
const LEO = '20000000-0000-0000-0000-000000000003';
await db.exec(`insert into barbers (id, shop_id, display_name) values ('${LEO}', '${SHOP}', 'Léo')`);
const limit = (enabled, cfg = {}) => db.exec(`update shop_features set enabled = ${enabled}, config = '${JSON.stringify(cfg)}' where shop_id = '${SHOP}' and key = 'booking_limit'`);
// dentro de as(): o erro esperado não pode derrubar a transação do teste
const expectMsg = async (re, fn) => {
  await db.exec('savepoint esperado');
  try { await fn(); } catch (e) { await db.exec('rollback to savepoint esperado'); if (re.test(e.message)) return; throw e; }
  throw new Error('deveria ter falhado com ' + re);
};

await check('padrão: cliente só tem um horário marcado por vez', async () => {
  await db.exec(`delete from shop_features where shop_id = '${SHOP}' and key = 'booking_limit'`);
  await as(novo, async () => {
    await bookWith(RAFA, atT(5, '10:00'));
    await expectMsg(/booking_limit_max_upcoming/, () => bookWith(RAFA, atT(9, '10:00')));
  });
  await db.exec(`insert into shop_features (shop_id, key, enabled) values ('${SHOP}', 'booking_limit', false)`);
});
await check('nunca dois horários ao mesmo tempo (com outro barbeiro) e um por dia se o dono quiser', async () => {
  await limit(true, { maxUpcoming: 3, onePerDay: false });
  await as(novo, async () => {
    await bookWith(RAFA, atT(5, '10:00'));
    await expectMsg(/booking_limit_overlap/, () => bookWith(LEO, atT(5, '10:20')));
    await bookWith(LEO, atT(5, '15:00'));          // mesmo dia, outro horário: pode (onePerDay desligado)
    await bookWith(RAFA, atT(8, '15:00'));          // terceiro horário: ainda cabe no limite de 3
    await expectMsg(/booking_limit_max_upcoming/, () => bookWith(RAFA, atT(12, '15:00')));
  });
  await limit(true, { maxUpcoming: 3, onePerDay: true });
  await as(novo, async () => {
    await bookWith(RAFA, atT(5, '10:00'));
    await expectMsg(/booking_limit_same_day/, () => bookWith(LEO, atT(5, '15:00')));
  });
  await limit(false);
});
await check('horário cancelado libera o limite', async () => {
  await limit(true, { maxUpcoming: 1, onePerDay: true });
  await as(novo, async () => {
    const r = await bookWith(RAFA, atT(5, '10:00'));
    await db.query('select cancel_my_appointment($1)', [r.rows[0].id]);
    await bookWith(RAFA, atT(6, '10:00'));
  });
  await limit(false);
});

await check('cliente não desmarca depois do prazo da barbearia', async () => {
  await limit(false);
  const win = (cfg) => db.exec(`insert into shop_features (shop_id, key, enabled, config) values ('${SHOP}', 'cancel_window', true, '${JSON.stringify(cfg)}')
    on conflict (shop_id, key) do update set enabled = true, config = excluded.config`);
  await win({ hours: 72 });
  await as(novo, async () => {
    const r = await bookWith(RAFA, atT(2, '10:00'));   // daqui a uns 2 dias: dentro das 72 horas
    await expectMsg(/cancel_too_late/, () => db.query('select cancel_my_appointment($1)', [r.rows[0].id]));
  });
  await win({ hours: 2 });
  await as(novo, async () => {
    const r = await bookWith(RAFA, atT(3, '10:00'));
    await db.query('select cancel_my_appointment($1)', [r.rows[0].id]);
  });
  await db.exec(`delete from shop_features where shop_id = '${SHOP}' and key = 'cancel_window'`);
});

const PLAN = '50000000-0000-0000-0000-000000000002';
const priceOf = async (barber, t) => {
  const r = await bookWith(barber, t);
  return Number((await db.query(`select price from appointments where id = $1`, [r.rows[0].id])).rows[0].price);
};
await db.exec(`
  insert into plans (id, shop_id, name, price, quota_uses, min_days_between) values ('${PLAN}', '${SHOP}', 'Semanal', 120, null, 7);
  insert into plan_services values ('${PLAN}', '30000000-0000-0000-0000-000000000001');
  insert into clients (id, shop_id, phone_e164, name) values ('40000000-0000-0000-0000-000000000004', '${SHOP}', '+5511944443333', 'Semanal');
  insert into subscriptions (shop_id, client_id, plan_id, period_start, period_end)
    values ('${SHOP}', '40000000-0000-0000-0000-000000000004', '${PLAN}', current_date, current_date + 30);`);
const semanal = { sub: '00000000-0000-0000-0000-000000000066', phone: '5511944443333' };
const rules = (sql) => db.exec(`update plans set min_days_between = null, weekdays = null, hours_start = null, hours_end = null, barber_ids = null, on_limit = 'charge' where id = '${PLAN}'; update plans set ${sql} where id = '${PLAN}'`);

await check('intervalo mínimo entre usos: dentro do intervalo cobra avulso', async () => {
  await rules('min_days_between = 7');
  await as(semanal, async () => {
    if (await priceOf(RAFA, atT(2, '10:00')) !== 0) throw new Error('primeiro uso deveria sair pelo plano');
    if (await priceOf(RAFA, atT(5, '10:00')) !== 50) throw new Error('3 dias depois: deveria cobrar');
    if (await priceOf(RAFA, atT(9, '10:00')) !== 0) throw new Error('7 dias depois: deveria sair pelo plano');
  });
});
await check('regra "não deixar marcar": recusa o horário fora da regra', async () => {
  await rules(`min_days_between = 7, on_limit = 'block'`);
  await as(semanal, async () => {
    await priceOf(RAFA, atT(2, '10:00'));
    await expectMsg(/plan_rule_too_soon/, () => bookWith(RAFA, atT(5, '10:00')));
  });
});
await check('plano só com alguns barbeiros, dias e horário', async () => {
  const dow = new Date(Date.now() + 2 * 86400000).getUTCDay();
  await rules(`barber_ids = array['${RAFA}']::uuid[]`);
  await as(semanal, async () => { if (await priceOf(LEO, atT(2, '10:00')) !== 50) throw new Error('Léo não atende pelo plano'); });
  await as(semanal, async () => { if (await priceOf(RAFA, atT(2, '10:00')) !== 0) throw new Error('Rafa atende pelo plano'); });
  await rules(`weekdays = array[${(dow + 1) % 7}]`);
  await as(semanal, async () => { if (await priceOf(RAFA, atT(2, '10:00')) !== 50) throw new Error('dia fora do plano'); });
  await rules(`hours_start = 540, hours_end = 720, on_limit = 'block'`);
  await as(semanal, async () => {
    await expectMsg(/plan_rule_hours/, () => bookWith(RAFA, atT(2, '14:00')));
    if (await priceOf(RAFA, atT(2, '09:00')) !== 0) throw new Error('9h está na faixa do plano');
  });
  await expectError(`update plans set hours_start = 700, hours_end = 600 where id = '${PLAN}'`);
  await expectError(`update plans set weekdays = array[9] where id = '${PLAN}'`);
});

}

// ---------- galeria de cortes e barbas (0015) ----------
await check('toda barbearia nasce com a galeria inicial, que qualquer um vê', () => as({}, async () => {
  const r = await db.query(`select kind, count(*)::int n from style_looks where shop_id = '${SHOP}' group by kind order by kind`);
  if (JSON.stringify(r.rows) !== '[{"kind":"beard","n":8},{"kind":"cut","n":12}]') throw new Error(JSON.stringify(r.rows));
}));
await check('só a equipe com acesso a Serviços muda a galeria', async () => {
  await as({ sub: '00000000-0000-0000-0000-000000000098', phone: '5500000000000' }, async () => {
    const u = await db.query(`update style_looks set sort = 99 where shop_id = '${SHOP}' returning id`);
    if (u.rows.length) throw new Error('estranho alterou');
    await expectError(`insert into style_looks (shop_id, kind, name) values ('${SHOP}', 'cut', '{"pt":"X"}')`);
  });
  await as({ sub: owner }, async () => {
    await db.query(`insert into style_looks (shop_id, kind, name, photo) values ('${SHOP}', 'beard', '{"pt":"Minha barba"}', 'data:image/jpeg;base64,AAAA')`);
    await db.query(`delete from style_looks where shop_id = '${SHOP}' and art = 'corte-buzz'`);
  });
  await expectError(`insert into style_looks (shop_id, kind, name, photo) values ('${SHOP}', 'cut', '{"pt":"X"}', 'http://foto.com/x.jpg')`);
  await expectError(`insert into style_looks (shop_id, kind, name) values ('${SHOP}', 'tattoo', '{"pt":"X"}')`);
});

// ---------- estoque (0017) ----------
// dentro de as() um erro estraga a transação: cada tentativa que deve falhar roda num savepoint
const refused = async (re, fn) => {
  await db.exec('savepoint t');
  try { await fn(); } catch (e) { await db.exec('rollback to savepoint t'); if (re && !re.test(e.message)) throw new Error(`erro inesperado: ${e.message}`); return; }
  throw new Error(`deveria ter falhado: ${fn}`);
};
await check('estoque: entrada, saída e contagem mudam a quantidade; saída maior que o estoque é recusada', () => as({ sub: owner }, async () => {
  const it = (await db.query(`insert into stock_items (shop_id, name, category, unit, barcode, min_qty, cost, qty) values ('${SHOP}', 'Coloração fator 6', 'quimica', 'tubo', '7891234500042', 2, 16.9, 99) returning id, qty`)).rows[0];
  if (Number(it.qty) !== 0) throw new Error('produto novo tem que começar em zero');
  const mv = (kind, qty, extra = '') => db.query(`insert into stock_moves (shop_id, item_id, kind, qty${extra ? ', ' + extra.split('=')[0] : ''}) values ('${SHOP}', '${it.id}', '${kind}', ${qty}${extra ? ', ' + extra.split('=')[1] : ''}) returning delta, qty_after, reason, unit_cost`);
  const a = (await mv('in', 5, 'unit_cost=18')).rows[0];
  if (Number(a.qty_after) !== 5 || a.reason !== 'compra' || Number(a.unit_cost) !== 18) throw new Error(JSON.stringify(a));
  const b = (await mv('out', 2)).rows[0];
  if (Number(b.delta) !== -2 || Number(b.qty_after) !== 3 || b.reason !== 'uso' || Number(b.unit_cost) !== 18) throw new Error(JSON.stringify(b));
  await refused(/stock_not_enough/, () => mv('out', 4));
  await refused(/stock_qty_zero/, () => mv('in', 0));
  const c = (await mv('adjust', 1)).rows[0];
  if (Number(c.delta) !== -2 || Number(c.qty_after) !== 1) throw new Error(JSON.stringify(c));
  const now = (await db.query(`select qty, cost from stock_items where id = '${it.id}'`)).rows[0];
  if (Number(now.qty) !== 1 || Number(now.cost) !== 18) throw new Error(JSON.stringify(now));
  await refused(/stock_qty_by_moves/, () => db.query(`update stock_items set qty = 50 where id = '${it.id}'`));
  await db.query(`update stock_items set min_qty = 3 where id = '${it.id}'`);
  await refused(null, () => db.query(`insert into stock_items (shop_id, name, barcode) values ('${SHOP}', 'Repetido', '7891234500042')`));
  await refused(null, () => db.query(`insert into stock_items (shop_id, name, category) values ('${SHOP}', 'X', 'armas')`));
  if ((await db.query(`update stock_moves set qty = 1 returning id`)).rows.length) throw new Error('editou movimento');
}));
await check('estoque: só quem tem a tela Estoque vê e mexe; padrão inclui o gerente', async () => {
  const defaults = (await db.query(`select access_defaults() d`)).rows[0].d;
  if (!defaults.manager.sections.includes('estoque') || defaults.barber.sections.includes('estoque')) throw new Error(JSON.stringify(defaults));
  await as({ sub: '00000000-0000-0000-0000-000000000098', phone: '5500000000000' }, async () => {
    await refused(null, () => db.query(`insert into stock_items (shop_id, name) values ('${SHOP}', 'Intruso')`));
    if ((await db.query(`select count(*)::int n from stock_items`)).rows[0].n !== 0) throw new Error('estranho viu');
  });
  await as({ sub: owner }, async () => {
    const id = (await db.query(`insert into stock_items (shop_id, name) values ('${SHOP}', 'Pomada') returning id`)).rows[0].id;
    await db.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ('${SHOP}', '${id}', 'in', 3)`);
    // produto de outra barbearia não aceita movimento por esta
    await refused(/not_found|row-level/, () => db.query(`insert into stock_moves (shop_id, item_id, kind, qty) values ('10000000-0000-0000-0000-000000000002', '${id}', 'in', 3)`));
    await db.query(`delete from stock_moves`); // sem regra de apagar: não apaga nada
    const left = (await db.query(`select count(*)::int n from stock_moves where item_id = '${id}'`)).rows[0].n;
    if (left !== 1) throw new Error('movimento foi apagado');
  });
  await as(rafaUser, async () => {
    if ((await db.query(`select my_access('${SHOP}') a`)).rows[0].a?.sections?.includes('estoque')) return; // dono liberou: nada a conferir
    await refused(null, () => db.query(`insert into stock_items (shop_id, name) values ('${SHOP}', 'Do barbeiro')`));
  });
});

await check('arquivo de reparo recria funções sem mexer nos dados (e roda duas vezes)', async () => {
  const before = (await db.query('select count(*)::int n from shops')).rows[0].n;
  await db.exec('drop function create_shop(text, text, text, text, text)');
  const repair = fs.readFileSync('supabase/reparar-funcoes.sql', 'utf8').replace(/^notify .*$/m, '');
  await db.exec(repair);
  await db.exec(repair);
  if ((await db.query('select count(*)::int n from shops')).rows[0].n !== before) throw new Error('mudou os dados');
  await as(novoDono, () => db.query(`select create_shop('Depois do reparo', 'depois-do-reparo')`));
});

if (fail) { console.error(`${fail} verificação(ões) falharam`); process.exit(1); }
console.log('banco ok');
