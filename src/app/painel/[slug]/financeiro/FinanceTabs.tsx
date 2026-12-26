import Link from "next/link";

/** Abas do Financeiro: resumo do mês e extrato do caixa (mantém o mês escolhido). */
export default function FinanceTabs({ slug, month, active }: { slug: string; month: string; active: "resumo" | "extrato" }) {
  const tab = (key: "resumo" | "extrato", href: string, label: string) => (
    <Link href={`${href}?m=${month}`} aria-current={active === key ? "page" : undefined}
      className={`rounded-lg px-3 py-1.5 text-sm ${active === key ? "bg-white font-semibold shadow-sm dark:bg-neutral-800" : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white"}`}>
      {label}
    </Link>
  );
  return (
    <nav className="mb-4 inline-flex gap-1 rounded-xl bg-neutral-100 p-1 dark:bg-neutral-900" aria-label="Financeiro">
      {tab("resumo", `/painel/${slug}/financeiro`, "📊 Resumo")}
      {tab("extrato", `/painel/${slug}/financeiro/extrato`, "🧾 Extrato do caixa")}
    </nav>
  );
}
