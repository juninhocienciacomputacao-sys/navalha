"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { assertStaff } from "@/lib/staff";
import { CATEGORY_KEYS, UNIT_KEYS } from "@/core/stock";
import { addMove, saveItem, setItemActive, StockError } from "@/modules/stock/data";

export type ActionResult = { ok: true; id?: string; qty?: number } | { ok: false; error: string };

const id = z.string().min(1).max(64);
const qty = (msg: string) => z.coerce.number({ message: msg }).finite(msg).min(0, msg).max(1_000_000, "Quantidade grande demais")
  .transform((n) => Math.round(n * 1000) / 1000);
const money = z.coerce.number().finite().min(0, "Custo inválido").max(1_000_000, "Custo grande demais").transform((n) => Math.round(n * 100) / 100);

const itemSchema = z.object({
  id: id.optional(),
  name: z.string().trim().min(1, "Escreva o nome do produto").max(80, "Nome muito comprido"),
  category: z.enum(CATEGORY_KEYS),
  unit: z.enum(UNIT_KEYS),
  barcode: z.string().trim().max(40).transform((s) => s.replace(/\s+/g, "") || null)
    .refine((s) => s === null || /^[0-9A-Za-z\-.]{4,40}$/.test(s), "Código de barras inválido").nullable(),
  minQty: qty("Estoque mínimo inválido"),
  cost: money.nullable(),
  leadDays: z.coerce.number().int("Prazo inválido").min(0, "Prazo inválido").max(180, "Prazo grande demais"),
  /** Quanto tem agora (só ao cadastrar): vira a entrada "Estoque inicial". */
  initialQty: qty("Quantidade inválida").optional(),
});

const moveSchema = z.object({
  itemId: id,
  kind: z.enum(["in", "out", "adjust"]),
  qty: qty("Quantidade inválida"),
  reason: z.enum(["compra", "inicial", "devolucao", "uso", "venda", "perda", "vencido", "contagem"]),
  unitCost: money.nullable(),
  barberId: id.nullable(),
  note: z.string().trim().max(200).transform((s) => s || null).nullable(),
  at: z.string().datetime({ offset: true }).optional(),
}).refine((m) => m.kind === "adjust" || m.qty > 0, { message: "Coloque uma quantidade maior que zero", path: ["qty"] });

const fail = (e: unknown): ActionResult => {
  if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Dados inválidos" };
  if (e instanceof StockError && e.message === "not_enough") return { ok: false, error: "Não tem essa quantidade no estoque. Se a contagem estiver errada, use Contagem para acertar." };
  if (e instanceof StockError && e.message === "barcode_taken") return { ok: false, error: "Esse código de barras já está em outro produto." };
  if (e instanceof Error && e.message === "forbidden") return { ok: false, error: "Seu nível de acesso não permite mexer no estoque. Peça ao dono." };
  console.error("estoque:", e);
  return { ok: false, error: "Não deu para salvar. Tente de novo." };
};

async function run(slug: string, fn: (shopId: string, barberIds: string[]) => Promise<Omit<Extract<ActionResult, { ok: true }>, "ok">>): Promise<ActionResult> {
  let out;
  try {
    const { bundle } = await assertStaff(slug, "estoque");
    if (!bundle.shop.modules.estoque) throw new Error("forbidden");
    out = await fn(bundle.shop.id, bundle.barbers.map((b) => b.id));
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/painel/${slug}/estoque`);
  revalidatePath(`/painel/${slug}`);
  return { ok: true, ...out };
}

export async function saveItemAction(slug: string, input: z.input<typeof itemSchema>) {
  return run(slug, async (shopId) => {
    const { initialQty, ...item } = itemSchema.parse(input);
    const itemId = await saveItem(shopId, item);
    if (!item.id && initialQty && initialQty > 0) {
      await addMove(shopId, { itemId, kind: "in", qty: initialQty, reason: "inicial", unitCost: item.cost, barberId: null, note: null });
    }
    return { id: itemId };
  });
}

export async function archiveItemAction(slug: string, itemId: string, active: boolean) {
  return run(slug, async (shopId) => { await setItemActive(shopId, id.parse(itemId), z.boolean().parse(active)); return {}; });
}

export async function addMoveAction(slug: string, input: z.input<typeof moveSchema>) {
  return run(slug, async (shopId, barberIds) => {
    const m = moveSchema.parse(input);
    if (m.barberId && !barberIds.includes(m.barberId)) throw new Error("forbidden");
    return { qty: await addMove(shopId, m) };
  });
}
