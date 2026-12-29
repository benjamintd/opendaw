# End-to-end tests

The production web build, the real sync server (`wrangler dev`, local mode, storage thrown
away) and the real `daw` binary, in headless Chrome with a fake microphone.

```sh
pnpm build:wasm
cargo build -p daw-cli
pnpm --filter e2e test:e2e
```

`DAW_BIN` overrides the path to the `daw` binary (default `target/debug/daw`). With `CI` set,
Playwright's own Chromium is used instead of the installed Chrome.
