/**
 * Lê todas as linhas, de mil em mil (o Supabase devolve no máximo mil por vez).
 * Sem isso, uma barbearia grande via só os primeiros mil horários do mês e o painel mostrava números menores.
 * A consulta precisa ter uma ordem fixa (ex.: `.order("starts_at").order("id")`) para as páginas não se repetirem.
 */
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}
