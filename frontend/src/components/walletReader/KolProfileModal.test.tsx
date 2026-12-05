import { describe, it, expect, beforeEach, vi } from "vitest";
import { useState } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { renderWithQuery } from "@/test/queryWrapper";
import { KolProfileModal } from "./KolProfileModal";
import { useKolIndex } from "@/lib/walletReader/useKolIndex";
import * as api from "@/lib/api/walletReader";
import { fileToAvatar } from "@/lib/walletReader/avatar";
import { useKolScans, useScans } from "@/lib/walletReader/useScans";
import type { KolIndexPage, KolOverridePatch } from "@/lib/api/walletReader";
import type { KolState } from "@/lib/walletReader/types";
import type { KolRadarProfile } from "@/lib/walletReader/profile";

vi.mock("@/lib/api/walletReader");
vi.mock("@/lib/walletReader/avatar");
// O bloco de sidewallets abre socket e consulta scans — fora do escopo aqui.
vi.mock("@/lib/walletReader/useScans", () => ({
  useScans: vi.fn(() => ({ scans: {}, runScan: vi.fn() })),
  useKolScans: vi.fn(() => []),
}));

/** `fileToAvatar` usa canvas, que o jsdom não implementa. */
const AVATAR_DATA_URL = "data:image/jpeg;base64,NOVO";

/**
 * Backend de mentira da CONTA do usuário: o override é aplicado sobre o estado
 * efetivo do KOL. `getKol` devolve uma cópia a cada chamada — sem isso o teste
 * não distinguiria "refez a busca" de "serviu o cache velho".
 */
const server = {
  kol: {} as KolState,
  reset() {
    this.kol = {
      id: "k1",
      name: "Ansem",
      wallets: [{ name: "main", address: "So1ana111" }],
      walletCount: 1,
      // "Lair" vem do PRESET (global, só o admin escreve); "Meu FnF" é da
      // conta. Para a tela os dois são squad — a diferença é só quem pode tirar.
      squads: ["Lair", "Meu FnF"],
      ownSquads: ["Meu FnF"],
      seedRelevance: 80,
      isCustom: false,
      relevance: 80,
      types: ["alpha"],
      twitter: "blknoiz06",
      notes: "nota antiga",
      avatar: null,
      dismissedSidewallets: [],
    };
  },
};

function wireApi() {
  vi.mocked(api.getKolIndex).mockImplementation(
    async (): Promise<KolIndexPage> => {
      // A listagem não carrega os endereços — só a contagem.
      const item = { ...server.kol, walletCount: server.kol.wallets.length };
      delete (item as Partial<KolState>).wallets;
      return {
        items: [item],
        total: 1,
        counts: { byTier: {}, byType: {}, bySquad: {} },
        viewCounts: {},
        // A faceta traz todo squad visível — inclusive um que só existe em
        // OUTRO KOL, que é o que alimenta as sugestões do modal.
        squads: [...server.kol.squads, "Outro Squad"],
      };
    },
  );

  vi.mocked(api.getKol).mockImplementation(async () => structuredClone(server.kol));

  vi.mocked(api.patchKolOverride).mockImplementation(
    async (kolId: string, patch: KolOverridePatch) => {
      const { wallets, avatar, squads, ...rest } = patch;
      Object.assign(server.kol, rest);
      if (wallets) server.kol.wallets = wallets;
      // O servidor guarda só os squads DA CONTA e devolve a união com o preset.
      if (squads !== undefined) {
        server.kol.ownSquads = squads ?? [];
        server.kol.squads = ["Lair", ...server.kol.ownSquads];
      }
      // Convenção do backend: `""` limpa a foto, `null` volta a herdar o preset.
      if (avatar !== undefined) server.kol.avatar = avatar === "" ? null : avatar;
      server.kol.walletCount = server.kol.wallets.length;
      return { kolId, updatedAt: Date.now() } as never;
    },
  );

}

/**
 * Tela mínima com o MESMO encanamento da real: o modal remonta por `key={id}` e
 * o índice vem do hook de verdade, que é quem invalida o cache após o PATCH.
 */
