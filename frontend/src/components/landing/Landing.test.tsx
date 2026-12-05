import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { setupServer } from "msw/node";

import { Landing } from "@/components/landing/Landing";

/*
 * Servidor msw sem nenhum handler e com `onUnhandledRequest: "error"`: se a
 * landing disparar qualquer requisição, o teste quebra. Ela é pública e não
 * pode ler API nenhuma.
 */
const server = setupServer();
const requests = vi.fn();
server.events.on("request:start", ({ request }) => requests(request.url));

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  requests.mockClear();
});
afterAll(() => server.close());

describe("Landing", () => {
  it("tem um único h1, o título da página", () => {
    render(<Landing />);
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("Know who you're following.");
  });

  it("todo 'Create free account' leva ao cadastro", () => {
    render(<Landing />);
    const ctas = screen.getAllByRole("link", { name: "Create free account" });
    // Header, hero, "How it works" e Membros Fundadores.
    expect(ctas.length).toBeGreaterThanOrEqual(4);
    for (const a of ctas) expect(a).toHaveAttribute("href", "/register");
  });

  it("'See plans' leva a /plans e 'Sign in' leva a /login", () => {
    render(<Landing />);
    expect(screen.getByRole("link", { name: "See plans" })).toHaveAttribute("href", "/plans");
    const signIns = screen.getAllByRole("link", { name: "Sign in" });
    expect(signIns.length).toBeGreaterThanOrEqual(2);
    for (const a of signIns) expect(a).toHaveAttribute("href", "/login");
  });

  it("o cabeçalho cabe sem menu: Plans, Sign in e o CTA", () => {
    render(<Landing />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Plans" })).toHaveAttribute("href", "/plans");
    expect(within(nav).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    expect(within(nav).getByRole("link", { name: "Create free account" })).toHaveAttribute(
      "href",
      "/register",
    );
  });

  it("os títulos seguem a ordem: h1, depois só h2 e h3", () => {
    const { container } = render(<Landing />);
    const levels = Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6")).map((h) =>
      Number(h.tagName[1]),
    );
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i]).toBeGreaterThan(1);
      expect(levels[i] - levels[i - 1]).toBeLessThanOrEqual(1);
    }
  });

  it("os cards de KOL vêm marcados como exemplo e um deles mostra resultado negativo", () => {
    render(<Landing />);
    expect(screen.getByText("Illustrative example. Not real data.")).toBeInTheDocument();
    expect(screen.getByText("−$4K")).toBeInTheDocument();
    expect(screen.getByText("PRO KOL")).toBeInTheDocument();
  });

  it("imagens decorativas têm alt vazio e dimensões explícitas", () => {
    const { container } = render(<Landing />);
    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.length).toBeGreaterThan(0);
    for (const img of imgs) {
      expect(img.getAttribute("alt")).toBe("");
      expect(img).toHaveAttribute("width");
      expect(img).toHaveAttribute("height");
    }
  });

  it("a arte do hero carrega com prioridade alta", () => {
    const { container } = render(<Landing />);
    const hero = container.querySelector('img[src="/mentorship/hero-banner.webp"]');
    expect(hero).not.toBeNull();
    expect(hero).toHaveAttribute("fetchpriority", "high");
  });

  it("Radar, Tracker, alertas e Mentorship levam o selo Pro; índice e auditoria não", () => {
    render(<Landing />);
    const tools = screen.getByRole("region", { name: "Six tools, one account." });
    const card = (name: string) => {
      const li = within(tools).getByRole("heading", { level: 3, name }).closest("li");
      if (!li) throw new Error(`card não encontrado: ${name}`);
      return li;
    };
    for (const name of ["Tracker", "Radar", "Alerts", "Mentorship"]) {
      expect(within(card(name)).getByText("Pro")).toBeInTheDocument();
    }
    for (const name of ["KOL index", "Wallet audit"]) {
      expect(within(card(name)).queryByText("Pro")).not.toBeInTheDocument();
    }
  });

  it("a página não promete Radar nem alerta ao Free", () => {
    render(<Landing />);
    expect(document.body).not.toHaveTextContent(
      /selection on Free|alert on Free|selection of the groups|three minutes/i,
    );
  });

  it("o rodapé e as perguntas levam à metodologia", () => {
    render(<Landing />);
    const footerNav = screen.getByRole("navigation", { name: "Footer" });
    expect(within(footerNav).getByRole("link", { name: "Methodology" })).toHaveAttribute(
      "href",
      "/methodology",
    );
    expect(screen.getByRole("link", { name: "Read the methodology" })).toHaveAttribute(
      "href",
      "/methodology",
    );
  });

  it("traz o aviso de risco no rodapé", () => {
    render(<Landing />);
    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent(/Nothing here is financial advice/);
    expect(footer).toHaveTextContent(/you can lose everything you put in/);
  });

  it("com a oferta desligada, a página segue de pé sem o bloco", () => {
    render(<Landing offer={{ enabled: false, spots: null, opensOn: null }} />);
    expect(
      screen.queryByRole("heading", { name: "Founding Member spots are coming." }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "How it works" })).toBeInTheDocument();
  });

  it("não faz nenhuma requisição de rede", () => {
    render(<Landing />);
    expect(requests).not.toHaveBeenCalled();
  });
});
