import { describe, expect, it } from "vitest";
import { expensesInMonth, type Expense } from "./finance";
import { buildLedger, ledgerCsv, sameDayPrevMonth, type LedgerInput } from "./ledger";

const exp = (id: string, name: string, amount: number, dueDay: number, extra: Partial<Expense> = {}): Expense => ({
  id, name, category: "Estrutura", kind: "fixed", amount, recurring: true, dueDay, dueDate: null, startsOn: "2026-11-01",
  paidOn: null, paidThrough: null, ...extra,
});

const base = (over: Partial<LedgerInput> = {}): LedgerInput => {
  const today = over.today ?? "2026-12-10";
  const list = [
    exp("alu", "Aluguel", 3000, 5, { paidOn: "2026-12-06", paidThrough: "2026-12" }),
    exp("net", "Internet", 100, 15),
    exp("luz", "Luz", 400, 20, { kind: "variable" }),
  ];
  return {
    month: "2026-12", today, opening: 1000, openingSource: "manual",
    revenue: [
      { day: "2026-12-02", amount: 50, method: "pix", kind: "service" },
      { day: "2026-12-02", amount: 50, method: "pix", kind: "service" },
      { day: "2026-12-02", amount: 40, method: "cash", kind: "service" },
      { day: "2026-12-04", amount: 120, method: "card", kind: "plan" },
      { day: "2026-12-09", amount: 2700, method: "pix", kind: "service" },
      { day: "2026-11-30", amount: 999, method: "pix", kind: "service" }, // outro mês: fica de fora
    ],
    expenses: expensesInMonth(list, "2026-12", today),
    payouts: [{ day: "2026-12-08", amount: 500, barberName: "Rafa", period: "01/12 a 07/12" }],
    entries: [
      { id: "e1", kind: "in", description: "Venda de pomada", category: "Venda de produto", amount: 30, day: "2026-12-03" },
      { id: "e2", kind: "out", description: "Retirada", category: "Retirada do dono", amount: 200, day: "2026-12-09" },
    ],
    commissionsOwed: 300,
    ...over,
  };
};

describe("extrato do caixa", () => {
  it("abre com o saldo, junta entradas do mesmo dia e forma e o saldo anda a cada linha", () => {
    const l = buildLedger(base());
    expect(l.lines[0]).toMatchObject({ kind: "opening", balance: 1000 });
    const pix = l.lines.find((x) => x.day === "2026-12-02" && x.method === "pix")!;
    expect(pix).toMatchObject({ amount: 100, count: 2, label: "2 atendimentos" });
    // entradas 100+40+30+120+2700 = 2990; saídas 3000 (aluguel) + 500 (comissão) + 200 (retirada) = 3700
    expect(l.totals).toMatchObject({ in: 2990, out: 3700, balance: 290 });
    expect(l.lines.at(-1)!.balance).toBe(290);
    // aluguel sai no dia em que foi pago
    expect(l.lines.find((x) => x.expenseId === "alu")!.day).toBe("2026-12-06");
    // ordem cronológica
    const days = l.lines.map((x) => x.day);
    expect([...days].sort()).toEqual(days);
  });

  it("contas em aberto e comissão ficam programadas, com saldo previsto", () => {
    const l = buildLedger(base());
    expect(l.scheduled.map((s) => s.label)).toEqual(["Internet", "Luz", "Comissões da equipe"]);
    expect(l.totals.pending).toBe(800);
    expect(l.totals.pendingFixed).toBe(100);
    // média dos dias fechados (1 a 9): 2960 / 9 entradas de atendimento/produto até ontem
    expect(l.insights.dailyAverage).toBeCloseTo(2990 / 9, 1);
    expect(l.insights.daysLeft).toBe(21);
    expect(l.insights.projectedClose).toBeCloseTo(290 + l.insights.expectedIncome - 800, 1);
  });

  it("acha o dia em que as entradas cobriram as contas fixas", () => {
    const l = buildLedger(base());
    expect(l.insights.fixedTotal).toBe(3100);
    expect(l.insights.breakEvenDay).toBeNull(); // 2990 < 3100
    const l2 = buildLedger(base({ revenue: [...base().revenue, { day: "2026-12-10", amount: 200, method: "pix", kind: "service" }] }));
    expect(l2.insights.breakEvenDay).toBe("2026-12-10");
    expect(l2.insights.fixedCoverage).toBe(1);
  });

  it("avisa o dia em que o caixa fica negativo e quanto precisa entrar por dia", () => {
    const l = buildLedger(base({ revenue: [], entries: [], payouts: [], opening: 3050 }));
    // saldo 50 depois do aluguel; sem entradas, a internet do dia 15 já deixa negativo
    expect(l.insights.negativeOn).toBe("2026-12-15");
    expect(l.insights.neededPerDay).toBeCloseTo((800 - 50) / 22, 2);
  });

  it("conta atrasada entra hoje no previsto", () => {
    const today = "2026-12-18";
    const list = [exp("net", "Internet", 100, 15)];
    const l = buildLedger(base({ today, expenses: expensesInMonth(list, "2026-12", today), commissionsOwed: 0 }));
    expect(l.scheduled[0]).toMatchObject({ label: "Internet", overdue: true, day: "2026-12-15" });
  });

  it("mês fechado não tem previsão; mês futuro tem só contas programadas", () => {
    const past = buildLedger(base({ today: "2027-01-05" }));
    expect(past.insights.phase).toBe("past");
    expect(past.scheduled).toEqual([]);
    expect(past.insights.projectedClose).toBe(past.totals.balance);
    const fut = buildLedger(base({ today: "2026-11-20", revenue: [], payouts: [], entries: [] }));
    expect(fut.insights.phase).toBe("future");
    expect(fut.insights.expectedIncome).toBe(0);
    expect(fut.scheduled.some((s) => s.label === "Internet")).toBe(true);
  });

  it("compara com o mês anterior até o mesmo dia", () => {
    expect(buildLedger(base({ prevRevenueToDate: 2600 })).insights.vsPrevMonth).toBeCloseTo(2990 / 2600 - 1);
    expect(sameDayPrevMonth("2026-03-31")).toBe("2026-02-28");
  });

  it("gera planilha com separador ponto e vírgula", () => {
    const csv = ledgerCsv(buildLedger(base()));
    expect(csv.split("\n")[0]).toContain("Data;Descrição;Detalhe;Valor;Saldo");
    expect(csv).toContain("-3000,00");
    expect(csv).toContain("Saldo previsto");
  });
});
