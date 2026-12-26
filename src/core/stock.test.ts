import { describe, expect, it } from "vitest";
import { criticalItems, restock, restockAfterOut, durationStats, periodKeys, stockLevel, usage, type StockItem, type StockMove } from "./stock";

const item = (o: Partial<StockItem> = {}): StockItem => ({ id: "a", name: "Coloração fator 6", category: "quimica", unit: "tubo", barcode: null, qty: 5, minQty: 2, cost: 10, leadDays: 3, active: true, ...o });
let n = 0;
const mv = (at: string, o: Partial<StockMove> = {}): StockMove => ({
  id: `m${n++}`, itemId: "a", kind: "out", qty: 1, delta: -1, qtyAfter: 0, reason: "uso", unitCost: 10, barberId: null, note: null, at, ...o,
});

describe("situação do estoque", () => {
  it("zerado, crítico (no mínimo ou abaixo), baixo e ok", () => {
    expect(stockLevel({ qty: 0, minQty: 2 })).toBe("zerado");
    expect(stockLevel({ qty: 2, minQty: 2 })).toBe("critico");
    expect(stockLevel({ qty: 3, minQty: 2 })).toBe("baixo");
    expect(stockLevel({ qty: 4, minQty: 2 })).toBe("ok");
    expect(stockLevel({ qty: 1, minQty: 0 })).toBe("ok");
  });
  it("lista de críticos: só ativos, zerados primeiro", () => {
    const list = criticalItems([item({ id: "1", qty: 2 }), item({ id: "2", qty: 0 }), item({ id: "3", qty: 9 }), item({ id: "4", qty: 0, active: false })]);
    expect(list.map((i) => i.id)).toEqual(["2", "1"]);
  });
});

describe("quanto durou", () => {
  it("coloração saiu dia 10 e de novo dia 20: durou 10 dias", () => {
    const s = durationStats([mv("2027-01-10T13:00:00Z"), mv("2027-01-20T13:00:00Z")], 3, new Date("2027-01-21T13:00:00Z"));
    expect(s.periods).toEqual([{ from: "2027-01-10T13:00:00.000Z", to: "2027-01-20T13:00:00.000Z", days: 10, qty: 1 }]);
    expect(s.avgDays).toBe(10);
    expect(s.nextOut).toBe("2027-01-30T13:00:00.000Z");
    // o tubo que saiu dia 20 ainda tem 9 dias, mais 3 tubos × 10 dias
    expect(s.daysLeft).toBe(39);
  });
  it("duas saídas no mesmo dia contam como uma, e perda não conta", () => {
    const s = durationStats([
      mv("2027-01-01T10:00:00Z"), mv("2027-01-01T11:00:00Z"), mv("2027-01-05T10:00:00Z", { reason: "perda" }), mv("2027-01-21T10:00:00Z"),
    ], 0, new Date("2027-01-21T10:00:00Z"));
    expect(s.periods).toHaveLength(1);
    expect(s.periods[0]).toMatchObject({ days: 20, qty: 2 });
    expect(s.daysPerUnit).toBe(10);
  });
  it("sem duas saídas ainda não dá para saber", () => {
    const s = durationStats([mv("2027-01-01T10:00:00Z"), mv("2027-01-02T10:00:00Z", { kind: "in", reason: "compra" })], 2);
    expect(s.avgDays).toBeNull();
    expect(s.lastOut).toBe("2027-01-01T10:00:00.000Z");
  });
});

describe("consumo por período", () => {
  const now = new Date("2027-03-15T15:00:00Z");
  it("períodos: 30 dias, 12 meses, 5 anos", () => {
    expect(periodKeys("dia", "2027-03-15").map((k) => k.key).slice(-2)).toEqual(["2027-03-14", "2027-03-15"]);
    expect(periodKeys("mes", "2027-03-15").map((k) => k.key)[0]).toBe("2026-04");
    expect(periodKeys("ano", "2027-03-15").map((k) => k.key)).toEqual(["2023", "2024", "2025", "2026", "2027"]);
  });
  it("soma por tipo, no fuso da barbearia, e separa consumo de compra", () => {
    const items = [item(), item({ id: "b", category: "copa", cost: 2 })];
    const moves = [
      mv("2027-03-15T02:00:00Z", { qty: 2 }),                  // 23h do dia 14 em São Paulo
      mv("2027-03-15T14:00:00Z", { itemId: "b", qty: 6, unitCost: null }),
      mv("2027-03-15T14:00:00Z", { kind: "in", reason: "compra", qty: 10 }),
      mv("2027-03-15T14:00:00Z", { kind: "adjust", reason: "contagem", qty: 4 }),
    ];
    const d = usage(moves, items, "dia", "out", "America/Sao_Paulo", now);
    expect(d.at(-2)!.byCat).toEqual({ quimica: { qty: 2, value: 20 } });
    expect(d.at(-1)!.byCat).toEqual({ copa: { qty: 6, value: 12 } });
    expect(usage(moves, items, "mes", "in", "America/Sao_Paulo", now).at(-1)!.byCat).toEqual({ quimica: { qty: 10, value: 100 } });
    expect(usage(moves, items, "ano", "out", "America/Sao_Paulo", now).at(-1)!.byCat).toEqual({ quimica: { qty: 2, value: 20 }, copa: { qty: 6, value: 12 } });
  });
});

describe("reposição", () => {
  const now = new Date("2027-01-21T12:00:00Z");
  it("comprar até = dia em que chega no mínimo − prazo de entrega", () => {
    // 1 tubo a cada 10 dias, tem 5 tubos (50 dias), mínimo 2 (20 dias de reserva), fornecedor leva 3 dias
    const r = restock({ qty: 5, minQty: 2, leadDays: 3 }, { daysPerUnit: 10, daysLeft: 50 }, now);
    expect(r.buyInDays).toBe(27);
    expect(r.buyBy).toBe("2027-02-17T12:00:00.000Z");
    expect(r.runOut).toBe("2027-03-12T12:00:00.000Z");
    expect(r.urgency).toBe("planejado");
    expect(r.suggestQty).toBe(1); // 30 dias = 3 tubos + 2 de mínimo − 5 que já tem → pelo menos 1
  });
  it("no crítico ou sem folga é para comprar agora", () => {
    expect(restock({ qty: 2, minQty: 2, leadDays: 3 }, { daysPerUnit: 10, daysLeft: 25 }, now).urgency).toBe("agora");
    expect(restock({ qty: 4, minQty: 2, leadDays: 10 }, { daysPerUnit: 5, daysLeft: 20 }, now).urgency).toBe("agora");
    expect(restock({ qty: 6, minQty: 2, leadDays: 3 }, { daysPerUnit: 3, daysLeft: 14 }, now).urgency).toBe("semana");
  });
  it("sem histórico só avisa quando está no crítico", () => {
    expect(restock({ qty: 9, minQty: 2, leadDays: 3 }, undefined, now).urgency).toBe("sem_dados");
    expect(restock({ qty: 1, minQty: 2, leadDays: 3 }, undefined, now)).toMatchObject({ urgency: "agora", suggestQty: 3 });
  });
  it("depois de uma saída: quanto fica e até quando comprar", () => {
    const r = restockAfterOut({ qty: 5, minQty: 2, leadDays: 3 }, { daysPerUnit: 10, daysLeft: 47 }, 1, now);
    expect(r.daysLeft).toBe(50);
    expect(r.buyInDays).toBe(27);
  });
});
