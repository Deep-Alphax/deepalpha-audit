import { Topbar } from "@/components/home/Topbar";
import { Footer } from "@/components/home/Footer";

/*
 * Public page: methodology and editorial standards of the KOL index.
 * Static text, open without a session (see `isPublicPath` in `src/proxy.ts`).
 */

const H2 = "font-display text-display-16 text-gray-12";
const BODY = "text-base leading-[1.5] text-gray-11";
const STRONG = "font-semibold text-gray-12";
const LINK = "text-secundaria-11 underline underline-offset-2 hover:text-secundaria-12";

const CLASSES: { name: string; meaning: string }[] = [
  { name: "Legal record", meaning: "A concluded legal or regulatory matter, with its outcome" },
  {
    name: "Legal proceeding",
    meaning: "An open case with no ruling on the merits. Claims are untested",
  },
  {
    name: "Third-party report",
    meaning:
      "An investigation or press report with documented evidence, by an identified investigator, analytics firm or outlet",
  },
  {
    name: "Public allegation",
    meaning: "A claim made in public by an identified person or account. Not independently verified",
  },
  {
    name: "Disclosure",
    meaning: "A commercial relationship or a notice the person made about their own trading",
  },
  {
    name: "Note",
    meaning:
      "Context that is not adverse, such as a token created by others under the person's name",
  },
];

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className={H2}>{title}</h2>
      {children}
    </section>
  );
}

