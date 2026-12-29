# Sample packs

A pack is a table of recordings compiled into `daw_model::packs`, and one FLAC file per recording
in R2 under `packs/<BLAKE3>`. The files are shared by all songs and never change; they are not in
this repository.

`recipes.py` names the source of each pack, pinned to a version, and which recordings it takes.
To build one again (needs `flac` and less than a minute):

```sh
python3 -I tools/packs/fetch.py <pack> <recordings>            # not for grand_piano, see below
python3 -I tools/packs/build.py <pack> <recordings> <out> zones.json
node tools/packs/register.mjs <pack> zones.json <out>          # writes crates/daw-model/src/packs/<pack>.rs
UPDATE_VECTORS=1 cargo test -p daw-model                       # and the web app's copy
node tools/packs/upload.mjs <pack> <out> --local               # or --remote
```

For `grand_piano`, `<recordings>` is `src/s` of the repository named in `THIRD_PARTY_NOTICES.md`,
at that commit. Upload before deploying an app that uses the pack.

A new pack needs a recipe, an entry at the end of `SAMPLE_PACKS`, its name in the labels of the
sampler's `pack` parameter, and its licence in `THIRD_PARTY_NOTICES.md`. Songs store the place of
a pack in `SAMPLE_PACKS`: never reorder the table.

The build measures the pitch and the loudness of every recording and corrects them, trims the
silence and the finger noise before the note, and fades the end out.

`DAW_PACKS_DIR=<dir>`, with one folder of FLAC files per pack, turns on the browser test that plays
all packs (`e2e/`).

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
