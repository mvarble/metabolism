# @metabolism/web

Mobile-first React client for the metabolism server (SPEC §14). It is a plain single-page app: Vite, React 19, a hash router, no UI framework, and one stylesheet with light and dark themes. It talks only to the public REST API (`/v1`). It authenticates with the session cookie and sends the `x-csrf-token` header on unsafe requests.

## Run it

```sh
# terminal 1: the API (see apps/server/README.md for DATABASE_URL etc.)
pnpm --filter @metabolism/server dev          # http://localhost:8080

# terminal 2: the client, proxying /v1 and /mcp to the API
pnpm --filter @metabolism/web dev             # http://localhost:5173
API_URL=http://localhost:8099 pnpm --filter @metabolism/web dev   # other API port
```

To create the first account, use `pnpm --filter @metabolism/server cli bootstrap`. Then sign in.

`pnpm --filter @metabolism/web build` writes static files to `dist/`. In production, Caddy serves them and reverse-proxies `/v1` and `/mcp` to the server on the same origin (`deploy/`), so the cookie stays first-party.

## Pages

| Route | What it does |
|---|---|
| `#/today` | Date navigation, totals against coverage, meals by slot, add/delete items, mark the day complete, quick weight entry. |
| (Add food sheet) | Search (recent foods first), barcode (camera via `BarcodeDetector` where available, otherwise typed digits), quantity parsing (`170 g`, `3/4 cup`, `2 slices`, portions). Shows a live preview. If a food has no density, it explains why a volume can't be used and offers its portions. |
| `#/stats` | 7/28/90-day summary: mean intake, adaptive TDEE, balance, weight trend, averages vs the previous period, charts, meal timing, top foods, per-day table. Values with low coverage are marked `~`. |
| `#/exercise` | Compendium activity search with a kcal preview from MET × body mass, or a free label plus device kcal. |
| `#/body` | Weight and other metrics, trend chart. |
| `#/foods` | Custom food from a nutrition label (per serving or per 100 g/mL; blank means unknown, not zero), and the recipe builder. |
| `#/goals` | Versioned plain-text goals with If-Match saves, history and a line diff between versions. |
| `#/coach` | Notes timeline (AI notes are marked), 👍/👎 feedback, journal entries for context, and the audit of what others read and wrote. |
| `#/settings` | Account and time zone, BMR profile, sharing (grants matrix; adding `@claude` applies the read-only + notes default), access tokens (secret shown once), export, password. |

The selector in the header switches to another user's data when they have granted you access. Pages then show only what your grants allow.

## Notes

- The quantity maths shares `@metabolism/nutrition` with the server, so the preview matches what gets logged. The server is still authoritative.
- POSTs carry an `Idempotency-Key`, so a double tap on a slow connection doesn't log a meal twice.
- No service worker or offline queue yet (SPEC §14 lists it as later work).
