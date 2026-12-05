import { cn } from "@/lib/cn";
import { INNER, SHELL } from "@/components/landing/styles";

/*
 * As três provas de sempre. Cada uma bate com uma tela que existe hoje:
 * - índice de KOLs: todo KOL tem nível; o Free abre uma seleção de perfis;
 * - "Top sources" do Tracker: grupos de call por hit rate em 7D/15D (só Pro);
 * - "My profile": PnL líquido de taxas e o card "Peak vs. exit".
 * O total de KOLs é o único número de manchete: arredondado para baixo, na
 * centena.
 */
const PROOFS = [
  {
    value: "600+",
    label: "KOLs on the index",
    detail: "Every one has a level. Free opens a selection of profiles, Pro opens all of them.",
  },
  {
    value: "Hit rate",
    label: "for the call groups we monitor",
    detail: "See which groups' calls actually hit over the last 7 or 15 days. In the Tracker, on Pro.",
  },
  {
    value: "Peak vs. exit",
    label: "on your own trades",
    detail: "Your real PnL net of fees, and what you left on the table between the peak and your exit.",
  },
] as const;

/** Mesmo degradê dos títulos do Trench Board e do Deep Ranking. */
const VALUE_GRADIENT =
  "bg-[linear-gradient(90deg,#ffffff_0%,var(--color-principal-12)_45%,var(--color-principal-9)_75%,#e5772e_100%)]";

export function ProofStrip() {
  return (
    <section aria-label="What Deep Alpha measures" className={cn("relative z-10", SHELL)}>
      <ul
        className={cn(
          INNER,
          "grid overflow-hidden rounded-xl border border-gray-6 bg-gray-2 lg:-mt-20 lg:grid-cols-3",
        )}
      >
        {PROOFS.map((p) => (
          <li
            key={p.value}
            className="flex flex-col gap-3 border-gray-6 p-6 max-lg:border-b max-lg:last:border-b-0 lg:border-l lg:p-8 lg:first:border-l-0"
          >
            {/* Sem `cn` aqui: o tailwind-merge lê `text-display-*` como cor e o
                descartaria ao lado do `text-transparent`. */}
            <p
              className={`w-fit bg-clip-text font-display text-display-28 text-transparent xl:text-display-32 ${VALUE_GRADIENT}`}
            >
              {p.value}
            </p>
            <p className="text-base font-semibold text-gray-12">{p.label}</p>
            <p className="text-base leading-[1.5] text-gray-11">{p.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
