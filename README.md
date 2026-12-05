# Deep Alpha — source snapshot for audit

Read-only snapshot of the Deep Alpha source code, published for a security and
integration audit by pump.fun.

| Folder | Contents | Source commit |
|---|---|---|
| `backend/` | API (NestJS + Prisma/PostgreSQL + Redis) | `137c64c` |
| `frontend/` | Web app (Next.js) | `6a2ee32` |

The pump.fun integration lives mainly in:

- `backend/src/app/tracker/` — real-time callouts and token tracking
- `backend/src/app/copy-trade/snipe/` — launch detection and sniping
- `backend/src/app/solana-stream/` — on-chain stream consumption
- `backend/src/app/feed/` — feed built from the above
- `backend/scripts/pump-probe.ts` — probe for the dedicated pump.fun account

## What was removed from this snapshot

This is a single-commit export, without git history. Removed or replaced:

- **Secrets and environment files**: none are versioned; all credentials are
  read from environment variables at runtime.
- **Infrastructure and deploy configuration** (CI workflow, production compose,
  runbooks) and internal diagnostic scripts.
- **Proprietary datasets**, replaced by empty files with the same structure:
  `backend/src/app/leaderboard/collector/data/radar-base.json`,
  `backend/src/app/wallet-reader/data/kol-profiles.json`,
  `backend/src/app/wallet-reader/data/sidewallet-scans.seed.json`,
  `backend/src/app/mentorship/data/mentorship-seed.json`.
- Third-party bots and developer-tooling folders unrelated to the product.

Application code is otherwise unchanged from the source commits above.

## License

Copyright © 2026 Deep Alpha. All rights reserved. See [LICENSE](LICENSE).
The code is published for review only; no license to use, copy, modify or
distribute it is granted.
