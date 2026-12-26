import { requireSection } from "@/lib/staff";
import { atMinutes, dayInZone } from "@/core/time";
import { durationStats, restock, usage, type Restock, type Bucket, type DurationStats, type Flow, type Period, type StockItem, type StockMove } from "@/core/stock";
import { listItems, listMoves } from "@/modules/stock/data";
import Stock from "./Stock";

export const dynamic = "force-dynamic";

/** O banco ainda não tem as tabelas do estoque (a atualização 0017 não foi rodada no Supabase). */
const missingTable = (e: unknown) => {
  const x = e as { code?: string; message?: string } | null;
  return x?.code === "42P01" || x?.code === "PGRST205" || x?.code === "42703" || /stock_items|stock_moves/.test(x?.message ?? "");
};

export default async function EstoquePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { bundle } = await requireSection(slug, "estoque");
  const { shop } = bundle;
  const now = new Date();
  const today = dayInZone(now, shop.timezone);
  // 5 anos de movimento: o gráfico por ano mostra os últimos 5
  const since = atMinutes(`${Number(today.slice(0, 4)) - 4}-01-01`, 0, shop.timezone);
  let items: StockItem[], moves: StockMove[];
  try {
    [items, moves] = await Promise.all([listItems(shop.id), listMoves(shop.id, since)]);
  } catch (e) {
    console.error("estoque:", e);
    return <NotReady missing={missingTable(e)} />;
  }

  const byItem = new Map<string, StockMove[]>();
  for (const m of moves) (byItem.get(m.itemId) ?? byItem.set(m.itemId, []).get(m.itemId)!).push(m);
  const stats: Record<string, DurationStats> = Object.fromEntries(items.map((i) => [i.id, durationStats(byItem.get(i.id) ?? [], i.qty, now)]));
  const restocks: Record<string, Restock> = Object.fromEntries(items.map((i) => [i.id, restock(i, stats[i.id], now)]));
  // últimas 40 movimentações de cada produto, para o histórico na ficha
  const recent: Record<string, StockMove[]> = Object.fromEntries([...byItem].map(([k, v]) => [k, v.slice(-40).reverse()]));

  const charts = {} as Record<Period, Record<Flow, Bucket[]>>;
  for (const p of ["dia", "mes", "ano"] as Period[]) {
    charts[p] = { out: usage(moves, items, p, "out", shop.timezone, now), in: usage(moves, items, p, "in", shop.timezone, now) };
  }

  return (
    <Stock slug={slug} shopName={shop.name} items={items} stats={stats} restocks={restocks} recent={recent} charts={charts}
      barbers={bundle.barbers.map((b) => ({ id: b.id, name: b.name }))}
      currency={shop.currency} lang={shop.defaultLang} tz={shop.timezone} />
  );
}

function NotReady({ missing }: { missing: boolean }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-10">
      <p className="text-xs uppercase tracking-wide text-neutral-500">Estoque</p>
      <h1 className="text-2xl font-bold">{missing ? "Falta atualizar o banco de dados" : "Não deu para abrir o estoque agora"}</h1>
      {missing ? (
        <div className="card mt-4 space-y-3 text-sm">
          <p>O controle de estoque é novo e o banco ainda não tem o lugar para guardar os produtos. É rápido de resolver:</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Abra o seu projeto no Supabase e vá em <b>SQL Editor</b>.</li>
            <li>Cole todo o conteúdo do arquivo <code>supabase/atualizar-banco.sql</code> (está no GitHub do Navalha).</li>
            <li>Clique em <b>Run</b>. Não apaga nada e pode rodar mais de uma vez.</li>
            <li>Volte aqui e recarregue a página.</li>
          </ol>
        </div>
      ) : (
        <p className="mt-3 text-sm text-neutral-600 dark:text-neutral-300">Tente recarregar a página em alguns segundos. Se continuar, avise o suporte.</p>
      )}
    </main>
  );
}
