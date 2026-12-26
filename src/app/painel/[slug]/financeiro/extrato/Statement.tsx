"use client";

import { useMemo, useState, useTransition } from "react";
import { formatMoney } from "@/core/money";
import { ledgerCsv, type CashEntryKind, type Ledger, type LedgerKind, type LedgerLine } from "@/core/ledger";
import { Choice, PresetText, SelectList } from "@/components/pick";
import type { Lang } from "@/core/types";
import { setExpensePaidAction } from "../actions";
import { addCashEntryAction, deleteCashEntryAction } from "./actions";

const ICON: Record<LedgerKind, string> = { opening: "🏦", service: "✂️", plan: "⭐", manual_in: "➕", expense: "🧾", commission: "🧮", manual_out: "➖" };
const PRESETS: Record<CashEntryKind, string[]> = {
  in: ["Venda de produto", "Gorjeta para a casa", "Aporte do dono", "Aluguel de cadeira recebido", "Outra entrada"],
  out: ["Retirada do dono (pró-labore)", "Compra avulsa", "Vale para funcionário", "Taxa bancária", "Imposto pago"],
  opening: ["Saldo em caixa", "Saldo no banco", "Saldo em caixa e banco"],
};
const CATEGORY: Record<string, string> = {
  "Venda de produto": "Venda de produto", "Gorjeta para a casa": "Outras entradas", "Aporte do dono": "Aporte do dono",
  "Aluguel de cadeira recebido": "Aluguel de cadeira", "Outra entrada": "Outras entradas", "Retirada do dono (pró-labore)": "Retirada do dono",
  "Compra avulsa": "Compra avulsa", "Vale para funcionário": "Pessoal", "Taxa bancária": "Taxas", "Imposto pago": "Impostos",
};

