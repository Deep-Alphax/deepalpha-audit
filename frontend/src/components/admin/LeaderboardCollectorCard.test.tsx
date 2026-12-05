import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import toast from "react-hot-toast";

import { LeaderboardCollectorCard } from "./LeaderboardCollectorCard";
import type { CollectorStatus } from "@/lib/api/leaderboard";
import { useSession } from "@/lib/auth/useSession";
import { API_URL } from "@/lib/env";
import { renderWithQuery } from "@/test/queryWrapper";

vi.mock("@/lib/auth/useSession");
vi.mock("react-hot-toast", () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

const STATUS = `${API_URL}/api/v1/leaderboard/admin/collector`;

let status: CollectorStatus;
let runs = 0;

const server = setupServer(
  http.get(STATUS, () => HttpResponse.json(status)),
  http.post(`${STATUS}/run`, () => {
    runs++;
    status = { ...status, running: true };
    return HttpResponse.json({ started: true }, { status: 202 });
  }),
);

function asRole(role: "ADMIN" | "USER") {
  vi.mocked(useSession).mockReturnValue({
    profile: { role },
    isAuthenticated: true,
    isLoading: false,
  } as unknown as ReturnType<typeof useSession>);
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());
beforeEach(() => {
  runs = 0;
  vi.mocked(toast.success).mockClear();
  status = {
    enabled: true,
    configured: true,
    running: false,
    lastRunAt: "2026-11-30T06:25:00.000Z",
    lastStatus: "ok",
    lastMessage: "708 traders, 1395 wallets (0 wallets unread)",
    lastDurationMs: 25 * 60_000,
  };
});

describe("LeaderboardCollectorCard", () => {
  it("mostra a última execução e dispara uma nova", async () => {
    asRole("ADMIN");
    renderWithQuery(<LeaderboardCollectorCard />);
    expect(await screen.findByText("Published")).toBeInTheDocument();
    expect(screen.getByText(/708 traders/)).toBeInTheDocument();
    expect(screen.getByText("Daily at 06:00 UTC")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /run now/i }));
    await waitFor(() => expect(runs).toBe(1));
    expect(toast.success).toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /running/i })).toBeDisabled();
  });

  it("sem as chaves da GMGN o botão fica desligado e diz por quê", async () => {
    asRole("ADMIN");
    status = { ...status, configured: false, lastRunAt: null, lastStatus: null, lastMessage: null, lastDurationMs: null };
    renderWithQuery(<LeaderboardCollectorCard />);
    expect(await screen.findByText(/GMGN keys are not set/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /run now/i })).toBeDisabled();
    expect(screen.getByText("Never")).toBeInTheDocument();
  });

  it("não aparece (nem consulta) para quem não é admin", () => {
    asRole("USER");
    const { container } = renderWithQuery(<LeaderboardCollectorCard />);
    expect(container).toBeEmptyDOMElement();
  });
});
