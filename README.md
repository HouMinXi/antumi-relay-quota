# Relay Quota for Antumi (`houminxi.relay-quota`)

A read-only `contributes.quotas` plugin for [Antumi](https://github.com/flyhero/antumi). It shows custom gateway quota data in Antumi's status bar and **Settings -> Usage / Quota** (额度), in two selectable modes:

1. **New API token balance (`newapi`)** — reads `<endpoint>/api/usage/token` (the standard New API token-usage route) and shows token balance as a `wallet` balance string plus `nextReadMinutes`.
2. **OmniRoute cached plan windows (`omniroute`)** — reads OmniRoute's **cached** `GET <endpoint>/api/usage/provider-limits` (never triggers live upstream refreshes) plus `GET <endpoint>/api/providers` for non-email provider tags, and renders plan quota windows as Antumi `windows`.

Only one quota card is declared on purpose: Antumi checks missing required settings across the whole plugin, so two cards with independent required secrets would block each other when one source is not configured. Switch `mode` to point the card at the source you want.

## Compatibility and credential binding

- Requires Antumi **>= 0.23.4-beta.4** (`engines.antumi: ">=0.23.4-beta.4 <1.0.0"`, plugin interface version). Two reasons: `windows[].label` and `nextReadMinutes` need the SDK 0.19.0 floor (`>=0.23.4-beta.4` so hosts never strip `label` and collide windows), and `bindsCredential` also requires `>=0.23.4-beta.4`.
- `bindsCredential: true` is set on both `endpoint` and `mode`: changing either the gateway URL or the mode clears the stored `token` secret in Antumi, so a New API `sk-...` token is never silently sent to an OmniRoute management endpoint (or to a new host you switched to).

## Settings

| Key | Type | Purpose |
| --- | --- | --- |
| `mode` | `select` | `newapi` (default) or `omniroute`. |
| `endpoint` | `url` (required) | Gateway root. A trailing `/v1` or `/api/v1` copied from OpenAI-compatible client config is stripped automatically so requests go to `/api/usage/...` (never `/api/api/...`). Credentials, query strings and fragments in the URL are refused. |
| `token` | `secret` (required) | Sent only as `Authorization: Bearer <token>`. New API mode: token API key (`sk-...`). OmniRoute mode: management admin token. |
| `unit` | `select` | New API display unit: `points` (default, raw quota points), `usd` (`$`), `cny` (`¥`). |
| `quotaPerUnit` | `text` | Divisor for converting raw New API quota points to money (New API default is `500000`). |
| `every` | `select` | Refresh interval passed as `nextReadMinutes` (`5`, `15` default, `30`, `60`, `120`, `240` minutes). Antumi clamps out-of-range values. |
| `connectionId` | `text` | OmniRoute only, optional: restrict to one exact connection ID. |
| `providerFilter` | `text` | OmniRoute only, optional: case-insensitive substring filter on the connection's full non-email `provider` field (works for names longer than the short label tag, e.g. `openai-compatible`; ignored when `connectionId` is set). |
| `maxAgeHours` | `select` | OmniRoute only: maximum age of `fetchedAt` cache snapshots (`1`, `6`, `24` default, `72` hours). Older cached entries are excluded so months-old numbers are never shown as current. |

## Behavior and honest-data rules

- **No invented windows for lifetime balances.** A New API token's total quota is not a time window, so New API mode returns `wallet` only (never a fabricated `windowMinutes`).
- **Unlimited vs overdrawn.** `unlimited_quota: true` (or negative `total_available` with zero total pool) shows `Unlimited`; an overdrawn token with a positive pool and negative `total_available` shows the negative balance (`-$0.20`).
- **Wallet counters skipped in OmniRoute mode.** Non-window counters (`cash`, `available`, `voucher`) and model buckets without a duration name are skipped instead of being given made-up window durations.
- **Label collision & schema bounds.** When two matching connections share `windowMinutes`, short non-email labels (`<provider>#1`, `<provider>#2`, max 24 chars) keep `(windowMinutes, model, label)` unique. Highest-used windows come first and the card is capped at 20 windows; `plan` says how many of how many are shown.
- **Secrets and PII never leave the wire.** Tokens go only in the `Authorization` header, never in URLs, logs or error messages. HTTP redirects are refused (`redirect: 'error'`), so a 30x response cannot bounce your `Authorization` header to another host. Connection `name` / `label` (often account emails) are **never read** — only `id` and `provider` / `providerId` are used. Response bodies are capped at 4 MiB.
- **Missing data stays visible as an error.** When requests fail or no fresh window matches filters, the plugin throws `PluginError`; Antumi keeps the last successful reading and marks it as failed to refresh.

## Access and permissions

- `access.antumi`: `[]` (reads nothing inside Antumi).
- `access.network`: `[]`, `networkFromSettings: true` (connects only to the `endpoint` you configure).
- `access.files`: `[]`, `access.processes`: `[]`, `env`: `[]` (pure `fetch`; no child processes, no files, no extra environment variables).
- Local development also runs without `HOME` (`scripts/smoke-bundle.mjs` spawns the bundle with `PATH` alone).

## Develop, test and build

Requires Node 24 (or >=22.13) and npm.

```bash
npm ci
npm run check        # tsc --noEmit + vitest run + esbuild/fflate zip build
npm run smoke:bundle # build first: spawns dist/plugin/main.mjs with PATH only over real stdio NDJSON
```

Artifacts:

- `dist/plugin/` — load this folder in Antumi **Settings -> Plugins -> Developer mode -> Load a plugin in development**.
- `dist/antumi-relay-quota-0.1.0.zip` — installable release archive (`manifest.json` at zip root).

## Known platform limits of `contributes.quotas`

Per upstream `docs/PLUGINS.md` (current at time of writing):

- Plugin quotas are shown on desktop only; **Antumi mobile does not display plugin quotas**.
- Plugin quotas do not participate in Antumi's built-in quota alerts and do not gate whether an agent can start.
- New API lifetime token quota has no reset timestamp unless supplied by the service; wallet balances are shown verbatim.
- In OmniRoute mode, cached windows are as fresh as OmniRoute's own last cache sync for each connection; `maxAgeHours` filters out old snapshots.
