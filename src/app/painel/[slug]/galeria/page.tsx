import { redirect } from "next/navigation";
import { requireSection } from "@/lib/staff";
import { listLooks, type Look } from "@/modules/gallery/data";
import Gallery from "./Gallery";

export const dynamic = "force-dynamic";

/** O banco ainda não tem a tabela da galeria (ou não liberou para a API): a atualização 0015 resolve. */
const missingTable = (e: unknown) => {
  const x = e as { code?: string; message?: string } | null;
  return ["42P01", "PGRST205", "42703", "42501"].includes(x?.code ?? "") || /style_looks|has_photo/.test(x?.message ?? "");
};

export default async function GaleriaPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { bundle } = await requireSection(slug, "servicos");
  if (!bundle.shop.modules.galeria) redirect(`/painel/${slug}/recursos`);
  let looks: Look[];
  try {
    looks = await listLooks(bundle.shop.id);
  } catch (e) {
    console.error("galeria:", e);
    const x = e as { code?: string; message?: string } | null;
    return <NotReady missing={missingTable(e)} detail={[x?.code, x?.message].filter(Boolean).join(" · ").slice(0, 300)} />;
  }
  const services = bundle.services.map((s) => ({ id: s.id, name: s.name.pt }));
  return <Gallery slug={slug} looks={looks} services={services} />;
}

function NotReady({ missing, detail }: { missing: boolean; detail: string }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-10">
      <p className="text-xs uppercase tracking-wide text-neutral-500">Galeria</p>
      <h1 className="text-2xl font-bold">{missing ? "Falta atualizar o banco de dados" : "Não deu para abrir a galeria agora"}</h1>
      {missing ? (
        <div className="card mt-4 space-y-3 text-sm">
          <p>A galeria de cortes e barbas é nova e o banco ainda não tem o lugar para guardar os modelos. É rápido de resolver:</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Abra o seu projeto no Supabase e vá em <b>SQL Editor</b>.</li>
            <li>Cole todo o conteúdo do arquivo <code>supabase/atualizar-banco.sql</code> (está no GitHub do Navalha).</li>
            <li>Clique em <b>Run</b>. Não apaga nada e pode rodar mais de uma vez.</li>
            <li>Volte aqui e recarregue a página: os 20 modelos já vão estar prontos.</li>
          </ol>
          <p className="text-neutral-500">Enquanto isso, o resto do sistema funciona normalmente. A galeria só fica escondida do app do cliente.</p>
        </div>
      ) : (
        <p className="mt-3 text-sm text-neutral-600 dark:text-neutral-300">Tente recarregar a página em alguns segundos. Se continuar, avise o suporte.</p>
      )}
      {detail && <p className="mt-4 break-words font-mono text-xs text-neutral-400">Detalhe técnico (mande para o suporte): {detail}</p>}
    </main>
  );
}
