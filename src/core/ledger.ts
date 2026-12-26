/**
 * Extrato do caixa da barbearia, no jeito de um extrato bancário.
 * O mês abre com o saldo anterior e com as contas do mês já programadas (débitos futuros).
 * Cada dinheiro que entra (atendimento, mensalidade, lançamento manual) vira um crédito e o saldo anda junto.
 * Conta paga, comissão paga e retirada viram débito no dia em que saíram.
 * Datas são "AAAA-MM-DD" e meses "AAAA-MM" no fuso da barbearia.
 */
import { addMonths, daysInMonth, monthOf, monthRange, type ExpenseInMonth, type RevenueMethod } from "./finance";
import { addDays } from "./time";

export type LedgerKind = "opening" | "service" | "plan" | "manual_in" | "expense" | "commission" | "manual_out";

export interface LedgerLine {
  id: string;
  day: string;
  kind: LedgerKind;
  label: string;
  detail?: string;
  /** Positivo = entrada, negativo = saída. */
  amount: number;
  /** Saldo depois desta linha. */
  balance: number;
  /** Quantos pagamentos a linha junta (entradas do mesmo dia e forma). */
  count?: number;
  method?: RevenueMethod;
  expenseId?: string;
  entryId?: string;
  category?: string;
}

export interface ScheduledLine {
  id: string;
  day: string;
  kind: "expense" | "commission";
  label: string;
  detail?: string;
  /** Sempre negativo. */
  amount: number;
  overdue: boolean;
  /** Saldo previsto depois desta conta, contando o que deve entrar até o dia. */
  projected: number;
  expenseId?: string;
  /** Mês da conta (para marcar como paga no mês certo). */
  month?: string;
  fixed?: boolean;
}

/** Lançamento feito à mão pelo dono. */
export type CashEntryKind = "in" | "out" | "opening";

export interface CashEntry {
  id: string;
  kind: CashEntryKind;
  description: string;
  category: string;
  amount: number;
  day: string;
}

export interface RevenueIn {
  day: string;
  amount: number;
  method: RevenueMethod;
  kind: "service" | "plan";
}

export interface PayoutOut {
  day: string;
  amount: number;
  barberName: string;
  period: string;
}

export interface LedgerInput {
  month: string;
  today: string;
  /** Saldo com que o mês abre. */
  opening: number;
  openingSource: "manual" | "carry" | "none";
  revenue: RevenueIn[];
  /** Contas do mês (`expensesInMonth`) e as atrasadas de meses anteriores. */
  expenses: ExpenseInMonth[];
  payouts: PayoutOut[];
  entries: CashEntry[];
  /** Comissão do mês que ainda não foi paga (entra como débito previsto no fim do mês). */
  commissionsOwed: number;
  /** Entradas do mês anterior até o mesmo dia (para comparar o ritmo). */
  prevRevenueToDate?: number;
}

export interface Ledger {
  month: string;
  opening: number;
  openingSource: LedgerInput["openingSource"];
  lines: LedgerLine[];
  scheduled: ScheduledLine[];
  totals: { in: number; out: number; balance: number; pending: number; pendingFixed: number };
  insights: Insights;
}

export interface Insights {
  phase: "past" | "current" | "future";
  /** Dias do mês já passados (contando hoje) e os que faltam. */
  daysElapsed: number;
  daysLeft: number;
  /** Média de entradas por dia até agora. */
  dailyAverage: number;
  /** O que deve entrar até o fim do mês no ritmo atual. */
  expectedIncome: number;
  /** Saldo previsto no último dia, pagando todas as contas e comissões. */
  projectedClose: number;
  /** Contas fixas do mês (pagas ou não). */
  fixedTotal: number;
  /** Quanto das contas fixas as entradas do mês já cobrem (0 a 1). */
  fixedCoverage: number;
  /** Dia em que as entradas do mês passaram o valor das contas fixas. */
  breakEvenDay: string | null;
  /** Quanto precisa entrar por dia para pagar tudo o que falta sem ficar negativo. */
  neededPerDay: number;
  /** Primeiro dia em que o saldo previsto fica negativo (no ritmo atual), se ficar. */
  negativeOn: string | null;
  /** Variação das entradas sobre o mês anterior até o mesmo dia (0,12 = 12% a mais). */
  vsPrevMonth: number | null;
  /** Maior grupo de saídas do mês. */
  topOut: { label: string; amount: number; share: number } | null;
  /** Melhor dia de entradas. */
  bestDay: { day: string; amount: number } | null;
}

