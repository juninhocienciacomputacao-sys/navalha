// Controle de estoque: tipos de produto, situação do estoque, quanto durou cada produto e o consumo por período.
// Tudo aqui é cálculo puro (sem banco), para testar e para o painel e a demonstração usarem igual.
import { addDays, dayInZone } from "./time";

export type StockCategory = "laminas" | "cosmeticos" | "quimica" | "higiene" | "descartaveis" | "limpeza" | "copa" | "outros";
export type StockUnit = "un" | "frasco" | "caixa" | "pacote" | "rolo" | "tubo" | "ml" | "l" | "g" | "kg";
export type MoveKind = "in" | "out" | "adjust";
export type MoveReason = "compra" | "inicial" | "devolucao" | "uso" | "venda" | "perda" | "vencido" | "contagem";

/**
 * Tipos de produto, na ordem fixa das cores dos gráficos (a cor segue o tipo, nunca a posição).
 * As cores são as da paleta validada para daltonismo; "Outros" fica cinza.
 */
export const CATEGORIES: { key: StockCategory; label: string; hint: string; light: string; dark: string }[] = [
  { key: "laminas", label: "Lâminas e navalhas", hint: "lâminas, navalhetes, giletes", light: "#257de0", dark: "#338ced" },
  { key: "cosmeticos", label: "Pomadas e finalização", hint: "pomada, cera, óleo de barba, pós-barba", light: "#f47230", dark: "#e76624" },
  { key: "quimica", label: "Química e coloração", hint: "coloração, descolorante, oxidante, progressiva", light: "#00b894", dark: "#00a888" },
  { key: "higiene", label: "Shampoo e higiene", hint: "shampoo, condicionador, toalhas, álcool", light: "#f2a600", dark: "#d28e05" },
  { key: "descartaveis", label: "Descartáveis", hint: "capas, luvas, papel de pescoço, algodão", light: "#ee7fac", dark: "#e24d8b" },
  { key: "limpeza", label: "Limpeza", hint: "desinfetante, pano, saco de lixo", light: "#008a17", dark: "#0aac23" },
  { key: "copa", label: "Bebidas e copa", hint: "café, água, cerveja, copos", light: "#6a4ce2", dark: "#9887ef" },
  { key: "outros", label: "Outros", hint: "o que não se encaixa nos outros", light: "#8a8a8a", dark: "#8f8f8f" },
];
export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key) as [StockCategory, ...StockCategory[]];
export const categoryOf = (k: string) => CATEGORIES.find((c) => c.key === k) ?? CATEGORIES[CATEGORIES.length - 1];

export const UNITS: { key: StockUnit; label: string; plural: string }[] = [
  { key: "un", label: "unidade", plural: "unidades" },
  { key: "frasco", label: "frasco", plural: "frascos" },
  { key: "tubo", label: "tubo", plural: "tubos" },
  { key: "caixa", label: "caixa", plural: "caixas" },
  { key: "pacote", label: "pacote", plural: "pacotes" },
  { key: "rolo", label: "rolo", plural: "rolos" },
  { key: "ml", label: "ml", plural: "ml" },
  { key: "l", label: "litro", plural: "litros" },
  { key: "g", label: "g", plural: "g" },
  { key: "kg", label: "kg", plural: "kg" },
];
export const UNIT_KEYS = UNITS.map((u) => u.key) as [StockUnit, ...StockUnit[]];

export const REASONS: Record<MoveKind, { key: MoveReason; label: string }[]> = {
  in: [{ key: "compra", label: "Compra" }, { key: "inicial", label: "Estoque inicial" }, { key: "devolucao", label: "Devolução" }],
  out: [{ key: "uso", label: "Uso no atendimento" }, { key: "venda", label: "Venda ao cliente" }, { key: "perda", label: "Perda ou quebra" }, { key: "vencido", label: "Venceu" }],
  adjust: [{ key: "contagem", label: "Contagem" }],
};
export const REASON_LABEL = Object.fromEntries(Object.values(REASONS).flat().map((r) => [r.key, r.label])) as Record<MoveReason, string>;