function Harness() {
  const [openId, setOpenId] = useState<string | null>(null);
  const index = useKolIndex({});
  return (
    <>
      <button type="button" onClick={() => setOpenId("k1")}>
        open kol
      </button>
      {openId && (
        <KolProfileModal
          key={openId}
          id={openId}
          index={index}
          onClose={() => setOpenId(null)}
          onStep={() => {}}
          onOpenKol={() => {}}
          isSelected={() => false}
          toggleSelect={() => {}}
        />
      )}
    </>
  );
}

/** Abre o modal e entra no modo de edição. */
async function openEditing(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "open kol" }));
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  return await screen.findByRole("textbox", { name: /kol notes/i });
}

const save = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Save change" }));

/**
 * As carteiras ficam atrás da aba "Wallets · N" (o modal abre em Overview).
 * `findBy`: serve também de espera pelo carregamento do KOL.
 */
const openWalletsTab = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole("tab", { name: /^Wallets/ }));

beforeEach(() => {
  vi.clearAllMocks();
  server.reset();
  wireApi();
  vi.mocked(fileToAvatar).mockResolvedValue(AVATAR_DATA_URL);
});

describe("KolProfileModal — salvar edições da conta", () => {
  it("manda no PATCH só o que mudou", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    await user.clear(notes);
    await user.type(notes, "nota nova");
    await save(user);

    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalledTimes(1));
    // Chave ausente = "não mexe" no backend; mandar o resto sobrescreveria
    // campos que o usuário não tocou.
    expect(api.patchKolOverride).toHaveBeenCalledWith("k1", { notes: "nota nova" });
  });

  it("mostra a nota salva ao reabrir o modal, sem recarregar a página", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    await user.clear(notes);
    await user.type(notes, "nota nova");
    await save(user);
    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalled());

    await user.click(screen.getByRole("button", { name: "Close" }));

    // Regressão: `invalidate` só derrubava a listagem; o detalhe (`["kol", id]`)
    // continuava no cache com o estado anterior ao PATCH — reabrir mostrava a
    // versão velha e só o F5 corrigia.
    await user.click(screen.getByRole("button", { name: "open kol" }));
    expect(await screen.findByText("nota nova")).toBeInTheDocument();
    expect(screen.queryByText("nota antiga")).toBeNull();
  });

  it("salva todos os campos do KOL e os devolve iguais ao reabrir", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);

    await user.clear(notes);
    await user.type(notes, "nota nova");

    await user.clear(screen.getByRole("textbox", { name: /twitter/i }));
    await user.type(screen.getByRole("textbox", { name: /twitter/i }), "@handlenovo");

    // Nível: grava a relevância no meio da faixa escolhida.
    await user.click(screen.getByRole("button", { name: "Tier Wood" }));

    // Tipos: troca Alpha Caller por Whale.
    await user.click(screen.getByRole("button", { name: "Alpha Caller" }));
    await user.click(screen.getByRole("button", { name: "Whale" }));

    // Squads: tira o da conta e põe outro que ele já usa em outro KOL.
    await user.click(screen.getByRole("button", { name: "Meu FnF" }));
    await user.click(screen.getByRole("button", { name: "Outro Squad" }));

    // Carteiras: remove a que veio do preset e adiciona outra.
    await user.click(screen.getByRole("button", { name: "Remove wallet main" }));
    await user.type(screen.getByRole("textbox", { name: /wallet nickname/i }), "cold");
    await user.type(
      screen.getByRole("textbox", { name: /wallet address/i }),
      "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
    );
    await user.click(screen.getByRole("button", { name: "Add" }));

    await save(user);

    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalledTimes(1));
    expect(api.patchKolOverride).toHaveBeenCalledWith("k1", {
      notes: "nota nova",
      twitter: "handlenovo",
      relevance: 13, // meio da faixa do Wood (0–25)
      types: ["whale"],
      // Só os squads DA CONTA sobem: "Lair" é do preset e não é do usuário.
      squads: ["Outro Squad"],
      wallets: [{ name: "cold", address: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", chain: "SOLANA" }],
    });

    // Reabre e confere que a UI parte do estado do servidor, não do cache velho.
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "open kol" }));

    expect(await screen.findByText("nota nova")).toBeInTheDocument();
    expect(screen.getByText("@handlenovo")).toBeInTheDocument();
    expect(screen.getByText("Wood")).toBeInTheDocument();
    expect(screen.getByText("Whale")).toBeInTheDocument();
    await openWalletsTab(user);
    expect(screen.getByText("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).toBeInTheDocument();
    expect(screen.queryByText("So1ana111")).toBeNull();
  });

  it("troca a foto e depois a limpa com a convenção do backend", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    await user.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(["x"], "foto.png", { type: "image/png" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save change" })).toBeEnabled(),
    );
    await save(user);

    await waitFor(() =>
      expect(api.patchKolOverride).toHaveBeenCalledWith("k1", { avatar: AVATAR_DATA_URL }),
    );
    expect(server.kol.avatar).toBe(AVATAR_DATA_URL);
  });

  it("põe o KOL num squad novo, digitado na hora", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    await user.type(screen.getByRole("textbox", { name: /new squad/i }), "Squad X");
    await user.click(screen.getByRole("button", { name: "Add squad" }));

    // Squad não é entidade: nasce junto com o PATCH do KOL, sem chamada própria.
    await save(user);

    await waitFor(() =>
      expect(api.patchKolOverride).toHaveBeenCalledWith("k1", {
        squads: ["Meu FnF", "Squad X"],
      }),
    );
  });
});

