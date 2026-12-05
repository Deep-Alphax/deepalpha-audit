import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { FoundingMembers } from "@/components/landing/FoundingMembers";
import { FOUNDING_OFFER, type FoundingOffer } from "@/lib/landing/offer";

/* Valores de exemplo. */
const FILLED: FoundingOffer = { enabled: true, spots: 7, opensOn: "2031-03-09" };

describe("FoundingMembers", () => {
  it("ligado e sem números: selo, título, CTA e link de login, sem linha de vagas", () => {
    render(<FoundingMembers offer={{ enabled: true, spots: null, opensOn: null }} />);
    expect(screen.getByText("Founding Members")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Founding Member spots are coming." }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create free account" })).toHaveAttribute(
      "href",
      "/register",
    );
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    expect(screen.queryByText(/spots? ·/)).not.toBeInTheDocument();
  });

  it("desligado, não desenha nada", () => {
    const { container } = render(
      <FoundingMembers offer={{ enabled: false, spots: 7, opensOn: "2031-03-09" }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("com vagas e data, mostra a linha formatada em en-US", () => {
    render(<FoundingMembers offer={FILLED} />);
    expect(screen.getByText("7 spots · opens Mar 9")).toBeInTheDocument();
  });

  it("só vagas, sem data: não publica meio número", () => {
    render(<FoundingMembers offer={{ ...FILLED, opensOn: null }} />);
    expect(screen.queryByText(/spots? ·/)).not.toBeInTheDocument();
  });

  it("só data, sem vagas: também não publica", () => {
    render(<FoundingMembers offer={{ ...FILLED, spots: null }} />);
    expect(screen.queryByText(/opens/)).not.toBeInTheDocument();
  });

  it("sem prop, segue a constante do módulo", () => {
    const { container } = render(<FoundingMembers />);
    if (FOUNDING_OFFER.enabled) {
      expect(
        screen.getByRole("heading", { name: "Founding Member spots are coming." }),
      ).toBeInTheDocument();
    } else {
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("não mostra preço nem lista de vantagens", () => {
    const { container } = render(<FoundingMembers offer={FILLED} />);
    expect(container.textContent).not.toMatch(/\$|USD|per month|\/mo/i);
    expect(container.querySelector("ul")).toBeNull();
  });
});