const addDays = (d: string, n: number) => new Date(Date.parse(d + "T12:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const parseMoney = (s: string) => {
  const t = s.trim().replace(/\s/g, "");
  if (!t) return null;
  // aceita 1.234,56 · 1234,56 · 1234.56
  const n = Number(/,\d{1,2}$/.test(t) ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

type Filter = "all" | "in" | "out";
/** Dias mostrados antes de abrir o mês inteiro (a impressão e a planilha têm tudo). */
const RECENT_DAYS = 7;

export default function Statement({ slug, ledger, today, currency, lang, monthLabel, shopName }: {
  slug: string; ledger: Ledger; today: string; currency: string; lang: Lang; monthLabel: string; shopName: string;
}) {
  const money = (n: number) => formatMoney(Math.round(n * 100) / 100, currency, lang);
  const signed = (n: number) => (n > 0 ? "+ " : n < 0 ? "− " : "") + money(Math.abs(n));
  const loc = lang === "pt" ? "pt-BR" : lang === "es" ? "es-ES" : "en-US";
  const dayHead = (d: string) => new Intl.DateTimeFormat(loc, { weekday: "long", day: "2-digit", month: "long", timeZone: "UTC" }).format(new Date(d + "T12:00:00Z"));
  const short = (d: string) => `${d.slice(8)}/${d.slice(5, 7)}`;
  const { insights: ins, totals } = ledger;
  const month = ledger.month;

  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [everything, setEverything] = useState(false);
  const [error, setError] = useState("");
  const [pending, go] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, after?: () => void) => go(async () => {
    const r = await fn();
    if (r.ok) { setError(""); after?.(); } else setError(r.error ?? "Não deu certo.");
  });

  // mais recente primeiro, como no app do banco; o saldo anterior fica no fim
  const days = useMemo(() => {
    const term = q.trim().toLowerCase();
    const keep = (l: LedgerLine) => l.kind === "opening" || ((filter === "all" || (filter === "in" ? l.amount > 0 : l.amount < 0))
      && (!term || `${l.label} ${l.detail ?? ""}`.toLowerCase().includes(term)));
    const out: { day: string; lines: LedgerLine[]; net: number; closing: number }[] = [];
    for (const l of [...ledger.lines].reverse()) {
      const last = out.at(-1);
      const g = last && last.day === l.day && l.kind !== "opening" ? last : null;
      if (!g) out.push({ day: l.day, lines: [], net: 0, closing: l.balance });
      const cur = out.at(-1)!;
      cur.net += l.amount;
      if (keep(l)) cur.lines.push(l);
    }
    return out.filter((d) => d.lines.length);
  }, [ledger.lines, filter, q]);

  const download = () => {
    const blob = new Blob([ledgerCsv(ledger)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `extrato-${slug}-${month}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const balanceTone = totals.balance < 0 ? "text-red-300" : "text-white";
  const closeTone = ins.projectedClose < 0 ? "text-red-300" : "text-emerald-300";
  const firstNegative = ins.negativeOn ? ledger.scheduled.find((s) => s.day === ins.negativeOn || (s.overdue && ins.negativeOn === today)) : null;

  return (
    <div className="space-y-5">
      {/* cartão do saldo */}
      <section className="overflow-hidden rounded-3xl bg-gradient-to-br from-neutral-900 via-neutral-800 to-amber-900 p-5 text-white shadow-lg print:bg-none print:text-black print:shadow-none dark:from-neutral-950 dark:via-neutral-900 dark:to-amber-950">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-wider text-white/60 print:text-neutral-500">{shopName} · saldo em caixa{ins.phase === "current" ? ` hoje, ${short(today)}` : ins.phase === "past" ? " no fechamento" : " previsto"}</p>
            <p className={`mt-1 text-4xl font-bold tabular-nums ${balanceTone}`}>{money(totals.balance)}</p>
            <p className="mt-1 text-xs text-white/60 print:text-neutral-500">Abriu o mês com {money(ledger.opening)}{ledger.openingSource === "none" ? " (calculado)" : ""}</p>
          </div>
          <div className="flex flex-wrap gap-2 print:hidden">
            <button type="button" className="rounded-xl bg-white/10 px-3 py-2 text-sm hover:bg-white/20" onClick={download}>⬇️ Baixar planilha</button>
            <button type="button" className="rounded-xl bg-white/10 px-3 py-2 text-sm hover:bg-white/20" onClick={() => window.print()}>🖨️ Imprimir</button>
          </div>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile label="Entrou no mês" value={signed(totals.in)} tone="text-emerald-300" />
          <Tile label="Saiu no mês" value={signed(-totals.out)} tone="text-red-300" />
          <Tile label="Falta pagar" value={money(totals.pending)} tone="text-amber-200" />
          <Tile label={ins.phase === "past" ? "Fechou o mês com" : "Previsão de fechamento"} value={money(ins.projectedClose)} tone={closeTone} />
        </div>
      </section>

      {ins.negativeOn && (
        <section role="alert" className="rounded-2xl border border-red-300 bg-red-50 p-4 text-sm dark:border-red-900 dark:bg-red-950/40">
          <b className="text-red-700 dark:text-red-300">⚠️ O caixa fica negativo em {short(ins.negativeOn)}</b>
          <span className="text-red-800 dark:text-red-200"> no ritmo atual de entradas{firstNegative ? `, quando sai ${firstNegative.label} (${money(-firstNegative.amount)})` : ""}.
            {ins.neededPerDay > 0 && <> Para pagar tudo sem ficar no vermelho, precisam entrar <b>{money(ins.neededPerDay)} por dia</b> até o fim do mês.</>}</span>
        </section>
      )}

      {/* leitura inteligente do mês */}
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Insight title="Contas fixas cobertas" big={`${Math.round(ins.fixedCoverage * 100)}%`} bar={ins.fixedCoverage}
          text={ins.fixedTotal === 0 ? "Nenhuma conta fixa cadastrada neste mês."
            : ins.breakEvenDay ? `As entradas já pagaram as contas fixas (${money(ins.fixedTotal)}) no dia ${short(ins.breakEvenDay)}. Daqui em diante é sobra.`
            : `Faltam ${money(Math.max(0, ins.fixedTotal * (1 - ins.fixedCoverage)))} de entradas para cobrir as contas fixas de ${money(ins.fixedTotal)}.`} />
        <Insight title={ins.phase === "past" ? "Média por dia" : "Ritmo de entradas"} big={money(ins.dailyAverage)} sub="por dia"
          text={ins.phase === "current" ? `Nos ${ins.daysLeft} dias que faltam devem entrar mais ${money(ins.expectedIncome)}.`
            : ins.phase === "past" ? `Em ${ins.daysElapsed} dias entraram ${money(totals.in)}.` : "O mês ainda não começou."} />
        <Insight title="Para fechar no azul" big={ins.phase === "past" ? "—" : ins.neededPerDay > 0 ? money(ins.neededPerDay) : "✓"} sub={ins.neededPerDay > 0 ? "por dia" : undefined}
          text={ins.phase === "past" ? "Mês fechado." : ins.neededPerDay > 0 ? `É o mínimo por dia para pagar os ${money(totals.pending)} que faltam.`
            : totals.pending > 0 ? `O caixa de hoje já paga os ${money(totals.pending)} que faltam no mês.` : "Todas as contas do mês estão pagas."} />
        <Insight title="Comparado ao mês passado" big={ins.vsPrevMonth == null ? "—" : `${ins.vsPrevMonth >= 0 ? "▲" : "▼"} ${Math.abs(Math.round(ins.vsPrevMonth * 100))}%`}
          tone={ins.vsPrevMonth == null ? undefined : ins.vsPrevMonth >= 0 ? "good" : "bad"}
          text={ins.vsPrevMonth == null ? (ins.bestDay ? `Melhor dia: ${short(ins.bestDay.day)}, com ${money(ins.bestDay.amount)}.` : "Sem entradas para comparar.")
            : `Entradas até ${short(today)} contra o mesmo dia do mês passado.${ins.topOut ? ` Maior saída: ${ins.topOut.label} (${Math.round(ins.topOut.share * 100)}%).` : ""}`} />
      </section>

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* extrato */}
        <section className="card min-w-0">
          <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">Lançamentos de {monthLabel}</h2>
            <div className="flex flex-wrap items-center gap-2 print:hidden">
              <Choice name="Mostrar" size="sm" value={filter} onChange={setFilter}
                options={[{ value: "all" as const, label: "Tudo" }, { value: "in" as const, label: "Entradas" }, { value: "out" as const, label: "Saídas" }]} />
              <input className="input w-40 py-1.5" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar no extrato" />
            </div>
          </header>
          {days.length === 0 ? <p className="py-6 text-center text-sm text-neutral-500">Nada encontrado.</p> : (
            <ol className="space-y-4">
              {(everything || q.trim() || filter !== "all" ? days : days.slice(0, RECENT_DAYS)).map((d) => (
                <li key={d.day + d.lines[0].id}>
                  <div className="sticky top-0 z-10 flex items-baseline justify-between gap-2 border-b border-neutral-200 bg-white/95 py-1.5 text-xs backdrop-blur dark:border-neutral-800 dark:bg-neutral-900/95">
                    <span className="font-semibold uppercase tracking-wide text-neutral-500 first-letter:uppercase">
                      {d.lines[0].kind === "opening" ? "Abertura do mês" : dayHead(d.day)}{d.day === today && d.lines[0].kind !== "opening" ? " · hoje" : ""}
                    </span>
                    <span className="tabular-nums text-neutral-500">saldo do dia <b className={d.closing < 0 ? "text-red-600 dark:text-red-400" : "text-neutral-800 dark:text-neutral-200"}>{money(d.closing)}</b></span>
                  </div>
                  <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
                    {d.lines.map((l) => (
                      <li key={l.id} className="group flex items-center gap-3 py-2.5 text-sm">
                        <span aria-hidden className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-base ${l.amount > 0 ? "bg-emerald-50 dark:bg-emerald-950/50" : l.amount < 0 ? "bg-red-50 dark:bg-red-950/40" : "bg-neutral-100 dark:bg-neutral-800"}`}>{ICON[l.kind]}</span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">{l.label}</p>
                          {l.detail && <p className="truncate text-xs text-neutral-500">{l.detail}</p>}
                        </div>
                        {l.entryId && (
                          <button type="button" className="text-xs text-neutral-400 opacity-0 hover:text-red-600 group-hover:opacity-100 focus:opacity-100 print:hidden" disabled={pending}
                            onClick={() => run(() => deleteCashEntryAction(slug, l.entryId!))} aria-label={`Apagar ${l.label}`}>apagar</button>
                        )}
                        <div className="text-right">
                          <p className={`font-semibold tabular-nums ${l.amount > 0 ? "text-emerald-700 dark:text-emerald-400" : l.amount < 0 ? "text-red-600 dark:text-red-400" : ""}`}>
                            {l.kind === "opening" ? money(l.balance) : signed(l.amount)}</p>
                          {l.kind !== "opening" && <p className="text-[11px] tabular-nums text-neutral-400">saldo {money(l.balance)}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          )}
          {!everything && !q.trim() && filter === "all" && days.length > RECENT_DAYS && (
            <button type="button" className="chip mt-4 w-full print:hidden" onClick={() => setEverything(true)}>
              Ver o mês inteiro ({days.length - RECENT_DAYS} dias anteriores e o saldo de abertura)
            </button>
          )}
        </section>

        <aside className="space-y-5">
          {/* contas programadas */}
          <section className="card">
            <h2 className="font-semibold">Programado para sair</h2>
            <p className="mb-2 text-xs text-neutral-500">Contas do mês que ainda não foram pagas, com o saldo previsto em cada vencimento.</p>
            {ledger.scheduled.length === 0 ? <p className="py-3 text-sm text-neutral-500">{ins.phase === "past" ? "Mês fechado." : "Nada a pagar. 🎉"}</p> : (
              <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
                {ledger.scheduled.map((s) => (
                  <li key={s.id} className="flex items-center gap-2 py-2.5 text-sm">
                    <span className={`w-12 shrink-0 rounded-lg px-1 py-1 text-center text-xs font-semibold tabular-nums ${s.overdue ? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"}`}>{short(s.day)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{s.label}{s.overdue && <span className="ml-1 text-xs font-semibold text-red-600 dark:text-red-400">atrasada</span>}</p>
                      <p className={`text-[11px] tabular-nums ${s.projected < 0 ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>saldo previsto {money(s.projected)}</p>
                    </div>
                    <span className="font-semibold tabular-nums text-red-600 dark:text-red-400">{signed(s.amount)}</span>
                    {s.expenseId && s.month && (
                      <button type="button" className="btn px-2.5 py-1 text-xs print:hidden" disabled={pending}
                        onClick={() => run(() => setExpensePaidAction(slug, s.expenseId!, s.month!, true))}>Pagar</button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <NewEntry slug={slug} month={month} today={today} currency={currency} pending={pending} run={run} money={money} />
        </aside>
      </div>
    </div>
  );
}

function Tile({ label, value, tone }: { label: string; value: string; tone: string }) {
  return (
    <div className="rounded-2xl bg-white/10 p-3 print:bg-transparent">
      <p className="text-[11px] uppercase tracking-wide text-white/60 print:text-neutral-500">{label}</p>
      <p className={`mt-0.5 whitespace-nowrap text-base font-bold tabular-nums sm:text-lg ${tone} print:text-black`}>{value}</p>
    </div>
  );
}

function Insight({ title, big, sub, text, bar, tone }: { title: string; big: string; sub?: string; text: string; bar?: number; tone?: "good" | "bad" }) {
  return (
    <div className="card">
      <p className="text-xs text-neutral-500">{title}</p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${tone === "good" ? "text-emerald-700 dark:text-emerald-400" : tone === "bad" ? "text-red-600 dark:text-red-400" : ""}`}>
        {big}{sub && <small className="ml-1 text-xs font-normal text-neutral-500">{sub}</small>}</p>
      {bar != null && (
        <div className="mt-2 h-2 rounded-full bg-neutral-100 dark:bg-neutral-800">
          <div className={`h-2 rounded-full ${bar >= 1 ? "bg-emerald-500" : "bg-amber-500"}`} style={{ width: `${Math.round(bar * 100)}%` }} />
        </div>
      )}
      <p className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">{text}</p>
    </div>
  );
}

function NewEntry({ slug, month, today, currency, pending, run, money }: {
  slug: string; month: string; today: string; currency: string; pending: boolean;
  run: (fn: () => Promise<{ ok: boolean; error?: string }>, after?: () => void) => void; money: (n: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CashEntryKind>("in");
  const [description, setDescription] = useState(PRESETS.in[0]);
  const [amount, setAmount] = useState("");
  const inMonth = today.slice(0, 7) === month;
  const [day, setDay] = useState(inMonth ? today : `${month}-01`);
  const [err, setErr] = useState("");
  const value = parseMoney(amount);

  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const dayOptions = Array.from({ length: last }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)
    .map((d) => ({ value: d, label: d === today ? `Hoje (${d.slice(8)}/${d.slice(5, 7)})` : d === addDays(today, -1) ? `Ontem (${d.slice(8)}/${d.slice(5, 7)})` : `${d.slice(8)}/${d.slice(5, 7)}` }));

  const pickKind = (k: CashEntryKind) => { setKind(k); setDescription(PRESETS[k][0]); };
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (description.trim().length < 2) { setErr("Escreva o que foi o lançamento."); return; }
    if (value == null || (kind !== "opening" && value <= 0)) { setErr("Informe o valor."); return; }
    setErr("");
    run(() => addCashEntryAction(slug, {
      kind, description, amount: value, day: kind === "opening" ? `${month}-01` : day,
      category: kind === "opening" ? "Saldo" : CATEGORY[description] ?? (kind === "in" ? "Outras entradas" : "Outras saídas"),
    }), () => { setOpen(false); setAmount(""); });
  };

  if (!open) return (
    <button type="button" className="btn w-full print:hidden" onClick={() => setOpen(true)}>+ Novo lançamento</button>
  );
  return (
    <form onSubmit={submit} className="card space-y-3 border-amber-300 print:hidden dark:border-amber-800">
      <h2 className="font-semibold">Novo lançamento</h2>
      <Choice name="Tipo" value={kind} onChange={pickKind}
        options={[{ value: "in" as const, label: "Entrada" }, { value: "out" as const, label: "Saída" }, { value: "opening" as const, label: "Saldo em caixa" }]} />
      {kind === "opening" && <p className="text-xs text-neutral-500">Quanto havia em caixa e no banco no dia 1º. O extrato passa a contar daqui, e os meses seguintes herdam o saldo.</p>}
      <PresetText name="Descrição" presets={PRESETS[kind]} value={description} onChange={setDescription} otherPlaceholder="Ex.: Venda de boné" />
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-neutral-500">Valor ({currency})</span>
        <input className="input text-lg tabular-nums" inputMode="decimal" placeholder="0,00" value={amount} onChange={(e) => setAmount(e.target.value)} />
        {value != null && value > 0 && <span className="mt-1 block text-xs text-neutral-500">{money(value)}</span>}
      </label>
      {kind !== "opening" && (
        <div>
          <span className="mb-1.5 block text-xs font-medium text-neutral-500">Dia</span>
          <SelectList name="Dia" options={dayOptions} value={day} onChange={setDay} />
        </div>
      )}
      {err && <p className="text-sm text-red-600">{err}</p>}
      <div className="flex gap-2">
        <button className="btn" type="submit" disabled={pending}>{pending ? "Salvando…" : "Lançar"}</button>
        <button className="chip" type="button" onClick={() => setOpen(false)}>Cancelar</button>
      </div>
    </form>
  );
}
