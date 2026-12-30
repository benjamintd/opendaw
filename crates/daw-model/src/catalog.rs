//! What a plugin and its parameters do to the sound, in words (PRD 0017 §3.5), and how many of a
//! plugin can play at once. `daw inspect plugins` shows it to people and agents.
//!
//! These texts are not part of the descriptors on purpose. The catalog hash of the site is made
//! from those and says which plugins a program can play: a better sentence must not tell every
//! older `daw` that the plugins changed.
//!
//! Read the DSP code before you change a text, and the text when you change the DSP code.

use crate::drum_kit::{DRUM_PADS, FIRST_PAD_PARAM, pad_setting};
use crate::limits::{
    MAX_DELAY_INSTANCES, MAX_DRUM_INSTANCES, MAX_LIMITER_INSTANCES, MAX_MIDI_FX_INSTANCES,
    MAX_MOD_INSTANCES, MAX_PLUGINS_PER_TRACK, MAX_REVERB_INSTANCES, MAX_SAMPLER_INSTANCES,
    MAX_SYNTH_INSTANCES, MAX_TAPE_INSTANCES, MAX_TRACKS,
};
use crate::plugins::*;

/// What the three tone controls do in one engine of the synth.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SynthEngine {
    pub about: &'static str,
    pub harmonics: &'static str,
    pub timbre: &'static str,
    pub morph: &'static str,
}

/// By the values of `synth_params::ENGINE`, like its labels.
pub const SYNTH_ENGINES: [SynthEngine; 6] = [
    SynthEngine {
        about: "A pulse and a saw: basses, leads, brass",
        harmonics: "Pitch of the saw against the pulse. 50 is unison and just beside it is a slight detune; near 38 and 62 it is a fifth lower and higher, near 26 and 74 an octave, at 0 and 100 two octaves",
        timbre: "The pulse: silent at 0, wider up to a square at 50, then hard sync, which gets brighter and more tearing",
        morph: "The saw: a triangle up to 43, a saw at 50, then thinner, and gone at 100, where only the pulse is left",
    },
    SynthEngine {
        about: "One sine bends another: bells, electric pianos, hard basses",
        harmonics: "Frequency ratio of the modulator. Harmonic at 0 (1:2), 23.5 (1:1), 47.5 (2:1), 65 (3:1), 75 (4:1), 86 (5:1) and 100 (8:1); most other positions are inharmonic, like bells and metal. The default 50 is just off 2:1 and beats",
        timbre: "Depth of the modulation: a pure sine at 0, bright and harsh at 100. High notes get less",
        morph: "Feedback: none at 50. More to either side adds edge: below 50 rough and noisy, above 50 bright",
    },
    SynthEngine {
        about: "A triangle through a waveshaper and a wavefolder, called Wave in the app: West Coast basses and drones",
        harmonics: "Shape before the folder: 50 leaves the triangle as it is, lower is squarer, higher adds bumps and so upper harmonics",
        timbre: "Folding: soft and quiet at 0, more folds and a brighter sound towards 100",
        morph: "Symmetry of the triangle: even at 0, almost a saw at 100",
    },
    SynthEngine {
        about: "A string machine: saws in octaves through a stereo ensemble chorus, for pads",
        harmonics: "Detunes a second oscillator, by up to a third of a semitone. At 0 there is only one",
        timbre: "Adds upper octaves: one up to 50, then two more",
        morph: "From saws at 0 to hollow squares at 100",
    },
    SynthEngine {
        about: "Stereo noise: risers, wind, hats, textures. The filter does most of the shaping",
        harmonics: "Color: white at 0, pink at 50, brown (dark) at 100",
        timbre: "Holds each random value longer, which turns the hiss into digital grit. The pitch of the note matters only above 0",
        morph: "Stereo width: mono at 0, two independent sides at 100",
    },
    SynthEngine {
        about: "Seven detuned saws in stereo, called Super in the app: trance leads, wide chords",
        harmonics: "How far the saws are detuned, more and more steeply",
        timbre: "Level of the six side saws. At 0 only the one in the center plays",
        morph: "50 is the plain stack. Lower adds a triangle an octave below, higher a saw an octave above and thins out the lows",
    },
];

/// One past the settings of the last pad.
const PAD_PARAMS_END: u32 = FIRST_PAD_PARAM + DRUM_PADS.len() as u32 * pad_setting::COUNT;

