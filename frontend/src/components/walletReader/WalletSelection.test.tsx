import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { renderWithQuery } from "@/test/queryWrapper";
import { WalletReaderScreen } from "./WalletReaderScreen";
import { KolProfileModal } from "./KolProfileModal";
import { useKolIndex } from "@/lib/walletReader/useKolIndex";
import * as api from "@/lib/api/walletReader";
import type { KolIndexPage, KolListItem, KolSelection } from "@/lib/api/walletReader";
import type { KolState } from "@/lib/walletReader/types";

vi.mock("@/lib/api/walletReader");
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));
vi.mock("next/navigation", () => ({ usePathname: () => "/wallet-reader" }));
vi.mock("@/lib/walletReader/useScans", () => ({
  useScans: vi.fn(() => ({ scans: {}, runScan: vi.fn() })),
  useKolScans: vi.fn(() => []),
}));

const item = (over: Partial<KolListItem>): KolListItem => ({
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

const page = (over: Partial<KolIndexPage> = {}): KolIndexPage => ({
  items: [item({ id: "k1", name: "Ansem" }), item({ id: "k2", name: "Sapphire" })],
  total: 2,
  counts: { byTier: {}, byType: {}, bySquad: {} },
  viewCounts: {},
  squads: [],
  ...over,
});

/** Resposta da rota de seleção: `[id, carteiras, grupos]` por KOL. */
const selection = (kols: Array<[string, string[], string[]?]>): KolSelection => ({
  kols: kols.map(([id, wallets, squads = []]) => ({
    id,
    name: id,
    squads,
    wallets: wallets.map((address, i) => ({ name: `${id}-w${i}`, address })),
  })),
  walletCount: new Set(kols.flatMap(([, wallets]) => wallets)).size,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getKolIndex).mockImplementation(async () => page());
});

describe("Índice — 'Select all in this filter'", () => {
  it("usa a rota de seleção com os filtros atuais e junta wallet repetida", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    vi.mocked(api.getKolSelection).mockResolvedValue(
      selection([
        ["k1", ["A1", "Shared"], ["Alpha"]],
        ["k2", ["Shared"], ["Beta"]],
      ]),
    );
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.type(screen.getByRole("textbox", { name: "Search KOL" }), "ans");
    await waitFor(() =>
      expect(vi.mocked(api.getKolIndex).mock.calls.at(-1)![0]).toMatchObject({ search: "ans" }),
    );
    await user.click(screen.getByRole("button", { name: "Select all in this filter" }));

    expect(await screen.findByText("2 wallets selected")).toBeInTheDocument();
    expect(api.getKolSelection).toHaveBeenCalledWith(
      expect.objectContaining({ search: "ans", view: "all", sort: "relevance" }),
    );
    expect(api.exportKolBackup).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Copy" }));
    const payload = JSON.parse(write.mock.calls.at(-1)![0]);
    expect(payload.map((w: { trackedWalletAddress: string }) => w.trackedWalletAddress)).toEqual(["A1", "Shared"]);
    expect(payload[1].groups).toEqual(["Main", "Alpha", "Beta"]);
  });

  it("acima de 500 wallets pede confirmação; recusar não marca nada", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const many = Array.from({ length: 501 }, (_, i) => `W${i}`);
    vi.mocked(api.getKolSelection).mockResolvedValue(selection([["k1", many]]));
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.click(screen.getByRole("button", { name: "Select all in this filter" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("Select 501 wallets from the current filters?"));
    expect(screen.queryByText(/wallets selected/)).not.toBeInTheDocument();

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole("button", { name: "Select all in this filter" }));
    expect(await screen.findByText("501 wallets selected")).toBeInTheDocument();
    confirm.mockRestore();
  });

  it("FREE só com KOLs do PRO (cadeado): o botão nem aparece", async () => {
    vi.mocked(api.getKolIndex).mockImplementation(async () =>
      page({
        walletsLocked: true,
        items: [
          item({ id: "locked-aaa", name: "PRO KOL", locked: true, access: "PRO", walletCount: 0 }),
          item({ id: "locked-bbb", name: "PRO KOL", locked: true, access: "PRO", walletCount: 0 }),
        ],
      }),
    );
    renderWithQuery(<WalletReaderScreen />);
    expect(await screen.findAllByText("PRO KOL")).toHaveLength(2);
    expect(screen.getAllByRole("link", { name: "Become PRO" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Select all in this filter" })).not.toBeInTheDocument();
  });

  it("FREE com um KOL liberado: card normal, cadeado nos outros e o botão aparece", async () => {
    vi.mocked(api.getKolIndex).mockImplementation(async () =>
      page({
        walletsLocked: true,
        items: [
          item({ id: "k1", name: "Ansem", access: "FREE", walletsLocked: false }),
          item({ id: "locked-bbb", name: "PRO KOL", locked: true, access: "PRO", walletCount: 0 }),
        ],
      }),
    );
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");
    expect(screen.getByRole("button", { name: "Open Ansem" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open PRO KOL" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select all in this filter" })).toBeInTheDocument();
  });
});

describe("Perfil do KOL — 'Select all wallets'", () => {
  const kol: KolState = {
    ...item({ id: "k1", name: "Ansem", squads: ["Lair"] }),
    wallets: [
      { name: "main", address: "So1ana111" },
      { name: "alt", address: "So1ana222" },
    ],
  };

  /** Tela mínima com a seleção de verdade (Map por kolId|address, como no índice). */
  function Harness() {
    const index = useKolIndex({});
    const [sel, setSel] = useState<Map<string, string[]>>(() => new Map());
    return (
      <>
        <p>selected: {Array.from(sel.keys()).sort().join(",") || "none"}</p>
        <p>groups: {Array.from(sel.values()).map((s) => s.join("+")).join(",")}</p>
        <KolProfileModal
          id="k1"
          index={index}
          onClose={() => {}}
          onStep={() => {}}
          onOpenKol={() => {}}
          isSelected={(kolId, address) => sel.has(`${kolId}|${address}`)}
          toggleSelect={(kolId, w, squads = []) =>
            setSel((prev) => {
              const next = new Map(prev);
              const k = `${kolId}|${w.address}`;
              if (next.has(k)) next.delete(k);
              else next.set(k, squads);
              return next;
            })
          }
        />
      </>
    );
  }

  it("marca todas as carteiras do KOL de uma vez e depois desmarca", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getKol).mockResolvedValue(structuredClone(kol));
    renderWithQuery(<Harness />);

    await user.click(await screen.findByRole("tab", { name: /^Wallets/ }));
    await user.click(screen.getByRole("button", { name: "Select all wallets" }));
    expect(screen.getByText("selected: k1|So1ana111,k1|So1ana222")).toBeInTheDocument();
    expect(screen.getByText("groups: Lair,Lair")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Deselect all" }));
    expect(screen.getByText("selected: none")).toBeInTheDocument();
  });

  it("com uma já marcada, marca só as que faltam", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getKol).mockResolvedValue(structuredClone(kol));
    renderWithQuery(<Harness />);

    await user.click(await screen.findByRole("tab", { name: /^Wallets/ }));
    await user.click(screen.getByText("So1ana111"));
    expect(screen.getByText("selected: k1|So1ana111")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select all wallets" }));
    expect(screen.getByText("selected: k1|So1ana111,k1|So1ana222")).toBeInTheDocument();
  });

  it("FREE: o perfil mostra o bloqueio e não tem 'Select all wallets'", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getKol).mockResolvedValue({ ...structuredClone(kol), wallets: [], walletsLocked: true });
    renderWithQuery(<Harness />);

    await user.click(await screen.findByRole("tab", { name: /^Wallets/ }));
    expect(screen.getByText("See the 2 wallets of this KOL")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Select all wallets" })).not.toBeInTheDocument();
  });
});