describe("KolProfileModal — squads", () => {
  it("lista os squads sob o nome separados por vírgula", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await user.click(screen.getByRole("button", { name: "open kol" }));
    // Preset + conta na mesma linha, na ordem: "Squad1, Squad2, Squad3".
    expect(await screen.findByText("Lair, Meu FnF")).toBeInTheDocument();
  });

  it("acompanha o rascunho — o cabeçalho muda antes de salvar", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    await user.click(screen.getByRole("button", { name: "Outro Squad" }));

    expect(screen.getByText("Lair, Meu FnF, Outro Squad")).toBeInTheDocument();
  });

  it("não deixa o usuário tirar um squad do preset", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    // "Lair" é global: aparece como etiqueta, não como chip clicável.
    expect(screen.queryByRole("button", { name: "Lair" })).toBeNull();
    expect(screen.getByTitle("Preset squad — applies to all users")).toHaveTextContent(
      "Lair",
    );
  });

  it("ignora squad repetido, com outra caixa ou só espaços", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    const input = screen.getByRole("textbox", { name: /new squad/i });

    for (const attempt of ["  lair  ", "MEU FNF", "   "]) {
      await user.clear(input);
      await user.type(input, attempt);
      await user.click(screen.getByRole("button", { name: "Add squad" }));
    }

    expect(screen.getByText("Lair, Meu FnF")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save change" })).toBeDisabled();
  });

  it("sem squad nenhum, diz isso em vez de deixar a linha vazia", async () => {
    const user = userEvent.setup();
    server.kol.squads = [];
    server.kol.ownSquads = [];
    renderWithQuery(<Harness />);

    await user.click(screen.getByRole("button", { name: "open kol" }));
    expect(await screen.findByText("No squad")).toBeInTheDocument();
  });
});

describe("KolProfileModal — rascunho", () => {
  it("mantém Salvar desabilitado enquanto nada mudou", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    await openEditing(user);
    expect(screen.getByRole("button", { name: "Save change" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard" })).toBeDisabled();
  });

  it("Descartar volta ao estado carregado do servidor", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    await user.clear(notes);
    await user.type(notes, "rascunho");
    expect(notes).toHaveValue("rascunho");

    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(notes).toHaveValue("nota antiga");
    expect(api.patchKolOverride).not.toHaveBeenCalled();
  });

  it("pede confirmação antes de fechar com alterações não salvas", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    await user.type(notes, " editado");
    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(confirm).toHaveBeenCalled();
    // Recusou descartar → o modal continua aberto com o rascunho.
    expect(screen.getByRole("textbox", { name: /kol notes/i })).toBeInTheDocument();
  });

  it("não sobe PATCH quando o rascunho volta ao valor original", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    await user.type(notes, "x");
    await user.type(notes, "{backspace}");

    expect(screen.getByRole("button", { name: "Save change" })).toBeDisabled();
    expect(api.patchKolOverride).not.toHaveBeenCalled();
  });
});

