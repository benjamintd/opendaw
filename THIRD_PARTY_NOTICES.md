# Third-party notices

## Grand piano samples (`daw://builtin/sampler`)

The "Grand Piano" sample pack is derived from **Salamander Grand Piano V3** by
**Alexander Holm**, a recording of a Yamaha C5.

- Original: <https://archive.org/details/SalamanderGrandPianoV3>.
- Derived from the SFZ version by kinwie, with tuning by Markus Fiedler:
  <https://github.com/sfzinstruments/SalamanderGrandPiano>, commit
  `3382bf9496bba2486f5ab0de55a264d1dfc38404`.
- License: [Creative Commons Attribution 3.0 Unported](https://creativecommons.org/licenses/by/3.0/).
- Changes: 4 of the 16 velocity layers are kept. Each recording is trimmed, faded out, normalized,
  and stored as 16-bit FLAC at 24, 32 or 48 kHz (`tools/packs/build_grand_piano.py`). The
  release, resonance and pedal noises are left out.

## Acoustic drum kit samples (`daw://builtin/drums`)

The "Acoustic Kit" sample pack is derived from two libraries by **Versilian Studios**:

- Drums and cymbals: **Virtuosity Drums**, played by Austin McMahon,
  <https://github.com/sfzinstruments/virtuosity_drums>, commit
  `9f04cf9a734527edfbb0a4eee1f674e45bbf71bc`.
- Claps: **Versilian Community Sample Library**, <https://github.com/sgossner/VCSL>, commit
  `7f9e4b50cf48d03092cbcb8091c77bc67cd81409`.
- License of both: [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/), as
  the `LICENSE` file of each repository says.
- Changes: 12 sounds with 3 velocities each. A close microphone and the overheads are mixed, then
  each hit is trimmed, faded out, normalized and stored as 16-bit FLAC
  (`tools/packs/build_acoustic_kit.py`).

## Instrument models (`crates/daw-dsp/src/instruments/`)

The sound sources of the synth and the drum kit are adapted from **mi-plaits-dsp-rs**,
a Rust port of the DSP code of *Plaits* by Mutable Instruments.

- Port: <https://github.com/sourcebox/mi-plaits-dsp-rs>, commit
  `df29b66772743f615eb6a9ef6cd67998144b6363`. Copyright (c) 2022 Oliver Rockstedt.
- Original: <https://github.com/pichenettes/eurorack>. Copyright (c) Emilie Gillet
  (earlier files: Olivier Gillet).

"Mutable Instruments" is a trademark of its owner. This project is not affiliated with it.

Both are under the MIT License:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
> THE SOFTWARE.
