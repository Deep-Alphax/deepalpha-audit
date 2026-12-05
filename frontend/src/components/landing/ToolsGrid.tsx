import { createElement } from "react";
import { Activity, BellRing, GraduationCap, Medal, Radar, Wallet, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { H2, INNER, LEAD, PRO_CHIP, SHELL } from "@/components/landing/styles";

/*
 * Pilares do produto. Cada linha descreve o que a tela faz e diz o que é Pro
 * (quem vale é o backend).
 */
interface Tool {
  name: string;
  Icon: LucideIcon;
  /** Só no Pro (Tracker, Radar, alertas e Mentoria). */
  proOnly: boolean;
  line: string;
}

const TOOLS: Tool[] = [
  {
    name: "KOL index",
    Icon: Medal,
    proOnly: false,
    line: "A level for every KOL, with trading style and copy risk on each profile. Free opens a selection of profiles. Pro opens all of them, with their wallets, sidewallets and copytraders.",
  },
  {
    name: "Tracker",
    Icon: Activity,
    proOnly: true,
    line: "KOL wallets in real time: trades, calls, confluence when several buy the same token, and call groups ranked by hit rate.",
  },
  {
    name: "Radar",
    Icon: Radar,
    proOnly: true,
    line: "One live feed of every call group we monitor.",
  },
  {
    name: "Wallet audit",
    Icon: Wallet,
    proOnly: false,
    line: "Paste a public address. Nothing to connect, nothing to sign. See your PnL net of fees and peak vs. exit, trade by trade. 1 wallet on Free, up to 20 on Pro.",
  },
  {
    name: "Alerts",
    Icon: BellRing,
    proOnly: true,
    line: "A ping when a caller posts, a channel moves or a ticker gets mentioned, in the app and as push notifications.",
  },
  {
    name: "Mentorship",
    Icon: GraduationCap,
    proOnly: true,
    line: "Lessons on how this market works, so you understand it before you trade.",
  },
];

export function ToolsGrid() {
  return (
    <section aria-labelledby="tools-title" className={SHELL}>
      <div className={cn(INNER, "flex flex-col gap-10 py-16 md:py-24")}>
        <div className="flex max-w-2xl flex-col gap-4">
          <h2 id="tools-title" className={H2}>
            Six tools, one account.
          </h2>
          <p className={LEAD}>
            Free opens a selection of KOL profiles and audits your own wallet. Pro adds the
            Radar, every KOL profile, the Tracker, alerts and Mentorship.
          </p>
        </div>

        <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {TOOLS.map((t) => (
            <li
              key={t.name}
              className="flex flex-col gap-4 rounded-xl border border-gray-6 bg-gray-2 p-6"
            >
              <div className="flex items-center gap-3">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-gray-6 bg-gray-3 text-principal-9">
                  {/* createElement: o ícone sai de uma tabela estática (regra do React Compiler). */}
                  {createElement(t.Icon, { className: "size-5", strokeWidth: 1.75, "aria-hidden": true })}
                </span>
                <h3 className="text-xl font-semibold leading-[1.2] text-gray-12">{t.name}</h3>
                {t.proOnly && <span className={cn(PRO_CHIP, "ml-auto")}>Pro</span>}
              </div>
              <p className="text-base leading-[1.5] text-gray-11">{t.line}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
