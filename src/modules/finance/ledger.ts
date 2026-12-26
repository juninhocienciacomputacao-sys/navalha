// Extrato do caixa: junta entradas, contas, comissões pagas e lançamentos manuais e monta o extrato do mês.
// Com o Supabase ligado usa o banco; sem ele, usa os dados de demonstração.
import { supabaseConfigured, supabaseServer } from "@/lib/supabase";
import { demoId, store } from "@/data/demo";
import { demoGlobal } from "@/data/demo-global";
import type { ShopBundle } from "@/data/types";
import { addMonths, expensesInMonth, monthOf, monthRange, periodRange, revenueRows, type DayRange, type ExpenseInMonth } from "@/core/finance";
import { buildLedger, monthNet, sameDayPrevMonth, type CashEntry, type CashEntryKind, type Ledger, type PayoutOut, type RevenueIn } from "@/core/ledger";
import { addDays, dayInZone } from "@/core/time";
import { fetchAll } from "@/modules/plans/data";
import { getRules, listExpenses, loadActivity, payBarbers } from "./data";
import { commissionStatements, rangeDates } from "./compute";

const sb = () => supabaseConfigured();

/** Até quantos meses para trás o saldo é levado de um mês para o outro. */
const MAX_CARRY_MONTHS = 24;
/** Sem saldo informado, o extrato começa a contar daqui (meses antes do mês aberto). */
const DEFAULT_CARRY_MONTHS = 3;

// ---------------------------------------------------------------- lançamentos manuais

const entryHolder = demoGlobal("finance.cash", () => ({ list: null as CashEntry[] | null }));

function seedDemoEntries(tz: string): CashEntry[] {
  const today = dayInZone(new Date(), tz);
  const month = monthOf(today);
  const prev = addMonths(month, -1);
  const d = Number(today.slice(8));
  const day = (n: number) => `${month}-${String(Math.max(1, Math.min(n, d))).padStart(2, "0")}`;
  return [
    { id: demoId("cash"), kind: "opening", description: "Saldo em caixa", category: "Saldo", amount: 3200, day: `${prev}-01` },
    { id: demoId("cash"), kind: "in", description: "Venda de pomadas e óleo de barba", category: "Venda de produto", amount: 285, day: `${prev}-18` },
    { id: demoId("cash"), kind: "out", description: "Retirada do dono (pró-labore)", category: "Retirada do dono", amount: 2500, day: `${prev}-28` },
    { id: demoId("cash"), kind: "in", description: "Venda de pomadas", category: "Venda de produto", amount: 168, day: day(3) },
    { id: demoId("cash"), kind: "out", description: "Café, água e copos da recepção", category: "Compra avulsa", amount: 74.5, day: day(Math.max(1, d - 2)) },
  ];
}

function demoEntries(b: ShopBundle) {
  if (b.shop.id !== store.bundle.shop.id) throw new Error("not_found");
  entryHolder.list ??= seedDemoEntries(b.shop.timezone);
  return entryHolder.list;
}

type EntryRow = { id: string; kind: CashEntryKind; description: string; category: string; amount: number; on_date: string };

export async function listCashEntries(b: ShopBundle, from: string, to: string): Promise<CashEntry[]> {
  if (!sb()) return demoEntries(b).filter((e) => e.day >= from && e.day <= to).map((e) => ({ ...e }));
  const db = await supabaseServer();
  const rows = await fetchAll<EntryRow>((f, t) => db.from("cash_entries").select("id, kind, description, category, amount, on_date")
    .eq("shop_id", b.shop.id).gte("on_date", from).lte("on_date", to).order("on_date").order("created_at").order("id").range(f, t));
  return rows.map((r) => ({ id: r.id, kind: r.kind, description: r.description, category: r.category, amount: Number(r.amount), day: r.on_date }));
}

/** Último saldo informado à mão até o mês `month` (inclusive). */
async function lastOpening(b: ShopBundle, month: string): Promise<CashEntry | null> {
  const from = monthRange(addMonths(month, -MAX_CARRY_MONTHS)).start;
  const to = monthRange(month).end;
  if (!sb()) return demoEntries(b).filter((e) => e.kind === "opening" && e.day >= from && e.day <= to).sort((a, z) => z.day.localeCompare(a.day))[0] ?? null;
  const db = await supabaseServer();
  const { data, error } = await db.from("cash_entries").select("id, kind, description, category, amount, on_date")
    .eq("shop_id", b.shop.id).eq("kind", "opening").gte("on_date", from).lte("on_date", to)
    .order("on_date", { ascending: false }).order("created_at", { ascending: false }).limit(1);
  if (error) throw new Error(error.message);
  const r = (data ?? [])[0] as EntryRow | undefined;
  return r ? { id: r.id, kind: r.kind, description: r.description, category: r.category, amount: Number(r.amount), day: r.on_date } : null;
}

