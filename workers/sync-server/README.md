# sync-server

Cloudflare Worker, SQLite Durable Object and R2 routes for song sync. The spec is
[ADR 0002](../../docs/adr/0002-crdt-and-durable-objects-sync.md).

- `src/index.ts`: router and edge authentication
- `src/gate.ts`: the password in front of the whole site until the release
- `src/operations.ts`: every route; the router, `GET /api/v1` and `/llms.txt` are built on it
- `src/llms.ts`: `/llms.txt`, the page that agents read first
- `src/song-do.ts`: one Durable Object per song
- `src/validator.ts`: pure `BatchValidator`
- `src/blobs.ts`: R2 routes, which never wake the Durable Object

Secrets (`wrangler secret put <NAME>`, or `.dev.vars` locally):

- `JWT_SECRET`: HS256 key shared with whatever issues the human JWTs
- `EDGE_TOKEN_SECRET`: signs WS tickets, asset tokens and agent tokens. Rotating it
  invalidates every existing agent token.

- `SITE_PASSWORD`: the site password. Changing it signs everyone out.

## Deploy

A push to `main` on GitHub runs all tests and then deploys (`.github/workflows/main.yml`). It reads
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `SITE_URL` from the `production` environment.
By hand:

`pnpm deploy:site` in the repository root builds the web app and `daw` (macOS arm64 and Linux x64)
and deploys them with this Worker. It needs `rustup target add x86_64-unknown-linux-musl` once.
Add `--dry-run` to build everything without deploying.
Everything is behind `SITE_PASSWORD`: browsers ask for it (any user name works, and becomes the
display name), and `daw` reads it from `DAW_SITE_PASSWORD`. Everyone who knows it can edit every
song. To open the site, set `ACCESS_GATE` to `"off"` in `wrangler.jsonc`, but give people another
way to get a token first: `POST /api/v1/session` only works behind the gate.

Run `pnpm cf-typegen` after changing `wrangler.jsonc`.