describe("KolProfileModal — remoção", () => {
  it("esconde o KOL do preset em vez de apagá-lo", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderWithQuery(<Harness />);

    await openEditing(user);
    await user.click(screen.getByRole("button", { name: "Remove KOL" }));

    // KOL do preset é global: o usuário só o esconde na conta dele.
    await waitFor(() =>
      expect(api.patchKolOverride).toHaveBeenCalledWith("k1", { deleted: true }),
    );
    expect(api.deleteKolOverride).not.toHaveBeenCalled();
  });

  it("apaga de vez um KOL criado pelo próprio usuário", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    server.kol.isCustom = true;
    renderWithQuery(<Harness />);

    await openEditing(user);
    await user.click(screen.getByRole("button", { name: "Remove KOL" }));

    // mutationFn direto: o React Query passa (variáveis, contexto).
    await waitFor(() =>
      expect(vi.mocked(api.deleteKolOverride).mock.calls[0]?.[0]).toBe("k1"),
    );
  });
});

describe("KolProfileModal — limites da UI", () => {
  it("respeita o teto de caracteres das notas", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);

    const notes = await openEditing(user);
    expect(notes).toHaveAttribute("maxLength", "200");

    await user.clear(notes);
    fireEvent.change(notes, { target: { value: "a".repeat(30) } });
    expect(screen.getByText("30/200 characters")).toBeInTheDocument();
  });
});

describe("KolProfileModal — plano FREE (carteiras são do Pro)", () => {
  beforeEach(() => {
    // O servidor manda o KOL do FREE assim: sem endereços, com a contagem.
    server.kol = {
      ...server.kol,
      wallets: [],
      walletCount: 3,
      walletsLocked: true,
    };
  });

  it("mostra o convite ao Pro no lugar das carteiras e não consulta scans", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);
    await user.click(screen.getByRole("button", { name: "open kol" }));
    // No FREE os endereços não vêm, mas a aba mostra a contagem do servidor.
    expect(await screen.findByRole("tab", { name: "Wallets · 3" })).toBeInTheDocument();
    await openWalletsTab(user);

    expect(await screen.findByText("See the 3 wallets of this KOL")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /upgrade to pro/i })).toHaveAttribute(
      "href",
      "/plans",
    );
    expect(screen.queryByText("Sidewallets / Copytraders")).not.toBeInTheDocument();
    // Scans são rota Pro (403 no FREE): nem a lista nem os do KOL são pedidos.
    expect(vi.mocked(useScans)).toHaveBeenLastCalledWith(false);
    expect(vi.mocked(useKolScans)).toHaveBeenLastCalledWith(null);
  });

  it("no modo edição não oferece adicionar carteira, e o Salvar não manda `wallets`", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);
    const notes = await openEditing(user);

    expect(screen.queryByRole("textbox", { name: "Wallet address" })).not.toBeInTheDocument();

    await user.clear(notes);
    await user.type(notes, "nota nova");
    await save(user);

    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalled());
    const patch = vi.mocked(api.patchKolOverride).mock.calls[0][1];
    expect(patch).toMatchObject({ notes: "nota nova" });
    expect(patch).not.toHaveProperty("wallets");
  });
});

/**
 * Dados do radar (`profile`): foto datada que só o ADMIN escreve. O modal lê e
 * distribui em três abas. Tudo é opcional — o estado mais comum é o KOL sem
 * profile nenhum, e ele tem que abrir normalmente.
 */