const METHOD: Record<RevenueMethod, string> = { pix: "Pix", card: "Cartão", cash: "Dinheiro", unknown: "forma não informada" };
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Dia em que a conta saiu do caixa: o dia em que foi marcada paga, se for no mês; senão o vencimento. */
export function paidDay(x: ExpenseInMonth): string {
  const p = x.expense.paidOn;
  return p && monthOf(p) === monthOf(x.due) ? p : x.due;
}

/** Ordem dentro do mesmo dia: saldo, entradas, depois saídas. */
const ORDER: Record<LedgerKind, number> = { opening: 0, service: 1, plan: 2, manual_in: 3, expense: 4, commission: 5, manual_out: 6 };

export function buildLedger(input: LedgerInput): Ledger {
  const { month, today } = input;
  const range = monthRange(month);
  const inMonth = (d: string) => d >= range.start && d <= range.end;
  const phase: Insights["phase"] = monthOf(today) > month ? "past" : monthOf(today) < month ? "future" : "current";

  // ---------- realizados
  const raw: Omit<LedgerLine, "balance">[] = [];

  // entradas dos atendimentos e planos: uma linha por dia, tipo e forma de pagamento
  const groups = new Map<string, { day: string; kind: "service" | "plan"; method: RevenueMethod; amount: number; count: number }>();
  for (const r of input.revenue) {
    if (!inMonth(r.day) || r.amount <= 0) continue;
    const k = `${r.day}|${r.kind}|${r.method}`;
    const g = groups.get(k) ?? { day: r.day, kind: r.kind, method: r.method, amount: 0, count: 0 };
    g.amount += r.amount;
    g.count++;
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    raw.push({
      id: `rev-${g.day}-${g.kind}-${g.method}`, day: g.day, kind: g.kind, method: g.method, count: g.count, amount: g.amount,
      label: g.kind === "plan" ? (g.count > 1 ? `${g.count} mensalidades de plano` : "Mensalidade de plano") : (g.count > 1 ? `${g.count} atendimentos` : "Atendimento"),
      detail: METHOD[g.method],
    });
  }

  // contas pagas no mês
  for (const x of input.expenses) {
    if (x.state !== "paid" || monthOf(x.due) !== month) continue;
    const day = paidDay(x);
    raw.push({
      id: `exp-${x.expense.id}-${month}`, day: inMonth(day) ? day : x.due, kind: "expense", amount: -x.expense.amount, label: x.expense.name,
      detail: `${x.expense.kind === "fixed" ? "Conta fixa" : "Conta variável"} · ${x.expense.category}`, expenseId: x.expense.id, category: x.expense.category,
    });
  }

  for (const p of input.payouts) {
    if (!inMonth(p.day)) continue;
    raw.push({ id: `com-${p.barberName}-${p.day}-${p.period}`, day: p.day, kind: "commission", amount: -p.amount, label: `Comissão · ${p.barberName}`, detail: p.period, category: "Comissões" });
  }

  for (const e of input.entries) {
    if (e.kind === "opening" || !inMonth(e.day)) continue;
    raw.push({
      id: `man-${e.id}`, entryId: e.id, day: e.day, kind: e.kind === "in" ? "manual_in" : "manual_out",
      amount: e.kind === "in" ? e.amount : -e.amount, label: e.description, detail: `Lançamento manual · ${e.category}`, category: e.category,
    });
  }

  raw.sort((a, b) => a.day.localeCompare(b.day) || ORDER[a.kind] - ORDER[b.kind] || b.amount - a.amount);
  let balance = input.opening;
  const lines: LedgerLine[] = [{
    id: "opening", day: range.start, kind: "opening", amount: 0, balance: r2(balance),
    label: input.openingSource === "manual" ? "Saldo em caixa informado" : "Saldo anterior",
    detail: input.openingSource === "carry" ? `Fechamento de ${addMonths(month, -1)}` : input.openingSource === "none" ? "Calculado pelo sistema. Informe o saldo em caixa para bater com o banco" : undefined,
  }];
  for (const l of raw) {
    balance += l.amount;
    lines.push({ ...l, amount: r2(l.amount), balance: r2(balance) });
  }

  const totalIn = raw.filter((l) => l.amount > 0).reduce((a, l) => a + l.amount, 0);
  const totalOut = -raw.filter((l) => l.amount < 0).reduce((a, l) => a + l.amount, 0);
  const revenueIn = raw.filter((l) => l.kind === "service" || l.kind === "plan" || l.kind === "manual_in");

  // ---------- ritmo do mês
  const dim = daysInMonth(month);
  const daysElapsed = phase === "past" ? dim : phase === "future" ? 0 : Number(today.slice(8));
  const daysLeft = dim - daysElapsed;
  // até ontem o dia está fechado; hoje ainda está entrando dinheiro, então a média usa os dias completos (mínimo 1)
  const closedDays = phase === "current" ? Math.max(1, daysElapsed - 1) : daysElapsed;
  const closedIn = phase === "current" ? revenueIn.filter((l) => l.day < today).reduce((a, l) => a + l.amount, 0) : totalIn;
  const todayIn = phase === "current" ? revenueIn.filter((l) => l.day === today).reduce((a, l) => a + l.amount, 0) : 0;
  const dailyAverage = daysElapsed ? (phase === "current" && daysElapsed > 1 ? closedIn / closedDays : totalIn / Math.max(1, daysElapsed)) : 0;
  // o resto de hoje entra pela média menos o que já entrou hoje
  const restOfToday = phase === "current" ? Math.max(0, dailyAverage - todayIn) : 0;
  const expectedIncome = phase === "past" ? 0 : restOfToday + dailyAverage * daysLeft;

  // ---------- previstos (contas que faltam pagar + comissão em aberto)
  const pend: Omit<ScheduledLine, "projected">[] = [];
  for (const x of input.expenses) {
    if (x.state === "paid") continue;
    if (monthOf(x.due) > month) continue;
    if (monthOf(x.due) < month && phase !== "current") continue; // atrasadas de antes só aparecem no mês em andamento
    pend.push({
      id: `sch-${x.expense.id}-${x.due}`, day: x.due, kind: "expense", label: x.expense.name, amount: -x.expense.amount,
      detail: `${x.expense.kind === "fixed" ? "Conta fixa" : "Conta variável"} · ${x.expense.category}`,
      overdue: phase !== "future" && x.due < today, expenseId: x.expense.id, month: monthOf(x.due), fixed: x.expense.kind === "fixed",
    });
  }
  if (input.commissionsOwed > 0.005 && phase !== "past") {
    pend.push({ id: "sch-commission", day: range.end, kind: "commission", label: "Comissões da equipe", detail: "Estimativa do que falta pagar no mês", amount: -input.commissionsOwed, overdue: false });
  }
  pend.sort((a, b) => Number(b.overdue) - Number(a.overdue) || a.day.localeCompare(b.day));

  // saldo previsto dia a dia: entra a média diária, sai cada conta no vencimento (atrasada = hoje)
  const start = phase === "current" ? today : range.start;
  const payDay = (s: { day: string; overdue: boolean }) => (s.overdue || s.day < start ? start : s.day);
  let projected = balance;
  let negativeOn: string | null = null;
  const scheduled: ScheduledLine[] = [];
  if (phase !== "past") {
    let d = start;
    let i = 0;
    const queue = [...pend].sort((a, b) => payDay(a).localeCompare(payDay(b)) || Number(b.overdue) - Number(a.overdue));
    while (d <= range.end) {
      projected += d === today ? restOfToday : phase === "future" ? 0 : dailyAverage;
      while (i < queue.length && payDay(queue[i]) === d) {
        projected += queue[i].amount;
        scheduled.push({ ...queue[i], amount: r2(queue[i].amount), projected: r2(projected) });
        if (projected < -0.005 && !negativeOn) negativeOn = d;
        i++;
      }
      d = addDays(d, 1);
    }
  }
  const pending = -pend.reduce((a, s) => a + s.amount, 0);
  const pendingFixed = -pend.filter((s) => s.fixed).reduce((a, s) => a + s.amount, 0);

  // ---------- contas fixas e ponto de equilíbrio
  const fixedTotal = input.expenses.filter((x) => monthOf(x.due) === month && x.expense.kind === "fixed").reduce((a, x) => a + x.expense.amount, 0);
  let breakEvenDay: string | null = null;
  if (fixedTotal > 0) {
    let acc = 0;
    for (const l of [...revenueIn].sort((a, b) => a.day.localeCompare(b.day))) {
      acc += l.amount;
      if (acc >= fixedTotal) { breakEvenDay = l.day; break; }
    }
  }

  // ---------- maior saída e melhor dia
  const outBy = new Map<string, number>();
  for (const l of raw) if (l.amount < 0) outBy.set(l.category ?? "Outros", (outBy.get(l.category ?? "Outros") ?? 0) + -l.amount);
  const top = [...outBy.entries()].sort((a, b) => b[1] - a[1])[0];
  const byDay = new Map<string, number>();
  for (const l of revenueIn) byDay.set(l.day, (byDay.get(l.day) ?? 0) + l.amount);
  const best = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];

  const projectedClose = phase === "past" ? balance : balance + expectedIncome - pending;
  return {
    month,
    opening: r2(input.opening),
    openingSource: input.openingSource,
    lines,
    scheduled,
    totals: { in: r2(totalIn), out: r2(totalOut), balance: r2(balance), pending: r2(pending), pendingFixed: r2(pendingFixed) },
    insights: {
      phase, daysElapsed, daysLeft,
      dailyAverage: r2(dailyAverage),
      expectedIncome: r2(expectedIncome),
      projectedClose: r2(projectedClose),
      fixedTotal: r2(fixedTotal),
      fixedCoverage: fixedTotal > 0 ? Math.min(1, revenueIn.reduce((a, l) => a + l.amount, 0) / fixedTotal) : 1,
      breakEvenDay,
      neededPerDay: phase === "past" ? 0 : r2(Math.max(0, pending - balance) / Math.max(1, daysLeft + (phase === "current" ? 1 : 0))),
      negativeOn,
      vsPrevMonth: input.prevRevenueToDate && input.prevRevenueToDate > 0 ? revenueIn.reduce((a, l) => a + l.amount, 0) / input.prevRevenueToDate - 1 : null,
      topOut: top ? { label: top[0], amount: r2(top[1]), share: totalOut ? top[1] / totalOut : 0 } : null,
      bestDay: best ? { day: best[0], amount: r2(best[1]) } : null,
    },
  };
}

