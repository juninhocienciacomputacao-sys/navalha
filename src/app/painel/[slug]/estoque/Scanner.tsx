"use client";

import { useEffect, useRef, useState } from "react";
import Sheet from "../agenda/Sheet";

type Detector = { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type DetectorCtor = new (o: { formats: string[] }) => Detector;

/**
 * Lê o código de barras pela câmera do celular ou do computador.
 * Usa o leitor do próprio navegador (Chrome, Android) e, onde não tem (iPhone), um leitor em JavaScript.
 * Leitor de código de barras USB ou Bluetooth também funciona: ele "digita" o código no campo e aperta Enter.
 */
export default function Scanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const [typed, setTyped] = useState("");
  const done = useRef(false);
  const cb = useRef(onCode);
  cb.current = onCode;

  useEffect(() => {
    let stop = () => {};
    let alive = true;
    const found = (code: string) => {
      if (done.current || !code.trim()) return;
      done.current = true;
      navigator.vibrate?.(60);
      stop();
      cb.current(code.trim());
    };
    (async () => {
      const v = video.current;
      if (!v) return;
      if (!navigator.mediaDevices?.getUserMedia) { setError("Este navegador não abre a câmera. Digite o código abaixo."); return; }
      const Native = (globalThis as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
      try {
        if (Native) {
          const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
          if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
          v.srcObject = stream;
          await v.play();
          const det = new Native({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "itf", "qr_code"] });
          let timer = 0;
          const tick = async () => {
            if (!alive || done.current) return;
            try {
              const r = await det.detect(v);
              if (r[0]?.rawValue) return found(r[0].rawValue);
            } catch { /* quadro ruim, tenta o próximo */ }
            timer = window.setTimeout(tick, 150);
          };
          stop = () => { clearTimeout(timer); stream.getTracks().forEach((t) => t.stop()); };
          tick();
        } else {
          const { BrowserMultiFormatReader } = await import("@zxing/browser");
          if (!alive) return;
          const reader = new BrowserMultiFormatReader();
          const controls = await reader.decodeFromConstraints({ video: { facingMode: "environment" }, audio: false }, v, (res) => {
            if (res) found(res.getText());
          });
          stop = () => controls.stop();
          if (!alive) stop();
        }
      } catch (e) {
        const name = (e as { name?: string })?.name;
        setError(name === "NotAllowedError" ? "A câmera foi bloqueada. Libere a câmera para este site nas configurações do navegador, ou digite o código abaixo."
          : name === "NotFoundError" ? "Não achamos uma câmera neste aparelho. Digite o código abaixo ou use um leitor USB."
          : "Não deu para abrir a câmera. Digite o código abaixo.");
      }
    })();
    return () => { alive = false; stop(); };
  }, []);

  return (
    <Sheet title="Ler código de barras" onClose={onClose}>
      <div className="relative overflow-hidden rounded-xl bg-black">
        <video ref={video} muted playsInline className="aspect-[4/3] w-full object-cover" />
        {!error && <div aria-hidden className="pointer-events-none absolute inset-x-8 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/80 shadow-[0_0_8px_2px_rgba(239,68,68,.6)]" />}
        {error && <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-white">{error}</p>}
      </div>
      {!error && <p className="mt-2 text-center text-xs text-neutral-500">Aponte para o código de barras da embalagem. Ele lê sozinho.</p>}
      <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) { done.current = true; onCode(typed.trim()); } }}>
        <input className="input" inputMode="numeric" autoComplete="off" placeholder="Ou digite o código (ou use o leitor USB)" value={typed}
          onChange={(e) => setTyped(e.target.value)} aria-label="Código de barras" />
        <button className="btn shrink-0" disabled={!typed.trim()}>Buscar</button>
      </form>
    </Sheet>
  );
}
