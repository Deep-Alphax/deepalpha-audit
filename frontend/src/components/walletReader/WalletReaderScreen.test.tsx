import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { renderWithQuery } from "@/test/queryWrapper";
import { WalletReaderScreen } from "./WalletReaderScreen";
import * as api from "@/lib/api/walletReader";
import type { KolIndexPage, KolIndexParams, KolListItem } from "@/lib/api/walletReader";

vi.mock("@/lib/api/walletReader");
// A Topbar puxa sessão, carteiras e saldo — fora do escopo desta tela.
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));
vi.mock("next/navigation", () => ({ usePathname: () => "/wallet-reader" }));
vi.mock("@/lib/walletReader/useScans", () => ({
  useScans: vi.fn(() => ({ scans: {}, runScan: vi.fn() })),
  useKolScans: vi.fn(() => []),
}));

const kol = (over: Partial<KolListItem>): KolListItem => ({
  id: "k1",
  name: "Ansem",
  walletCount: 2,
  squads: [],
  ownSquads: [],
  seedRelevance: 80,
  isCustom: false,
  relevance: 80,
  types: [],
  twitter: "",
  notes: "",
  avatar: null,
  dismissedSidewallets: [],
  ...over,
});

/** Página como o backend NOVO devolve: resumo do radar e contagens por risco. */
const page = (): KolIndexPage => ({
  items: [
    kol({ id: "k1", name: "Ansem", farmRisk: "high", pnl30d: 340_400, winRate: 0.55, researched: true, medals: ["hunter5x"] }),
    kol({ id: "k2", name: "Sapphire", farmRisk: null, pnl30d: null, winRate: null, researched: false, medals: [] }),
  ],
  total: 2,
  counts: {
    byTier: { alpha: 2 },
    byType: {},
    bySquad: {},
    byRisk: { low: 11, medium: 7, high: 5, profile: 3, unrated: 158 },
  },
  viewCounts: { all: 184, researched: 6 },
  squads: [],
});

/** Parâmetros da última consulta ao índice. */
const lastQuery = () => vi.mocked(api.getKolIndex).mock.calls.at(-1)![0] as KolIndexParams;

/** Linha da faceta: o checkbox e a contagem moram no mesmo `<label>`. */
const facet = (name: RegExp) => screen.getByRole("checkbox", { name });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getKolIndex).mockImplementation(async () => page());
});

describe("WalletReaderScreen — filtros e ordenação do radar", () => {
  it("mostra o recorte 'Researched' e a faceta 'Copy risk' com as contagens do servidor", async () => {
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    expect(screen.getByRole("button", { name: /^Researched/ })).toHaveTextContent("Researched6");

    // A faceta nova vem logo depois de "Relevance".
    const sections = screen
      .getAllByRole("button", { expanded: true })
      .map((btn) => btn.textContent);
    expect(sections).toEqual(["Relevance", "Copy risk", "Trader type"]);

    expect(facet(/^Moderate/).closest("label")).toHaveTextContent("Moderate11");
    expect(facet(/^Elevated/).closest("label")).toHaveTextContent("Elevated7");
    expect(facet(/^High/).closest("label")).toHaveTextContent("High5");
    expect(facet(/^Profile only/).closest("label")).toHaveTextContent("Profile only3");
    expect(facet(/^Not rated/).closest("label")).toHaveTextContent("Not rated158");

    // Sem filtro marcado, a consulta sai sem recorte de risco.
    expect(lastQuery()).toMatchObject({ view: "all", sort: "relevance", risks: [] });
  });

  it("a ordem dos recortes rápidos põe 'Researched' entre 'Alpha & above' e 'No Twitter'", async () => {
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    const quick = screen.getByRole("button", { name: /^All/ }).parentElement!;
    const labels = within(quick)
      .getAllByRole("button")
      .map((b) => b.textContent ?? "");
    expect(labels.map((l) => l.replace(/\d+$/, ""))).toEqual([
      "All",
      "Unclassified",
      "Alpha & above",
      "Researched",
      "No Twitter",
      "Scan pending",
    ]);
  });

  it("os filtros novos chegam à consulta do índice", async () => {
    const user = userEvent.setup();
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.click(screen.getByRole("button", { name: /^Researched/ }));
    await waitFor(() => expect(lastQuery().view).toBe("researched"));

    await user.click(facet(/^Not rated/));
    await waitFor(() => expect(lastQuery().risks).toEqual(["unrated"]));
    await user.click(facet(/^High/));
    // Lista ordenada: a mesma seleção gera sempre a mesma chave de cache.
    await waitFor(() => expect(lastQuery().risks).toEqual(["high", "unrated"]));
    expect(lastQuery().view).toBe("researched");

    await user.click(facet(/^Not rated/));
    await waitFor(() => expect(lastQuery().risks).toEqual(["high"]));
  });

  it("ordena por PnL de 30 dias e por taxa de acerto", async () => {
    const user = userEvent.setup();
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    const sort = screen.getByRole("combobox", { name: "Sort by" });
    await user.click(sort);
    // O sufixo "· new" era só do mockup.
    await user.click(await screen.findByRole("option", { name: "30D PnL ↓" }));
    await waitFor(() => expect(lastQuery().sort).toBe("pnl"));

    await user.click(sort);
    await user.click(await screen.findByRole("option", { name: "Win rate ↓" }));
    await waitFor(() => expect(lastQuery().sort).toBe("winRate"));
  });

  it("os cards da grade mostram a linha de números do radar", async () => {
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    expect(screen.getByText("+$340K")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "High copy risk" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "5x hunter" })).toBeInTheDocument();
    // O KOL sem profile aparece, só que sem leitura.
    const sapphire = screen.getByText("Sapphire").closest("article")!;
    expect(within(sapphire).getByText("Copy risk").nextElementSibling).toHaveTextContent("Not rated");
  });

  it("backend anterior ao radar: sem `byRisk` nem resumo, a tela abre como antes", async () => {
    vi.mocked(api.getKolIndex).mockImplementation(async () => ({
      items: [kol({ id: "k1", name: "Ansem" })],
      total: 1,
      counts: { byTier: { alpha: 1 }, byType: {}, bySquad: {} },
      viewCounts: { all: 1 },
      squads: [],
    }));
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    // Contagens que o servidor não mandou viram 0 em vez de derrubar a tela.
    expect(facet(/^High/).closest("label")).toHaveTextContent("High0");
    expect(screen.getByRole("button", { name: /^Researched/ })).toHaveTextContent("Researched0");
    // E o card não ganha a linha de números.
    expect(screen.queryByText("30D PnL")).toBeNull();
    expect(screen.queryByText("Copy risk", { selector: "p" })).toBeNull();
  });
});
