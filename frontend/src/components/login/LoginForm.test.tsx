import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import toast from "react-hot-toast";

import { renderWithQuery } from "@/test/queryWrapper";
import * as auth from "@/lib/api/auth";
import { LoginForm } from "./LoginForm";

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof auth>();
  return { ...actual, login: vi.fn() };
});
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const login = vi.mocked(auth.login);
const replace = vi.fn();

const USER: auth.AuthUser = {
  id: "user-test-1",
  email: "user@example.com",
  firstName: "Test",
  lastName: "User",
  avatarUrl: null,
  role: "USER",
};

async function signIn() {
  const user = userEvent.setup();
  renderWithQuery(<LoginForm />);
  await user.type(screen.getByLabelText("Email"), "user@example.com");
  await user.type(screen.getByLabelText("Password"), "Fictional-pass-1");
  await user.click(
    screen.getByRole("button", { name: "Sign in to the platform" }),
  );
}

describe("LoginForm: depois do login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom não navega entre documentos: troca só o `location` global para
    // ver qual navegação o formulário pediu.
    vi.stubGlobal("location", { ...window.location, replace });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carrega '/' como documento inteiro e segura o botão até lá", async () => {
    login.mockResolvedValue({
      success: true,
      message: "ok",
      data: { user: USER },
    });
    await signIn();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(toast.success).toHaveBeenCalledWith("Signed in successfully!");
    // Sem reenvio enquanto o novo documento não chega.
    expect(screen.getByRole("button", { name: "Signing in..." })).toBeDisabled();
  });

  it("2FA: não navega e o formulário volta a aceitar envio", async () => {
    login.mockResolvedValue({ mfaRequired: true, mfaToken: "mfa-test-token" });
    await signIn();

    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(replace).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Sign in to the platform" }),
    ).toBeEnabled();
  });
});
