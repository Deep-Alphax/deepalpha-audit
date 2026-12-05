import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

import { SESSION_HINT_COOKIE } from "@/lib/auth/sessionHint";
import {
  REDIRECT_GUARD_KEY,
  REDIRECT_GUARD_MS,
  SessionRedirect,
} from "@/components/landing/SessionRedirect";

/** Zera os cookies do jsdom entre os testes. */
function clearCookies() {
  for (const entry of document.cookie.split("; ")) {
    const name = entry.split("=")[0];
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
}

const original = window.location;
let replace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  clearCookies();
  window.sessionStorage.clear();
  // O `location` do jsdom não deixa espionar `replace`; troca o objeto inteiro.
  replace = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...original, replace },
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", { configurable: true, value: original });
  vi.restoreAllMocks();
});

describe("SessionRedirect", () => {
  it("com o cookie-dica, recarrega '/' por inteiro", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    const { container } = render(<SessionRedirect />);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/");
    // Não desenha nada.
    expect(container).toBeEmptyDOMElement();
  });

  it("sem o cookie-dica, não faz nada", () => {
    render(<SessionRedirect />);
    window.dispatchEvent(new Event("pageshow"));
    expect(replace).not.toHaveBeenCalled();
  });

  it("valor diferente de 1 conta como deslogado", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=0`;
    render(<SessionRedirect />);
    expect(replace).not.toHaveBeenCalled();
  });

  it("trava anti-loop: não redireciona de novo dentro de 10 s", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    window.sessionStorage.setItem(REDIRECT_GUARD_KEY, String(Date.now() - 1_000));
    render(<SessionRedirect />);
    expect(replace).not.toHaveBeenCalled();
  });

  it("trava anti-loop: depois da janela, volta a redirecionar", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    window.sessionStorage.setItem(
      REDIRECT_GUARD_KEY,
      String(Date.now() - REDIRECT_GUARD_MS - 1),
    );
    render(<SessionRedirect />);
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("um segundo carregamento logo depois do primeiro não entra em loop", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    const first = render(<SessionRedirect />);
    first.unmount();
    render(<SessionRedirect />);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("pageshow (volta pelo histórico) confere de novo", () => {
    render(<SessionRedirect />);
    expect(replace).not.toHaveBeenCalled();
    // Login em outra aba enquanto esta estava no back-forward cache.
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("para de ouvir o pageshow ao desmontar", () => {
    const view = render(<SessionRedirect />);
    view.unmount();
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    window.dispatchEvent(new Event("pageshow"));
    expect(replace).not.toHaveBeenCalled();
  });

  it("sessionStorage bloqueado: fica na página em vez de arriscar um loop", () => {
    document.cookie = `${SESSION_HINT_COOKIE}=1`;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => render(<SessionRedirect />)).not.toThrow();
    expect(replace).not.toHaveBeenCalled();
  });
});