export function MethodologyScreen() {
  return (
    <div className="flex min-h-dvh flex-col bg-gray-1">
      <Topbar />

      <main className="flex w-full flex-1 flex-col px-6 pb-[92px] pt-8 md:px-12 lg:px-20">
        <article className="mx-auto flex w-full max-w-3xl flex-col gap-10">
          <h1 className="font-display text-display-24 text-gray-12">
            Methodology and editorial standards
          </h1>

          <Section title="What the KOL index is">
            <p className={BODY}>
              {"The Deep Alpha KOL index is a research file on public crypto figures and on wallets that are publicly associated with them. Each profile shows what we measured on-chain, what the person says in public, and what third parties have reported, with the source next to each item."}
            </p>
            <p className={BODY}>
              {"We measure and report. We do not judge people. A profile is not an accusation, an endorsement or investment advice."}
            </p>
          </Section>

          <Section title="What a profile contains">
            <ul className={`${BODY} flex list-disc flex-col gap-2 pl-5 marker:text-gray-8`}>
              <li>
                <strong className={STRONG}>Reach.</strong>{" "}
                {"Followers and smart followers on X, and who follows the account."}
              </li>
              <li>
                <strong className={STRONG}>Wallets.</strong>{" "}
                {"Addresses linked to the person. A wallet the person confirmed, or that a primary source confirms, is shown plain. A wallet that others attribute to the person without proof is shown with \"(?)\". When a profile's trading figures would depend on unconfirmed wallets, the figures are not published."}
              </li>
              <li>
                <strong className={STRONG}>Trading record.</strong>{" "}
                {"Profit and loss, win rate, holding time and tokens created, read from on-chain data providers."}
              </li>
              <li>
                <strong className={STRONG}>Copy risk.</strong>{" "}
                {"A band (Moderate, Elevated, High) built from measured patterns and from on-record items, each one listed as a reason."}
              </li>
              <li>
                <strong className={STRONG}>History.</strong>{" "}
                {"Dated public events, each with a link."}
              </li>
              <li>
                <strong className={STRONG}>On-record items.</strong>{" "}
                {"Legal matters, third-party reports, public allegations, disclosures and notes, each labelled with its class and its source."}
              </li>
            </ul>
          </Section>

          <Section title="Tiers">
            <p className={BODY}>
              {"Tiers (Wood to Super Alpha) combine reach, market impact, track record and copy risk. A tier describes relevance for people who follow the market. It is not a rating of the person's character."}
            </p>
            <p className={BODY}>
              {"Tiers and copy risk readings are not for sale. A trader who is a partner, affiliate or sponsor of Deep Alpha goes through the same model, and the commercial relationship is disclosed on the profile."}
            </p>
          </Section>

          <Section title="Copy risk">
            <p className={BODY}>
              {"Copy risk answers one question: how hard is it for someone who copies this wallet to get the same result? It looks at measured patterns such as very short holding times, a high number of tokens created from the same wallets, tokens that arrive by transfer instead of a buy, several linked wallets, and automated labels published by data providers. On-record items in adverse classes also count, and they are listed as a reason."}
            </p>
            <p className={BODY}>
              {"A high band means copying every trade is risky for the copier. It does not mean the trader did anything wrong."}
            </p>
            <p className={BODY}>
              {"Automated labels from third parties, such as GMGN's wash-trading label, are shown with the name of the provider. We do not verify them independently."}
            </p>
          </Section>

          <Section title="Classes of on-record items">
            <div className="overflow-x-auto rounded-lg border border-gray-6 [scrollbar-width:thin]">
              <table className="w-full min-w-[520px] border-collapse text-left">
                <thead className="border-b border-gray-6 bg-gray-2">
                  <tr>
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-medium tracking-wide text-gray-11 uppercase"
                    >
                      Class
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-medium tracking-wide text-gray-11 uppercase"
                    >
                      Meaning
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {CLASSES.map((c) => (
                    <tr key={c.name} className="border-b border-gray-5 last:border-b-0">
                      <th
                        scope="row"
                        className="whitespace-nowrap px-4 py-3 align-top text-sm font-semibold text-gray-12"
                      >
                        {c.name}
                      </th>
                      <td className="px-4 py-3 text-sm leading-[1.45] text-gray-11">{c.meaning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className={BODY}>
              {"Every item states who said it, when, where it can be read, and the person's response when there is one."}
            </p>
          </Section>

          <Section title="When we publish an allegation">
            <p className={BODY}>
              {"We publish a public allegation only if at least one of these holds:"}
            </p>
            <ol className={`${BODY} flex list-decimal flex-col gap-2 pl-5 marker:text-gray-8`}>
              <li>{"An identified news outlet or analytics firm published it."}</li>
              <li>
                {"The person making the claim showed evidence that can be checked, such as wallet lists, transactions or an on-chain report."}
              </li>
              <li>{"The subject confirmed or acknowledged the practice."}</li>
              <li>
                {"Three or more identified accounts, at least one with 10,000 followers or more, made the same specific claim independently."}
              </li>
            </ol>
            <p className={BODY}>{"Claims that do not meet this bar are not published."}</p>
          </Section>

          <Section title="Sources">
            <p className={BODY}>
              {"We prefer primary documents: court orders, regulator releases, the person's own posts, and transactions. Then established press, then analytics firms with a published method, then posts by identified accounts. Encyclopedias and wikis are never the only source for an adverse item."}
            </p>
            <p className={BODY}>
              {"On-chain figures come from public blockchain data and from data providers such as GMGN."}
            </p>
          </Section>

          <Section title="Identity and privacy">
            <p className={BODY}>
              {"We do not publish the legal name of a pseudonymous person unless they disclosed it themselves or it appears in an official record. We do not publish religion, health, age, family, home location or identity documents."}
            </p>
            <p className={BODY}>
              {"Wallet attributions come from public statements, public trackers and on-chain evidence."}
            </p>
          </Section>

          <Section title="Corrections and right of reply">
            <p className={BODY}>
              {"If you are listed and something is wrong, outdated or missing your side, write to "}
              <a href="mailto:contact@deepalpha.fun" className={LINK}>
                contact@deepalpha.fun
              </a>
              {". We answer within 5 business days. Confirmed errors are corrected and the date of the correction is recorded. Your response is added to the item even when the item stays."}
            </p>
            <p className={BODY}>
              {"You can also ask us to confirm a wallet, to remove a wallet that is not yours, or to review a tier cap."}
            </p>
          </Section>

          <Section title="Not investment advice">
            <p className={BODY}>
              {"Nothing in the index is a recommendation to buy, sell, copy or avoid any token, wallet or person. Past results do not predict future results. Memecoin trading can lose all the money put in."}
            </p>
          </Section>

          <Section title="Version">
            <p className={BODY}>
              {"Each profile shows the date of its last reading. Open legal matters are checked again at every update round. This page describes methodology v1, December 2026."}
            </p>
          </Section>
        </article>
      </main>

      <Footer />
    </div>
  );
}