describe("KolProfileModal — dados do radar", () => {
  const SOURCED = "https://example.com/report";

  /** Um KOL de risco alto, com pesquisa escrita e leitura por carteira. */
  const highRisk = (): KolRadarProfile => ({
    v: 1,
    asOf: "2026-11-28",
    sources: ["GMGN", "X", "Kolscan"],
    risk: {
      band: "high",
      score: 92,
      reasons: ["reason one", "reason two", "reason three", "reason four", "reason five", "reason six"],
      caps: ["Adverse on-record item"],
      capTier: "Diamond",
    },
    perf: {
      pnl30d: 1_250_000,
      winRate: 0.41,
      medianHoldS: 123,
      tokens30d: 4284,
      top1Pct: 36,
      nativeUsd: 15_300,
      wallets: 2,
    },
    traits: [
      { kind: "buff", id: "hunter5x", label: "5x hunter ×3", why: "Tokens that did 5x or more in 30 days" },
      { kind: "debuff", id: "blinkTrades", label: "Blink trades", why: "Median hold under two minutes" },
      // Id que este cliente não conhece: aparece com o ícone neutro, não some.
      { kind: "debuff", id: "futureTrait", label: "Future trait", why: "" },
    ],
    attributes: [
      { id: "copy", score: 85, weight: 25 },
      { id: "pnl", score: 60, weight: 20 },
      { id: "reputation", score: 77, weight: 15 },
      { id: "record", score: 40, weight: 10 },
    ],
    // O KOL do teste tem relevância 80 (Alpha): o radar discorda do índice.
    radarTier: "diamond",
    reach: { followers: 345_000, smartFollowers: 1234 },
    research: {
      confidence: "high",
      style: "Full-time, very high-frequency scalper.",
      styleSource: "Field notes",
      history: [
        { when: "Mar 2026", text: "Topped the 30-day ranking.", source: "Ranking", url: SOURCED },
        { when: "Jan 2026", text: "Entry with a hostile link.", source: "Shady source", url: "javascript:alert(1)" },
      ],
      alerts: [
        { kind: "Public allegation", text: "Accused of dumping on copiers.", source: "Thread", url: "http://example.com/thread" },
        { kind: "Context", text: "The accusation was never proven.", source: "No link", url: "" },
      ],
      affiliations: ["Axiom"],
    },
    walletStats: { So1ana111: { pnl30d: -950, flags: ["GMGN label: wash trader"] } },
  });

  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    renderWithQuery(<Harness />);
    await user.click(screen.getByRole("button", { name: "open kol" }));
    return screen.findByRole("tablist", { name: "Profile sections" });
  };

  it("KOL sem profile abre como 'Not rated yet' e 'Research pending'", async () => {
    const user = userEvent.setup();
    const tablist = await open(user);

    // Três abas, Overview selecionada; as carteiras levam a contagem.
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Overview", "Due diligence", "Wallets · 1"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");

    // As notas continuam no topo da Overview, como antes.
    expect(screen.getByText("nota antiga")).toBeInTheDocument();
    expect(screen.getByText("Not rated yet")).toBeInTheDocument();
    expect(screen.getByText("No on-chain reading for this trader yet.")).toBeInTheDocument();
    // Sem leitura não há selo de risco, traits, alcance nem data de foto.
    expect(screen.queryByRole("img", { name: /copy risk/i })).toBeNull();
    expect(screen.queryByText("Traits")).toBeNull();
    expect(screen.queryByText(/followers/)).toBeNull();
    expect(screen.queryByText(/Read on/)).toBeNull();
    expect(screen.getByText("Pending")).toBeInTheDocument();

    await user.click(tabs[1]);
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Due diligence" })).toBeInTheDocument();
    expect(screen.getByText("Research pending")).toBeInTheDocument();
    expect(screen.queryByText("Attributes")).toBeNull();
    expect(screen.queryByText("nota antiga")).toBeNull();
  });

  it("um profile pela metade não derruba o modal", async () => {
    const user = userEvent.setup();
    // Pacote de dados antigo/corrompido: campos aninhados ausentes ou nulos.
    server.kol.profile = { asOf: "2026-11-28", risk: null, traits: "x" } as never;
    await open(user);

    expect(screen.getByText("Not rated yet")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Due diligence" }));
    expect(screen.getByText("Research pending")).toBeInTheDocument();
  });

  it("risco alto: veredito, motivos com 'Show all', teto do radar e lateral", async () => {
    const user = userEvent.setup();
    server.kol.profile = highRisk();
    await open(user);

    expect(screen.getByText("High copy risk")).toBeInTheDocument();
    expect(screen.getByText("92")).toBeInTheDocument();
    // Selo no avatar, com nome acessível e `title`.
    expect(screen.getByRole("img", { name: "High copy risk" })).toHaveAttribute(
      "title",
      "High copy risk",
    );

    // Só os 4 primeiros motivos até pedir todos.
    expect(screen.getByText("reason four")).toBeInTheDocument();
    expect(screen.queryByText("reason five")).toBeNull();
    const more = screen.getByRole("button", { name: "Show all 6 reasons" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    expect(screen.getByText("reason five")).toBeInTheDocument();
    expect(screen.getByText("reason six")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByText("reason six")).toBeNull();

    expect(screen.getByText("The radar caps this trader at Diamond because")).toBeInTheDocument();
    expect(screen.getByText("Adverse on-record item")).toBeInTheDocument();

    // Traits: o `why` vai no title; id desconhecido continua aparecendo.
    expect(screen.getByText("3 earned")).toBeInTheDocument();
    expect(screen.getByText("5x hunter ×3")).toHaveAttribute(
      "title",
      "Tokens that did 5x or more in 30 days",
    );
    expect(screen.getByText("Blink trades")).toBeInTheDocument();
    // Measured patterns are amber, never red.
    expect(screen.getByText("Blink trades")).toHaveClass("text-amber-11");
    expect(screen.getByText("Blink trades")).not.toHaveClass("text-vermelho-11");
    expect(screen.getByText("Future trait")).toBeInTheDocument();

    // Performance, com a data da foto e a formatação dos helpers.
    expect(screen.getByText("Snapshot · Nov 28, 2026", { selector: "section p" })).toBeInTheDocument();
    expect(screen.getByText("+$1.25M")).toBeInTheDocument();
    expect(screen.getByText("41%")).toBeInTheDocument();
    expect(screen.getByText("2m 3s")).toBeInTheDocument();
    expect(screen.getByText("4,284")).toBeInTheDocument();
    expect(screen.getByText("36%")).toBeInTheDocument();
    expect(screen.getByText("$15.3K")).toBeInTheDocument();
    expect(screen.getByText(/Read from GMGN across 2 wallets\./)).toBeInTheDocument();

    expect(screen.getByText("Full-time, very high-frequency scalper.")).toBeInTheDocument();
    expect(screen.getByText("Field notes")).toBeInTheDocument();

    // Lateral: alcance, afiliações e estado da pesquisa.
    expect(screen.getByText("345K")).toBeInTheDocument();
    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("Axiom")).toBeInTheDocument();
    expect(screen.getByText("High confidence")).toBeInTheDocument();

    // Rodapé: de quando é a foto e de onde vieram os números.
    expect(
      screen.getByText("Read on Nov 28, 2026 · GMGN, X, Kolscan"),
    ).toBeInTheDocument();
  });

  it("links to the methodology and shows the foot notice with a correction link", async () => {
    const user = userEvent.setup();
    server.kol.name = "Mock Whale";
    server.kol.profile = highRisk();
    await open(user);

    const how = screen.getByRole("link", { name: /How we read this/ });
    expect(how).toHaveAttribute("href", "/methodology");
    expect(how).toHaveAttribute("target", "_blank");

    expect(
      screen.getByText(
        "Risk reading for copiers, built from public data. Not investment advice and not a judgment of the trader.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Report an error or send your side" })).toHaveAttribute(
      "href",
      "mailto:contact@deepalpha.fun?subject=Correction%3A%20Mock%20Whale",
    );
  });

  it("shows the foot notice even without a reading, but no reading date", async () => {
    const user = userEvent.setup();
    server.kol.name = "Mock Whale";
    await open(user);

    expect(screen.getByRole("link", { name: "Report an error or send your side" })).toBeInTheDocument();
    expect(screen.queryByText(/Read on/)).toBeNull();
  });

  it("due diligence: attributes, radar vs index, history and on-record item classes", async () => {
    const user = userEvent.setup();
    server.kol.profile = highRisk();
    await open(user);
    await user.click(screen.getByRole("tab", { name: "Due diligence" }));

    expect(screen.getByText("Radar reading · Diamond")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Attribute chart" })).toBeInTheDocument();
    expect(screen.getByText("Copy confidence")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
    // O radar sugere Diamond; o índice mantém o nível exibido (Alpha).
    expect(screen.getByText(/The radar reads this trader as/).parentElement).toHaveTextContent(
      "The radar reads this trader as Diamond. The index keeps Alpha, set by the team.",
    );

    expect(screen.getByText("2 entries")).toBeInTheDocument();
    expect(screen.getByText("Topped the 30-day ranking.")).toBeInTheDocument();
    expect(screen.getByText("2 total")).toBeInTheDocument();
    // "Public allegation" is neutral gray with a tooltip; an unknown class falls back to gray.
    const allegation = screen.getByText("Public allegation");
    expect(allegation).toHaveAttribute("title", "Not independently verified");
    expect(allegation).toHaveClass("text-gray-11");
    expect(allegation).not.toHaveClass("text-vermelho-11");
    expect(screen.getByText("Accused of dumping on copiers.")).toBeInTheDocument();
    expect(screen.getByText("Context")).toHaveClass("text-gray-11");
    expect(screen.getByText("Context")).not.toHaveAttribute("title");

    // Fonte com http(s) vira link que abre fora, sem `opener`.
    const link = screen.getByRole("link", { name: /Ranking/ });
    expect(link).toHaveAttribute("href", SOURCED);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("link", { name: /Thread/ })).toHaveAttribute(
      "href",
      "http://example.com/thread",
    );
  });

  it("não transforma `javascript:` (nem URL vazia) em link — só o nome da fonte", async () => {
    const user = userEvent.setup();
    server.kol.profile = highRisk();
    await open(user);
    await user.click(screen.getByRole("tab", { name: "Due diligence" }));

    // O nome da fonte continua visível, como texto puro.
    expect(screen.getByText("Shady source").tagName).toBe("SPAN");
    expect(screen.getByText("No link").tagName).toBe("SPAN");
    expect(screen.queryByRole("link", { name: /Shady source/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /No link/ })).toBeNull();

    // No `href` on the page points outside http(s), except the fixed
    // links of the profile (methodology page and the correction e-mail).
    const hrefs = Array.from(document.querySelectorAll("a"))
      .map((a) => a.getAttribute("href") ?? "")
      .filter((href) => href !== "/methodology" && !href.startsWith("mailto:contact@deepalpha.fun?"));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^https?:\/\//);
  });

  it("sem alertas, diz que isso não é atestado de ficha limpa", async () => {
    const user = userEvent.setup();
    const profile = highRisk();
    profile.research!.alerts = [];
    profile.research!.history = [profile.research!.history[0]];
    // Radar e índice concordam: a nota de divergência não aparece.
    profile.radarTier = "alpha";
    server.kol.profile = profile;
    await open(user);
    await user.click(screen.getByRole("tab", { name: "Due diligence" }));

    expect(screen.getByText("1 entry")).toBeInTheDocument();
    expect(screen.getByText("0 total")).toBeInTheDocument();
    expect(
      screen.getByText("No sourced alerts found in research. This is not proof of a clean record."),
    ).toBeInTheDocument();
    expect(screen.getByText("Radar reading · Alpha")).toBeInTheDocument();
    expect(screen.queryByText(/The radar reads this trader as/)).toBeNull();
  });

  it("aba Wallets: PnL de 30 dias e sinalizações por carteira; a varredura continua lá", async () => {
    const user = userEvent.setup();
    server.kol.profile = highRisk();
    await open(user);
    await openWalletsTab(user);

    expect(screen.getByText("So1ana111")).toBeInTheDocument();
    expect(screen.getByText("GMGN label: wash trader")).toHaveClass("text-amber-11");
    expect(screen.getByTitle("Realized PnL, 30 days")).toHaveTextContent("−$950");
    expect(screen.getByText("Sidewallets / Copytraders")).toBeInTheDocument();
    // A Overview saiu de cena junto com a aba.
    expect(screen.queryByText("High copy risk")).toBeNull();
  });

  it("navega entre as abas pelo teclado", async () => {
    const user = userEvent.setup();
    const tablist = await open(user);
    const [overview, dd, wallets] = within(tablist).getAllByRole("tab");

    overview.focus();
    await user.keyboard("{ArrowRight}");
    expect(dd).toHaveAttribute("aria-selected", "true");
    expect(dd).toHaveFocus();
    await user.keyboard("{End}");
    expect(wallets).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowRight}");
    expect(overview).toHaveAttribute("aria-selected", "true");
    // Só a aba ativa entra na ordem do Tab.
    expect(overview).toHaveAttribute("tabindex", "0");
    expect(dd).toHaveAttribute("tabindex", "-1");
  });

  it("o modo edição não muda: sem abas nem blocos do radar", async () => {
    const user = userEvent.setup();
    server.kol.profile = highRisk();
    renderWithQuery(<Harness />);
    await openEditing(user);

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("img", { name: "High copy risk" })).toBeNull();
    expect(screen.queryByText("Affiliations")).toBeNull();
    expect(screen.queryByText(/Read on/)).toBeNull();
    // As carteiras seguem editáveis, sem os números do radar na linha.
    expect(screen.getByRole("button", { name: "Remove wallet main" })).toBeInTheDocument();
    expect(screen.queryByText("GMGN label: wash trader")).toBeNull();
  });

  it("FREE com profile: a aba Wallets segue travada e sem números por carteira", async () => {
    const user = userEvent.setup();
    // O servidor não manda `walletStats` (nem endereços) no FREE.
    server.kol = {
      ...server.kol,
      wallets: [],
      walletCount: 3,
      walletsLocked: true,
      profile: { ...highRisk(), walletStats: {} },
    };
    await open(user);

    // A leitura pública (veredito) aparece normalmente.
    expect(screen.getByText("High copy risk")).toBeInTheDocument();
    await openWalletsTab(user);
    expect(screen.getByText("See the 3 wallets of this KOL")).toBeInTheDocument();
    expect(screen.queryByText("GMGN label: wash trader")).toBeNull();
    expect(screen.queryByText("Sidewallets / Copytraders")).toBeNull();
  });
});