export interface StockItem {
  id: string;
  name: string;
  category: StockCategory;
  unit: StockUnit;
  barcode: string | null;
  qty: number;
  minQty: number;
  cost: number | null;
  /** Dias que o fornecedor leva para entregar (conta na data de recompra). */
  leadDays: number;
  active: boolean;
}

export interface StockMove {
  id: string;
  itemId: string;
  kind: MoveKind;
  /** Quanto entrou ou saiu (na contagem, quanto tinha). */
  qty: number;
  /** Quanto o estoque mudou: positivo na entrada, negativo na saída. */
  delta: number;
  qtyAfter: number;
  reason: MoveReason;
  unitCost: number | null;
  barberId: string | null;
  note: string | null;
  /** Instante (ISO). */
  at: string;
}

/** Quantidade com no máximo 3 casas, sem zeros sobrando ("1,5", "12"). */
export const formatQty = (n: number) => new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 }).format(n);

export function unitLabel(unit: StockUnit, n: number) {
  const u = UNITS.find((x) => x.key === unit) ?? UNITS[0];
  return Math.abs(n) === 1 ? u.label : u.plural;
}

// ---------- situação do estoque ----------

export type StockLevel = "zerado" | "critico" | "baixo" | "ok";

/**
 * zerado: acabou; critico: igual ou abaixo do mínimo; baixo: até 50% acima do mínimo; ok: o resto.
 * Produto sem mínimo (0) só fica crítico quando zera.
 */
export function stockLevel(item: Pick<StockItem, "qty" | "minQty">): StockLevel {
  if (item.qty <= 0) return "zerado";
  if (item.minQty > 0 && item.qty <= item.minQty) return "critico";
  if (item.minQty > 0 && item.qty <= item.minQty * 1.5) return "baixo";
  return "ok";
}

export const LEVEL_LABEL: Record<StockLevel, string> = { zerado: "Acabou", critico: "Estoque crítico", baixo: "Baixo", ok: "Ok" };

/** Produtos ativos que pedem compra (zerados ou no crítico), os mais urgentes primeiro. */
export function criticalItems<T extends StockItem>(items: T[]): T[] {
  const rank = { zerado: 0, critico: 1, baixo: 2, ok: 3 };
  return items.filter((i) => i.active && (stockLevel(i) === "zerado" || stockLevel(i) === "critico"))
    .sort((a, b) => rank[stockLevel(a)] - rank[stockLevel(b)] || a.qty / Math.max(a.minQty, 1) - b.qty / Math.max(b.minQty, 1) || a.name.localeCompare(b.name));
}

// ---------- quanto durou cada produto ----------

const DAY = 86_400_000;

export interface Duration {
  /** Saída que abriu o período e a seguinte (instantes ISO). */
  from: string;
  to: string;
  /** Dias entre uma saída e a próxima do mesmo produto. */
  days: number;
  /** Quanto saiu na primeira: foi isso que durou `days` dias. */
  qty: number;
}

export interface DurationStats {
  /** Períodos entre saídas seguidas, do mais novo para o mais antigo. */
  periods: Duration[];
  /** Média de dias que uma saída dura (média ponderada pela quantidade). */
  avgDays: number | null;
  /** Dias que uma unidade dura, em média. */
  daysPerUnit: number | null;
  lastOut: string | null;
  /** Quando deve acontecer a próxima saída (última + média). */
  nextOut: string | null;
  /** Com o que tem agora, mais ou menos quantos dias faltam para acabar. */
  daysLeft: number | null;
}

/**
 * Considera só as saídas de uso e venda (perda e vencido não contam como consumo).
 * Exemplo: coloração fator 6 saiu dia 10 e de novo dia 20 → aquela saída durou 10 dias.
 * Saídas no mesmo dia contam como uma só (o barbeiro pegou dois tubos de uma vez).
 */
