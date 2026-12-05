import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";

import { KolsTabs } from "./KolsTabs";

const pathname = vi.hoisted(() => ({ current: "/wallet-reader" }));
vi.mock("next/navigation", () => ({ usePathname: () => pathname.current }));

describe("KolsTabs", () => {
  it("ordem KOLs · Trench Board · Deep Ranking, com as rotas certas", () => {
    render(<KolsTabs />);
    const links = within(screen.getByRole("navigation", { name: "KOLs sections" })).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(["KOLs", "Trench Board", "Deep Ranking"]);
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "/wallet-reader",
      "/wallet-reader/trench-board",
      "/wallet-reader/ranking",
    ]);
  });

  it("marca a aba do Trench Board na rota dele", () => {
    pathname.current = "/wallet-reader/trench-board";
    render(<KolsTabs />);
    expect(screen.getByRole("link", { name: "Trench Board" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "KOLs" })).not.toHaveAttribute("aria-current");
  });
});
