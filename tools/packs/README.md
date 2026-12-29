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
The acoustic drum kit has scripts of the same kind. It also needs `ffmpeg` and `numpy`, and 31 MB of
recordings, which `--list` names with their addresses:

```sh
python3 -I tools/packs/build_acoustic_kit.py --list | while read -r file url; do
  curl -fsSL --create-dirs -o "<recordings>/$file" "$url"
done
python3 -I tools/packs/build_acoustic_kit.py <recordings> <out> zones.json
node tools/packs/register_acoustic_kit.mjs zones.json <out>  # writes acoustic_kit.rs
UPDATE_VECTORS=1 cargo test -p daw-model
node tools/packs/upload.mjs acoustic_kit <out> --local       # or --remote
```

Upload before deploying an app that uses the pack.
