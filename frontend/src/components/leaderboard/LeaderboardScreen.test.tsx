import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { LeaderboardScreen } from "./LeaderboardScreen";
import * as lb from "@/lib/api/leaderboard";
import * as kolApi from "@/lib/api/walletReader";
import { renderWithQuery } from "@/test/queryWrapper";
import type { KolState } from "@/lib/walletReader/types";

vi.mock("@/lib/api/leaderboard", async (importOriginal) => {
  const actual = await importOriginal<typeof lb>();
  return {
    ...actual,
    getLeaderboard: vi.fn(),
    getLeaderboardTraders: vi.fn(),
    getLeaderboardWallets: vi.fn(),
  };
});
vi.mock("@/lib/api/walletReader");
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));
vi.mock("next/navigation", () => ({ usePathname: () => "/wallet-reader/trench-board" }));
vi.mock("@/lib/walletReader/useScans", () => ({
  useScans: vi.fn(() => ({ scans: {}, runScan: vi.fn() })),
  useKolScans: vi.fn(() => []),
}));

const getOverview = vi.mocked(lb.getLeaderboard);
const getTraders = vi.mocked(lb.getLeaderboardTraders);
const getWallets = vi.mocked(lb.getLeaderboardWallets);

const overview = (over: Partial<lb.LeaderboardOverview> = {}): lb.LeaderboardOverview => ({
  snapshot: { takenAt: "2026-11-28T06:00:00.000Z", traders: 60, wallets: 1900 },
  tiers: { "super-alpha": 18, alpha: 30 },
  walletsLocked: false,
  ...over,
});

function trader(i: number, over: Partial<lb.LeaderboardTrader> = {}): lb.LeaderboardTrader {
  return {
    handle: `trader${i}`,
    name: `Trader ${i}`,
    avatarUrl: null,
    radarTier: "gold",
    score: 70 - i / 10,
    pnlAll: 1_250_000,
    pnl30: -950,
    winRate: 0.55,
    holdSec: 600,
    tokens30: 40,
    chains: ["solana"],
    risk: "low",
    smartFollowers: 1200,
    followers: 45_000,
    alerts: 0,
    breakdown: [
      { key: "track", score: 80, weight: 25 },
      { key: "motion", score: 30, weight: 10 },
    ],
    traits: [{ kind: "buff", icon: "rocket", label: "5x hunter", why: "Several 5x tokens" }],
    reasons: [],
    rank: i,
    change7d: null,
    kol: null,
    tier: "gold",
    walletCount: 2,
    wallets: [`Wa${i}a111111111111111111111111111111`, `Wa${i}b111111111111111111111111111111`],
    ...over,
  };
}

/** Servidor de mentira: pagina por offset/limit sobre 60 traders. */
function wireTraders(total = 60, make: (i: number) => lb.LeaderboardTrader = trader) {
  getTraders.mockImplementation(async ({ offset = 0, limit = 25 } = {}) => ({
    rows: Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => make(offset + i + 1)),
    total,
  }));
}

const lastTradersQuery = () => getTraders.mock.calls.at(-1)![0]!;
const table = () => screen.getByRole("table", { name: "Traders" });
const bodyRows = () => within(table()).getAllByRole("row").slice(1);

beforeEach(() => {
  vi.clearAllMocks();
  getOverview.mockResolvedValue(overview());
  wireTraders();
  getWallets.mockResolvedValue({ locked: false, rows: [], total: 0 });
});

