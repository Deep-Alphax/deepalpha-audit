import { Button } from "@/components/ui/Button";

/**
 * Tela de conclusão de cadastro (node Figma 188:6208).
 * Coluna única centrada (sem split): logo, ícone 3D de check, mensagem e CTA.
 * O cadastro já autologou (cookies de sessão setados) — "Acessar plataforma"
 * leva para a raiz.
 *
 * O CTA é um `<a>` comum, não `next/link`: "/" depende do cookie (deslogado
 * recebe a landing) e o router do Next pode ter a landing guardada sob "/"
 * desde antes do cadastro. O carregamento inteiro deixa o proxy decidir de
 * novo, agora com sessão. Como link de verdade, funciona antes de hidratar e
 * com teclado, e abre em nova aba.
 */
export function RegisterSuccess() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-between gap-10 bg-gray-1 px-6 py-9">
      {/* Logo */}
      <div className="flex flex-col items-center gap-2">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/deep-alpha-logo.svg"
          alt="Deep Alpha"
          width={63}
          height={47}
          className="h-[47px] w-[63px]"
        />
        <span className="font-display text-[13.5px] font-semibold text-gray-12">
          Deep Alpha
        </span>
      </div>

      {/* Conteúdo central */}
      <div className="flex w-full max-w-[400px] flex-col items-center gap-14">
        <div className="flex flex-col items-center gap-9">
          {/* Ilustração 3D de marca (PNG exportado do Figma). */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/register-success-check.png"
            alt=""
            aria-hidden
            width={164}
            height={164}
            className="size-[164px] object-contain"
          />

          <div className="flex flex-col items-center gap-5 text-center text-gray-12">
            <h1 className="font-display text-display-24">
              Account created!
            </h1>
            <p className="text-base">
              Your account is active and ready to use. You follow the rest
              inside the platform
            </p>
          </div>
        </div>

        <Button asChild>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- carregamento inteiro de propósito (ver o comentário do componente) */}
          <a href="/">Access platform</a>
        </Button>
      </div>

      {/* Espaçador inferior (mantém o conteúdo centrado verticalmente). */}
      <div aria-hidden />
    </main>
  );
}
