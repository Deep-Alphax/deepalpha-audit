import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { RadarFeed } from "./RadarFeed";
import { RickBotPanel } from "./RickBotPanel";
import * as feedApi from "@/lib/api/feed";
import { renderWithQuery } from "@/test/queryWrapper";

vi.mock("@/lib/api/feed", async (importOriginal) => {
  const actual = await importOriginal<typeof feedApi>();
  return { ...actual, getFeedMessages: vi.fn() };
});

function renderFeed(over: Partial<Parameters<typeof RadarFeed>[0]> = {}) {
  return render(
    <RadarFeed
      messages={[]}
      isLoading={false}
      isFetchingNextPage={false}
      hasMore={false}
      loadMore={() => {}}
      selectedName={null}
      newIds={new Set()}
      search=""
      onSearchChange={() => {}}
      {...over}
    />,
  );
}

const upgrade = () => screen.queryByRole("link", { name: /Upgrade to Pro/ });

// O plano não é mais assunto das colunas: quem trava o Radar para o FREE é a
// `RadarScreen`, que nem monta estas colunas (ver `RadarScreen.test.tsx`).
describe("RadarFeed — feed vazio", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sem capturas: vazio neutro, sem oferta", () => {
    renderFeed();
    expect(screen.getByText("No messages here")).toBeInTheDocument();
    expect(
      screen.getByText("Captures from monitored groups show up here in real time."),
    ).toBeInTheDocument();
    expect(upgrade()).not.toBeInTheDocument();
  });

  it("com um grupo selecionado cita o grupo", () => {
    renderFeed({ selectedName: "Alpha Lounge" });
    expect(screen.getByText('No captures yet from "Alpha Lounge".')).toBeInTheDocument();
  });

  it("buscando sem resultado: diz o termo", () => {
    renderFeed({ search: "wif" });
    expect(screen.getByText("No results")).toBeInTheDocument();
    expect(screen.getByText('Nothing found for "wif".')).toBeInTheDocument();
    expect(upgrade()).not.toBeInTheDocument();
  });
});

describe("RickBotPanel — vazio", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(feedApi.getFeedMessages).mockResolvedValue({
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
    } as never);
  });

  it("sem capturas: vazio neutro, sem oferta", async () => {
    renderWithQuery(<RickBotPanel />);
    expect(
      await screen.findByText("Rick Bot captures show up here in real time."),
    ).toBeInTheDocument();
    expect(upgrade()).not.toBeInTheDocument();
  });
});
