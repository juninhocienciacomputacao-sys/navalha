// Estoque de produtos: com o Supabase ligado usa as tabelas stock_items e stock_moves (só quem abre Estoque);
// sem ele, guarda na memória da demonstração, já com um ano de movimento para os gráficos terem o que mostrar.
import { supabaseConfigured, supabaseServer } from "@/lib/supabase";
import { demoSeed } from "@/data/demo";
import { demoGlobal } from "@/data/demo-global";
import type { MoveKind, MoveReason, StockCategory, StockItem, StockMove, StockUnit } from "@/core/stock";

export interface ItemInput {
  id?: string;
  name: string;
  category: StockCategory;
  unit: StockUnit;
  barcode: string | null;
  minQty: number;
  cost: number | null;
  leadDays: number;
}

export interface MoveInput {
  itemId: string;
  kind: MoveKind;
  qty: number;
  reason: MoveReason;
  unitCost: number | null;
  barberId: string | null;
  note: string | null;
  /** Instante (ISO); sem ele, agora. */
  at?: string;
}

/** Erros que a tela explica em palavras simples. */
export class StockError extends Error {}

type ItemRow = { id: string; name: string; category: StockCategory; unit: StockUnit; barcode: string | null; qty: number | string; min_qty: number | string; cost: number | string | null; lead_days: number; active: boolean };
type MoveRow = { id: string; item_id: string; kind: MoveKind; qty: number | string; delta: number | string; qty_after: number | string; reason: MoveReason; unit_cost: number | string | null; barber_id: string | null; note: string | null; at: string };

const num = (v: number | string | null) => (v === null ? null : Number(v));
const toItem = (r: ItemRow): StockItem => ({
  id: r.id, name: r.name, category: r.category, unit: r.unit, barcode: r.barcode, qty: Number(r.qty), minQty: Number(r.min_qty), cost: num(r.cost), leadDays: Number(r.lead_days ?? 3), active: r.active,
});
const toMove = (r: MoveRow): StockMove => ({
  id: r.id, itemId: r.item_id, kind: r.kind, qty: Number(r.qty), delta: Number(r.delta), qtyAfter: Number(r.qty_after),
  reason: r.reason, unitCost: num(r.unit_cost), barberId: r.barber_id, note: r.note, at: new Date(r.at).toISOString(),
});
const ITEM_COLS = "id, name, category, unit, barcode, qty, min_qty, cost, lead_days, active";
const MOVE_COLS = "id, item_id, kind, qty, delta, qty_after, reason, unit_cost, barber_id, note, at";

const dbError = (e: { code?: string; message?: string }) => {
  const m = e.message ?? "";
  if (/stock_not_enough/.test(m)) return new StockError("not_enough");
  if (e.code === "23505" || /stock_items_barcode/.test(m)) return new StockError("barcode_taken");
  return e;
};

// ---------- demonstração ----------
const demo = demoGlobal("stock", () => ({ n: 1, items: new Map<string, StockItem[]>(), moves: new Map<string, StockMove[]>() }));

/** Produtos da demonstração: [nome, tipo, unidade, código, mínimo, custo, saídas por mês, quanto sai de cada vez]. */
const DEMO_ITEMS: [string, StockCategory, StockUnit, string | null, number, number, number, number][] = [
  ["Lâmina descartável (caixa 100)", "laminas", "caixa", "7891234500011", 2, 39.9, 3, 1],
  ["Navalhete inox", "laminas", "un", null, 1, 45, 0.2, 1],
  ["Pomada efeito matte 120 g", "cosmeticos", "un", "7891234500028", 4, 22.5, 6, 1],
  ["Óleo para barba 30 ml", "cosmeticos", "frasco", "7891234500035", 3, 18, 4, 1],
  ["Pós-barba refrescante", "cosmeticos", "frasco", null, 2, 25, 2, 1],
  ["Coloração fator 6 (castanho)", "quimica", "tubo", "7891234500042", 3, 16.9, 3, 1],
  ["Descolorante em pó 500 g", "quimica", "pacote", "7891234500059", 1, 42, 1, 1],
  ["Oxidante 20 volumes 900 ml", "quimica", "frasco", null, 1, 19.9, 1.5, 1],
  ["Shampoo profissional 1 L", "higiene", "frasco", "7891234500066", 2, 34.9, 3, 1],
  ["Toalha descartável (pacote 50)", "descartaveis", "pacote", "7891234500073", 3, 29.9, 5, 1],
  ["Papel de pescoço (rolo)", "descartaveis", "rolo", null, 4, 8.5, 8, 1],
  ["Luvas nitrílicas (caixa 100)", "descartaveis", "caixa", null, 1, 39, 1, 1],
  ["Álcool 70% 1 L", "limpeza", "frasco", "7891234500080", 2, 12.9, 3, 1],
  ["Café em pó 500 g", "copa", "pacote", "7891234500097", 2, 21.9, 4, 1],
  ["Água mineral (fardo com 12)", "copa", "pacote", null, 2, 18, 5, 1],
];