/** Resultado realizado do mês (entradas − saídas), usado para levar o saldo de um mês para o outro. */
export function monthNet(l: Pick<Ledger, "totals">) {
  return l.totals.in - l.totals.out;
}

/** Dia limite para comparar com o mês anterior: o mesmo dia (ou o último dia, se o mês anterior for mais curto). */
export function sameDayPrevMonth(today: string): string {
  const prev = addMonths(monthOf(today), -1);
  return `${prev}-${String(Math.min(Number(today.slice(8)), daysInMonth(prev))).padStart(2, "0")}`;
}

/** Linhas do extrato em CSV (separador ";" para abrir direto no Excel em português). */
export function ledgerCsv(l: Ledger): string {
  const esc = (s: string) => (/[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const num = (n: number) => n.toFixed(2).replace(".", ",");
  const rows = [["Data", "Descrição", "Detalhe", "Valor", "Saldo"].join(";")];
  for (const x of l.lines) rows.push([x.day, esc(x.label), esc(x.detail ?? ""), x.kind === "opening" ? "" : num(x.amount), num(x.balance)].join(";"));
  if (l.scheduled.length) {
    rows.push("");
    rows.push(["Vencimento", "Previsto", "Detalhe", "Valor", "Saldo previsto"].join(";"));
    for (const s of l.scheduled) rows.push([s.day, esc(s.label + (s.overdue ? " (atrasada)" : "")), esc(s.detail ?? ""), num(s.amount), num(s.projected)].join(";"));
  }
  return "\ufeff" + rows.join("\n");
}

