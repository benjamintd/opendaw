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
  and stored as 16-bit FLAC at 24, 32 or 48 kHz (`tools/packs/build.py`). The
  release, resonance and pedal noises are left out.

## Electric piano samples (`daw://builtin/sampler`)

The "Electric Piano" sample pack is based on **jRhodes3d** by **Jeff Learman**, a recording of a
1977 Rhodes Mark I Stage 73: <https://github.com/sfzinstruments/jlearman.jRhodes3d>.

- Version: commit `4508215a0ec6613a2af19d6f4dc7b329e0e7bba0`, folder `jRhodes3d-st`.
- License: [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/),
  by the `LICENSE` file at that commit. Some file headers there still name older licenses; the
  author says in issue 14 of that repository that they are out of date.
- Changes: each recording is tuned, trimmed, faded out, normalized, and stored as 16-bit FLAC
  (`tools/packs/build.py`).

## Fingered bass samples (`daw://builtin/sampler`)

The "Fingered Bass" sample pack is made from **Black And Blue Basses** by **Karoryfer Samples**:
<https://github.com/sfzinstruments/karoryfer.black-and-blue-basses>.

- Version: commit `6e7d674cdb41be7a54dbccb15472401ad01099b9`, folder `Samples/darkblack/reg`
  (a Washburn AB-95, played with the fingers).
- License: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
- Changes: as for the electric piano, with some of the notes.

## Acoustic guitar samples (`daw://builtin/sampler`)

The "Acoustic Guitar" sample pack is made from **Meta Steel Guitar** by **Meta Open Sound**:
<https://github.com/facebookincubator/Meta-open-sound>.

- Version: release `meta-steel-guitar-v1.0.0`.
- License: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
- Changes: as for the electric piano, with some of the notes.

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

## Inter (the font of the app)

**Inter** by **The Inter Project Authors**: <https://github.com/rsms/inter>. The site serves the
Latin and extended Latin parts, from the npm package `@fontsource-variable/inter`, unchanged.

```text
Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) Inter-Italic[opsz,wght].ttf: Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
