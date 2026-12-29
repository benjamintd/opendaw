# sync-server

Cloudflare Worker, SQLite Durable Object and R2 routes for song sync. The spec is
[ADR 0002](../../docs/adr/0002-crdt-and-durable-objects-sync.md).

- `src/index.ts`: router and edge authentication
- `src/song-do.ts`: one Durable Object per song
- `src/validator.ts`: pure `BatchValidator`
- `src/blobs.ts`: R2 routes, which never wake the Durable Object

Secrets (`wrangler secret put <NAME>`, or `.dev.vars` locally):

- `JWT_SECRET`: HS256 key shared with whatever issues the human JWTs
- `EDGE_TOKEN_SECRET`: signs WS tickets, asset tokens and agent tokens. Rotating it
  invalidates every existing agent token.

Run `pnpm cf-typegen` after changing `wrangler.jsonc`.