export function durationStats(moves: StockMove[], qtyNow: number, now: Date = new Date()): DurationStats {
  const outs = moves.filter((m) => m.kind === "out" && (m.reason === "uso" || m.reason === "venda"))
    .map((m) => ({ t: new Date(m.at).getTime(), qty: m.qty })).sort((a, b) => a.t - b.t);
  // junta saídas com menos de 12 horas de diferença
  const merged: { t: number; qty: number }[] = [];
  for (const o of outs) {
    const last = merged[merged.length - 1];
    if (last && o.t - last.t < DAY / 2) last.qty += o.qty;
    else merged.push({ ...o });
  }
  const periods: Duration[] = [];
  for (let i = 0; i + 1 < merged.length; i++) {
    const a = merged[i], b = merged[i + 1];
    periods.push({ from: new Date(a.t).toISOString(), to: new Date(b.t).toISOString(), days: Math.max(1, Math.round((b.t - a.t) / DAY)), qty: a.qty });
  }
  periods.reverse();
  const recent = periods.slice(0, 6); // as 6 últimas: acompanha mudança de movimento
  const totDays = recent.reduce((s, p) => s + p.days, 0);
  const totQty = recent.reduce((s, p) => s + p.qty, 0);
  const avgDays = recent.length ? Math.round((totDays / recent.length) * 10) / 10 : null;
  const daysPerUnit = recent.length && totQty > 0 ? totDays / totQty : null;
  const lastOut = merged.length ? new Date(merged[merged.length - 1].t).toISOString() : null;
  const nextOut = lastOut && avgDays ? new Date(new Date(lastOut).getTime() + avgDays * DAY).toISOString() : null;
  // a última saída ainda está em uso (dura qty × dias por unidade) e depois vem o que está no estoque
  let daysLeft: number | null = null;
  if (daysPerUnit && merged.length) {
    const last = merged[merged.length - 1];
    const inUse = Math.max(0, last.t + last.qty * daysPerUnit * DAY - now.getTime()) / DAY;
    daysLeft = Math.max(0, Math.round(inUse + qtyNow * daysPerUnit));
  }
  return { periods, avgDays, daysPerUnit, lastOut, nextOut, daysLeft };
}

// ---------- consumo por período e por tipo (gráficos) ----------

export type Period = "dia" | "mes" | "ano";
export type Flow = "out" | "in";

export interface Bucket {
  key: string;
  label: string;
  /** Por tipo de produto: quantidade e valor (quantidade × custo). */
  byCat: Partial<Record<StockCategory, { qty: number; value: number }>>;
}

const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** Chaves dos períodos que o gráfico mostra: 30 dias, 12 meses ou 5 anos até hoje (no fuso da barbearia). */
export function periodKeys(period: Period, today: string): { key: string; label: string }[] {
  if (period === "dia") {
    return Array.from({ length: 30 }, (_, i) => {
      const d = addDays(today, i - 29);
      return { key: d, label: `${Number(d.slice(8))}/${Number(d.slice(5, 7))}` };
    });
  }
  if (period === "mes") {
    const [y, m] = today.split("-").map(Number);
    return Array.from({ length: 12 }, (_, i) => {
      const t = new Date(Date.UTC(y, m - 1 - 11 + i, 1));
      const key = t.toISOString().slice(0, 7);
      return { key, label: `${MONTHS[t.getUTCMonth()]}${t.getUTCMonth() === 0 || i === 0 ? `/${String(t.getUTCFullYear()).slice(2)}` : ""}` };
    });
  }
  const y = Number(today.slice(0, 4));
  return Array.from({ length: 5 }, (_, i) => ({ key: String(y - 4 + i), label: String(y - 4 + i) }));
}

/**
 * Soma as movimentações por período e tipo de produto.
 * flow "out" = consumo (saídas, inclusive perdas); "in" = compras e entradas. Contagens não entram.
 */
export function usage(moves: StockMove[], items: Pick<StockItem, "id" | "category" | "cost">[], period: Period, flow: Flow, tz: string, now: Date = new Date()): Bucket[] {
  const today = dayInZone(now, tz);
  const keys = periodKeys(period, today);
  const byKey = new Map(keys.map((k) => [k.key, { ...k, byCat: {} } as Bucket]));
  const item = new Map(items.map((i) => [i.id, i]));
  const len = period === "dia" ? 10 : period === "mes" ? 7 : 4;
  for (const m of moves) {
    if (m.kind !== flow) continue;
    const b = byKey.get(dayInZone(new Date(m.at), tz).slice(0, len));
    const it = item.get(m.itemId);
    if (!b || !it) continue;
    const c = (b.byCat[it.category] ??= { qty: 0, value: 0 });
    c.qty += m.qty;
    c.value += m.qty * (m.unitCost ?? it.cost ?? 0);
  }
  return keys.map((k) => byKey.get(k.key)!);
}

