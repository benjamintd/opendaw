# Sample packs

A pack is a table of recordings compiled into `daw_model::packs`, and one FLAC file per recording
in R2 under `packs/<BLAKE3>`. The files are shared by all songs and never change; they are not in
this repository.

To build the grand piano again (needs `flac` and about 20 seconds):

```sh
python3 -I tools/packs/build_grand_piano.py <recordings> <out> zones.json
node tools/packs/register_grand_piano.mjs zones.json <out>   # writes grand_piano.rs
UPDATE_VECTORS=1 cargo test -p daw-model                     # and the web app's copy
node tools/packs/upload.mjs grand_piano <out> --local        # or --remote
```

`<recordings>` is `src/s` of the repository named in `THIRD_PARTY_NOTICES.md`, at that commit.
Upload before deploying an app that uses the pack.
