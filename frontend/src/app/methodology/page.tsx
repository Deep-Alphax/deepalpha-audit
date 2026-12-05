import type { Metadata } from "next";

import { MethodologyScreen } from "@/components/methodology/MethodologyScreen";

/* Public page (no session needed): listed in `isPublicPath` in `src/proxy.ts`. */
export const metadata: Metadata = {
  // The root layout template appends " · Deep Alpha".
  title: "Methodology and editorial standards",
  description:
    "How the Deep Alpha KOL index measures wallets, builds the copy risk reading, labels on-record items and handles corrections.",
};

export default function MethodologyPage() {
  return <MethodologyScreen />;
}
