import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { RadarScreen } from "./RadarScreen";
import { useRadarFeed } from "./useRadarFeed";
import { usePlan } from "@/lib/billing/usePlan";

vi.mock("@/lib/billing/usePlan");
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));

// As colunas têm consultas e socket próprios. Aqui só importa SE elas montam:
// cada uma vira um marcador, e o hook do feed vira um espião.
vi.mock("./useRadarFeed", () => ({ useRadarFeed: vi.fn() }));
vi.mock("./SourcesRail", () => ({ SourcesRail: () => <nav aria-label="Sources" /> }));
vi.mock("./RickBotPanel", () => ({ RickBotPanel: () => <aside>bot column</aside> }));
vi.mock("./FavoritesPanel", () => ({ FavoritesPanel: () => <aside>favorites column</aside> }));
vi.mock("./ProfilePanel", () => ({ ProfilePanel: () => null }));
vi.mock("./RadarModuleBar", () => ({ RadarModuleBar: () => <footer>module bar</footer> }));
vi.mock("./FocusedMessage", () => ({ FocusedMessage: () => null }));
vi.mock("./favoritesLookup", () => ({
  FavoritesLookupProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const mockFeed = vi.mocked(useRadarFeed);

function plan(state: "FREE" | "PRO" | "loading") {
  vi.mocked(usePlan).mockReturnValue({
    plan: state === "PRO" ? "PRO" : "FREE",
    isPro: state === "PRO",
    isLoading: state === "loading",
    isError: false,
    access: undefined,
    isRestricted: false,
  });
}

const lock = () => screen.queryByText("The Radar is part of Pro");

describe("RadarScreen — o Radar é do Pro", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFeed.mockReturnValue({
      messages: [],
      groups: [],
      total: 0,
      loaded: 0,
      hasMore: false,
      isLoading: false,
      isFetchingNextPage: false,
      loadMore: () => {},
      newIds: new Set(),
    });
  });

  it("FREE: vê a oferta do Pro e nenhuma coluna monta (nenhuma consulta do feed)", () => {
    plan("FREE");
    render(<RadarScreen />);

    expect(lock()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Upgrade to Pro/ })).toHaveAttribute("href", "/plans");
    expect(mockFeed).not.toHaveBeenCalled();
    expect(screen.queryByText("Main feed")).not.toBeInTheDocument();
    expect(screen.queryByText("bot column")).not.toBeInTheDocument();
    expect(screen.queryByText("favorites column")).not.toBeInTheDocument();
    expect(screen.queryByText("module bar")).not.toBeInTheDocument();
  });

  it("plano carregando: moldura sem oferta, e as colunas ainda não montam", () => {
    plan("loading");
    render(<RadarScreen />);

    expect(lock()).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Upgrade to Pro/ })).not.toBeInTheDocument();
    expect(mockFeed).not.toHaveBeenCalled();
  });

  it("PRO: monta o Radar inteiro, sem oferta", () => {
    plan("PRO");
    render(<RadarScreen />);

    expect(lock()).not.toBeInTheDocument();
    expect(mockFeed).toHaveBeenCalled();
    expect(screen.getByText("Main feed")).toBeInTheDocument();
    expect(screen.getByText("bot column")).toBeInTheDocument();
    expect(screen.getByText("favorites column")).toBeInTheDocument();
  });
});
