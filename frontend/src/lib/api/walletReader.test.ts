import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api/client";
import { AxiosError, AxiosHeaders } from "axios";

import { exportKolBackup, getKolIndex, getKolSelection } from "@/lib/api/walletReader";

vi.mock("@/lib/api/client", () => ({ api: { get: vi.fn() } }));

const get = vi.mocked(api.get);

/** Parâmetros de query da última chamada. */
const lastParams = () => get.mock.calls.at(-1)![1]!.params as Record<string, unknown>;

/**
 * Contrato da consulta `GET /kols` com os filtros do radar: `risks` viaja como
 * lista separada por vírgula, `view` ganha `researched` e `sort` ganha `pnl` e
 * `winRate`. Vazio some da query — é o que mantém a URL igual à de antes para
 * quem não usa os filtros novos.
 */
describe("getKolIndex — filtros do radar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    get.mockResolvedValue({ data: {} });
  });

  it("manda `risks` como csv, `view=researched` e `sort=pnl`", async () => {
    await getKolIndex({ risks: ["high", "unrated"], view: "researched", sort: "pnl" });

    expect(get).toHaveBeenCalledWith("/api/v1/wallet-reader/kols", expect.anything());
    expect(lastParams()).toMatchObject({
      risks: "high,unrated",
      view: "researched",
      sort: "pnl",
    });
  });

  it("aceita a ordenação por taxa de acerto", async () => {
    await getKolIndex({ sort: "winRate" });
    expect(lastParams().sort).toBe("winRate");
  });

  it("sem filtro de risco, `risks` não entra na query", async () => {
    await getKolIndex({ risks: [], view: "all" });
    expect(lastParams().risks).toBeUndefined();
    expect(lastParams().view).toBeUndefined();

    await getKolIndex({});
    expect(lastParams().risks).toBeUndefined();
  });

  it("o export leva o mesmo recorte de risco da tela", async () => {
    await exportKolBackup({ risks: ["low"], view: "researched", sort: "winRate" });

    expect(get).toHaveBeenCalledWith("/api/v1/wallet-reader/kols/backup", expect.anything());
    expect(lastParams()).toMatchObject({ risks: "low", view: "researched", sort: "winRate" });
  });
});

describe("getKolSelection — 'Select all in this filter'", () => {
  beforeEach(() => vi.clearAllMocks());

  const notFound = () =>
    new AxiosError("x", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 404,
      data: {},
      statusText: "",
      headers: {},
      config: { headers: new AxiosHeaders() },
    });

  it("pede a rota de seleção com o recorte da tela, sem paginação", async () => {
    get.mockResolvedValue({ data: { kols: [], walletCount: 0 } });
    await getKolSelection({ risks: ["low"], view: "researched", sort: "pnl", limit: 50, offset: 100 });

    expect(get).toHaveBeenCalledWith("/api/v1/wallet-reader/kols/wallets", expect.anything());
    expect(lastParams()).toMatchObject({ risks: "low", view: "researched", sort: "pnl" });
    expect(lastParams().limit).toBeUndefined();
    expect(lastParams().offset).toBeUndefined();
  });

  it("servidor sem a rota (404): usa o export e conta endereços distintos", async () => {
    get.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({
      data: {
        kols: [
          { id: "k1", name: "K1", squads: ["A"], wallets: [{ name: "a", address: "W1" }, { name: "b", address: "W2" }] },
          { id: "k2", name: "K2", squads: [], wallets: [{ name: "c", address: "W2" }] },
        ],
        overrides: {},
        customIds: [],
      },
    });
    const out = await getKolSelection({ search: "k" });

    expect(get.mock.calls.at(-1)![0]).toBe("/api/v1/wallet-reader/kols/backup");
    expect(out.walletCount).toBe(2);
    expect(out.kols.map((k) => k.id)).toEqual(["k1", "k2"]);
  });

  it("outro erro (ex.: recorte grande demais) sobe para a tela", async () => {
    const err = new AxiosError("x", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 422,
      data: { message: "These filters have 900 wallets." },
      statusText: "",
      headers: {},
      config: { headers: new AxiosHeaders() },
    });
    get.mockRejectedValueOnce(err);
    await expect(getKolSelection({})).rejects.toBe(err);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