describe("Índice — 'Select all' recusado e 'Export backup'", () => {
  it("seleção recusada pelo servidor não marca nada", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getKolSelection).mockRejectedValue(new Error("too large"));
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.click(screen.getByRole("button", { name: "Select all in this filter" }));
    await waitFor(() => expect(api.getKolSelection).toHaveBeenCalled());
    expect(screen.queryByText(/wallets? selected/)).not.toBeInTheDocument();
  });

  it("export conta os KOLs criados e as edições, e baixa o arquivo", async () => {
    const user = userEvent.setup();
    const createUrl = vi.fn(() => "blob:x");
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    vi.mocked(api.exportKolBackup).mockResolvedValue({
      version: 1,
      exportedAt: "2026-12-04T00:00:00.000Z",
      kols: [],
      overrides: { k1: { notes: "x" }, k2: { notes: "y" } },
      customIds: [],
    } as Awaited<ReturnType<typeof api.exportKolBackup>>);
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.click(screen.getByRole("button", { name: "Export backup" }));
    await waitFor(() => expect(createUrl).toHaveBeenCalled());
  });

  it("sem KOL criado nem edição no recorte, não baixa nada", async () => {
    const user = userEvent.setup();
    const createUrl = vi.fn(() => "blob:x");
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    vi.mocked(api.exportKolBackup).mockResolvedValue({
      version: 1,
      exportedAt: "2026-12-04T00:00:00.000Z",
      kols: [],
      overrides: {},
      customIds: [],
    });
    renderWithQuery(<WalletReaderScreen />);
    await screen.findByText("Ansem");

    await user.click(screen.getByRole("button", { name: "Export backup" }));
    await waitFor(() => expect(api.exportKolBackup).toHaveBeenCalled());
    expect(createUrl).not.toHaveBeenCalled();
  });
});
