"use client";

import { useEffect } from "react";

import { hasSessionHint } from "@/lib/auth/sessionHint";

/*
 * Rede de segurança da landing. O roteador do Next guarda a página de "/" pela
 * URL, sem olhar cookie: quem faz login na mesma aba pode receber de volta a
 * landing que ficou em cache. Com o cookie-dica presente, um carregamento
 * completo de "/" deixa o proxy escolher a home de quem está logado.
 */

/** Chave do carimbo anti-loop no sessionStorage. */
export const REDIRECT_GUARD_KEY = "landing:session-redirect-at";

/** Janela em que não redirecionamos de novo (ms). */
export const REDIRECT_GUARD_MS = 10_000;

/**
 * Redireciona para "/" se houver sessão e o carimbo permitir.
 *
 * Sem sessionStorage (bloqueado, modo privado antigo) não há como impedir um
 * loop, por exemplo se um cache na frente servir a landing mesmo com o cookie.
 * Nesse caso a página fica onde está: recarregar sem parar seria pior.
 */
export function redirectIfSignedIn(now: number = Date.now()): boolean {
  if (!hasSessionHint()) return false;
  try {
    const last = Number(window.sessionStorage.getItem(REDIRECT_GUARD_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < REDIRECT_GUARD_MS) return false;
    window.sessionStorage.setItem(REDIRECT_GUARD_KEY, String(now));
  } catch {
    return false;
  }
  window.location.replace("/");
  return true;
}

/**
 * Não desenha nada. Confere ao montar e de novo no `pageshow`: voltar pelo
 * histórico pode restaurar a página do back-forward cache sem remontar o React.
 */
export function SessionRedirect() {
  useEffect(() => {
    redirectIfSignedIn();
    const onPageShow = () => {
      redirectIfSignedIn();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
  return null;
}
