import { describe, expect, it } from "vitest";

import {
  buildSelectionPayload,
  countDistinctWallets,
  type SelectedWallet,
} from "@/lib/walletReader/exportWallets";

/**
 * Cópia LITERAL da montagem que vivia em `WalletReaderScreen` antes de virar
 * módulo. Sem endereço repetido, a saída nova tem que ser byte a byte igual.
 */
function legacyPayload(selected: SelectedWallet[]): string {
  const arr = selected.map(({ address, name, squads: sq }) => ({
    trackedWalletAddress: address,
    name,
    emoji: "🔔",
    alertsOnToast: true,
    alertsOnBubble: true,
    alertsOnFeed: true,
    groups: Array.from(new Set(["Main", ...sq])),
    sound: "default",
  }));
  return JSON.stringify(arr, null, 2);
}

const w = (over: Partial<SelectedWallet>): SelectedWallet => ({
  kolId: "k1",
  address: "So1ana1111111111111111111111111111",
  name: "main",
  squads: [],
  ...over,
});

describe("buildSelectionPayload — formato do wallet tracker (travado)", () => {
  it("sai exatamente no formato de sempre: chaves, ordem, emoji, som, alertas e indentação", () => {
    const out = buildSelectionPayload([
      w({ squads: ["Lair", "Main"] }),
      w({ kolId: "k2", address: "0xAbC0000000000000000000000000000000000001", name: "evm", squads: [] }),
    ]);
    expect(out).toBe(`[
  {
    "trackedWalletAddress": "So1ana1111111111111111111111111111",
    "name": "main",
    "emoji": "🔔",
    "alertsOnToast": true,
    "alertsOnBubble": true,
    "alertsOnFeed": true,
    "groups": [
      "Main",
      "Lair"
    ],
    "sound": "default"
  },
  {
    "trackedWalletAddress": "0xAbC0000000000000000000000000000000000001",
    "name": "evm",
    "emoji": "🔔",
    "alertsOnToast": true,
    "alertsOnBubble": true,
    "alertsOnFeed": true,
    "groups": [
      "Main"
    ],
    "sound": "default"
  }
]`);
  });

  it("sem repetição, é idêntico à montagem antiga", () => {
    const list = [
      w({ address: "A1", name: "one", squads: ["X", "Y", "X"] }),
      w({ kolId: "k2", address: "B2", name: "two", squads: ["Main"] }),
      w({ kolId: "k3", address: "C3", name: "three", squads: [] }),
    ];
    expect(buildSelectionPayload(list)).toBe(legacyPayload(list));
    expect(buildSelectionPayload([])).toBe(legacyPayload([]));
  });

  it("aceita qualquer iterável (os valores do Map da seleção)", () => {
    const sel = new Map([["k1|A1", w({ address: "A1" })]]);
    expect(buildSelectionPayload(sel.values())).toBe(legacyPayload([w({ address: "A1" })]));
  });
});

describe("buildSelectionPayload — endereço repetido", () => {
  it("a mesma wallet em dois KOLs sai uma vez, com os grupos juntos e o primeiro nome", () => {
    const parsed = JSON.parse(
      buildSelectionPayload([
        w({ kolId: "k1", address: "Shared1", name: "ansem main", squads: ["Lair"] }),
        w({ kolId: "k2", address: "Other2", name: "other", squads: [] }),
        w({ kolId: "k3", address: "Shared1", name: "copy", squads: ["FnF", "Lair"] }),
      ]),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      trackedWalletAddress: "Shared1",
      name: "ansem main",
      groups: ["Main", "Lair", "FnF"],
    });
    expect(parsed[1].trackedWalletAddress).toBe("Other2");
  });

  it("EVM ignora maiúsculas; Solana (base58) não", () => {
    const evm = JSON.parse(
      buildSelectionPayload([
        w({ address: "0xABCDEF0000000000000000000000000000000001" }),
        w({ kolId: "k2", address: "0xabcdef0000000000000000000000000000000001" }),
      ]),
    );
    expect(evm).toHaveLength(1);
    expect(evm[0].trackedWalletAddress).toBe("0xABCDEF0000000000000000000000000000000001");

    const sol = JSON.parse(buildSelectionPayload([w({ address: "AbC" }), w({ address: "abc" })]));
    expect(sol).toHaveLength(2);
  });

  it("countDistinctWallets conta como o arquivo sai", () => {
    expect(
      countDistinctWallets([
        w({ address: "A" }),
        w({ kolId: "k2", address: "A" }),
        w({ address: "0xAA" }),
        w({ address: "0xaa" }),
      ]),
    ).toBe(2);
  });
});
