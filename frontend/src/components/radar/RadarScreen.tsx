"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Topbar } from "@/components/home/Topbar";
import { ProLock } from "@/components/plans/ProLock";
import { SourcesRail } from "@/components/radar/SourcesRail";
import { RadarModuleBar } from "@/components/radar/RadarModuleBar";
import { RickBotPanel } from "@/components/radar/RickBotPanel";
import { RadarFeed } from "@/components/radar/RadarFeed";
import { ColumnResizer } from "@/components/radar/ColumnResizer";
import { FavoritesPanel } from "@/components/radar/FavoritesPanel";
import { ProfilePanel } from "@/components/radar/ProfilePanel";
import { ColumnDragHandle } from "@/components/radar/ColumnDragHandle";
import { useRadarFeed, type SourceSelection } from "@/components/radar/useRadarFeed";
import { FavoritesLookupProvider } from "@/components/radar/favoritesLookup";
import { FocusedMessage } from "@/components/radar/FocusedMessage";
import {
  COLUMN_ORDER_KEY,
  moveColumn,
  readColumnOrder,
  shiftColumn,
  type RadarColumnKey,
} from "@/components/radar/columnOrder";
import {
  COL_DEFAULT,
  clampColumn,
  fitPair,
  parseStoredWidth,
  roomFor,
} from "@/components/radar/columnWidth";
import { usePlan } from "@/lib/billing/usePlan";
import { cn } from "@/lib/cn";

/** Lê a largura persistida (guardado p/ SSR e localStorage bloqueado). */
function readCol(key: string): number {
  if (typeof window === "undefined") return COL_DEFAULT;
  try {
    return parseStoredWidth(window.localStorage.getItem(key));
  } catch {
    return COL_DEFAULT;
  }
}

/**
 * Radar — só PRO. O FREE nem monta as colunas, então nenhuma consulta do feed
 * dispara: ele vê a moldura vazia e o upsell, como no Tracker. Enquanto o plano
 * carrega, a moldura aparece sem a oferta (não oferecer Pro a quem já é).
 */
export function RadarScreen() {
  const { isPro, isLoading } = usePlan();
  if (isPro) return <RadarWorkspace />;
  return <RadarLocked pending={isLoading} />;
}

/** Larguras das linhas-fantasma de uma coluna (só forma, nenhum dado). */
const GHOST_ROWS = ["w-3/4", "w-1/2", "w-2/3", "w-2/5", "w-3/5", "w-1/2"];

/**
 * Moldura do Radar sem dado nenhum: Topbar, a rail e três colunas com linhas
 * de forma. É o que fica atrás da oferta, como os painéis vazios do Tracker.
 */