/// What a parameter does to the sound, or `None` where its name says it all.
pub fn param_help(uri: &str, param_id: u32) -> Option<&'static str> {
    let help = match uri {
        URI_BUILTIN_EQ4 => match param_id {
            eq4_params::HPF_ENABLED => "Without it, hpf_hz does nothing",
            eq4_params::HPF_HZ => "Cuts what is below, by 12 dB per octave",
            eq4_params::LOW_FREQ_HZ => "Center of the slope of the low shelf",
            eq4_params::LOW_GAIN_DB => "Raises or lowers everything below low_freq_hz",
            eq4_params::MID_GAIN_DB => "Raises or lowers a band around mid_freq_hz",
            eq4_params::MID_Q => {
                "Width of the mid band: 0.3 is very wide, 10 a narrow notch or peak"
            }
            eq4_params::HIGH_FREQ_HZ => "Center of the slope of the high shelf",
            eq4_params::HIGH_GAIN_DB => "Raises or lowers everything above high_freq_hz",
            _ => return None,
        },
        URI_BUILTIN_COMP => match param_id {
            comp_params::THRESHOLD_DB => "Peak level from which on the gain is turned down",
            comp_params::RATIO => "At 4, 4 dB over the threshold come out as 1 dB. 1 does nothing",
            comp_params::ATTACK_MS => "Longer lets more of each hit through",
            comp_params::RELEASE_MS => "Short sounds louder and can pump or distort basses",
            comp_params::KNEE_DB => "Width of the soft start around the threshold. 0 is a hard one",
            comp_params::MAKEUP_DB => "Gain after the compression, for the compressed part only",
            comp_params::MIX_PCT => {
                "Below 100 the untouched signal is mixed in (parallel compression)"
            }
            comp_params::SC_HPF_HZ => {
                "Only for what the detector hears: keeps the bass from pumping the mix. 20 is off"
            }
            comp_params::SC_LPF_HZ => {
                "Only for what the detector hears: picks a kick out of a loop. 20000 is off"
            }
            _ => return None,
        },
        URI_BUILTIN_DELAY => match param_id {
            delay_params::TIME_L_MS | delay_params::TIME_R_MS => {
                "Each side repeats on its own. Not used while sync is a note length"
            }
            delay_params::FEEDBACK_PCT => "How much of each echo is repeated",
            delay_params::HIGH_CUT_HZ => {
                "Every repeat gets darker above this. The first echo stays bright"
            }
            delay_params::MIX_PCT => {
                "Share of the echoes. The dry sound gets quieter by as much, so use 100 on a send bus"
            }
            delay_params::SYNC => {
                "A note length for both sides that follows the tempo. 1/8D is a dotted eighth"
            }
            _ => return None,
        },
        URI_BUILTIN_REVERB => match param_id {
            reverb_params::ROOM_SIZE_PCT => {
                "Length of the tail: 0.2 s at 5, 1.3 s at 50, 5 s at 100"
            }
            reverb_params::DAMPING_HZ => {
                "Above this the tail dies away faster. Lower is a darker room"
            }
            reverb_params::PRE_DELAY_MS => {
                "Pause before the reverb, which keeps the start of a sound clear"
            }
            reverb_params::MIX_PCT => {
                "Share of the reverb. The dry sound gets quieter by as much, so use 100 on a send bus"
            }
            _ => return None,
        },
        URI_BUILTIN_SYNTH => match param_id {
            synth_params::ENGINE => {
                "Where the sound comes from. It decides what harmonics_pct, timbre_pct and morph_pct do, see `engines`"
            }
            synth_params::HARMONICS_PCT | synth_params::TIMBRE_PCT | synth_params::MORPH_PCT => {
                "Depends on the engine, see `engines`"
            }
            synth_params::DECAY_MS => "Time to fall from the peak to the sustain level",
            synth_params::SUSTAIN_PCT => "Level while a note is held. 0 makes plucks",
            synth_params::CUTOFF_HZ => {
                "Low-pass filter, 12 dB per octave, after the engine and the sub"
            }
            synth_params::RESONANCE_PCT => "Peak at the cutoff. It rings from about 80 on",
            synth_params::FILTER_ENV_PCT => {
                "The envelope of the note moves the cutoff, by up to 5 octaves up, or down if negative"
            }
            synth_params::SPREAD_PCT => {
                "Pans low notes to the left and high notes to the right of C4. It does not widen a single note"
            }
            synth_params::LEVEL_DB => {
                "Engines and patches differ a lot in loudness: even them out here, not with the fader"
            }
            synth_params::SUB_LEVEL_PCT => {
                "Adds a warm sine an octave below the note, before the filter"
            }
            synth_params::VOICE_MODE => {
                "Poly plays chords. Mono plays one note and starts the envelope again on each. Legato plays one note and does not while notes overlap"
            }
            synth_params::GLIDE_MS => {
                "Time to slide from the last note to the new one, in Poly too. 0 is off"
            }
            synth_params::LFO_RATE_HZ => {
                "Speed of the LFO. Not used while lfo_sync is a note length"
            }
            synth_params::LFO_SYNC => {
                "One turn of the LFO per this note length, in time with the song"
            }
            synth_params::LFO_TO_CUTOFF_PCT => {
                "Wobble or slow sweep: at 100 the cutoff moves 3 octaves up and down"
            }
            synth_params::LFO_TO_PITCH_CENTS => "Vibrato, in cents to each side. 100 is a semitone",
            synth_params::PITCH_ENV_ST => {
                "Each note starts this many semitones off and falls or rises to its pitch: punch for basses and kicks, zaps"
            }
            synth_params::PITCH_ENV_MS => "How long pitch_env_st takes to reach the note",
            _ => return None,
        },
        URI_BUILTIN_DRUMS => match param_id {
            drum_params::KICK_HZ => "Pitch of the kick after its first drop. Electronic kit only",
            drum_params::KICK_DECAY_PCT => {
                "Length of the kick: a short thump to a long 808 boom. Electronic kit only"
            }
            drum_params::KICK_TONE_PCT => "More click and overtones. Electronic kit only",
            drum_params::SNARE_HZ => "Pitch of the snares, not of the rim. Electronic kit only",
            drum_params::SNARE_DECAY_PCT => {
                "Length of the snares and of the clap. Electronic kit only"
            }
            drum_params::SNARE_SNAP_PCT => {
                "From the drum's body at 0 to its wires (noise) at 100. Electronic kit only"
            }
            drum_params::HAT_HZ => {
                "Pitch of the metal of the hats, crash and ride. Electronic kit only"
            }
            drum_params::HAT_DECAY_PCT => {
                "Length of the hats, not of the crash and ride. The open hat is always longer. Electronic kit only"
            }
            drum_params::HAT_TONE_PCT => {
                "Brighter and thinner hats and cymbals. Electronic kit only"
            }
            drum_params::TOM_TUNE_ST => "Tunes all toms together. Electronic kit only",
            drum_params::KIT => {
                "Electronic is made by a synthesizer, Acoustic plays recordings of a real kit"
            }
            id if (FIRST_PAD_PARAM..PAD_PARAMS_END).contains(&id) => {
                match (id - FIRST_PAD_PARAM) % pad_setting::COUNT {
                    pad_setting::CHOKE => "A hit stops the other pads of the same group",
                    _ => return None,
                }
            }
            _ => return None,
        },
        URI_BUILTIN_SAMPLER => match param_id {
            sampler_params::RELEASE_MS => {
                "How long a note rings after its end. The highest piano keys always ring out"
            }
            sampler_params::DYNAMICS_PCT => {
                "How much the velocity changes the loudness: at 0 not at all, at 200 twice as much. The tone still follows the velocity"
            }
            sampler_params::TONE_HZ => "Softens what is above. 20000 is off",
            sampler_params::WIDTH_PCT => "0 is mono, 100 as recorded",
            sampler_params::PACK => "The recorded instrument",
            _ => return None,
        },
        URI_BUILTIN_LIMITER => match param_id {
            limiter_params::CEILING_DB => {
                "The true peak never gets above this. -1 is usual for a finished song"
            }
            limiter_params::GAIN_DB => "Gain before the limiter: more is louder and denser",
            limiter_params::RELEASE_MS => "Short is louder and can distort, long can pump",
            _ => return None,
        },
        URI_BUILTIN_GATE => match param_id {
            gate_params::THRESHOLD_DB => "Opens at this peak level, and closes 3 dB below it",
            gate_params::RANGE_DB => "Level while closed: -80 is about silent, 0 does nothing",
            gate_params::HOLD_MS => "Stays open at least this long after the last loud moment",
            gate_params::SC_HPF_HZ => "Only for what the detector hears: ignores rumble. 20 is off",
            gate_params::SC_LPF_HZ => {
                "Only for what the detector hears: ignores hiss and cymbals. 20000 is off"
            }
            _ => return None,
        },
        URI_BUILTIN_DRIVE => match param_id {
            drive_params::MODEL => {
                "Clean has the most headroom, Crunch clips softly, Tube is asymmetric and warm, Fuzz clips hard"
            }
            drive_params::DRIVE_DB => "Gain into the distortion: more is dirtier and denser",
            drive_params::TONE_HZ => "Rolls off what is above, after the distortion",
            drive_params::CAB_SIM => {
                "A guitar speaker: no deep lows, a peak near 2.8 kHz, and little above 5 kHz"
            }
            _ => return None,
        },
        URI_BUILTIN_MOD => match param_id {
            mod_params::MODE => {
                "Chorus thickens and widens, Flanger sweeps like a jet, Tremolo pulses the volume"
            }
            mod_params::RATE_HZ => "Speed of the movement. Not used while sync is a note length",
            mod_params::MIX_PCT => {
                "Chorus and Flanger are strongest at 50. Use 100 for a full Tremolo"
            }
            mod_params::SYNC => "One turn per this note length, in time with the song",
            _ => return None,
        },
        URI_BUILTIN_UTILITY => match param_id {
            utility_params::INVERT_L | utility_params::INVERT_R => {
                "Flips the polarity of this side. Inverting only one puts mono sounds out of phase"
            }
            utility_params::WIDTH_PCT => {
                "0 is mono, 100 leaves it as it is, 200 doubles the difference of the sides"
            }
            utility_params::MONO_BELOW_HZ => "Puts the bass below this in the middle. 0 is off",
            _ => return None,
        },
        URI_BUILTIN_FILTER => match param_id {
            filter_params::MODE => {
                "LP keeps the lows, HP the highs, BP a band around the cutoff, and Notch removes one"
            }
            filter_params::RESONANCE_PCT => "Peak at the cutoff, up to about 22 dB",
            filter_params::LFO_RATE_HZ => "Speed of the sweep",
            filter_params::LFO_DEPTH_PCT => {
                "The LFO moves the cutoff, by 3 octaves up and down at 100. 0 is a still filter"
            }
            filter_params::ENV_AMOUNT_PCT => {
                "The loudness of the input moves the cutoff, by up to 5 octaves up, or down if negative (auto-wah)"
            }
            _ => return None,
        },
        URI_BUILTIN_TAPE => match param_id {
            tape_params::DRIVE_DB => {
                "Saturation: denser and rounder peaks. Half of the added gain is taken back"
            }
            tape_params::WOW_PCT => "Slow drift of the pitch, like a worn record",
            tape_params::FLUTTER_PCT => "Fast, small wobble of the pitch",
            tape_params::TONE_HZ => "Rolls off what is above, 12 dB per octave. Low is lo-fi",
            tape_params::NOISE_PCT => "Tape hiss, only while the song plays",
            _ => return None,
        },
        URI_BUILTIN_ARP => match param_id {
            arp_params::STYLE => {
                "Order in which the held notes play. Order is that of the key presses, and Chord repeats all notes together"
            }
            arp_params::RATE => {
                "One step per this note length, on the grid of the song while it plays"
            }
            arp_params::GATE_PCT => "Length of a note in steps. Above 100 the notes overlap",
            arp_params::OCTAVES => "Repeats the pattern this many octaves up. 1 is as played",
            arp_params::SWING_PCT => "Delays every second step. 50 is straight, 66.7 is a triplet",
            arp_params::LATCH => {
                "Goes on after the notes end, until other notes start, the song stops or this is turned off"
            }
            arp_params::RETRIGGER => {
                "When the pattern starts over: Note does with a new chord, Bar with every bar, and Off follows the song only"
            }
            arp_params::VELOCITY_MODE => {
                "Input keeps the velocity of each note, Fixed uses fixed_vel, and Accent makes the first step of a round louder than the others"
            }
            arp_params::FIXED_VEL => "Only used while velocity_mode is Fixed",
            _ => return None,
        },
        URI_BUILTIN_CHORD => match param_id {
            chord_params::SHIFT_1..=chord_params::SHIFT_5 => {
                "Adds a note this many semitones from each played note. 0 is off"
            }
            chord_params::VEL_SCALE_PCT => "Velocity of the added notes, of that of the played one",
            chord_params::STRUM_MS => {
                "Each added note starts this long after the one before. Those that have not started when the key goes up do not play"
            }
            _ => return None,
        },
        URI_BUILTIN_SCALE => match param_id {
            scale_params::ROOT => "First note of the scale",
            scale_params::SCALE => "Minor is natural minor, and Pent is pentatonic",
            scale_params::MODE => {
                "What happens to a note outside the scale. Snap Down and Snap Up take the next note of the scale that way, Fold takes the nearest and between two equally near ones that towards the root, and Filter drops it"
            }
            scale_params::TRANSPOSE_ST => {
                "Moves the notes before they are put in the scale, so they stay in it"
            }
            _ => return None,
        },
        URI_BUILTIN_VELOCITY => match param_id {
            velocity_params::OUT_LOW => {
                "What velocity 1 becomes. Above out_high it turns the range around"
            }
            velocity_params::OUT_HIGH => {
                "What velocity 127 becomes, and the velocity of every note in fixed_mode"
            }
            velocity_params::DRIVE => "Bends the notes in between: above 0 louder, below 0 softer",
            velocity_params::RANDOM => {
                "Up to this much louder or softer, also beyond out_low and out_high. The same in every render"
            }
            velocity_params::FIXED_MODE => "Gives every note the velocity out_high",
            _ => return None,
        },
        URI_BUILTIN_NOTE_LENGTH => match param_id {
            note_length_params::SYNC => "On uses length_sync, off uses length_ms",
            note_length_params::LENGTH_SYNC => {
                "Length of every note while sync is on. It follows the tempo"
            }
            note_length_params::LENGTH_MS => "Length of every note while sync is off",
            note_length_params::GATE_PCT => "Scales either length",
            note_length_params::TRIGGER => {
                "Note Off plays a note when its key goes up instead of when it goes down"
            }
            _ => return None,
        },
        _ => return None,
    };
    Some(help)
}

