import Link from "next/link";
import { requireSection } from "@/lib/staff";
import { dayInZone } from "@/core/time";
import { addMonths, monthOf } from "@/core/finance";
import { monthLedger } from "@/modules/finance/ledger";
import FinanceTabs from "../FinanceTabs";
import Statement from "./Statement";

export const dynamic = "force-dynamic";

const LOCALE = { pt: "pt-BR", en: "en-US", es: "es-ES" } as const;

export default async function Extrato({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ m?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { bundle: b } = await requireSection(slug, "financeiro");
  const { shop } = b;
  const thisMonth = monthOf(dayInZone(new Date(), shop.timezone));
  const month = sp.m && /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.m) ? sp.m : thisMonth;
  const { ledger, today } = await monthLedger(b, month);
  const monthName = (m: string) => new Intl.DateTimeFormat(LOCALE[shop.defaultLang], { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(m + "-15T12:00:00Z"));
  const href = (m: string) => `/painel/${slug}/financeiro/extrato?m=${m}`;
  const months = Array.from({ length: 12 }, (_, i) => addMonths(thisMonth, 1 - i));

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <FinanceTabs slug={slug} month={month} active="extrato" />
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-neutral-500">Extrato do caixa</p>
          <h1 className="text-2xl font-bold first-letter:uppercase">{monthName(month)}</h1>
          <p className="text-sm text-neutral-500">
            {ledger.insights.phase === "current" ? "Atualiza sozinho a cada pagamento recebido, conta paga ou comissão paga."
              : ledger.insights.phase === "past" ? "Mês fechado." : "Mês que vem: as contas já estão programadas."}
          </p>
        </div>
        <nav className="flex items-center gap-2 print:hidden" aria-label="Escolher mês">
          <Link className="chip" href={href(addMonths(month, -1))} aria-label="Mês anterior">←</Link>
          <form action={`/painel/${slug}/financeiro/extrato`} className="flex gap-2">
            <select name="m" defaultValue={month} className="input w-auto" aria-label="Mês">
              {(months.includes(month) ? months : [month, ...months]).map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
            </select>
            <button className="chip" type="submit">Ver</button>
          </form>
          <Link className="chip" href={href(addMonths(month, 1))} aria-label="Próximo mês">→</Link>
        </nav>
      </header>

      <Statement slug={slug} ledger={ledger} today={today} currency={shop.currency} lang={shop.defaultLang} monthLabel={monthName(month)} shopName={shop.name} />
    </main>
  );
}