/** Total de um período (soma de todos os tipos). */
export const bucketTotal = (b: Bucket, metric: "qty" | "value") =>
  Object.values(b.byCat).reduce((s, c) => s + (c?.[metric] ?? 0), 0);

// ---------- reposição ----------

export type RestockUrgency = "agora" | "semana" | "planejado" | "sem_dados";

export interface Restock {
  /** Gasto por dia, em unidades do produto (null = ainda não dá para saber). */
  perDay: number | null;
  /** Dias até o estoque acabar. */
  daysLeft: number | null;
  /** Quando o estoque deve acabar (ISO). */
  runOut: string | null;
  /** Dias até a data de recompra (0 = comprar hoje). */
  buyInDays: number | null;
  /** Última data para comprar sem risco de ficar sem: o estoque ainda não chegou no mínimo quando a compra chega. */
  buyBy: string | null;
  /** Quanto comprar para 30 dias de uso, mais o mínimo. */
  suggestQty: number;
  urgency: RestockUrgency;
}

/** Dias de uso que a compra sugerida cobre. */
export const RESTOCK_COVER_DAYS = 30;

/**
 * Data de recompra sem risco: o estoque mínimo é a reserva de segurança, então a compra tem que chegar
 * antes de o estoque bater no mínimo. Comprar até = dia em que chega no mínimo − prazo de entrega.
 * Sem histórico de saídas, só dá para avisar quando já está no crítico.
 */
export function restock(item: Pick<StockItem, "qty" | "minQty" | "leadDays">, stats: Pick<DurationStats, "daysPerUnit" | "daysLeft"> | undefined, now: Date = new Date()): Restock {
  const dpu = stats?.daysPerUnit ?? null;
  const level = stockLevel(item);
  if (!dpu || stats?.daysLeft == null) {
    const crit = level === "zerado" || level === "critico";
    return { perDay: null, daysLeft: null, runOut: null, buyInDays: crit ? 0 : null, buyBy: crit ? now.toISOString() : null,
      suggestQty: crit ? Math.max(1, Math.ceil(item.minQty * 2 - item.qty)) : 0, urgency: crit ? "agora" : "sem_dados" };
  }
  const daysLeft = stats.daysLeft;
  const daysToMin = Math.max(0, daysLeft - item.minQty * dpu);
  const buyInDays = Math.max(0, Math.floor(daysToMin - item.leadDays));
  const at = (d: number) => new Date(now.getTime() + d * DAY).toISOString();
  const suggestQty = Math.max(1, Math.ceil(RESTOCK_COVER_DAYS / dpu + item.minQty - item.qty));
  const urgency: RestockUrgency = buyInDays === 0 || level === "zerado" || level === "critico" ? "agora" : buyInDays <= 7 ? "semana" : "planejado";
  return { perDay: 1 / dpu, daysLeft, runOut: at(daysLeft), buyInDays: urgency === "agora" ? 0 : buyInDays, buyBy: at(urgency === "agora" ? 0 : buyInDays), suggestQty, urgency };
}

/** Produtos ativos que pedem compra agora: no crítico, zerados ou com a data de recompra hoje. */
export function buyNow<T extends StockItem>(items: T[], stats: Record<string, Pick<DurationStats, "daysPerUnit" | "daysLeft">>, now: Date = new Date()): T[] {
  const crit = criticalItems(items);
  const due = items.filter((i) => i.active && !crit.includes(i) && restock(i, stats[i.id], now).urgency === "agora");
  return [...crit, ...due];
}

/** Como fica a reposição logo depois de uma saída de `n`: o que saiu começa a ser usado agora. */
export function restockAfterOut(item: Pick<StockItem, "qty" | "minQty" | "leadDays">, stats: Pick<DurationStats, "daysPerUnit" | "daysLeft"> | undefined, n: number, now: Date = new Date()): Restock {
  const dpu = stats?.daysPerUnit ?? null;
  const after = { ...item, qty: Math.max(0, item.qty - n) };
  return restock(after, dpu ? { daysPerUnit: dpu, daysLeft: Math.round(item.qty * dpu) } : undefined, now);
}
