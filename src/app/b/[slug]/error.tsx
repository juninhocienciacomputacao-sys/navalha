"use client";

// Se algo quebrar no app do cliente, mostra um aviso com "Atualizar" em vez da tela branca de erro.
import { useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { asLang, t } from "@/i18n";

export default function ClientAppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const L = t(asLang(useSearchParams().get("lang"), "pt"));
  useEffect(() => { console.error(error); }, [error]);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-4 bg-neutral-50 px-6 text-center dark:bg-neutral-950">
      <p className="text-4xl">💈</p>
      <p className="text-neutral-700 dark:text-neutral-200">{L.oops}</p>
      <button
        onClick={() => { reset(); window.location.reload(); }}
        className="rounded-2xl bg-neutral-900 px-6 py-3 text-[15px] font-semibold text-white dark:bg-white dark:text-neutral-950">
        {L.reload}
      </button>
    </main>
  );
}