export type CashEntryInput = Omit<CashEntry, "id">;

export async function addCashEntry(b: ShopBundle, e: CashEntryInput) {
  // saldo informado vale para o mês inteiro: fica no dia 1 e substitui outro do mesmo mês
  const clean = e.kind === "opening" ? { ...e, day: `${monthOf(e.day)}-01` } : e;
  if (!sb()) {
    const list = demoEntries(b);
    if (clean.kind === "opening") entryHolder.list = list.filter((x) => !(x.kind === "opening" && monthOf(x.day) === monthOf(clean.day)));
    entryHolder.list!.push({ ...clean, id: demoId("cash") });
    return;
  }
  const db = await supabaseServer();
  if (clean.kind === "opening") {
    const r = monthRange(monthOf(clean.day));
    const { error } = await db.from("cash_entries").delete().eq("shop_id", b.shop.id).eq("kind", "opening").gte("on_date", r.start).lte("on_date", r.end);
    if (error) throw new Error(error.message);
  }
  const { error } = await db.from("cash_entries").insert({
    shop_id: b.shop.id, kind: clean.kind, description: clean.description, category: clean.category, amount: clean.amount, on_date: clean.day,
  });
  if (error) throw new Error(error.message);
}

export async function deleteCashEntry(b: ShopBundle, id: string) {
  if (!sb()) {
    entryHolder.list = demoEntries(b).filter((e) => e.id !== id);
    return;
  }
  const db = await supabaseServer();
  const { error } = await db.from("cash_entries").delete().eq("id", id).eq("shop_id", b.shop.id);
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------- comissões pagas (pelo dia do pagamento)

const demoPayouts = demoGlobal("finance.payouts", (): { barberId: string; periodStart: string; periodEnd: string; amount: number; paidOn: string }[] => []);

/**
 * Demonstração: as comissões dos períodos já fechados aparecem pagas no dia seguinte ao fim de cada período,
 * como numa barbearia de verdade (senão o caixa da demonstração acumula comissão que nunca sai).
 */
const demoPaidSeed = demoGlobal("finance.payouts.seeded", () => ({ done: false }));
async function seedDemoPayouts(b: ShopBundle) {
  if (demoPaidSeed.done) return;
  demoPaidSeed.done = true;
  const stored = await getRules(b.shop.id);
  const today = dayInZone(new Date(), b.shop.timezone);
  const current = periodRange(stored.payout, today);
  let r = periodRange(stored.payout, `${addMonths(monthOf(today), -1)}-01`);
  while (r.end < current.start) {
    const { list } = await commissionStatements(b, r);
    for (const x of list) {
      const amount = Math.round(x.statement.result.total * 100) / 100;
      if (amount > 0 && !demoPayouts.some((p) => p.barberId === x.barber.id && p.periodStart === r.start && p.periodEnd === r.end)) {
        demoPayouts.push({ barberId: x.barber.id, periodStart: r.start, periodEnd: r.end, amount, paidOn: addDays(r.end, 1) });
      }
    }
    r = periodRange(stored.payout, addDays(r.end, 1));
  }
}

async function payoutsPaidBetween(b: ShopBundle, from: string, to: string) {
  if (!sb()) {
    await seedDemoPayouts(b);
    return demoPayouts.filter((p) => p.paidOn >= from && p.paidOn <= to);
  }
  const db = await supabaseServer();
  const { from: f, to: t } = rangeDates({ start: from, end: to }, b.shop.timezone);
  const { data, error } = await db.from("commission_payouts").select("barber_id, period_start, period_end, amount, paid_at")
    .eq("shop_id", b.shop.id).gte("paid_at", f.toISOString()).lt("paid_at", t.toISOString());
  if (error) throw new Error(error.message);
  return (data ?? []).map((p) => ({ barberId: p.barber_id as string, periodStart: p.period_start as string, periodEnd: p.period_end as string,
    amount: Number(p.amount), paidOn: dayInZone(new Date(p.paid_at as string), b.shop.timezone) }));
}

// ---------------------------------------------------------------- extrato

const fmtPeriod = (s: string, e: string) => `${s.slice(8)}/${s.slice(5, 7)} a ${e.slice(8)}/${e.slice(5, 7)}`;

export interface MonthLedger {
  ledger: Ledger;
  today: string;
  /** Primeiro mês contado (saldo informado ou começo da conta automática). */
  since: string;
}

/**
 * Extrato do mês `month`. O saldo de abertura é o último "saldo em caixa" informado,
 * mais o resultado de cada mês desde então. Sem saldo informado, conta a partir de 3 meses antes.
 */
export async function monthLedger(b: ShopBundle, month: string): Promise<MonthLedger> {
  const tz = b.shop.timezone;
  const today = dayInZone(new Date(), tz);
  const anchor = await lastOpening(b, month);
  const since = anchor ? monthOf(anchor.day) : addMonths(month, -DEFAULT_CARRY_MONTHS);
  // o mês anterior sempre entra (para comparar o ritmo das entradas)
  const firstLoaded = [since, addMonths(month, -1)].sort()[0];
  const whole: DayRange = { start: monthRange(firstLoaded).start, end: monthRange(month).end };
  const { from, to } = rangeDates(whole, tz);

  const [act, expenses, entries, payouts, barbers, stored] = await Promise.all([
    loadActivity(b, from, to), listExpenses(b), listCashEntries(b, whole.start, whole.end),
    payoutsPaidBetween(b, whole.start, whole.end), payBarbers(b.shop.id), getRules(b.shop.id),
  ]);
  const names = new Map(barbers.map((x) => [x.id, x.name]));
  const revenue: RevenueIn[] = revenueRows(act.payments, act.visits.filter((v) => v.startsAt >= from))
    .map((r) => ({ day: dayInZone(r.at, tz), amount: r.amount, method: r.method, kind: r.kind }));
  const payoutLines: PayoutOut[] = payouts.map((p) => ({ day: p.paidOn, amount: p.amount, barberName: names.get(p.barberId) ?? "Profissional", period: fmtPeriod(p.periodStart, p.periodEnd) }));

  const forMonth = (m: string, opening: number, source: "manual" | "carry" | "none", extra?: { owed: number; overdue: ExpenseInMonth[]; prev?: number }) => buildLedger({
    month: m, today, opening, openingSource: source, revenue, payouts: payoutLines, entries,
    expenses: [...(extra?.overdue ?? []), ...expensesInMonth(expenses, m, today)],
    commissionsOwed: extra?.owed ?? 0, prevRevenueToDate: extra?.prev,
  });

  // leva o saldo de mês em mês até o mês pedido
  let opening = 0;
  for (let m = since; m < month; m = addMonths(m, 1)) {
    const start = anchor && monthOf(anchor.day) === m ? anchor.amount : opening;
    opening = start + monthNet(forMonth(m, start, "carry"));
  }
  const source = anchor ? (monthOf(anchor.day) === month ? "manual" : "carry") : "none";
  if (anchor && monthOf(anchor.day) === month) opening = anchor.amount;

  // comissão ainda não paga: cada período de pagamento (semana, quinzena ou mês) do mês em andamento que ainda não foi fechado
  let owed = 0;
  if (monthOf(today) === month) {
    for (let p = periodRange(stored.payout, `${month}-01`); p.start <= today; p = periodRange(stored.payout, addDays(p.end, 1))) {
      const { list } = await commissionStatements(b, p);
      owed += list.filter((x) => !x.paidOn).reduce((a, x) => a + Math.max(0, x.statement.result.total), 0);
    }
  }

  // contas atrasadas de meses anteriores (só no mês em andamento)
  const overdue = monthOf(today) === month
    ? [1, 2, 3].flatMap((n) => expensesInMonth(expenses, addMonths(month, -n), today)).filter((x) => x.state === "overdue")
    : [];

  let prev: number | undefined;
  if (monthOf(today) === month) {
    const limit = sameDayPrevMonth(today);
    const pr = monthRange(addMonths(month, -1));
    prev = revenue.filter((x) => x.day >= pr.start && x.day <= limit).reduce((a, x) => a + x.amount, 0)
      + entries.filter((e) => e.kind === "in" && e.day >= pr.start && e.day <= limit).reduce((a, e) => a + e.amount, 0);
  }

  return { ledger: forMonth(month, opening, source, { owed, overdue, prev }), today, since };
}