describe("LeaderboardScreen", () => {
  it("mostra hero, frase em destaque, números da foto e a 1ª página de traders", async () => {
    renderWithQuery(<LeaderboardScreen />);

    expect(screen.getByRole("heading", { name: "Trench Board" })).toBeInTheDocument();
    expect(screen.getByText("Not by last month's PnL. No trader is a guarantee.")).toBeInTheDocument();
    expect(await screen.findByText("Trader 1")).toBeInTheDocument();
    expect(screen.getByText(/Updated daily · Nov 28, 2026, 06:00 UTC/)).toBeInTheDocument();
    expect(screen.getByText("1,900")).toBeInTheDocument();

    expect(bodyRows()).toHaveLength(25);
    expect(getTraders).toHaveBeenCalledTimes(1);
    expect(lastTradersQuery()).toMatchObject({ offset: 0, limit: 25, sort: "rank", tiers: [] });
    // Coroa no top 3, número a partir do 4º.
    expect(within(bodyRows()[0]).getByRole("img", { name: "#1" })).toBeInTheDocument();
    expect(within(bodyRows()[3]).getByText("4")).toBeInTheDocument();
    expect(screen.getByText("Showing 25 of 60")).toBeInTheDocument();
  });

  it("rolar até o fim carrega a próxima página (sem botão) e a sentinela some no fim", async () => {
    // IntersectionObserver controlável: `scrollToEnd()` simula a sentinela à vista.
    // Só a sentinela do Trench Board conta (outras listas da página também observam).
    const observers = new Map<IntersectionObserverCallback, Element>();
    const sentinels = () =>
      [...observers].filter(([, el]) => el.getAttribute("data-testid") === "leaderboard-sentinel");
    class IO {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(el: Element) {
        observers.set(this.cb, el);
      }
      disconnect() {
        observers.delete(this.cb);
      }
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", IO);
    const scrollToEnd = () =>
      sentinels().forEach(([cb]) =>
        cb([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
      );
    try {
      renderWithQuery(<LeaderboardScreen />);
      await screen.findByText("Trader 1");
      expect(screen.queryByRole("button", { name: /Load \d+ more/ })).not.toBeInTheDocument();

      await waitFor(() => expect(sentinels()).toHaveLength(1));
      scrollToEnd();
      await waitFor(() => expect(bodyRows()).toHaveLength(50));
      expect(lastTradersQuery()).toMatchObject({ offset: 25, limit: 25 });

      await waitFor(() => expect(sentinels()).toHaveLength(1));
      scrollToEnd();
      await waitFor(() => expect(bodyRows()).toHaveLength(60));
      expect(lastTradersQuery()).toMatchObject({ offset: 50, limit: 25 });
      expect(screen.queryByTestId("leaderboard-sentinel")).not.toBeInTheDocument();
      expect(screen.getByText("Showing 60 of 60")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("filtros, ordenação e busca viram parâmetros da consulta (sem o @)", async () => {
    const user = userEvent.setup();
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    await user.click(screen.getByRole("button", { name: "Gold" }));
    await waitFor(() => expect(lastTradersQuery().tiers).toEqual(["gold"]));
    await user.click(screen.getByRole("button", { name: "Base" }));
    await waitFor(() => expect(lastTradersQuery().chain).toBe("base"));
    await user.click(screen.getByRole("button", { name: "High risk" }));
    await waitFor(() => expect(lastTradersQuery().risk).toBe("high"));
    await user.click(screen.getByRole("checkbox", { name: "Only KOL index" }));
    await waitFor(() => expect(lastTradersQuery().inIndex).toBe(true));
    await user.click(screen.getByRole("button", { name: "Lifetime PnL" }));
    await waitFor(() => expect(lastTradersQuery().sort).toBe("pnlAll"));

    await user.type(screen.getByRole("searchbox", { name: "Search trader" }), "@ansem");
    await waitFor(() => expect(lastTradersQuery().search).toBe("ansem"));
    expect(lastTradersQuery()).toMatchObject({ tiers: ["gold"], chain: "base", risk: "high", offset: 0 });

    await user.click(screen.getByRole("button", { name: "All tiers" }));
    await waitFor(() => expect(lastTradersQuery().tiers).toEqual([]));
  });

  it("selo do índice + seta quando o radar sugere outro nível", async () => {
    wireTraders(2, (i) =>
      i === 1
        ? trader(1, { kol: { id: "k1", name: "Ansem", tier: "gold" }, tier: "gold", radarTier: "alpha" })
        : trader(2, { kol: { id: "k2", name: "Down", tier: "diamond" }, tier: "diamond", radarTier: "silver" }),
    );
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    const up = screen.getByRole("img", {
      name: "On-chain reading suggests Alpha. The index level stays until an admin changes it.",
    });
    expect(up).toHaveAttribute("title", up.getAttribute("aria-label"));
    expect(within(bodyRows()[0]).getByText("Gold")).toBeInTheDocument();
    expect(
      screen.getByRole("img", {
        name: "On-chain reading suggests Silver. The index level stays until an admin changes it.",
      }),
    ).toBeInTheDocument();
    // Só as duas linhas divergentes têm seta.
    expect(screen.getAllByRole("img", { name: /^On-chain reading suggests/ })).toHaveLength(2);
  });

  it("linha expandida: porquê da nota, traits, risco e link do X para quem não está no índice", async () => {
    const user = userEvent.setup();
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    await user.click(screen.getByRole("button", { name: "Show details for Trader 1" }));
    expect(screen.getByText("Why this score")).toBeInTheDocument();
    expect(screen.getByText("Track record")).toBeInTheDocument();
    expect(screen.getByText("Motion & reach")).toBeInTheDocument();
    expect(screen.getByText("5x hunter")).toHaveAttribute("title", "Several 5x tokens");
    // Sem motivos: a explicação da faixa de risco.
    expect(
      screen.getByText(/None of the patterns we measure showed up in the data we read/),
    ).toBeInTheDocument();
    expect(screen.getByText("On-record items")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open X profile" })).toHaveAttribute(
      "href",
      "https://x.com/trader1",
    );
  });

  it("labels the item count as on-record items, singular and plural", async () => {
    wireTraders(2, (i) => trader(i, { alerts: i }));
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    expect(screen.getByRole("img", { name: "1 on-record item" })).toHaveAttribute(
      "title",
      "1 on-record item",
    );
    expect(screen.getByRole("img", { name: "2 on-record items" })).toBeInTheDocument();
  });

  it("'Open profile' abre o modal do KOL quando o trader está no índice", async () => {
    const user = userEvent.setup();
    wireTraders(1, () => trader(1, { kol: { id: "k1", name: "Ansem", tier: "gold" } }));
    vi.mocked(kolApi.getKolIndex).mockResolvedValue({
      items: [],
      total: 0,
      counts: { byTier: {}, byType: {}, bySquad: {} },
      viewCounts: {},
      squads: [],
    });
    vi.mocked(kolApi.getKol).mockResolvedValue({
      id: "k1",
      name: "Ansem",
      wallets: [],
      walletCount: 0,
      squads: [],
      ownSquads: [],
      seedRelevance: 40,
      isCustom: false,
      relevance: 40,
      types: [],
      twitter: "trader1",
      notes: "",
      avatar: null,
      dismissedSidewallets: [],
    } satisfies KolState);
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    await user.click(screen.getByRole("button", { name: "Show details for Trader 1" }));
    await user.click(screen.getByRole("button", { name: "Open profile" }));
    expect(await screen.findByText("Profile details")).toBeInTheDocument();
    expect(kolApi.getKol).toHaveBeenCalledWith("k1");
  });

  it("seleciona as wallets do trader e exporta no formato do tracker com o nível como grupo", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    await user.click(screen.getByRole("checkbox", { name: "Select the wallets of Trader 1" }));
    expect(screen.getByText("2 wallets selected")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Copy/ }));
    const payload = JSON.parse(write.mock.calls.at(-1)![0]);
    expect(payload).toEqual([
      expect.objectContaining({ trackedWalletAddress: trader(1).wallets[0], name: "Trader 1", groups: ["Main", "Gold"] }),
      expect.objectContaining({ trackedWalletAddress: trader(1).wallets[1], name: "Trader 1", groups: ["Main", "Gold"] }),
    ]);

    // A mesma wallet marcada na aba Wallets não duplica.
    getWallets.mockResolvedValue({
      locked: false,
      total: 1,
      rows: [
        {
          address: trader(1).wallets[0],
          chain: "solana",
          pnl30: 100,
          pnlAll: 200,
          winRate: 0.5,
          holdSec: 60,
          tokens30: 3,
          washFlag: true,
          created: 25,
          rank: 1,
          change7d: null,
          owner: { handle: "trader1", name: "Trader 1", avatarUrl: null, tier: "gold", kolId: null },
        },
      ],
    });
    await user.click(screen.getByRole("button", { name: /Wallets/ }));
    const walletBox = await screen.findByRole("checkbox", { name: `Select wallet ${trader(1).wallets[0]}` });
    expect(walletBox).toBeChecked();
    expect(screen.getByText("GMGN wash label")).toHaveClass("text-amber-11");
    expect(screen.getByText("Deployer")).toBeInTheDocument();
    await user.click(walletBox);
    expect(screen.getByText("1 wallet selected")).toBeInTheDocument();
  });

  it("wallets travadas: sem seleção, aba Wallets com o bloqueio do Pro e sem consulta", async () => {
    const user = userEvent.setup();
    getOverview.mockResolvedValue(overview({ walletsLocked: true }));
    wireTraders(3, (i) => trader(i, { wallets: [] }));
    renderWithQuery(<LeaderboardScreen />);
    await screen.findByText("Trader 1");

    expect(screen.queryByRole("checkbox", { name: /Select the wallets/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Wallets/ }));
    expect(await screen.findByText("See the 1,900 wallets on the Trench Board")).toBeInTheDocument();
    expect(screen.getByText("Wallets, sidewallets and copytraders are part of the Pro plan.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Upgrade to Pro/ })).toHaveAttribute("href", "/plans");
    expect(getWallets).not.toHaveBeenCalled();
    expect(screen.queryByText(/wallets? selected/)).not.toBeInTheDocument();
  });

  it("sem foto ainda: aviso no lugar da tabela", async () => {
    getOverview.mockResolvedValue(overview({ snapshot: null, tiers: {} }));
    renderWithQuery(<LeaderboardScreen />);
    expect(await screen.findByText("The first daily reading is on its way")).toBeInTheDocument();
    expect(getTraders).not.toHaveBeenCalled();
  });
});
