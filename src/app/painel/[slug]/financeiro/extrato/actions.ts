"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertStaff } from "@/lib/staff";
import { addCashEntry, deleteCashEntry } from "@/modules/finance/ledger";

type Result = { ok: true } | { ok: false; error: string };

const entrySchema = z.object({
  kind: z.enum(["in", "out", "opening"]),
  description: z.string().trim().min(2, "Escreva o que foi o lançamento.").max(80),
  category: z.string().trim().min(1).max(40),
  amount: z.number({ message: "Valor inválido." }).min(0, "Valor inválido.").max(100_000_000),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida."),
}).refine((e) => e.kind === "opening" || e.amount > 0, { message: "Informe o valor." });

const done = (slug: string) => {
  revalidatePath(`/painel/${slug}/financeiro/extrato`);
  revalidatePath(`/painel/${slug}/financeiro`);
};
const fail = (e: unknown): Result => ({ ok: false, error: e instanceof Error && e.message !== "not_found" ? e.message : "Não encontrado." });

export async function addCashEntryAction(slug: string, input: z.input<typeof entrySchema>): Promise<Result> {
  const { bundle } = await assertStaff(slug, "financeiro");
  const p = entrySchema.safeParse(input);
  if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Dados inválidos." };
  try { await addCashEntry(bundle, p.data); } catch (e) { return fail(e); }
  done(slug);
  return { ok: true };
}

export async function deleteCashEntryAction(slug: string, entryId: string): Promise<Result> {
  const { bundle } = await assertStaff(slug, "financeiro");
  if (!z.string().min(1).max(64).safeParse(entryId).success) return { ok: false, error: "Lançamento inválido." };
  try { await deleteCashEntry(bundle, entryId); } catch (e) { return fail(e); }
  done(slug);
  return { ok: true };
}