/// How many active instances of a plugin one song can have. More are silent, or let the sound
/// through unchanged, and `daw inspect diagnostics` names them. Bypassed ones do not count.
pub fn max_instances(uri: &str) -> usize {
    match uri {
        URI_BUILTIN_DELAY => MAX_DELAY_INSTANCES,
        URI_BUILTIN_REVERB => MAX_REVERB_INSTANCES,
        URI_BUILTIN_SYNTH => MAX_SYNTH_INSTANCES,
        URI_BUILTIN_DRUMS => MAX_DRUM_INSTANCES,
        URI_BUILTIN_SAMPLER => MAX_SAMPLER_INSTANCES,
        URI_BUILTIN_LIMITER => MAX_LIMITER_INSTANCES,
        URI_BUILTIN_MOD => MAX_MOD_INSTANCES,
        URI_BUILTIN_TAPE => MAX_TAPE_INSTANCES,
        URI_BUILTIN_ARP
        | URI_BUILTIN_CHORD
        | URI_BUILTIN_SCALE
        | URI_BUILTIN_VELOCITY
        | URI_BUILTIN_NOTE_LENGTH => MAX_MIDI_FX_INSTANCES,
        // Only as many as fit on the tracks.
        _ => MAX_TRACKS * MAX_PLUGINS_PER_TRACK,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_text_belongs_to_a_parameter_and_every_engine_has_one() {
        for plugin in BUILTIN_PLUGINS {
            let highest = plugin.params.iter().map(|p| p.param_id).max().unwrap_or(0);
            for id in 0..=highest + 8 {
                let help = param_help(&plugin.uri, id);
                if let Some(help) = help {
                    assert!(plugin.param_by_id(id).is_some(), "{} {id}", plugin.uri);
                    assert!(!help.is_empty() && !help.ends_with('.') && !help.contains('\n'));
                }
            }
            for choice in plugin.params.iter().filter(|p| p.unit == ParamUnit::Enum) {
                let help = param_help(&plugin.uri, choice.param_id);
                assert!(help.is_some(), "{} {}", plugin.uri, choice.key);
            }
        }
        let synth = find_builtin(URI_BUILTIN_SYNTH).unwrap();
        let engine = synth.param_by_id(synth_params::ENGINE).unwrap();
        assert_eq!(engine.enum_labels.len(), SYNTH_ENGINES.len());
        assert_eq!(engine.enum_label(1.0), Some("FM"));
        assert!(SYNTH_ENGINES[1].harmonics.contains("ratio"));
    }
}
