"""Where the recordings of each sample pack come from, and how `build.py` treats them."""

NAMES = ["c", "db", "d", "eb", "e", "f", "gb", "g", "ab", "a", "bb", "b"]
SHARPS = ["C", "Cs", "D", "Ds", "E", "F", "Fs", "G", "Gs", "A", "As", "B"]
NATURALS = ["C", "", "D", "", "E", "F", "", "G", "", "A", "", "B"]


def github(repo, commit, folder=""):
    return f"https://raw.githubusercontent.com/{repo}/{commit}/{folder}"


def octave(pitch):
    return pitch // 12 - 1


def salamander(pitch, layer):
    name = SHARPS[pitch % 12].replace("s", "#")
    return f"{name}{octave(pitch)}v{(4, 8, 12, 16)[layer]}.flac"


def rhodes(pitch, layer):
    """Number 5 is the softest. The high keys were recorded with fewer layers; as in the
    author's own mapping, the nearest one stands in."""
    number = 5 - layer
    if number == 3 and pitch >= 71:
        number = 4
    if number == 1 and pitch >= 81:
        number = 2
    return f"A_{pitch:03}__{NATURALS[pitch % 12]}{octave(pitch)}_{number}-ST.flac"


def darkblack(pitch, layer):
    """The files are named as bass parts are written, an octave above the sound."""
    return f"darkblack_{NAMES[pitch % 12]}{octave(pitch) + 1}_{('p', 'mp', 'mf', 'f')[layer]}_rr1.wav"


# Root pitch to string. The body of a guitar swallows some notes (here around G2 and G3) within
# half a second, so the roots avoid those: their keys play a neighbour that rings.
STEEL_STRINGS = {40: "LowE", 45: "A", 48: "A", 52: "D", 57: "D", 60: "D", 63: "G", 66: "G", 69: "G",
                 72: "B", 75: "HighE", 78: "HighE", 81: "HighE", 84: "HighE"}


def steel_guitar(pitch, layer):
    return f"INSGuitarSteel_String{STEEL_STRINGS[pitch]}_Vel0{layer + 1}_{SHARPS[pitch % 12]}{octave(pitch)}_01.wav"


# `velocities`: of the layers, softest first; the same as in `packs.rs`.
# `seconds`: longest recording by pitch, and `fade` its fade-out.
# `onset`: the recording starts where it first reaches this part of its peak.
# `lead`: but at most this long before it reaches half of it, which leaves out the noise of a
# finger or pick before it plucks.
# `partials`: measure the tuning on this many partials, and give every key the same loudness.
# Without it, the recorded balance and `tune_cents` stay.
RECIPES = {
    "grand_piano": {
        "source": github("sfzinstruments/SalamanderGrandPiano", "3382bf9496bba2486f5ab0de55a264d1dfc38404", "Samples/"),
        "file": salamander,
        "roots": list(range(21, 109, 3)),
        "velocities": [40, 60, 92, 124],
        "seconds": ([21, 60, 84, 108], [11, 9, 5, 3]),
        "fade": 2.0,
        "onset": 0.02,
        # The retuned map of the source (`Data/tune_ret.txt`).
        "tune_cents": [10, 13, 11, -3, -9, -9, -11, -7, -4, 0, -6, -3, -3, -6, -3,
                       0, -4, -8, -8, -5, -7, -8, -12, -13, -12, -17, -17, -27, -38, -38],
    },
    "electric_piano": {
        "source": github("sfzinstruments/jlearman.jRhodes3d", "4508215a0ec6613a2af19d6f4dc7b329e0e7bba0", "jRhodes3d-st/"),
        "file": rhodes,
        "roots": [29, 35, 40, 45, 50, 55, 59, 62, 65, 71, 76, 81, 86, 91, 96],
        "velocities": [32, 60, 84, 104, 122],
        "seconds": ([29, 60, 84, 96], [8, 5.7, 3.5, 3]),
        "fade": 2.0,
        "onset": 0.01,
        "partials": 2,
    },
    "fingered_bass": {
        "source": github("sfzinstruments/karoryfer.black-and-blue-basses", "6e7d674cdb41be7a54dbccb15472401ad01099b9",
                         "Samples/darkblack/reg/"),
        "file": darkblack,
        "roots": list(range(25, 65, 3)),
        "velocities": [24, 52, 84, 116],
        "seconds": ([25, 64], [5, 5]),
        "fade": 0.5,
        "onset": 0.05,
        "lead": 0.005,
        "partials": 5,
    },
    "acoustic_guitar": {
        "source": "https://github.com/facebookincubator/Meta-open-sound/releases/download/"
                  "meta-steel-guitar-v1.0.0/meta-open-sound-meta-steel-guitar-wav.zip",
        "file": steel_guitar,
        "roots": list(STEEL_STRINGS),
        "velocities": [36, 76, 114],
        "seconds": ([40, 64, 82], [8, 6, 3]),
        "fade": 1.0,
        "onset": 0.03,
        "lead": 0.006,
        "partials": 5,
    },
}


def recordings(recipe):
    """(zone index, root, layer, source file) for every zone, in the order of the pack table."""
    return [(i * len(recipe["velocities"]) + layer, root, layer, recipe["file"](root, layer))
            for i, root in enumerate(recipe["roots"]) for layer in range(len(recipe["velocities"]))]