describe("KolProfileModal — rede das carteiras", () => {
  const SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const EVM_BASE = "0x" + "ab".repeat(20);
  const EVM_OLD = "0x" + "cd".repeat(20);

  beforeEach(() => {
    server.kol.wallets = [
      { name: "sol", address: SOL },
      { name: "base", address: EVM_BASE, chain: "BASE" },
      { name: "antiga", address: EVM_OLD },
    ];
    server.kol.walletCount = 3;
  });

  it("filtra as carteiras por rede nos detalhes", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);
    await user.click(screen.getByRole("button", { name: "open kol" }));
    await openWalletsTab(user);

    const filter = await screen.findByRole("group", { name: "Filter wallets by network" });
    expect(filter).toHaveTextContent("All3");
    expect(filter).toHaveTextContent("SOL1");
    expect(filter).toHaveTextContent("Base1");
    expect(filter).toHaveTextContent("No network1");

    await user.click(within(filter).getByRole("button", { name: /^Base/ }));
    expect(screen.getByTitle(EVM_BASE)).toBeInTheDocument();
    expect(screen.queryByTitle(SOL)).not.toBeInTheDocument();
    expect(screen.queryByTitle(EVM_OLD)).not.toBeInTheDocument();

    await user.click(within(filter).getByRole("button", { name: /^All/ }));
    expect(screen.getByTitle(SOL)).toBeInTheDocument();
  });

  it("nova carteira exige a rede; Solana é escolhida sozinha pelo endereço", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);
    await openEditing(user);

    const addr = screen.getByRole("textbox", { name: "Wallet address" });
    const add = () => screen.getByRole("button", { name: "Add" });

    await user.type(addr, "0x" + "ef".repeat(20));
    expect(add()).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Choose the network");

    await user.click(screen.getByRole("combobox", { name: "Wallet network" }));
    expect(screen.queryByRole("option", { name: "Solana" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("option", { name: "BNB Chain" }));
    await user.click(add());

    await user.clear(addr);
    await user.type(addr, "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    expect(screen.getByRole("combobox", { name: "Wallet network" })).toHaveTextContent("Solana");
    await user.click(add());

    await save(user);
    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalled());
    const patch = vi.mocked(api.patchKolOverride).mock.calls[0][1];
    expect(patch.wallets?.slice(3)).toEqual([
      { name: "Wallet", address: "0x" + "ef".repeat(20), chain: "BSC" },
      { name: "Wallet", address: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", chain: "SOLANA" },
    ]);
  });

  it("define a rede de uma carteira antiga sem rede", async () => {
    const user = userEvent.setup();
    renderWithQuery(<Harness />);
    await openEditing(user);

    await user.click(screen.getByRole("combobox", { name: "Network of wallet antiga" }));
    await user.click(await screen.findByRole("option", { name: "Ethereum" }));
    await save(user);

    await waitFor(() => expect(api.patchKolOverride).toHaveBeenCalled());
    const patch = vi.mocked(api.patchKolOverride).mock.calls[0][1];
    expect(patch.wallets?.find((w) => w.address === EVM_OLD)).toEqual({
      name: "antiga",
      address: EVM_OLD,
      chain: "ETHEREUM",
    });
  });
});
