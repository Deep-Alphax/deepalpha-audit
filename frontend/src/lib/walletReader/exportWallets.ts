/*
 * Exportação das carteiras selecionadas no formato do wallet tracker do Axiom
 * (o mesmo `wallets.txt` que o app importa). Usada pelo índice de KOLs, pelo
 * perfil do KOL e pelo Leaderboard.
 *
 * O FORMATO NÃO MUDA: mesmas chaves, na mesma ordem, `emoji: "🔔"`,
 * `sound: "default"`, alertas `true`, `groups` = `["Main", ...squads]` sem
 * repetição e `JSON.stringify(arr, null, 2)`. O teste trava a saída exata.
 */

/** Uma carteira na seleção. `squads` viaja junto (vira `groups` no arquivo). */
export interface SelectedWallet {
  kolId: string;
  address: string;
  name: string;
  squads: string[];
}

/** Acima disto, "Select all in this filter" pede confirmação antes de marcar. */
export const SELECT_ALL_CONFIRM_ABOVE = 500;

/**
 * Identidade da carteira no arquivo. Endereço EVM (0x) é o mesmo em qualquer
 * caixa; base58 (Solana) diferencia maiúscula de minúscula.
 */
export function addressKey(address: string): string {
  const a = address.trim();
  return /^0x/i.test(a) ? a.toLowerCase() : a;
}

/**
 * Payload das carteiras selecionadas.
 *
 * A mesma wallet em dois KOLs sai UMA vez: fica o primeiro nome visto e os
 * grupos se juntam (na ordem em que apareceram). Sem repetição, a saída é
 * idêntica à de antes desta função existir.
 */
export function buildSelectionPayload(selected: Iterable<SelectedWallet>): string {
  const byAddress = new Map<string, { address: string; name: string; groups: string[] }>();
  for (const { address, name, squads } of selected) {
    const key = addressKey(address);
    const prev = byAddress.get(key);
    if (prev) prev.groups.push(...squads);
    else byAddress.set(key, { address, name, groups: [...squads] });
  }
  const arr = Array.from(byAddress.values()).map(({ address, name, groups }) => ({
    trackedWalletAddress: address,
    name,
    emoji: "🔔",
    alertsOnToast: true,
    alertsOnBubble: true,
    alertsOnFeed: true,
    groups: Array.from(new Set(["Main", ...groups])),
    sound: "default",
  }));
  return JSON.stringify(arr, null, 2);
}

/** Quantas carteiras distintas o arquivo terá (a seleção pode repetir endereço). */
export function countDistinctWallets(selected: Iterable<Pick<SelectedWallet, "address">>): number {
  const seen = new Set<string>();
  for (const { address } of selected) seen.add(addressKey(address));
  return seen.size;
}

/**
 * Baixa `data` como arquivo. O link entra no DOM (o Firefox ignora `click()`
 * em âncora solta) e o blob só é revogado DEPOIS do clique ser processado —
 * revogar na mesma volta do event loop cancelava o download em alguns
 * navegadores, e o "Exportar" parecia não fazer nada.
 */
export function downloadFile(filename: string, data: string, mime: string) {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
