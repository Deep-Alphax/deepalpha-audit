import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { KolCard, type KolCardItem } from "./KolCard";

const base: KolCardItem = {
  id: "k1",
  name: "Ansem",
  avatar: null,
  squads: ["Lair"],
  walletCount: 4,
  relevance: 80,
  types: ["alpha"],
  twitter: "blknoiz06",
};

/** O avatar do card (único `img` de 64px; o emblema ao fundo tem 126/20px). */
const avatarOf = (container: HTMLElement) =>
  container.querySelector<HTMLImageElement>('img[width="64"]')!;

describe("KolCard — sem os dados do radar", () => {
  it("sai igual ao de antes: sem linha de números, selo ou medalhas", () => {
    const { container } = render(<KolCard kol={base} />);

    expect(screen.getByText("Ansem")).toBeInTheDocument();
    expect(screen.getByText("Level")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.queryByText("30D PnL")).toBeNull();
    expect(screen.queryByText("Win rate")).toBeNull();
    expect(screen.queryByText("Copy risk")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    // O avatar continua filho direto do bloco de perfil (sem invólucro novo).
    expect(avatarOf(container).parentElement).toHaveClass("px-4", "py-5");
    // Só os blocos de sempre: emblema, perfil, barra, nível, tipos e as duas
    // cantoneiras — nada foi acrescentado ao card.
    expect(container.querySelector("article")!.children).toHaveLength(7);
  });

  it("mantém o alvo de clique, o rodapé de ações e o esmaecido", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onEdit = vi.fn();
    const { container } = render(
      <KolCard
        kol={base}
        dimmed
        onOpen={onOpen}
        actions={
          <button type="button" onClick={onEdit}>
            Edit
          </button>
        }
      />,
    );

    await user.click(screen.getByRole("button", { name: "Open Ansem" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    // O botão do rodapé recebe o próprio clique, sem abrir o card junto.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(container.querySelector("article")).toHaveClass("opacity-60");
  });
});

describe("KolCard — com os dados do radar", () => {
  it("KOL sem profile: travessões e 'Not rated', sem selo", () => {
    render(<KolCard kol={{ ...base, farmRisk: null, pnl30d: null, winRate: null, medals: [] }} />);

    expect(screen.getByText("30D PnL").nextElementSibling).toHaveTextContent("—");
    expect(screen.getByText("Win rate").nextElementSibling).toHaveTextContent("—");
    expect(screen.getByText("Copy risk").nextElementSibling).toHaveTextContent("Not rated");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("risco alto: números, selo no avatar e até 3 medalhas com tooltip", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const { container } = render(
      <KolCard
        kol={{
          ...base,
          farmRisk: "high",
          pnl30d: 340_400,
          winRate: 0.553,
          medals: ["hunter5x", "sevenFigure", "futureMedal", "diamondHands"],
        }}
        onOpen={onOpen}
      />,
    );

    const pnl = screen.getByText("30D PnL").nextElementSibling!;
    expect(pnl).toHaveTextContent("+$340K");
    expect(pnl).toHaveClass("text-green-11");
    expect(screen.getByText("Win rate").nextElementSibling).toHaveTextContent("55%");
    const risk = screen.getByText("Copy risk").nextElementSibling!;
    expect(risk).toHaveTextContent("High");
    expect(risk).toHaveClass("text-vermelho-11");

    // Selo de alerta preso ao avatar, com nome acessível e tooltip.
    const badge = screen.getByRole("img", { name: "High copy risk" });
    expect(badge).toHaveAttribute("title", "High copy risk");
    expect(badge.parentElement).toBe(avatarOf(container).parentElement);

    // No máximo 3 medalhas; id desconhecido aparece com o próprio id.
    expect(screen.getByRole("img", { name: "5x hunter" })).toHaveAttribute("title", "5x hunter");
    expect(screen.getByRole("img", { name: "7-figure lifetime" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "futureMedal" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Diamond hands" })).toBeNull();
    // Medalha na cor do nível (relevância 80 = Alpha).
    expect(screen.getByRole("img", { name: "5x hunter" })).toHaveClass("text-violeta-11");

    await user.click(screen.getByRole("button", { name: "Open Ansem" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("risco médio tem selo; baixo e 'profile' não", () => {
    const { rerender } = render(
      <KolCard kol={{ ...base, farmRisk: "medium", pnl30d: -1200, winRate: 0.2 }} />,
    );
    expect(screen.getByRole("img", { name: "Elevated copy risk" })).toBeInTheDocument();
    const pnl = screen.getByText("30D PnL").nextElementSibling!;
    expect(pnl).toHaveTextContent("−$1.2K");
    expect(pnl).toHaveClass("text-vermelho-11");

    rerender(<KolCard kol={{ ...base, farmRisk: "low", pnl30d: 10, winRate: 0.6 }} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("Copy risk").nextElementSibling).toHaveTextContent("Moderate");

    rerender(<KolCard kol={{ ...base, farmRisk: "profile" }} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("Copy risk").nextElementSibling).toHaveTextContent("Profile");
  });

  it("faixa que este cliente não conhece vira 'Not rated', não quebra", () => {
    render(<KolCard kol={{ ...base, farmRisk: "extreme" as never }} />);
    expect(screen.getByText("Copy risk").nextElementSibling).toHaveTextContent("Not rated");
  });
});
