import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

import { AlertsScreen } from "./AlertsScreen";
import * as alertsApi from "@/lib/api/alerts";
import * as feedApi from "@/lib/api/feed";
import { usePlan } from "@/lib/billing/usePlan";
import { renderWithQuery } from "@/test/queryWrapper";

vi.mock("@/lib/billing/usePlan");
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));
vi.mock("@/lib/api/alerts", async (importOriginal) => {
  const actual = await importOriginal<typeof alertsApi>();
  return { ...actual, getAlertRules: vi.fn() };
});
vi.mock("@/lib/api/feed", async (importOriginal) => {
  const actual = await importOriginal<typeof feedApi>();
  return { ...actual, getFavorites: vi.fn(), getFeedGroups: vi.fn() };
});
vi.mock("@/lib/alerts/push", () => ({
  getPushState: vi.fn().mockResolvedValue("off"),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
}));
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const getRules = vi.mocked(alertsApi.getAlertRules);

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

const rule = (over: Partial<alertsApi.AlertRule> = {}): alertsApi.AlertRule => ({
  id: "r1",
  kind: "KEYWORD",
  value: "$wif",
  label: null,
  isActive: true,
  effective: true,
  createdAt: "2026-11-01T12:00:00.000Z",
  ...over,
});

function rules(items: alertsApi.AlertRule[], limit: number | null) {
  getRules.mockResolvedValue({ plan: limit === null ? "PRO" : "FREE", limit, items });
}

const lock = () => screen.queryByText("Alerts are part of Pro");
const form = () => screen.queryByText("New alert");
const push = () => screen.queryByText("Notifications on this device");

describe("AlertsScreen — alertas são do Pro", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(feedApi.getFavorites).mockResolvedValue([]);
    vi.mocked(feedApi.getFeedGroups).mockResolvedValue([]);
  });

  it("FREE sem regra: oferta do Pro no lugar do formulário, sem push e sem lista", async () => {
    plan("FREE");
    rules([], 1);
    renderWithQuery(<AlertsScreen />);

    expect(await screen.findByText("Alerts are part of Pro")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Upgrade to Pro/ })).toHaveAttribute("href", "/plans");
    expect(form()).not.toBeInTheDocument();
    expect(push()).not.toBeInTheDocument();
    expect(screen.queryByText("Your alerts")).not.toBeInTheDocument();
    expect(screen.queryByText(/· Free/)).not.toBeInTheDocument();
  });

  it("FREE com regra de antes: continua na lista para pausar ou apagar, sem formulário", async () => {
    plan("FREE");
    rules([rule()], 1);
    renderWithQuery(<AlertsScreen />);

    expect(await screen.findByText("$wif")).toBeInTheDocument();
    expect(lock()).toBeInTheDocument();
    expect(form()).not.toBeInTheDocument();
    expect(
      screen.getByText("You can still pause or delete the alerts you already have."),
    ).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Pause alert" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Delete alert" })).toBeEnabled();
    expect(push()).toBeInTheDocument();
  });

  it("FREE não religa uma regra pausada", async () => {
    plan("FREE");
    rules([rule({ isActive: false, effective: false })], 1);
    renderWithQuery(<AlertsScreen />);

    expect(await screen.findByRole("switch", { name: "Resume alert" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete alert" })).toBeEnabled();
  });

  it("PRO: formulário, contagem e push, sem oferta", async () => {
    plan("PRO");
    rules([rule(), rule({ id: "r2", value: "$bonk", isActive: false, effective: false })], null);
    renderWithQuery(<AlertsScreen />);

    expect(await screen.findByText("New alert")).toBeInTheDocument();
    expect(screen.getByText("2 active · Pro")).toBeInTheDocument();
    expect(lock()).not.toBeInTheDocument();
    expect(push()).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Resume alert" })).toBeEnabled();
    expect(
      screen.queryByText("You can still pause or delete the alerts you already have."),
    ).not.toBeInTheDocument();
  });

  it("plano carregando: nem oferta nem formulário", async () => {
    plan("loading");
    rules([], 1);
    renderWithQuery(<AlertsScreen />);

    // Deixa a consulta das regras resolver: o que segura a tela é o plano.
    await vi.waitFor(() => expect(getRules).toHaveBeenCalled());
    expect(lock()).not.toBeInTheDocument();
    expect(form()).not.toBeInTheDocument();
  });
});