function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
}

function demoData(shopId: string) {
  if (shopId !== demoSeed().bundle.shop.id) throw new Error("not_found");
  if (!demo.items.has(shopId)) {
    const r = rng(7);
    const barbers = demoSeed().bundle.barbers.map((b) => b.id);
    const items: StockItem[] = [];
    const moves: StockMove[] = [];
    const now = Date.now();
    const DAY = 86_400_000;
    // o movimento começa 400 dias atrás e cresce um pouco com o tempo (a barbearia está crescendo)
    DEMO_ITEMS.forEach(([name, category, unit, barcode, minQty, cost, perMonth, each], idx) => {
      const id = `stock-${demo.n++}`;
      const it: StockItem = { id, name, category, unit, barcode, qty: 0, minQty, cost, leadDays: idx % 3 === 0 ? 5 : 3, active: true };
      let qty = 0;
      const push = (kind: MoveKind, q: number, reason: MoveReason, t: number) => {
        const delta = kind === "in" ? q : -q;
        qty += delta;
        moves.push({ id: `move-${demo.n++}`, itemId: id, kind, qty: q, delta, qtyAfter: qty, reason, unitCost: cost, barberId: kind === "out" ? barbers[Math.floor(r() * barbers.length)] ?? null : null, note: null, at: new Date(t).toISOString() });
      };
      let t = now - 400 * DAY;
      push("in", minQty * 3 + each * 2, "inicial", t);
      while (true) {
        const growth = 0.75 + 0.5 * ((t - (now - 400 * DAY)) / (400 * DAY));
        const gap = (30 / (perMonth * growth)) * (0.6 + r() * 0.8) * DAY;
        t += gap;
        if (t > now - DAY / 3) break;
        // repõe quando chega no mínimo, menos em alguns produtos no fim (para o alerta aparecer na demonstração)
        const lateCritical = idx % 5 === 2 && t > now - 25 * DAY;
        if (qty - each < minQty && !lateCritical) push("in", minQty * 3, "compra", t - DAY / 4);
        if (qty >= each) push("out", each, r() < 0.06 ? "perda" : r() < 0.15 && category === "cosmeticos" ? "venda" : "uso", t);
      }
      it.qty = qty;
      items.push(it);
    });
    demo.items.set(shopId, items);
    demo.moves.set(shopId, moves.sort((a, b) => a.at.localeCompare(b.at)));
  }
  return { items: demo.items.get(shopId)!, moves: demo.moves.get(shopId)! };
}

// ---------- leitura ----------

/** Produtos da barbearia (com os arquivados, que a tela esconde). */
export async function listItems(shopId: string): Promise<StockItem[]> {
  if (!supabaseConfigured()) return demoData(shopId).items.map((i) => ({ ...i })).sort((a, b) => a.name.localeCompare(b.name));
  const db = await supabaseServer();
  const { data, error } = await db.from("stock_items").select(ITEM_COLS).eq("shop_id", shopId).order("name");
  if (error) throw error;
  return ((data ?? []) as ItemRow[]).map(toItem);
}

