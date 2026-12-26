"use client";

import { useState } from "react";
import { bucketTotal, CATEGORIES, formatQty, type Bucket, type Flow, type Period, type StockCategory } from "@/core/stock";
import { formatMoney } from "@/core/money";
import type { Lang } from "@/core/types";

const W = 640, H = 240, PAD = { l: 48, r: 8, t: 14, b: 26 };
const GAP = 2; // espaço entre os pedaços da barra

// cores por tipo (claro e escuro), pela ordem fixa de CATEGORIES
const css = `.stk{${CATEGORIES.map((c) => `--stk-${c.key}:${c.light}`).join(";")}}
@media (prefers-color-scheme: dark){.stk{${CATEGORIES.map((c) => `--stk-${c.key}:${c.dark}`).join(";")}}}`;
const color = (k: StockCategory) => `var(--stk-${k})`;

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

const PERIODS: { key: Period; label: string; title: string }[] = [
  { key: "dia", label: "Dia", title: "últimos 30 dias" },
  { key: "mes", label: "Mês", title: "últimos 12 meses" },
  { key: "ano", label: "Ano", title: "últimos 5 anos" },
];

/** Barras empilhadas por tipo de produto: consumo (ou compras) por dia, mês ou ano, em quantidade ou em valor. */
export default function UsageChart({ charts, currency, lang }: { charts: Record<Period, Record<Flow, Bucket[]>>; currency: string; lang: Lang }) {
  const [period, setPeriod] = useState<Period>("mes");
  const [flow, setFlow] = useState<Flow>("out");
  const [metric, setMetric] = useState<"qty" | "value">("qty");
  const [hover, setHover] = useState<number | null>(null);
  /** Tipo escolhido na legenda: o gráfico mostra só ele (e a escala se ajusta). */
  const [only, setOnly] = useState<StockCategory | null>(null);

  const all = charts[period][flow];
  const present = CATEGORIES.filter((c) => all.some((b) => (b.byCat[c.key]?.[metric] ?? 0) > 0));
  const focus = only && present.some((c) => c.key === only) ? only : null;
  const data = focus ? all.map((b) => ({ ...b, byCat: b.byCat[focus] ? { [focus]: b.byCat[focus] } : {} })) : all;
  const fmt = (n: number) => (metric === "value" ? formatMoney(Math.round(n * 100) / 100, currency, lang) : formatQty(Math.round(n * 10) / 10));
  const short = (n: number) => (metric === "value" && n >= 1000 ? `${Math.round(n / 100) / 10}k` : formatQty(Math.round(n * 10) / 10));
  const cats = focus ? present.filter((c) => c.key === focus) : present;
  const totals = data.map((b) => bucketTotal(b, metric));
  const max = niceMax(Math.max(0, ...totals));
  const plotH = H - PAD.t - PAD.b;
  const slot = (W - PAD.l - PAD.r) / data.length;
  const barW = Math.max(4, Math.min(34, slot * 0.62));
  const y = (v: number) => PAD.t + plotH - (v / max) * plotH;
  const sum = totals.reduce((s, v) => s + v, 0);
  const best = totals.indexOf(Math.max(...totals));
  const what = flow === "out" ? "Consumo" : "Compras";
  const unitWord = metric === "qty" ? "itens" : "valor";

  const seg = "rounded-lg px-2.5 py-1 text-xs font-medium";
  const on = "bg-white text-neutral-900 shadow-sm dark:bg-neutral-700 dark:text-white";
  const off = "text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200";
  const Toggle = <T extends string>({ value, set, options, label }: { value: T; set: (v: T) => void; options: { key: T; label: string }[]; label: string }) => (
    <div role="group" aria-label={label} className="inline-flex gap-0.5 rounded-xl bg-neutral-100 p-0.5 dark:bg-neutral-800">
      {options.map((o) => (
        <button key={o.key} type="button" aria-pressed={value === o.key} onClick={() => { set(o.key); setHover(null); }} className={`${seg} ${value === o.key ? on : off}`}>{o.label}</button>
      ))}
    </div>
  );

  const hb = hover !== null ? data[hover] : null;

  return (
    <section className="card stk mt-6">
      <style>{css}</style>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">{what} por tipo de produto{focus ? `: ${CATEGORIES.find((c) => c.key === focus)!.label}` : ""}</h2>
          <p className="text-xs text-neutral-500">
            {PERIODS.find((p) => p.key === period)!.title}: <b className="text-neutral-700 dark:text-neutral-200">{fmt(sum)}</b> {metric === "qty" ? "itens" : ""}
            {sum > 0 && <> · maior {period === "dia" ? "dia" : period === "mes" ? "mês" : "ano"}: {data[best].label} ({fmt(totals[best])})</>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Toggle label="Período" value={period} set={setPeriod} options={PERIODS} />
          <Toggle label="Movimento" value={flow} set={setFlow} options={[{ key: "out", label: "Consumo" }, { key: "in", label: "Compras" }]} />
          <Toggle label="Medida" value={metric} set={setMetric} options={[{ key: "qty", label: "Quantidade" }, { key: "value", label: "Valor" }]} />
        </div>
      </div>

      {present.length > 1 && (
        <ul className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-1 text-xs text-neutral-600 dark:text-neutral-300" aria-label="Tipos de produto (toque para ver só um)">
          {present.map((c) => (
            <li key={c.key}>
              <button type="button" aria-pressed={focus === c.key} onClick={() => { setOnly(focus === c.key ? null : c.key); setHover(null); }}
                className={`flex items-center gap-1.5 rounded-lg px-2 py-1 ${focus && focus !== c.key ? "opacity-40" : ""} ${focus === c.key ? "bg-neutral-100 font-medium dark:bg-neutral-800" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}>
                <i className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: color(c.key) }} />{c.label}
              </button>
            </li>
          ))}
          {focus && <li><button type="button" className="px-2 py-1 underline" onClick={() => setOnly(null)}>Ver todos</button></li>}
        </ul>
      )}

      {sum === 0 ? (
        <p className="py-12 text-center text-sm text-neutral-500">Nenhuma {flow === "out" ? "saída" : "entrada"} registrada nesse período ainda.</p>
      ) : (
        <div className="relative mt-2">
          <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full touch-pan-y select-none" role="img"
            aria-label={`${what} por tipo de produto, ${PERIODS.find((p) => p.key === period)!.title}, em ${unitWord}`}
            onPointerLeave={() => setHover(null)}>
            {[0, 0.25, 0.5, 0.75, 1].map((t) => (
              <g key={t}>
                <line x1={PAD.l} x2={W - PAD.r} y1={y(t * max)} y2={y(t * max)} className="stroke-neutral-200 dark:stroke-neutral-800" strokeWidth={1} />
                <text x={PAD.l - 6} y={y(t * max) + 4} textAnchor="end" className="fill-neutral-500 text-[11px]">{short(t * max)}</text>
              </g>
            ))}
            {data.map((b, i) => {
              const cx = PAD.l + slot * i + slot / 2;
              const x = cx - barW / 2;
              let base = PAD.t + plotH;
              const parts = cats.map((c) => ({ c, v: b.byCat[c.key]?.[metric] ?? 0 })).filter((p) => p.v > 0);
              const showLabel = data.length <= 12 || i % 3 === (data.length - 1) % 3;
              return (
                <g key={b.key} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)}>
                  <rect x={cx - slot / 2} y={PAD.t} width={slot} height={plotH} className={hover === i ? "fill-neutral-500/10" : "fill-transparent"} />
                  {parts.map((p, j) => {
                    const h = (p.v / max) * plotH;
                    const top = base - h;
                    const last = j === parts.length - 1;
                    // espaço de 2px entre os pedaços; o de cima tem a ponta arredondada
                    const hh = Math.max(0, h - (j > 0 ? GAP : 0));
                    const yTop = top;
                    const r = last ? Math.min(4, hh / 2, barW / 2) : 0;
                    const yb = base - (j > 0 ? GAP : 0);
                    const d = hh <= 0 ? "" : `M${x},${yb} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yb} Z`;
                    base = top;
                    return <path key={p.c.key} d={d} style={{ fill: color(p.c.key) }} />;
                  })}
                  {showLabel && <text x={cx} y={H - 8} textAnchor="middle" className={`text-[11px] ${hover === i ? "fill-neutral-900 font-semibold dark:fill-neutral-100" : "fill-neutral-500"}`}>{b.label}</text>}
                </g>
              );
            })}
            <line x1={PAD.l} x2={W - PAD.r} y1={PAD.t + plotH} y2={PAD.t + plotH} className="stroke-neutral-300 dark:stroke-neutral-700" strokeWidth={1} />
          </svg>
          {hb && hover !== null && (
            <div className="pointer-events-none absolute top-0 z-10 w-52 rounded-xl border border-neutral-200 bg-white p-2.5 text-xs shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
              style={{ left: `clamp(0px, calc(${((PAD.l + slot * hover + slot / 2) / W) * 100}% - 104px), calc(100% - 208px))` }}>
              <p className="mb-1 font-semibold">{hb.label} · {fmt(totals[hover])}</p>
              {cats.filter((c) => (hb.byCat[c.key]?.[metric] ?? 0) > 0).map((c) => (
                <p key={c.key} className="flex items-center justify-between gap-2 tabular-nums">
                  <span className="flex items-center gap-1.5"><i className="inline-block h-2 w-2 rounded-sm" style={{ background: color(c.key) }} />{c.label}</span>
                  <span>{fmt(hb.byCat[c.key]![metric])}</span>
                </p>
              ))}
              {totals[hover] === 0 && <p className="text-neutral-500">Nada nesse período.</p>}
            </div>
          )}
        </div>
      )}

      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-neutral-500">Ver os números</summary>
        <div className="overflow-x-auto">
          <table className="mt-2 w-full text-left tabular-nums">
            <thead className="text-neutral-500">
              <tr><th className="py-1 font-medium">{period === "dia" ? "Dia" : period === "mes" ? "Mês" : "Ano"}</th>
                {cats.map((c) => <th key={c.key} className="px-1 text-right font-medium">{c.label}</th>)}<th className="text-right font-medium">Total</th></tr>
            </thead>
            <tbody>
              {data.map((b, i) => (
                <tr key={b.key} className="border-t border-neutral-100 dark:border-neutral-800">
                  <td className="py-1">{b.label}</td>
                  {cats.map((c) => <td key={c.key} className="px-1 text-right">{b.byCat[c.key]?.[metric] ? fmt(b.byCat[c.key]![metric]) : "–"}</td>)}
                  <td className="text-right font-medium">{fmt(totals[i])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
