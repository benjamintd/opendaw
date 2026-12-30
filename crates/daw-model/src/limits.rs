//! Hard TigerStyle static upper bounds and audio constants (ADR 0001 §2.4).

/// Canonical internal and R2 sample rate in Hz.
pub const CANONICAL_SAMPLE_RATE_HZ: u32 = 48_000;

/// Fixed Web Audio `AudioWorklet` render quantum (2.667 ms @ 48 kHz).
pub const RENDER_QUANTUM_SAMPLES: usize = 128;

/// Musical pulses (ticks) per quarter note.
pub const PPQ: u32 = 960;

/// Minimum allowed tempo in milli-BPM (20.000 BPM).
pub const MIN_BPM_MILLI: u32 = 20_000;

/// Maximum allowed tempo in milli-BPM (400.000 BPM). Guarantees `NUM/DEN >= 7.5`.
pub const MAX_BPM_MILLI: u32 = 400_000;

/// Default fallback tempo in milli-BPM (120.000 BPM).
pub const DEFAULT_BPM_MILLI: u32 = 120_000;

/// Maximum song duration in seconds (1 hour).
pub const MAX_SONG_DURATION_SECONDS: u64 = 3_600;

/// Maximum song duration in canonical samples (`< i32::MAX`).
pub const MAX_SONG_SAMPLES: u64 = MAX_SONG_DURATION_SECONDS * CANONICAL_SAMPLE_RATE_HZ as u64;

/// Maximum persisted timeline tick (1 hour @ 400 BPM = 23_040_000).
pub const MAX_SONG_TICKS: u64 = 60 * 400 * PPQ as u64;

/// Fixed immutable audio chunk size in samples (2.0 s @ 48 kHz).
pub const ASSET_CHUNK_SAMPLES: u32 = 96_000;

/// Maximum audio asset duration in samples (1 hour).
pub const MAX_ASSET_SAMPLES: u64 = MAX_SONG_SAMPLES;

/// Maximum chunks per audio asset (`1_800`).
pub const MAX_CHUNKS_PER_ASSET: usize = (MAX_ASSET_SAMPLES / ASSET_CHUNK_SAMPLES as u64) as usize;

/// Maximum active tracks per song (including Master).
pub const MAX_TRACKS: usize = 64;

/// Maximum active clips per song.
pub const MAX_CLIPS: usize = 4_096;

/// Hard cap on simultaneous overlapping clips per quantum (streaming + resident).
pub const MAX_SIMULTANEOUS_VOICES: usize = 64;

/// Hard cap on concurrent OPFS/SAB streaming slots.
pub const MAX_STREAMING_VOICES: usize = 16;

/// Maximum serial insert plugins per track.
pub const MAX_PLUGINS_PER_TRACK: usize = 8;

/// Maximum active non-bypassed `daw://builtin/delay` instances (12.29 MB pool cap).
pub const MAX_DELAY_INSTANCES: usize = 16;

/// Maximum active non-bypassed `daw://builtin/reverb` instances (4.10 MB pool cap).
pub const MAX_REVERB_INSTANCES: usize = 16;

/// Maximum active non-bypassed `daw://builtin/limiter` instances.
pub const MAX_LIMITER_INSTANCES: usize = 64;

/// Maximum active non-bypassed `daw://builtin/mod` instances (16 KB of delay line each).
pub const MAX_MOD_INSTANCES: usize = 32;

/// Maximum active non-bypassed `daw://builtin/tape` instances (8 KB of delay line each).
pub const MAX_TAPE_INSTANCES: usize = 32;

/// Maximum entries in the fixed 32 MB resident one-shot sample pool.
pub const MAX_RESIDENT_ASSETS: usize = 256;

/// Maximum distinct parameters per plugin instance.
pub const MAX_PARAMS_PER_PLUGIN: usize = 128;

/// Maximum active auxiliary send routes per song.
pub const MAX_ROUTES: usize = 256;

/// Maximum active automation points per song.
pub const MAX_AUTOMATION_POINTS: usize = 65_536;

/// Maximum active notes per song (ADR 0009 §2.1).
pub const MAX_NOTES: usize = 16_384;

/// Maximum active notes in one MIDI clip.
pub const MAX_NOTES_PER_CLIP: usize = 4_096;

/// Highest MIDI pitch and velocity.
pub const MAX_MIDI_VALUE: u8 = 127;

/// Hard cap on instrument voices sounding at once, over all tracks (ADR 0009 §2.3).
pub const MAX_INSTRUMENT_VOICES: usize = 64;

/// Maximum active non-bypassed `daw://builtin/synth` instances.
pub const MAX_SYNTH_INSTANCES: usize = 16;

/// Maximum active non-bypassed `daw://builtin/drums` instances.
pub const MAX_DRUM_INSTANCES: usize = 8;

/// Maximum active non-bypassed `daw://builtin/sampler` instances (ADR 0016 §2.2.B).
pub const MAX_SAMPLER_INSTANCES: usize = 8;

/// Maximum active MIDI effects per song, of all kinds together (PRD 0019 §2.2).
pub const MAX_MIDI_FX_INSTANCES: usize = 64;

