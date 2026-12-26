"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  buyNow, CATEGORIES, categoryOf, formatQty, LEVEL_LABEL, REASON_LABEL, REASONS, RESTOCK_COVER_DAYS, restockAfterOut, stockLevel, UNITS, unitLabel,
  type Bucket, type Restock, type DurationStats, type Flow, type MoveKind, type MoveReason, type Period, type StockCategory, type StockItem, type StockMove, type StockUnit,
} from "@/core/stock";
import { formatMoney } from "@/core/money";
import type { Lang } from "@/core/types";
import Sheet, { Label } from "../agenda/Sheet";
import Scanner from "./Scanner";
import UsageChart from "./UsageChart";
import { addMoveAction, archiveItemAction, saveItemAction } from "./actions";

type Barber = { id: string; name: string };

const LEVEL_CLS = {
  zerado: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  critico: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300",
  baixo: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  ok: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
};
const LEVEL_ICON = { zerado: "⛔", critico: "⚠️", baixo: "▾", ok: "✓" };

type Tab = "produtos" | "reposicao" | "consumo";

const URGENCY = {
  agora: { label: "Comprar agora", cls: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" },
  semana: { label: "Comprar esta semana", cls: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  planejado: { label: "No prazo", cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300" },
  sem_dados: { label: "Sem histórico", cls: "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300" },
};

export default function Stock({ slug, shopName, items, stats, restocks, recent, charts, barbers, currency, lang, tz }: {
  slug: string; shopName: string; items: StockItem[]; stats: Record<string, DurationStats>; restocks: Record<string, Restock>; recent: Record<string, StockMove[]>;
  charts: Record<Period, Record<Flow, Bucket[]>>; barbers: Barber[]; currency: string; lang: Lang; tz: string;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("produtos");
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<StockCategory | "todos" | "criticos">("todos");
  const [showArchived, setShowArchived] = useState(false);
  const [scan, setScan] = useState(false);
  const [form, setForm] = useState<{ item: StockItem | null; barcode?: string } | null>(null);
  const [move, setMove] = useState<{ item: StockItem; kind: MoveKind; qty?: number } | null>(null);
  const [open, setOpen] = useState<StockItem | null>(null);
  const [toast, setToast] = useState("");

  const money = (n: number) => formatMoney(Math.round(n * 100) / 100, currency, lang);
  const day = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: tz, day: "2-digit", month: "2-digit", year: "2-digit" }).format(new Date(iso));
  const active = items.filter((i) => i.active);
  const critical = buyNow(active, stats);
  const stockValue = active.reduce((s, i) => s + Math.max(0, i.qty) * (i.cost ?? 0), 0);

  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return items.filter((i) => i.active !== showArchived)
      .filter((i) => cat === "todos" || (cat === "criticos" ? critical.includes(i) : i.category === cat))
      .filter((i) => !t || i.name.toLowerCase().includes(t) || i.barcode === t.replace(/\s+/g, ""))
      .sort((a, b) => {
        // o que precisa comprar primeiro: urgência da reposição, depois a situação do estoque
        const u = { agora: 0, semana: 1, planejado: 2, sem_dados: 3 };
        const r = { zerado: 0, critico: 1, baixo: 2, ok: 3 };
        return u[restocks[a.id]?.urgency ?? "sem_dados"] - u[restocks[b.id]?.urgency ?? "sem_dados"] || r[stockLevel(a)] - r[stockLevel(b)] || a.name.localeCompare(b.name);
      });
  }, [items, q, cat, showArchived, critical, restocks]);

  /** Código lido: abre o produto (para dar entrada ou saída) ou o cadastro com o código já preenchido. */
  function onCode(code: string) {
    const c = code.replace(/\s+/g, "");
    setScan(false);
    const it = items.find((i) => i.barcode === c);
    if (it) { if (!it.active) setShowArchived(true); setOpen(it); }
    else setForm({ item: null, barcode: c });
  }

  const flash = (msg: string) => { setToast(msg); setTimeout(() => setToast(""), 3500); };

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-neutral-500">Estoque</p>
          <h1 className="text-2xl font-bold">Produtos e insumos</h1>
        </div>
        <div className="flex gap-2">
          <button className="chip font-medium" onClick={() => setScan(true)}>📷 Ler código de barras</button>
          <button className="btn" onClick={() => setForm({ item: null })}>+ Novo produto</button>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Produtos" value={String(active.length)} />
        <Kpi label="Para comprar agora" value={String(critical.length)} alert={critical.length > 0} />
        <Kpi label="Valor parado no estoque" value={money(stockValue)} />
        <Kpi label="Saídas nos últimos 30 dias" value={formatQty(charts.dia.out.reduce((s, b) => s + Object.values(b.byCat).reduce((x, c) => x + (c?.qty ?? 0), 0), 0))} />
      </section>

      {critical.length > 0 && (
        <section role="alert" className="card mt-6 border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/30">
          <h2 className="font-semibold text-red-800 dark:text-red-300">⚠️ Estoque baixo: {critical.length} {critical.length === 1 ? "produto precisa" : "produtos precisam"} de compra agora</h2>
          <ul className="mt-2 divide-y divide-red-200/60 text-sm dark:divide-red-900/60">
            {critical.map((i) => {
              const s = stats[i.id];
              return (
                <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <button className="text-left" onClick={() => setOpen(i)}>
                    <b>{i.name}</b>
                    <span className="block text-xs text-neutral-600 dark:text-neutral-400">
                      {i.qty <= 0 ? "acabou" : `tem ${formatQty(i.qty)} ${unitLabel(i.unit, i.qty)}`} · mínimo {formatQty(i.minQty)}
                      {s?.daysLeft != null && i.qty > 0 ? ` · acaba em ~${s.daysLeft} dia(s)` : ""}
                      {i.leadDays > 0 ? ` · entrega em ${i.leadDays} dia(s)` : ""}
                    </span>
                  </button>
                  <button className="chip py-1 text-xs font-medium" onClick={() => setMove({ item: i, kind: "in", qty: restocks[i.id]?.suggestQty || undefined })}>+ Registrar compra</button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div role="tablist" aria-label="Partes do estoque" className="mt-6 flex gap-1 border-b border-neutral-200 dark:border-neutral-800">
        {([["produtos", "📦 Produtos"], ["reposicao", "🛒 Reposição"], ["consumo", "📊 Consumo"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === k ? "border-amber-500 text-neutral-900 dark:text-white" : "border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"}`}>
            {l}{k === "reposicao" && critical.length > 0 && <span className="ml-1.5 rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white">{critical.length}</span>}
          </button>
        ))}
      </div>

      {tab === "consumo" && <UsageChart charts={charts} currency={currency} lang={lang} />}
      {tab === "reposicao" && (
        <Reposicao items={active} restocks={restocks} stats={stats} day={day} shopName={shopName}
          onBuy={(i, qty) => setMove({ item: i, kind: "in", qty })} onOpen={setOpen} />
      )}

      {tab === "produtos" && <section className="mt-4">
        <div className="flex flex-wrap items-center gap-2">
          <input className="input max-w-xs" placeholder="Buscar pelo nome ou código" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              // leitor USB: digita o código e aperta Enter
              if (e.key === "Enter" && /^[0-9A-Za-z\-.]{4,40}$/.test(q.trim())) {
                const it = items.find((i) => i.barcode === q.trim());
                if (it) { setOpen(it); setQ(""); }
              }
            }} aria-label="Buscar produto" />
          <div className="flex flex-wrap gap-1.5">
            <Chip on={cat === "todos"} onClick={() => setCat("todos")}>Todos</Chip>
            {critical.length > 0 && <Chip on={cat === "criticos"} onClick={() => setCat("criticos")}>⚠️ Comprar agora</Chip>}
            {CATEGORIES.filter((c) => items.some((i) => i.category === c.key)).map((c) => (
              <Chip key={c.key} on={cat === c.key} onClick={() => setCat(c.key)}>
                <i className="mr-1.5 inline-block h-2 w-2 rounded-sm align-middle" style={{ background: c.light }} />{c.label}
              </Chip>
            ))}
          </div>
        </div>

        {list.length === 0 ? (
          <div className="card mt-4 py-10 text-center text-sm text-neutral-500">
            {items.length === 0 ? (
              <>
                <p className="text-3xl" aria-hidden>📦</p>
                <p className="mt-2 font-medium text-neutral-700 dark:text-neutral-200">Cadastre o primeiro produto</p>
                <p className="mt-1">Leia o código de barras da embalagem ou cadastre na mão. Depois é só registrar as entradas e saídas.</p>
              </>
            ) : "Nenhum produto com esse filtro."}
          </div>
        ) : (
          <ul className="mt-4 grid gap-3 md:grid-cols-2">
            {list.map((i) => {
              const lvl = stockLevel(i);
              const s = stats[i.id];
              const c = categoryOf(i.category);
              return (
                <li key={i.id} className="card flex flex-col gap-3">
                  <button className="flex items-start justify-between gap-3 text-left" onClick={() => setOpen(i)}>
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{i.name}</span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                        <i className="inline-block h-2 w-2 rounded-sm" style={{ background: c.light }} />{c.label}{i.barcode ? ` · ${i.barcode}` : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block text-lg font-bold tabular-nums">{formatQty(i.qty)} <span className="text-xs font-normal text-neutral-500">{unitLabel(i.unit, i.qty)}</span></span>
                      <span className={`mt-0.5 inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${LEVEL_CLS[lvl]}`}>{LEVEL_ICON[lvl]} {LEVEL_LABEL[lvl]}</span>
                    </span>
                  </button>
                  <p className="text-xs text-neutral-600 dark:text-neutral-400">
                    {restocks[i.id]?.buyBy && <span className={`mr-1.5 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${URGENCY[restocks[i.id].urgency].cls}`}>
                      {restocks[i.id].urgency === "agora" ? "Comprar agora" : `Repor até ${day(restocks[i.id].buyBy!)}`}</span>}
                    {s?.avgDays ? <>Cada saída dura <b>~{formatQty(s.avgDays)} dias</b>{s.daysLeft != null ? <> · o estoque acaba em <b>~{s.daysLeft} dias</b></> : null}</>
                      : s?.lastOut ? <>Última saída em {day(s.lastOut)}. Na próxima saída já dá para ver quanto durou.</>
                      : "Ainda sem saídas registradas."}
                  </p>
                  {!showArchived && (
                    <div className="flex gap-2">
                      <button className="chip flex-1 py-1.5 text-sm font-medium" disabled={i.qty <= 0} onClick={() => setMove({ item: i, kind: "out" })}>− Saída</button>
                      <button className="chip flex-1 py-1.5 text-sm font-medium" onClick={() => setMove({ item: i, kind: "in" })}>+ Entrada</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {items.some((i) => !i.active) && (
          <button className="mt-4 text-xs text-neutral-500 underline" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? "Voltar para os produtos ativos" : `Ver produtos arquivados (${items.filter((i) => !i.active).length})`}
          </button>
        )}
      </section>}

      {toast && <div role="status" className="fixed bottom-4 left-1/2 z-[60] -translate-x-1/2 rounded-xl bg-neutral-900 px-4 py-2.5 text-sm text-white shadow-lg dark:bg-amber-500 dark:text-neutral-950">{toast}</div>}

      {scan && <Scanner onCode={onCode} onClose={() => setScan(false)} />}
      {form && (
        <ItemForm slug={slug} item={form.item} barcode={form.barcode ?? form.item?.barcode ?? ""} currency={currency}
          onClose={() => setForm(null)}
          onSaved={(msg) => { setForm(null); setOpen(null); flash(msg); router.refresh(); }} />
      )}
      {move && (
        <MoveForm slug={slug} item={move.item} kind={move.kind} qty0={move.qty} stats={stats[move.item.id]} day={day} barbers={barbers} currency={currency} tz={tz}
          onClose={() => setMove(null)}
          onSaved={(msg) => { setMove(null); setOpen(null); flash(msg); router.refresh(); }} />
      )}
      {open && !move && !form && !scan && (
        <ItemSheet slug={slug} item={items.find((i) => i.id === open.id) ?? open} stats={stats[open.id]} moves={recent[open.id] ?? []} barbers={barbers}
          money={money} day={day}
          onClose={() => setOpen(null)}
          onMove={(kind) => setMove({ item: open, kind })}
          onEdit={() => setForm({ item: open })}
          onArchived={(msg) => { setOpen(null); flash(msg); router.refresh(); }} />
      )}
    </main>
  );
}

function Kpi({ label, value, alert }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className={`card ${alert ? "border-red-300 dark:border-red-900" : ""}`}>
      <p className="text-xs text-neutral-500">{label}</p>
      <p className={`mt-1 text-2xl font-bold tabular-nums ${alert ? "text-red-700 dark:text-red-400" : ""}`}>{value}</p>
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-pressed={on} onClick={onClick} className={`chip py-1.5 text-xs ${on ? "chip-on font-medium" : ""}`}>{children}</button>;
}

function Stepper({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const n = Number(value.replace(",", ".")) || 0;
  return (
    <div className="flex items-center gap-2">
      <button type="button" className="chip w-11 text-lg" aria-label="Menos" onClick={() => onChange(String(Math.max(0, n - 1)))}>−</button>
      <input className="input text-center text-lg font-semibold tabular-nums" inputMode="decimal" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
      <button type="button" className="chip w-11 text-lg" aria-label="Mais" onClick={() => onChange(String(n + 1))}>+</button>
    </div>
  );
}

const toNum = (s: string) => (s.trim() === "" ? null : Number(s.replace(",", ".")));

function ItemForm({ slug, item, barcode, currency, onClose, onSaved }: {
  slug: string; item: StockItem | null; barcode: string; currency: string; onClose: () => void; onSaved: (msg: string) => void;
}) {
  const [name, setName] = useState(item?.name ?? "");
  const [category, setCategory] = useState<StockCategory>(item?.category ?? "cosmeticos");
  const [unit, setUnit] = useState<StockUnit>(item?.unit ?? "un");
  const [code, setCode] = useState(barcode);
  const [minQty, setMinQty] = useState(item ? String(item.minQty) : "2");
  const [cost, setCost] = useState(item?.cost != null ? String(item.cost) : "");
  const [initial, setInitial] = useState("0");
  const [lead, setLead] = useState(String(item?.leadDays ?? 3));
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const [scanning, setScanning] = useState(false);

  function save(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    start(async () => {
      const r = await saveItemAction(slug, {
        id: item?.id, name, category, unit, barcode: code || null, minQty: toNum(minQty) ?? 0, cost: toNum(cost), leadDays: Math.round(toNum(lead) ?? 0),
        ...(item ? {} : { initialQty: toNum(initial) ?? 0 }),
      });
      if (!r.ok) setError(r.error);
      else onSaved(item ? "Produto atualizado" : "Produto cadastrado");
    });
  }

  return (
    <Sheet title={item ? "Editar produto" : "Novo produto"} onClose={onClose}>
      <form onSubmit={save}>
        {!item && barcode && <p className="rounded-xl bg-amber-50 p-3 text-sm dark:bg-amber-950/40">Código <b>{barcode}</b> ainda não está cadastrado. Preencha o produto abaixo.</p>}
        <Label>Nome do produto</Label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Coloração fator 6" maxLength={80} required autoFocus={!item} />
        <Label>Tipo</Label>
        <div className="grid grid-cols-2 gap-1.5">
          {CATEGORIES.map((c) => (
            <button type="button" key={c.key} onClick={() => setCategory(c.key)} aria-pressed={category === c.key}
              className={`chip py-1.5 text-left text-xs ${category === c.key ? "chip-on font-medium" : ""}`} title={c.hint}>
              <i className="mr-1.5 inline-block h-2 w-2 rounded-sm align-middle" style={{ background: c.light }} />{c.label}
            </button>
          ))}
        </div>
        <p className="mt-1 text-xs text-neutral-500">{CATEGORIES.find((c) => c.key === category)?.hint}</p>
        <Label>Código de barras (opcional)</Label>
        <div className="flex gap-2">
          <input className="input" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Digite, leia pela câmera ou com o leitor USB" maxLength={40} />
          <button type="button" className="chip shrink-0" onClick={() => setScanning(true)} aria-label="Ler pela câmera">📷</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Contado em</Label>
            <select className="input" value={unit} onChange={(e) => setUnit(e.target.value as StockUnit)}>
              {UNITS.map((u) => <option key={u.key} value={u.key}>{u.plural}</option>)}
            </select>
          </div>
          <div>
            <Label>Custo de cada ({currency})</Label>
            <input className="input" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="Opcional" />
          </div>
        </div>
        <Label>Estoque mínimo (alerta de estoque crítico)</Label>
        <Stepper value={minQty} onChange={setMinQty} label="Estoque mínimo" />
        <p className="mt-1 text-xs text-neutral-500">É a reserva de segurança. Quando o estoque chegar nesse número ou menos, o painel avisa que precisa comprar.</p>
        <Label>Prazo de entrega do fornecedor (dias)</Label>
        <Stepper value={lead} onChange={setLead} label="Prazo de entrega" />
        <p className="mt-1 text-xs text-neutral-500">Entra na data de recompra: a compra tem que chegar antes de o estoque bater no mínimo.</p>
        {!item && (
          <>
            <Label>Quanto tem agora</Label>
            <Stepper value={initial} onChange={setInitial} label="Quanto tem agora" />
          </>
        )}
        {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
        <button className="btn mt-5 w-full" disabled={pending || !name.trim()}>{pending ? "Salvando..." : "Salvar"}</button>
      </form>
      {scanning && <Scanner onCode={(c) => { setCode(c.replace(/\s+/g, "")); setScanning(false); }} onClose={() => setScanning(false)} />}
    </Sheet>
  );
}

/** Data e hora local (AAAA-MM-DDTHH:MM) no fuso da barbearia, para o campo de data. */
function localNow(tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Converte "AAAA-MM-DDTHH:MM" no fuso da barbearia para ISO com fuso. */
function zonedIso(local: string, tz: string) {
  const guess = new Date(local + ":00Z");
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(guess).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess.getTime() - (asUtc - guess.getTime())).toISOString();
}

function MoveForm({ slug, item, kind: k0, qty0, stats, day, barbers, currency, tz, onClose, onSaved }: {
  slug: string; item: StockItem; kind: MoveKind; qty0?: number; stats?: DurationStats; day: (iso: string) => string; barbers: Barber[]; currency: string; tz: string; onClose: () => void; onSaved: (msg: string) => void;
}) {
  const [kind, setKind] = useState<MoveKind>(k0);
  const [qty, setQty] = useState(k0 === "adjust" ? String(item.qty) : String(qty0 ?? 1));
  const [reason, setReason] = useState<MoveReason>(REASONS[k0][0].key);
  const [cost, setCost] = useState(item.cost != null ? String(item.cost) : "");
  const [barber, setBarber] = useState("");
  const [note, setNote] = useState("");
  const [when, setWhen] = useState(() => localNow(tz));
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const n = toNum(qty) ?? 0;
  const after = kind === "in" ? item.qty + n : kind === "out" ? item.qty - n : n;
  // na saída: com quanto fica, quantos dias dura e até quando comprar de novo
  const next = kind === "out" && n > 0 && after >= 0 ? restockAfterOut(item, stats, n) : null;
  const lvlAfter = stockLevel({ qty: after, minQty: item.minQty });
  const restockLine = (r: Restock | null) => !r ? "" : r.daysLeft == null
    ? (r.urgency === "agora" ? " Chegou no estoque mínimo: compre agora." : "")
    : ` Dá para ~${r.daysLeft} dias. ${r.urgency === "agora" ? "Compre agora para não faltar." : `Repor até ${day(r.buyBy!)}.`}`;

  function pick(k: MoveKind) {
    setKind(k); setReason(REASONS[k][0].key);
    if (k === "adjust") setQty(String(item.qty)); else if (kind === "adjust") setQty("1");
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const atChanged = when !== localNow(tz);
    start(async () => {
      const r = await addMoveAction(slug, {
        itemId: item.id, kind, qty: n, reason, unitCost: kind === "in" ? toNum(cost) : null,
        barberId: kind === "out" && barber ? barber : null, note: note || null, ...(atChanged && when ? { at: zonedIso(when, tz) } : {}),
      });
      if (!r.ok) setError(r.error);
      else onSaved(`${kind === "in" ? "Entrada" : kind === "out" ? "Saída" : "Contagem"} registrada. Agora tem ${formatQty(r.qty ?? after)} ${unitLabel(item.unit, r.qty ?? after)}.${restockLine(next)}`);
    });
  }

  return (
    <Sheet title={item.name} onClose={onClose}>
      <form onSubmit={save}>
        <div role="group" aria-label="Tipo de movimento" className="grid grid-cols-3 gap-1 rounded-xl bg-neutral-100 p-1 dark:bg-neutral-800">
          {([["out", "− Saída"], ["in", "+ Entrada"], ["adjust", "Contagem"]] as const).map(([k, l]) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => pick(k)}
              className={`rounded-lg py-2 text-sm font-medium ${kind === k ? "bg-white shadow-sm dark:bg-neutral-700" : "text-neutral-500"}`}>{l}</button>
          ))}
        </div>
        <p className="mt-3 text-sm text-neutral-500">Tem agora: <b className="text-neutral-800 dark:text-neutral-100">{formatQty(item.qty)} {unitLabel(item.unit, item.qty)}</b></p>
        <Label>{kind === "adjust" ? "Quanto você contou" : kind === "in" ? "Quanto entrou" : "Quanto saiu"} ({UNITS.find((u) => u.key === item.unit)?.plural})</Label>
        <Stepper value={qty} onChange={setQty} label="Quantidade" />
        <p className={`mt-1 text-xs ${after < 0 ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>
          {after < 0 ? "Não tem essa quantidade. Se a contagem estiver errada, use Contagem." : `Vai ficar com ${formatQty(after)} ${unitLabel(item.unit, after)}.`}
        </p>
        {next && (
          <div className={`mt-2 rounded-xl p-3 text-sm ${next.urgency === "agora" || lvlAfter === "zerado" || lvlAfter === "critico" ? "bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-300" : "bg-neutral-50 dark:bg-neutral-800/60"}`}>
            <p>Depois desta saída fica com <b>{formatQty(after)} {unitLabel(item.unit, after)}</b> no estoque.</p>
            {next.daysLeft != null ? (
              <p className="mt-0.5">Dá para <b>~{next.daysLeft} dias</b> · {next.urgency === "agora"
                ? <b>compre agora para não faltar</b>
                : <>repor até <b>{day(next.buyBy!)}</b> ({next.buyInDays} {next.buyInDays === 1 ? "dia" : "dias"})</>}</p>
            ) : (
              <p className="mt-0.5 text-neutral-500">{lvlAfter === "zerado" || lvlAfter === "critico" ? "Vai chegar no estoque mínimo: compre agora." : "Depois de mais uma saída já dá para calcular quantos dias dura."}</p>
            )}
          </div>
        )}
        {kind !== "adjust" && (
          <>
            <Label>Motivo</Label>
            <div className="flex flex-wrap gap-1.5">
              {REASONS[kind].map((r) => <Chip key={r.key} on={reason === r.key} onClick={() => setReason(r.key)}>{r.label}</Chip>)}
            </div>
          </>
        )}
        {kind === "in" && (
          <>
            <Label>Custo de cada ({currency})</Label>
            <input className="input" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="Opcional" />
          </>
        )}
        {kind === "out" && barbers.length > 0 && (
          <>
            <Label>Quem usou (opcional)</Label>
            <select className="input" value={barber} onChange={(e) => setBarber(e.target.value)}>
              <option value="">Ninguém em especial</option>
              {barbers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </>
        )}
        <Label>Data</Label>
        <input type="datetime-local" className="input" value={when} max={localNow(tz)} onChange={(e) => setWhen(e.target.value)} />
        {kind === "out" && <p className="mt-1 text-xs text-neutral-500">A data da saída conta quanto o produto durou: da saída anterior até esta.</p>}
        <Label>Observação (opcional)</Label>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
        {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
        <button className="btn mt-5 w-full" disabled={pending || after < 0 || (kind !== "adjust" && n <= 0)}>{pending ? "Salvando..." : "Registrar"}</button>
      </form>
    </Sheet>
  );
}

function ItemSheet({ slug, item, stats, moves, barbers, money, day, onClose, onMove, onEdit, onArchived }: {
  slug: string; item: StockItem; stats?: DurationStats; moves: StockMove[]; barbers: Barber[];
  money: (n: number) => string; day: (iso: string) => string;
  onClose: () => void; onMove: (k: MoveKind) => void; onEdit: () => void; onArchived: (msg: string) => void;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const lvl = stockLevel(item);
  const who = (id: string | null) => barbers.find((b) => b.id === id)?.name;
  return (
    <Sheet title={item.name} onClose={onClose}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-3xl font-bold tabular-nums">{formatQty(item.qty)} <span className="text-sm font-normal text-neutral-500">{unitLabel(item.unit, item.qty)}</span></p>
          <p className="text-xs text-neutral-500">{categoryOf(item.category).label} · mínimo {formatQty(item.minQty)}{item.cost != null ? ` · ${money(item.cost)} cada` : ""}{item.barcode ? ` · código ${item.barcode}` : ""}</p>
        </div>
        <span className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${LEVEL_CLS[lvl]}`}>{LEVEL_ICON[lvl]} {LEVEL_LABEL[lvl]}</span>
      </div>
      {item.active && (
        <div className="mt-4 grid grid-cols-3 gap-2">
          <button className="chip py-2 text-sm font-medium" disabled={item.qty <= 0} onClick={() => onMove("out")}>− Saída</button>
          <button className="chip py-2 text-sm font-medium" onClick={() => onMove("in")}>+ Entrada</button>
          <button className="chip py-2 text-sm font-medium" onClick={() => onMove("adjust")}>Contagem</button>
        </div>
      )}

      <Label>Quanto durou</Label>
      {stats && stats.periods.length > 0 ? (
        <div className="rounded-xl bg-neutral-50 p-3 text-sm dark:bg-neutral-800/60">
          <p>Cada saída dura em média <b>{formatQty(stats.avgDays ?? 0)} dias</b>{stats.daysPerUnit ? <> ({formatQty(Math.round(stats.daysPerUnit * 10) / 10)} dias por {unitLabel(item.unit, 1)})</> : null}.</p>
          {stats.nextOut && <p className="mt-1 text-neutral-600 dark:text-neutral-300">Próxima saída prevista: <b>{new Date(stats.nextOut) < new Date() ? `a qualquer momento (era para ${day(stats.nextOut)})` : day(stats.nextOut)}</b>{stats.daysLeft != null ? <> · o estoque atual acaba em ~<b>{stats.daysLeft} dias</b></> : null}</p>}
          <ul className="mt-2 space-y-1 text-xs text-neutral-600 dark:text-neutral-400">
            {stats.periods.slice(0, 6).map((p) => (
              <li key={p.from} className="flex justify-between gap-2 tabular-nums">
                <span>Saída de {day(p.from)} ({formatQty(p.qty)} {unitLabel(item.unit, p.qty)}) até a de {day(p.to)}</span>
                <b className="shrink-0">durou {p.days} {p.days === 1 ? "dia" : "dias"}</b>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-neutral-500">Precisa de pelo menos duas saídas para saber quanto o produto dura. Ex.: saiu dia 10 e de novo dia 20, durou 10 dias.</p>
      )}

      <Label>Últimas movimentações</Label>
      {moves.length ? (
        <ul className="divide-y divide-neutral-100 text-sm dark:divide-neutral-800">
          {moves.slice(0, 15).map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0">
                <span className="block truncate">{REASON_LABEL[m.reason]}{who(m.barberId) ? ` · ${who(m.barberId)}` : ""}{m.note ? ` · ${m.note}` : ""}</span>
                <span className="text-xs text-neutral-500">{day(m.at)} · ficou {formatQty(m.qtyAfter)}</span>
              </span>
              <span className={`shrink-0 font-semibold tabular-nums ${m.delta > 0 ? "text-emerald-700 dark:text-emerald-400" : m.delta < 0 ? "text-red-700 dark:text-red-400" : "text-neutral-500"}`}>
                {m.delta > 0 ? "+" : m.delta < 0 ? "−" : "±"}{formatQty(Math.abs(m.delta))}
              </span>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-neutral-500">Nada registrado ainda.</p>}

      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-5 flex justify-between gap-2 border-t border-neutral-100 pt-4 dark:border-neutral-800">
        <button className="text-sm text-neutral-500 underline" disabled={pending} onClick={() => start(async () => {
          const r = await archiveItemAction(slug, item.id, !item.active);
          if (!r.ok) setError(r.error); else onArchived(item.active ? "Produto arquivado. O histórico continua nos gráficos." : "Produto de volta na lista");
        })}>{item.active ? "Arquivar produto" : "Trazer de volta"}</button>
        <button className="chip text-sm font-medium" onClick={onEdit}>Editar produto</button>
      </div>
    </Sheet>
  );
}

/** Aba Reposição: quando comprar cada produto sem risco de ficar sem, e quanto comprar. */
function Reposicao({ items, restocks, stats, day, shopName, onBuy, onOpen }: {
  items: StockItem[]; restocks: Record<string, Restock>; stats: Record<string, DurationStats>; day: (iso: string) => string; shopName: string;
  onBuy: (i: StockItem, qty: number) => void; onOpen: (i: StockItem) => void;
}) {
  const order = { agora: 0, semana: 1, planejado: 2, sem_dados: 3 };
  const list = [...items].sort((a, b) => {
    const ra = restocks[a.id], rb = restocks[b.id];
    return order[ra.urgency] - order[rb.urgency] || (ra.buyInDays ?? 1e9) - (rb.buyInDays ?? 1e9) || a.name.localeCompare(b.name);
  });
  const toBuy = list.filter((i) => restocks[i.id].urgency === "agora" || restocks[i.id].urgency === "semana");
  const shareText = `Lista de compras - ${shopName}\n` + toBuy.map((i) => `- ${i.name}: ${formatQty(restocks[i.id].suggestQty)} ${unitLabel(i.unit, restocks[i.id].suggestQty)}`).join("\n");
  return (
    <section className="mt-4">
      <div className="card text-sm text-neutral-600 dark:text-neutral-300">
        <p><b className="text-neutral-900 dark:text-white">Como a data de recompra é calculada:</b> pelo tempo entre as saídas de cada produto o sistema sabe quanto ele dura.
          A data de recompra é o último dia para comprar com a entrega chegando <b>antes</b> de o estoque bater no mínimo, que fica como reserva de segurança.
          A quantidade sugerida cobre {RESTOCK_COVER_DAYS} dias de uso mais o mínimo.</p>
        {toBuy.length > 0 && (
          <a className="btn mt-3 inline-flex" target="_blank" rel="noreferrer" href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}>
            Mandar lista de compras no WhatsApp ({toBuy.length})
          </a>
        )}
      </div>
      {list.length === 0 ? <p className="card mt-3 py-10 text-center text-sm text-neutral-500">Cadastre produtos para ver a reposição.</p> : (
        <div className="card mt-3 overflow-x-auto p-0">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="text-xs text-neutral-500">
              <tr className="border-b border-neutral-100 dark:border-neutral-800">
                <th className="px-4 py-2 font-medium">Produto</th><th className="px-2 font-medium">Tem agora</th><th className="px-2 font-medium">Gasto</th>
                <th className="px-2 font-medium">Acaba em</th><th className="px-2 font-medium">Comprar até</th><th className="px-2 font-medium">Comprar</th><th className="px-4" />
              </tr>
            </thead>
            <tbody>
              {list.map((i) => {
                const r = restocks[i.id];
                const dpu = stats[i.id]?.daysPerUnit;
                return (
                  <tr key={i.id} className="border-t border-neutral-100 dark:border-neutral-800">
                    <td className="px-4 py-2.5">
                      <button className="text-left font-medium hover:underline" onClick={() => onOpen(i)}>{i.name}</button>
                      <span className="block text-xs text-neutral-500">mínimo {formatQty(i.minQty)} · entrega {i.leadDays} dia(s)</span>
                    </td>
                    <td className={`px-2 tabular-nums ${stockLevel(i) === "zerado" || stockLevel(i) === "critico" ? "font-semibold text-red-700 dark:text-red-400" : ""}`}>{formatQty(i.qty)} {unitLabel(i.unit, i.qty)}</td>
                    <td className="px-2 text-xs text-neutral-600 dark:text-neutral-400">{dpu ? (dpu >= 1 ? `1 a cada ${formatQty(Math.round(dpu * 10) / 10)} dias` : `${formatQty(Math.round(7 / dpu * 10) / 10)} por semana`) : "–"}</td>
                    <td className="px-2 text-xs tabular-nums">{r.daysLeft != null ? <>~{r.daysLeft} dias<span className="block text-neutral-500">{day(r.runOut!)}</span></> : "–"}</td>
                    <td className="px-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${URGENCY[r.urgency].cls}`}>{r.urgency === "agora" ? "Hoje" : r.buyBy ? day(r.buyBy) : URGENCY[r.urgency].label}</span>
                      {r.urgency !== "agora" && r.buyInDays != null && <span className="block text-xs text-neutral-500">em {r.buyInDays} dia(s)</span>}
                    </td>
                    <td className="px-2 tabular-nums">{r.suggestQty > 0 ? `${formatQty(r.suggestQty)} ${unitLabel(i.unit, r.suggestQty)}` : "–"}</td>
                    <td className="px-4 text-right"><button className="chip py-1 text-xs font-medium" onClick={() => onBuy(i, r.suggestQty || 1)}>+ Compra</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-xs text-neutral-500">Produto “sem histórico” ainda não teve duas saídas. Até lá ele só aparece para comprar quando chegar no mínimo.</p>
    </section>
  );
}
