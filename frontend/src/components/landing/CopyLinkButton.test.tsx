import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { CopyLinkButton } from "@/components/landing/CopyLinkButton";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CopyLinkButton", () => {
  it("copia a origem do site e anuncia na região viva", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(<CopyLinkButton />);

    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toBeEmptyDOMElement();

    await user.click(screen.getByRole("button", { name: "Copy link" }));

    expect(writeText).toHaveBeenCalledWith(window.location.origin);
    expect(screen.getByRole("button", { name: "Link copied" })).toBeInTheDocument();
    expect(status).toHaveTextContent(/copied/i);
  });

  it("sem permissão para copiar, mostra o endereço para digitar", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    render(<CopyLinkButton />);

    await user.click(screen.getByRole("button", { name: "Copy link" }));

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/couldn't copy/i);
    expect(status).toHaveTextContent(window.location.host);
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
  });

  it("navegador sem Clipboard API: cai no mesmo aviso, sem quebrar", async () => {
    const user = userEvent.setup();
    // userEvent instala um clipboard falso; aqui ele some de propósito.
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    try {
      render(<CopyLinkButton />);
      await user.click(screen.getByRole("button", { name: "Copy link" }));
      expect(screen.getByRole("status")).toHaveTextContent(/couldn't copy/i);
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
    }
  });
});