function RadarLocked({ pending }: { pending: boolean }) {
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-gray-1">
      <Topbar />
      <main className="relative min-h-0 flex-1">
        <div
          aria-hidden
          className="grid h-full grid-cols-1 lg:grid-cols-[69px_382px_minmax(0,1fr)_382px]"
        >
          <div className="hidden border-r border-gray-6 bg-gray-2 lg:block" />
          {[0, 1, 2].map((slot) => (
            <div
              key={slot}
              className={cn(
                "min-w-0",
                slot < 2 && "border-b border-gray-6 lg:border-b-0 lg:border-r",
              )}
            >
              <div className="flex h-[46px] items-center border-b border-gray-6 bg-gray-2 px-4">
                <div className="h-4 w-28 rounded bg-gray-6" />
              </div>
              <div className="flex flex-col gap-6 p-4">
                {GHOST_ROWS.map((width, row) => (
                  <div key={row} className="flex gap-3">
                    <div className="size-9 shrink-0 rounded-full bg-gray-6" />
                    <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
                      <div className="h-3 w-24 rounded bg-gray-6" />
                      <div className={cn("h-3 rounded bg-gray-6", width)} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        {!pending && (
          <div className="absolute inset-0 z-20 flex items-start justify-center bg-gray-1/70 px-4 pt-24 backdrop-blur-sm">
            <ProLock
              className="w-full max-w-lg bg-gray-2"
              title="The Radar is part of Pro"
              detail="One live feed of every call group we monitor, the second each capture lands."
            />
          </div>
        )}
      </main>
    </div>
  );
}

/**
 * Tela de Radar (node Figma 748:25272): app-shell de largura e altura totais —
 * Topbar fixa + uma linha de 4 colunas que preenchem a viewport, cada uma com
 * rolagem própria (não a página):
 *  1) rail de "Fontes" (servidores) → seleciona a fonte ativa (controla o centro);
 *  2) "Rick Bot" — feed FIXO do usuário Rick#9725 (query própria por autor);
 *  3) "Feed principal" — a FONTE SELECIONADA na rail (recorte do pool por guildName);
 *  4) "Your favorites" (autores seguidos) / detalhes do perfil.
 *
 * As colunas 2–4 são reordenáveis pelo usuário (alça no header de cada painel):
 * a ordem é só a posição no grid — largura e divisórias seguem o SLOT, não o
 * painel, então o slot do meio é sempre o `1fr`. A rail fica sempre na esquerda.
 *
 * Proporções do Figma (1440): rail 69 · rick 382 · central 1fr · favoritos 382.
 * A busca do feed central é server-side (debounced). O feed central reaproveita o
 * pool (todas as capturas) filtrado por `guildName` — sem custo extra de rede.
 */
function RadarWorkspace() {
  // Busca no feed central (mensagens/usuários) — debounced p/ não requisitar por tecla.
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Seleção da rail: `null` (todas) · servidor (guild) · canal. Default = todas.
  const [selection, setSelection] = useState<SourceSelection>(null);

  // Servidor ou canal selecionado → o feed central já vem FILTRADO do backend
  // (completo, não só o que caiu no pool "todas"). Ver `feedScope`.
  const feed = useRadarFeed(selection, search);

  // Autor selecionado → coluna direita mostra o perfil no lugar dos favoritos.
  const [selectedAuthor, setSelectedAuthor] = useState<{
    id: string;
    name: string;
  } | null>(null);

  // Larguras redimensionáveis das colunas 2 (Rick) e 4 (favoritos); a central
  // absorve o `1fr`. Arraste nas duas divisórias da coluna central (ColumnResizer).
  // Inicializa com o valor persistido (lazy → SSR devolve o default). O grid usa
  // suppressHydrationWarning por causa do var de estilo (server=default vs client).
  const [leftW, setLeftW] = useState(() => readCol("radar:leftW"));
  const [rightW, setRightW] = useState(() => readCol("radar:rightW"));
  const dragStart = useRef(0); // largura no início do arraste (um por vez)

  // Largura da linha de colunas. É ela que define o teto do arraste: sem medir,
  // o único jeito de ter teto seria um número fixo — foi o que limitava o
  // usuário antes. `0` até a primeira medição = "sem teto conhecido".
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [rowW, setRowW] = useState(0);
  useEffect(() => {
    const el = rowRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => setRowW(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // O estado guarda a ESCOLHA; o clamp é só de exibição, então encolher a janela
  // não apaga a largura escolhida — voltando a caber, ela reaparece.
  const room = roomFor(rowW);
  const shown = fitPair(leftW, rightW, room);

  // Persiste o tamanho escolhido (só escrita → sem setState no effect).
  useEffect(() => {
    try {
      localStorage.setItem("radar:leftW", String(leftW));
      localStorage.setItem("radar:rightW", String(rightW));
    } catch {
      // localStorage indisponível (modo privado/cota) — ignora.
    }
  }, [leftW, rightW]);

  // Ordem das colunas 2–4 escolhida pelo usuário (drag no header), persistida.
  // Inicializa lazy → no SSR devolve o default (daí o suppressHydrationWarning).
  const [order, setOrder] = useState<RadarColumnKey[]>(readColumnOrder);
  const [draggingKey, setDraggingKey] = useState<RadarColumnKey | null>(null);
  const dragKey = useRef<RadarColumnKey | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(COLUMN_ORDER_KEY, JSON.stringify(order));
    } catch {
      // localStorage indisponível (modo privado/cota) — ignora.
    }
  }, [order]);

  const handleDragStart = useCallback(
    (key: RadarColumnKey) => (e: React.DragEvent<HTMLButtonElement>) => {
      dragKey.current = key;
      setDraggingKey(key);
      e.dataTransfer.effectAllowed = "move";
      try {
        e.dataTransfer.setData("text/plain", key); // Firefox exige um dado no dragstart
      } catch {
        // ignora
      }
    },
    [],
  );
  // Reordena AO VIVO ao entrar em outra coluna (a coluna alvo sai de baixo do
  // cursor, então os dragEnter seguintes caem na própria arrastada e são no-op).
  const handleDragEnter = useCallback(
    (target: RadarColumnKey) => () => {
      const from = dragKey.current;
      if (!from || from === target) return;
      setOrder((cur) => moveColumn(cur, from, target));
    },
    [],
  );
  const handleDragEnd = useCallback(() => {
    dragKey.current = null;
    setDraggingKey(null);
  }, []);
  const handleShift = useCallback(
    (key: RadarColumnKey) => (delta: -1 | 1) => setOrder((cur) => shiftColumn(cur, key, delta)),
    [],
  );

  // Feed central conforme a seleção: todas · servidor (guildName, recorte do pool)
  // · canal (o feed já vem filtrado do backend por channelId).
  const centerMessages = useMemo(() => {
    // Só o grupo "sem servidor" ainda é recortado aqui (não há valor p/ a query).
    if (selection?.kind === "guild" && selection.guild === null)
      return feed.messages.filter((m) => m.guildName === null);
    return feed.messages;
  }, [feed.messages, selection]);

  // Nome da seleção (empty state do feed central).
  const selectedName = useMemo(() => {
    if (selection === null) return null;
    if (selection.kind === "guild")
      return feed.groups.find((g) => g.key === selection.guild)?.name ?? null;
    for (const g of feed.groups) {
      const s = g.subgroups.find((x) => x.channelId === selection.channelId);
      if (s) return s.name;
    }
    return null;
  }, [selection, feed.groups]);

  // Identidade estável p/ o memo do card não re-renderizar a cada render.
  const onSelectAuthor = useCallback(
    (id: string, name: string) => setSelectedAuthor({ id, name }),
    [],
  );

  // Alça de reordenar, injetada no header de cada painel.
  const dragHandle = (key: RadarColumnKey, label: string) => (
    <ColumnDragHandle
      label={label}
      dragging={draggingKey === key}
      onDragStart={handleDragStart(key)}
      onDragEnd={handleDragEnd}
      onShift={handleShift(key)}
    />
  );

  // Conteúdo de cada coluna reordenável, por chave (a posição vem de `order`).
  const columns: Record<RadarColumnKey, React.ReactNode> = {
    rick: <RickBotPanel onSelectAuthor={onSelectAuthor} dragHandle={dragHandle("rick", "Rick Bot")} />,
    feed: (
      <RadarFeed
        messages={centerMessages}
        isLoading={feed.isLoading}
        isFetchingNextPage={feed.isFetchingNextPage}
        hasMore={feed.hasMore}
        loadMore={feed.loadMore}
        selectedName={selectedName}
        newIds={feed.newIds}
        onSelectAuthor={onSelectAuthor}
        search={searchInput}
        onSearchChange={setSearchInput}
        dragHandle={dragHandle("feed", "Main feed")}
      />
    ),
    favorites: selectedAuthor ? (
      <ProfilePanel
        author={selectedAuthor.id}
        authorName={selectedAuthor.name}
        onBack={() => setSelectedAuthor(null)}
        dragHandle={dragHandle("favorites", "Profile details")}
      />
    ) : (
      <FavoritesPanel
        onSelectAuthor={onSelectAuthor}
        dragHandle={dragHandle("favorites", "Your favorites")}
      />
    ),
  };

  return (
    <FavoritesLookupProvider>
      <div className="flex h-dvh flex-col overflow-hidden bg-gray-1">
        <Topbar />

        {/* Linha de colunas — preenche a viewport. Em telas < lg, rola a página.
            Larguras das col. 2/4 via CSS var (só no template `lg:` — no mobile o
            grid-cols-1 vence e as vars ficam inertes). Slots fixos: o do meio é o
            `1fr`; quem ocupa cada slot é a ordem escolhida pelo usuário. */}
        <div
          ref={rowRef}
          suppressHydrationWarning
          className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[69px_var(--left-w)_minmax(0,1fr)_var(--right-w)] lg:overflow-hidden"
          style={
            {
              "--left-w": `${shown.left}px`,
              "--right-w": `${shown.right}px`,
            } as React.CSSProperties
          }
        >
          {/* 1 — Fontes (agrupadas por servidor) — fixa, fora da reordenação */}
          <SourcesRail groups={feed.groups} selection={selection} onSelect={setSelection} />

          {/* 2–4 — painéis reordenáveis; a divisória do slot redimensiona o vizinho */}
          {order.map((key, slot) => (
            <div
              key={key}
              onDragEnter={handleDragEnter(key)}
              onDragOver={(e) => {
                if (dragKey.current) e.preventDefault(); // habilita o drop nesta coluna
              }}
              onDrop={(e) => e.preventDefault()}
              className={cn(
                // `min-w-0`: item de grid nasce com `min-width: auto`, ou seja,
                // se recusa a ficar menor que o conteúdo — a faixa encolhia e o
                // painel continuava do tamanho antigo, passando por cima do
                // vizinho. É o que impedia estreitar de verdade.
                "relative min-h-0 min-w-0 lg:h-full",
                slot < 2 && "border-b border-gray-6 lg:border-b-0 lg:border-r",
                draggingKey === key && "opacity-60",
              )}
            >
              {/* Clipe do conteúdo. Fica DENTRO da alça, que mora meio passo
                  fora da borda direita — clipar no item comeria metade dela. */}
              <div className="min-w-0 overflow-hidden lg:h-full">{columns[key]}</div>
              {slot < 2 && (
                <ColumnResizer
                  onStart={() => (dragStart.current = slot === 0 ? shown.left : shown.right)}
                  // Sem piso nem teto arbitrários: vai de 0 (coluna escondida)
                  // até todo o espaço que a outra lateral não estiver usando —
                  // a central pode ser espremida até sumir, se for o que se quer.
                  onMove={(dx) =>
                    slot === 0
                      ? setLeftW(clampColumn(dragStart.current + dx, room - shown.right))
                      : setRightW(clampColumn(dragStart.current - dx, room - shown.left))
                  }
                  // Escape hatch: com liberdade total dá para esconder uma coluna
                  // sem querer, e o duplo-clique devolve a largura padrão.
                  onReset={() => (slot === 0 ? setLeftW(COL_DEFAULT) : setRightW(COL_DEFAULT))}
                />
              )}
            </div>
          ))}
        </div>

        {/* Barra inferior (substitui o footer) — module chips de métricas. */}
        <RadarModuleBar />
      </div>

      {/* `?message=<id>` (clique num alerta). Suspense: `useSearchParams` exige
          fronteira para a rota continuar pré-renderizável. */}
      <Suspense fallback={null}>
        <FocusedMessage
          onSelectAuthor={(id, name) => setSelectedAuthor({ id, name })}
        />
      </Suspense>
    </FavoritesLookupProvider>
  );
}
