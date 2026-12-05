import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { NotificationBell } from "./NotificationBell";
import * as alertsApi from "@/lib/api/alerts";
import { usePlan } from "@/lib/billing/usePlan";
import { renderWithQuery } from "@/test/queryWrapper";

vi.mock("@/lib/billing/usePlan");
vi.mock("@/lib/alerts/useAccountEvents", () => ({ useAccountEvents: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/api/alerts", async (importOriginal) => {
  const actual = await importOriginal<typeof alertsApi>();
  return { ...actual, getUnreadCount: vi.fn(), getNotifications: vi.fn() };
});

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

async function openEmptyBell() {
  renderWithQuery(<NotificationBell />);
  await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
  await screen.findByText("No notifications yet");
}

describe("NotificationBell — sininho vazio por plano", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(alertsApi.getUnreadCount).mockResolvedValue(0);
    vi.mocked(alertsApi.getNotifications).mockResolvedValue({ items: [], nextCursor: null });
  });

  it("FREE: diz que alertas são do Pro e leva aos planos", async () => {
    plan("FREE");
    await openEmptyBell();

    expect(screen.getByText(/Alerts are part of Pro\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upgrade to Pro" })).toHaveAttribute("href", "/plans");
    expect(screen.queryByRole("link", { name: "Create an alert" })).not.toBeInTheDocument();
  });

  it("PRO: convida a criar um alerta", async () => {
    plan("PRO");
    await openEmptyBell();

    expect(screen.getByRole("link", { name: "Create an alert" })).toHaveAttribute("href", "/alerts");
    expect(screen.queryByText(/Alerts are part of Pro\./)).not.toBeInTheDocument();
  });

  it("plano carregando: não oferece o Pro a quem talvez já seja", async () => {
    plan("loading");
    await openEmptyBell();

    expect(screen.getByRole("link", { name: "Create an alert" })).toHaveAttribute("href", "/alerts");
    expect(screen.queryByRole("link", { name: "Upgrade to Pro" })).not.toBeInTheDocument();
  });
});
