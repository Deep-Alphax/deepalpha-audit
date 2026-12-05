"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { useIsClient } from "@/lib/useIsClient";

type Status = "idle" | "copied" | "failed";

/**
 * Copia o endereço do site para quem chegou pelo celular abrir no computador.
 * Usa `window.location.origin`: o mesmo build serve preview, staging e
 * produção, então domínio fixo no código apontaria para o lugar errado.
 */
export function CopyLinkButton() {
  const [status, setStatus] = useState<Status>("idle");
  // O endereço só existe no navegador; no SSR e na hidratação fica vazio.
  const isClient = useIsClient();
  const host = isClient ? window.location.host : "";

  async function copy() {
    const url = window.location.origin;
    try {
      // Fora de contexto seguro (ou com permissão negada) a API não existe ou
      // rejeita: cai no aviso com o endereço para digitar.
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(url);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <div className="flex flex-col">
      <Button type="button" onClick={copy} className="sm:w-auto">
        {status === "copied" ? (
          <Check className="size-4" strokeWidth={2} aria-hidden />
        ) : (
          <Copy className="size-4" strokeWidth={2} aria-hidden />
        )}
        {status === "copied" ? "Link copied" : "Copy link"}
      </Button>
      {/* Região viva sempre montada: leitores de tela só anunciam mudança em
          região que já existia antes do texto entrar. */}
      <p role="status" aria-live="polite" className="mt-3 text-base text-gray-11 empty:mt-0">
        {status === "copied" && "Copied. Send it to yourself and open it on your computer."}
        {status === "failed" &&
          (host
            ? `Couldn't copy. On your computer, go to ${host}.`
            : "Couldn't copy. Open this site on your computer.")}
      </p>
    </div>
  );
}
