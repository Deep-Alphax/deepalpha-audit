import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { AxiosError, AxiosHeaders } from "axios";

import { KolProfileModal } from "./KolProfileModal";
import * as api from "@/lib/api/walletReader";
import { renderWithQuery } from "@/test/queryWrapper";

vi.mock("@/lib/api/walletReader");

function http403(data: unknown) {
  const headers = new AxiosHeaders();
  return new AxiosError("Forbidden", "ERR_BAD_REQUEST", { headers }, null, {
    status: 403,
    statusText: "Forbidden",
    headers,
    config: { headers },
    data,
  });
}

describe("KolProfileModal — KOL do PRO para quem não é PRO", () => {
  it("403 PLAN_REQUIRED vira o convite para o PRO, não um skeleton eterno", async () => {
    vi.mocked(api.getKol).mockRejectedValue(http403({ code: "PLAN_REQUIRED" }));
    renderWithQuery(
      <KolProfileModal
        id="ansem"
        index={{} as never}
        onClose={() => undefined}
        onStep={() => undefined}
        onOpenKol={() => undefined}
        isSelected={() => false}
        toggleSelect={() => undefined}
      />,
    );
    expect(await screen.findByText("This KOL is part of the PRO plan")).toBeInTheDocument();
    expect(vi.mocked(api.getKol)).toHaveBeenCalledTimes(1); // sem retry no 403 de plano
  });
});