/// How many active instances of a built-in plugin one song can have, if that is limited.
/// The compiler bypasses the others.
pub fn max_plugin_instances(uri: &str) -> Option<usize> {
    use crate::plugins as p;
    Some(match uri {
        p::URI_BUILTIN_DELAY => MAX_DELAY_INSTANCES,
        p::URI_BUILTIN_REVERB => MAX_REVERB_INSTANCES,
        p::URI_BUILTIN_LIMITER => MAX_LIMITER_INSTANCES,
        p::URI_BUILTIN_MOD => MAX_MOD_INSTANCES,
        p::URI_BUILTIN_TAPE => MAX_TAPE_INSTANCES,
        p::URI_BUILTIN_SYNTH => MAX_SYNTH_INSTANCES,
        p::URI_BUILTIN_DRUMS => MAX_DRUM_INSTANCES,
        p::URI_BUILTIN_SAMPLER => MAX_SAMPLER_INSTANCES,
        p::URI_BUILTIN_ARP
        | p::URI_BUILTIN_CHORD
        | p::URI_BUILTIN_SCALE
        | p::URI_BUILTIN_VELOCITY
        | p::URI_BUILTIN_NOTE_LENGTH => MAX_MIDI_FX_INSTANCES,
        _ => return None,
    })
}

/// Maximum decoded size of one sample pack. Clients keep every pack a song uses in memory.
pub const MAX_SAMPLE_PACK_BYTES: usize = 96 * 1024 * 1024;

/// Maximum canonical tempo events per song.
pub const MAX_TEMPO_EVENTS: usize = 256;

/// Maximum active arrangement markers per song (PRD 0013 §2.4).
pub const MAX_MARKERS: usize = 128;

/// Maximum active grooves per song (PRD 0020 §2.4).
pub const MAX_GROOVES: usize = 64;

/// Maximum steps of one groove.
pub const MAX_GROOVE_STEPS: usize = 64;

/// Grid divisions of a groove in ticks: 1/32, 1/16T, 1/16, 1/8T, 1/8 and 1/4.
pub const VALID_GROOVE_BASE_TICKS: [u16; 6] = [120, 160, 240, 320, 480, 960];

/// Largest shift of a groove step in ticks, either way.
pub const MAX_GROOVE_STEP_OFFSET: i16 = 480;

/// Shift in ticks, either way, of a groove at 100% random.
pub const MAX_GROOVE_RANDOM_TICKS: i64 = 30;

/// Highest song-wide groove amount in basis points (130%).
pub const MAX_GROOVE_AMOUNT_BP: u16 = 13_000;

/// Maximum constant-tempo segments of a song, after ramps are divided into short ones.
pub const MAX_TEMPO_SEGMENTS: usize = 4_096;

/// Shortest segment of a tempo ramp, unless the ramp is shorter: a 1/32 note.
pub const TEMPO_RAMP_STEP_TICKS: u64 = 120;

/// Maximum segments of one tempo ramp.
pub const MAX_TEMPO_RAMP_SEGMENTS: u64 = 256;

/// Maximum cumulative path PDC latency in samples (~341 ms @ 48 kHz).
pub const MAX_TOTAL_PDC_LATENCY_SAMPLES: u32 = 16_384;

/// Maximum UTF-8 byte length for track and clip names.
pub const MAX_NAME_BYTES: usize = 64;

/// Maximum ASCII byte length for fractional-index `Rank` keys.
pub const MAX_RANK_BYTES: usize = 64;

/// Maximum UTF-8 byte length for song titles, plugin URIs, and batch labels.
pub const MAX_STRING_BYTES: usize = 128;

/// Track & route gain dB bounds (`<= -96.0` is treated as exact `0.0` linear silence).
pub const MIN_TRACK_GAIN_DB: f32 = -96.0;
pub const MAX_TRACK_GAIN_DB: f32 = 12.0;
pub const MIN_ROUTE_GAIN_DB: f32 = -96.0;
pub const MAX_ROUTE_GAIN_DB: f32 = 12.0;

/// Clip gain dB bounds.
pub const MIN_CLIP_GAIN_DB: f32 = -96.0;
pub const MAX_CLIP_GAIN_DB: f32 = 24.0;

/// Threshold at or below which gain in dB maps to exact `0.0` linear amplitude.
pub const SILENCE_FLOOR_DB: f32 = -96.0;

/// Pan range (`-1.0` = hard left, `0.0` = center, `+1.0` = hard right).
pub const MIN_PAN: f32 = -1.0;
pub const MAX_PAN: f32 = 1.0;

/// Maximum valid 24-bit RGB track color (`0x00RRGGBB`).
pub const MAX_COLOR_RGB: u32 = 0x00FF_FFFF;

/// Canonical seeded Master track color (Slate, ADR 0008 §2.3.D).
pub const MASTER_DEFAULT_COLOR_RGB: u32 = 0x007B_8794;

/// Master output linear safety ceiling (`+6.02 dBFS`).
pub const MASTER_SAFETY_CEILING_LINEAR: f32 = 2.0;

/// Valid time signature numerator range (`1..=32`).
pub const MIN_TIME_SIG_NUM: u8 = 1;
pub const MAX_TIME_SIG_NUM: u8 = 32;

/// Valid time signature denominators.
pub const VALID_TIME_SIG_DENS: [u8; 6] = [1, 2, 4, 8, 16, 32];
