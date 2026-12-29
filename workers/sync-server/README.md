# sync-server

Cloudflare Worker, SQLite Durable Object and R2 routes for song sync. The spec is
[ADR 0002](../../docs/adr/0002-crdt-and-durable-objects-sync.md).

- `src/index.ts`: router and edge authentication
- `src/gate.ts`: the password in front of the whole site until the release
- `src/song-do.ts`: one Durable Object per song
- `src/validator.ts`: pure `BatchValidator`
- `src/blobs.ts`: R2 routes, which never wake the Durable Object

Secrets (`wrangler secret put <NAME>`, or `.dev.vars` locally):

- `JWT_SECRET`: HS256 key shared with whatever issues the human JWTs
- `EDGE_TOKEN_SECRET`: signs WS tickets, asset tokens and agent tokens. Rotating it
  invalidates every existing agent token.

- `SITE_PASSWORD`: the site password. Changing it signs everyone out.

## Deploy

`pnpm deploy:site` in the repository root builds the web app and deploys it with this Worker.
Everything is behind `SITE_PASSWORD`: browsers ask for it (any user name works, and becomes the
display name), and `daw` reads it from `DAW_SITE_PASSWORD`. Everyone who knows it can edit every
song. To open the site, set `ACCESS_GATE` to `"off"` in `wrangler.jsonc`, but give people another
way to get a token first: `POST /api/v1/session` only works behind the gate.

Run `pnpm cf-typegen` after changing `wrangler.jsonc`.