/** Movimentações desde um instante (para os gráficos e o histórico). */
export async function listMoves(shopId: string, since: Date): Promise<StockMove[]> {
  const iso = since.toISOString();
  if (!supabaseConfigured()) return demoData(shopId).moves.filter((m) => m.at >= iso).map((m) => ({ ...m }));
  const db = await supabaseServer();
  const out: StockMove[] = [];
  // a API do Supabase devolve no máximo 1000 linhas por vez
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("stock_moves").select(MOVE_COLS).eq("shop_id", shopId).gte("at", iso)
      .order("at").order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...((data ?? []) as MoveRow[]).map(toMove));
    if (!data || data.length < 1000 || out.length >= 50_000) break;
  }
  return out;
}

// ---------- gravação ----------

export async function saveItem(shopId: string, input: ItemInput): Promise<string> {
  const patch = { name: input.name, category: input.category, unit: input.unit, barcode: input.barcode, min_qty: input.minQty, cost: input.cost, lead_days: input.leadDays };
  if (!supabaseConfigured()) {
    const { items } = demoData(shopId);
    if (input.barcode && items.some((i) => i.barcode === input.barcode && i.id !== input.id)) throw new StockError("barcode_taken");
    if (input.id) {
      const it = items.find((i) => i.id === input.id);
      if (!it) throw new Error("not_found");
      Object.assign(it, { name: input.name, category: input.category, unit: input.unit, barcode: input.barcode, minQty: input.minQty, cost: input.cost, leadDays: input.leadDays });
      return it.id;
    }
    const it: StockItem = { id: `stock-${demo.n++}`, ...input, qty: 0, active: true };
    items.push(it);
    return it.id;
  }
  const db = await supabaseServer();
  if (input.id) {
    const { error } = await db.from("stock_items").update(patch).eq("id", input.id).eq("shop_id", shopId);
    if (error) throw dbError(error);
    return input.id;
  }
  const { data, error } = await db.from("stock_items").insert({ ...patch, shop_id: shopId }).select("id").single();
  if (error) throw dbError(error);
  return data.id;
}

/** Arquiva (some da lista, o histórico fica) ou traz de volta. */
export async function setItemActive(shopId: string, id: string, active: boolean) {
  if (!supabaseConfigured()) {
    const it = demoData(shopId).items.find((i) => i.id === id);
    if (!it) throw new Error("not_found");
    it.active = active;
    return;
  }
  const db = await supabaseServer();
  const { error } = await db.from("stock_items").update({ active }).eq("id", id).eq("shop_id", shopId);
  if (error) throw error;
}

/** Registra uma entrada, saída ou contagem. Devolve quanto ficou no estoque. */
export async function addMove(shopId: string, input: MoveInput): Promise<number> {
  if (!supabaseConfigured()) {
    const { items, moves } = demoData(shopId);
    const it = items.find((i) => i.id === input.itemId);
    if (!it) throw new Error("not_found");
    const delta = input.kind === "in" ? input.qty : input.kind === "out" ? -input.qty : input.qty - it.qty;
    if (input.kind === "out" && input.qty > it.qty) throw new StockError("not_enough");
    it.qty = Math.round((it.qty + delta) * 1000) / 1000;
    if (input.kind === "in" && input.unitCost !== null) it.cost = input.unitCost;
    const at = input.at && new Date(input.at).getTime() <= Date.now() ? input.at : new Date().toISOString();
    moves.push({ id: `move-${demo.n++}`, ...input, reason: input.kind === "adjust" ? "contagem" : input.reason, unitCost: input.unitCost ?? it.cost, delta, qtyAfter: it.qty, at });
    moves.sort((a, b) => a.at.localeCompare(b.at));
    return it.qty;
  }
  const db = await supabaseServer();
  const { data, error } = await db.from("stock_moves").insert({
    shop_id: shopId, item_id: input.itemId, kind: input.kind, qty: input.qty, reason: input.reason,
    unit_cost: input.unitCost, barber_id: input.barberId, note: input.note, ...(input.at ? { at: input.at } : {}),
  }).select("qty_after").single();
  if (error) throw dbError(error);
  return Number(data.qty_after);
}
