//! Command line surface, output envelope and exit codes (ADR 0005 §2.3.B, §2.3.D).

use crate::audio::{self, RangeArg, StemTap, WavFormat};
use crate::chunks::ChunkStore;
use crate::duplicate::{DuplicateArgs, duplicate};
use crate::error::{CliError, Result};
use crate::import::{ImportArgs, ImportAt, import, truncate_bytes};
use crate::inspect::{Topic, inspect};
use crate::midi::{self, MidiImportArgs};
use crate::output::{Output, safe};
use crate::parse::find_track;
use crate::patch;
use crate::groove;
use crate::preset::{self, ApplyArgs};
use crate::project;
use crate::sync::{self, PullArgs};
use crate::telemetry::{self, Meters};
use crate::timing::{self, QuantizeArgs};
use crate::workspace::{Config, Workspace, require_root};
use clap::error::ErrorKind;
use clap::{Args, Parser, Subcommand, ValueEnum};
use daw_dsp::TrackTap;
use daw_model::SongState;
use daw_model::drum_kit::pad_by_key;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_STRING_BYTES};
use serde_json::{Value, json};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Edit, render and measure a song as TOML files.
///
/// Exit codes: 0 ok, 1 network or I/O, 2 validation, usage or dirty workspace,
/// 3 authentication, 4 missing or corrupt audio.
#[derive(Debug, Parser)]
#[command(name = "daw", version)]
struct Cli {
    /// Print one JSON object: {"ok":true,"data":...} or {"ok":false,"error":...}
    #[arg(long, global = true)]
    json: bool,
    /// Run as if started in this directory
    #[arg(short = 'C', long = "workspace", global = true, value_name = "DIR")]
    workspace: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Fetch the song and rewrite the TOML files
    Pull {
        /// Required the first time
        song_id: Option<String>,
        /// Server base URL; required the first time
        #[arg(long)]
        server: Option<String>,
        /// Also download the audio of every active clip
        #[arg(long)]
        with_audio: bool,
        /// Discard local edits
        #[arg(long)]
        force: bool,
    },
    /// Summarize local edits per track, and list the cell writes
    ///
    /// The text lists the writes of a small edit; --json always has all of them.
    Diff {
        /// List every cell write, also of a big edit
        #[arg(long)]
        cells: bool,
    },
    /// Commit all local edits as one batch
    Push {
        /// History label
        #[arg(short = 'm', long = "message", value_name = "LABEL")]
        message: String,
    },
    /// List committed batches, newest first
    History {
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },
    /// Undo one committed batch, then pull
    Revert {
        batch_id: String,
        #[arg(short = 'm', long = "message", value_name = "LABEL")]
        message: Option<String>,
        /// Discard local edits
        #[arg(long)]
        force: bool,
    },
    /// Place a WAV, FLAC or MIDI file as a clip
    ///
    /// The audio is uploaded right away. Without --track, a MIDI file gets a new track for each of
    /// its tracks that has notes. If the song has no clips yet, it also takes the file's tempo and
    /// time signature.
    Import {
        file: PathBuf,
        /// Track name or id; needed for audio
        #[arg(long)]
        track: Option<String>,
        #[command(flatten)]
        at: AtArgs,
        #[command(flatten)]
        push: PushArgs,
    },
    /// Copy bars to another place: clips with their notes, and automation
    ///
    /// The copy sounds like the original, and the rest of the song stays as it is. Clips that
    /// cross an edge of the range are cut in the copy. If clips or automation are in the way at
    /// the destination, nothing changes and the error names them. Tempo changes are not copied.
    Duplicate {
        /// Bars to copy, 1-based and end-exclusive, e.g. 33..49 for 16 bars
        #[arg(long, value_name = "A..B", value_parser = parse_bars)]
        bars: (u64, u64),
        /// 1-based bar where the copy starts
        #[arg(long, value_name = "BAR", value_parser = clap::value_parser!(u64).range(1..))]
        to: u64,
        /// Semitones for the notes of the copy, except on drum tracks
        #[arg(long, value_name = "SEMITONES", default_value_t = 0, allow_negative_numbers = true,
            value_parser = clap::value_parser!(i32).range(-127..=127))]
        transpose: i32,
        /// Only this track (name or id); repeat it for more. All tracks by default
        #[arg(long, value_name = "TRACK")]
        track: Vec<String>,
        #[command(flatten)]
        push: PushArgs,
    },
    /// Describe the song, a track, the plugins or any diagnostics
    Inspect {
        #[command(subcommand)]
        topic: Option<InspectTopic>,
    },
    /// List the factory presets, or load one into a plugin
    Preset {
        #[command(subcommand)]
        action: PresetAction,
    },
    /// List the factory patches (an instrument with its effects), or load one onto a track
    Patch {
        #[command(subcommand)]
        action: PatchAction,
    },
    /// List grooves, choose one for a track or the project, or write it into the notes
    Groove {
        #[command(subcommand)]
        action: GrooveAction,
    },
    /// Write the notes of the song, a track or a clip to a MIDI file
    ///
    /// The song has what plays: muted clips and tracks are left out.
    ExportMidi {
        #[arg(long, value_name = "PATH")]
        out: PathBuf,
        /// Only this instrument track (name or id)
        #[arg(long, conflicts_with = "clip")]
        track: Option<String>,
        /// Only this clip (id), from its start
        #[arg(long, value_name = "ID")]
        clip: Option<String>,
        #[command(flatten)]
        source: SourceArgs,
    },
    /// Render to WAV and print the SHA-256 of the samples
    Render {
        #[command(flatten)]
        range: RangeArgs,
        /// Output file; optional with --json
        #[arg(long, value_name = "PATH", conflicts_with = "stems")]
        out: Option<PathBuf>,
        /// Only this track's post-fader stem (name or id)
        #[arg(long, conflicts_with = "stems")]
        track: Option<String>,
        /// Write mix.wav and every audible track stem into this directory
        #[arg(long, value_name = "DIR", conflicts_with_all = ["out", "track"])]
        stems: Option<PathBuf>,
        #[arg(long, value_enum, default_value = "wav24")]
        format: WavFormat,
        #[command(flatten)]
        source: SourceArgs,
        #[command(flatten)]
        cache: CacheArgs,
    },
    /// Measure loudness, spectrum and stereo image
    Analyze {
        #[command(flatten)]
        range: RangeArgs,
        #[command(flatten)]
        source: SourceArgs,
        /// Also measure every track after its fader
        #[arg(long)]
        per_track: bool,
        #[command(flatten)]
        cache: CacheArgs,
    },
    /// Measure synced and local versions and their difference (local - synced)
    Compare {
        #[command(flatten)]
        range: RangeArgs,
        #[arg(long)]
        per_track: bool,
        #[command(flatten)]
        cache: CacheArgs,
    },
    /// List a clip's transients and their distance to the grid
    DetectOnsets {
        /// Clip id
        #[arg(long)]
        clip: String,
        /// 1/4, 1/8, 1/16, 1/32, 1/8t or 1/16t
        #[arg(long)]
        grid: String,
        #[command(flatten)]
        cache: CacheArgs,
    },
    /// Slice a clip at its transients and move the slices onto the grid
    Quantize {
        /// Clip id
        #[arg(long)]
        clip: String,
        #[arg(long, value_enum)]
        mode: QuantizeMode,
        /// 1/4, 1/8, 1/16, 1/32, 1/8t or 1/16t
        #[arg(long)]
        grid: String,
        /// Percent; 50 is straight
        #[arg(long, default_value_t = 50, value_parser = clap::value_parser!(u16).range(50..=75))]
        swing: u16,
        /// Percent
        #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(u16).range(0..=100))]
        strength: u16,
        #[arg(long, default_value_t = 10, value_parser = clap::value_parser!(u32).range(0..=50))]
        crossfade_ms: u32,
        #[command(flatten)]
        push: PushArgs,
        #[command(flatten)]
        cache: CacheArgs,
    },
}

#[derive(Debug, Subcommand)]
enum InspectTopic {
    /// Tempo, length and track list (default)
    Song,
    /// Clips, plugins, sends and automation of one track (name or id)
    Track { track: String },
    /// Available plugins with their parameters, and instances in the song
    Plugins,
    /// Problems the compiler works around
    Diagnostics,
}

#[derive(Debug, Subcommand)]
enum PresetAction {
    /// All presets, or those of one plugin
    List {
        /// e.g. synth
        #[arg(long)]
        plugin: Option<String>,
    },
    /// Load a preset into the track's plugin of that kind, or add one
    Apply {
        /// Preset name, e.g. "FM E-Piano"
        name: String,
        /// Track name or id
        #[arg(long)]
        track: String,
        /// e.g. synth; needed when several plugins have a preset of that name
        #[arg(long)]
        plugin: Option<String>,
        /// Needed when the track has several plugins of that kind
        #[arg(long)]
        plugin_id: Option<String>,
        #[command(flatten)]
        push: PushArgs,
    },
}

#[derive(Debug, Subcommand)]
enum PatchAction {
    /// All patches, or those of one category
    List {
        /// e.g. Keys
        #[arg(long)]
        category: Option<String>,
    },
    /// Put a patch in place of the instrument and all effects of a track
    Apply {
        /// Patch name, e.g. "Dusty Lo-Fi Rhodes"
        name: String,
        /// Track name or id
        #[arg(long)]
        track: String,
        #[command(flatten)]
        push: PushArgs,
    },
}

#[derive(Debug, Subcommand)]
enum GrooveAction {
    /// The song's grooves and the factory grooves
    List,
    /// Set the groove of a track or the project; copies a factory groove into the song
    #[command(group(clap::ArgGroup::new("target").required(true)))]
    Apply {
        /// Name or id, "none" for straight, or "inherit" for a track that follows the project
        name: String,
        /// Track name or id
        #[arg(long, group = "target")]
        track: Option<String>,
        /// All tracks that inherit
        #[arg(long, group = "target")]
        project: bool,
        #[command(flatten)]
        push: PushArgs,
    },
    /// Write the groove into the notes of a track, which then sounds the same without one
    Commit {
        /// Track name or id
        #[arg(long)]
        track: String,
        #[command(flatten)]
        push: PushArgs,
    },
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum QuantizeMode {
    Slice,
}

#[derive(Debug, Args)]
#[group(required = true, multiple = false)]
struct AtArgs {
    #[arg(long, value_name = "TICK")]
    at_ticks: Option<u64>,
    #[arg(long, value_name = "SAMPLE")]
    at_samples: Option<u64>,
    /// 1-based bar number
    #[arg(long, value_name = "BAR")]
    at_bar: Option<u32>,
    /// Pad of the track's drum machine, such as kick or snare, instead of a place in the song
    #[arg(long, value_name = "PAD", value_parser = parse_pad)]
    pad: Option<usize>,
}

fn parse_pad(s: &str) -> std::result::Result<usize, String> {
    pad_by_key(s).ok_or_else(|| format!("use one of {}", project::pad_keys()))
}

#[derive(Debug, Args)]
struct PushArgs {
    /// Push all local edits right away
    #[arg(long)]
    push: bool,
    /// History label for --push
    #[arg(short = 'm', long = "message", value_name = "LABEL", requires = "push")]
    message: Option<String>,
}

impl PushArgs {
    fn label(&self, fallback: &str) -> Option<String> {
        let fallback = || truncate_bytes(&safe(fallback), MAX_STRING_BYTES).to_string();
        self.push
            .then(|| self.message.clone().unwrap_or_else(fallback))
    }
}

/// Half-open ranges; the whole song by default.
#[derive(Debug, Args)]
#[group(multiple = false)]
struct RangeArgs {
    /// Bars, 1-based and end-exclusive, e.g. 1..5 for the first four
    #[arg(long, value_name = "A..B", value_parser = parse_bars)]
    bars: Option<(u64, u64)>,
    #[arg(long, value_name = "A..B", value_parser = parse_seconds)]
    seconds: Option<(f64, f64)>,
    #[arg(long, value_name = "A..B", value_parser = parse_uints)]
    samples: Option<(u64, u64)>,
    /// Arrangement section name defined by a marker in song.toml
    #[arg(long, value_name = "NAME")]
    section: Option<String>,
}

impl RangeArgs {
    fn get(&self) -> Option<RangeArg> {
        self.bars
            .map(|(a, b)| RangeArg::Bars(a, b))
            .or_else(|| self.seconds.map(|(a, b)| RangeArg::Seconds(a, b)))
            .or_else(|| self.samples.map(|(a, b)| RangeArg::Samples(a, b)))
            .or_else(|| self.section.clone().map(RangeArg::Section))
    }
}

#[derive(Debug, Args)]
#[group(multiple = false)]
struct SourceArgs {
    /// Use the workspace including uncommitted edits (default)
    #[arg(long)]
    local: bool,
    /// Use the song as last synced
    #[arg(long)]
    synced: bool,
}

impl SourceArgs {
    fn name(&self) -> &'static str {
        if self.synced { "synced" } else { "local" }
    }
}

#[derive(Debug, Args)]
struct CacheArgs {
    /// Never download audio; fail if it is not cached
    #[arg(long)]
    offline: bool,
}

fn split_range(s: &str) -> std::result::Result<(&str, &str), String> {
    s.split_once("..")
        .ok_or_else(|| "expected <start>..<end>".to_string())
}

fn parse_uints(s: &str) -> std::result::Result<(u64, u64), String> {
    let (a, b) = split_range(s)?;
    let number = |x: &str| {
        x.parse::<u64>()
            .map_err(|_| format!("{x:?} is not a whole number"))
    };
    let (a, b) = (number(a)?, number(b)?);
    if b > a {
        Ok((a, b))
    } else {
        Err("the end must be greater than the start".to_string())
    }
}

fn parse_bars(s: &str) -> std::result::Result<(u64, u64), String> {
    match parse_uints(s)? {
        (0, _) => Err("bars are numbered from 1".to_string()),
        range => Ok(range),
    }
}

fn parse_seconds(s: &str) -> std::result::Result<(f64, f64), String> {
    let (a, b) = split_range(s)?;
    let number = |x: &str| {
        x.parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .ok_or_else(|| format!("{x:?} is not a non-negative number"))
    };
    let (a, b) = (number(a)?, number(b)?);
    if b > a {
        Ok((a, b))
    } else {
        Err("the end must be greater than the start".to_string())
    }
}

/// Runs the CLI and returns its exit code. `args[0]` is the program name.
pub fn main_with_args(args: Vec<OsString>) -> u8 {
    // clap cannot tell us about --json when parsing failed.
    let wants_json = args
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| a == "--json");
    let result = match Cli::try_parse_from(&args) {
        Ok(cli) => run(&cli),
        Err(e) if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) => {
            let text = e.render().to_string();
            Ok(Output::new(json!({ "text": text }), text.trim_end()))
        }
        Err(e) => {
            let text = e.render().to_string();
            Err(CliError::invalid(
                "usage",
                text.trim_end().trim_start_matches("error: "),
            ))
        }
    };
    let (code, line, to_stdout) = match &result {
        Ok(output) if wants_json => {
            let envelope = json!({ "ok": true, "data": output.data });
            (0, envelope.to_string(), true)
        }
        Ok(output) => (0, output.text.trim_end().to_string(), true),
        Err(e) if wants_json => (e.exit as u8, e.envelope().to_string(), true),
        Err(e) => (
            e.exit as u8,
            format!("error: {}", escape_lines(&e.message)),
            false,
        ),
    };
    let written = if to_stdout {
        writeln!(std::io::stdout().lock(), "{line}")
    } else {
        writeln!(std::io::stderr().lock(), "{line}")
    };
    match written {
        // A closed pipe (`daw history | head`) is not a failure.
        Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe && code == 0 => 1,
        _ => code,
    }
}

/// Keeps line breaks (clap and TOML errors use them) but no other control characters.
fn escape_lines(s: &str) -> String {
    s.lines().map(safe).collect::<Vec<_>>().join("\n")
}

fn run(cli: &Cli) -> Result<Output> {
    let start = match &cli.workspace {
        Some(dir) => dir.clone(),
        None => PathBuf::from("."),
    };
    let start = start
        .canonicalize()
        .map_err(|e| CliError::io(&format!("cannot open directory {}", start.display()), &e))?;
    let start = start.as_path();
    match &cli.command {
        Command::Pull {
            song_id,
            server,
            with_audio,
            force,
        } => sync::pull(
            start,
            &PullArgs {
                song_id: song_id.as_deref(),
                server: server.as_deref(),
                with_audio: *with_audio,
                force: *force,
            },
        ),
        Command::Diff { cells } => sync::show_diff(start, *cells),
        Command::Push { message } => sync::push(start, message),
        Command::History { limit } => sync::history(start, *limit),
        Command::Revert {
            batch_id,
            message,
            force,
        } => sync::revert(start, batch_id, message.as_deref(), *force),
        Command::Import {
            file,
            track,
            at,
            push,
        } => {
            let at = match (at.pad, at.at_ticks, at.at_samples, at.at_bar) {
                (Some(pad), ..) => ImportAt::Pad(pad),
                (_, Some(t), ..) => ImportAt::Ticks(t),
                (_, _, Some(s), _) => ImportAt::Samples(s),
                (_, _, _, bar) => ImportAt::Bar(u64::from(bar.unwrap_or(0))),
            };
            let name = file.file_name().unwrap_or_default().to_string_lossy();
            let label = push.label(&format!("Import {name}"));
            if midi::is_midi(file) {
                return midi::import(
                    start,
                    &MidiImportArgs {
                        file,
                        track: track.as_deref(),
                        at,
                        push: label.as_deref(),
                    },
                );
            }
            let track = track
                .as_deref()
                .ok_or_else(|| CliError::invalid("usage", "audio needs --track"))?;
            import(
                start,
                &ImportArgs {
                    file,
                    track,
                    at,
                    push: label.as_deref(),
                },
            )
        }
        Command::Duplicate {
            bars,
            to,
            transpose,
            track,
            push,
        } => {
            let label = push.label(&format!("Copy bars {}..{} to {to}", bars.0, bars.1));
            duplicate(
                start,
                &DuplicateArgs {
                    bars: *bars,
                    to_bar: *to,
                    transpose: *transpose,
                    tracks: track,
                    push: label.as_deref(),
                },
            )
        }
        Command::Inspect { topic } => inspect(
            start,
            &match topic {
                None | Some(InspectTopic::Song) => Topic::Song,
                Some(InspectTopic::Track { track }) => Topic::Track(track),
                Some(InspectTopic::Plugins) => Topic::Plugins,
                Some(InspectTopic::Diagnostics) => Topic::Diagnostics,
            },
        ),
        Command::Preset {
            action: PresetAction::List { plugin },
        } => preset::list(plugin.as_deref()),
        Command::Preset {
            action:
                PresetAction::Apply {
                    name,
                    track,
                    plugin,
                    plugin_id,
                    push,
                },
        } => {
            let label = push.label(&format!("Preset {name}"));
            preset::apply(
                start,
                &ApplyArgs {
                    name,
                    track,
                    plugin: plugin.as_deref(),
                    plugin_id: plugin_id.as_deref(),
                    push: label.as_deref(),
                },
            )
        }
        Command::Patch {
            action: PatchAction::List { category },
        } => patch::list(category.as_deref()),
        Command::Patch {
            action: PatchAction::Apply { name, track, push },
        } => {
            let label = push.label(&format!("Patch {name}"));
            let push = label.as_deref();
            patch::apply(start, &patch::ApplyArgs { name, track, push })
        }
        Command::Groove { action } => match action {
            GrooveAction::List => groove::list(start),
            GrooveAction::Apply {
                name, track, push, ..
            } => {
                let label = push.label(&format!("Groove {name}"));
                groove::apply(start, name, track.as_deref(), label.as_deref())
            }
            GrooveAction::Commit { track, push } => {
                let label = push.label("Commit groove");
                groove::commit(start, track, label.as_deref())
            }
        },
        Command::ExportMidi {
            out,
            track,
            clip,
            source,
        } => {
            let states = States::load(start)?;
            let (track, clip) = (track.as_deref(), clip.as_deref());
            midi::export(states.pick(source), track, clip, out, source.name())
        }
        Command::Render {
            range,
            out,
            track,
            stems,
            format,
            source,
            cache,
        } => {
            if out.is_none() && stems.is_none() && !cli.json {
                return Err(CliError::invalid(
                    "usage",
                    "render needs --out, --stems or --json",
                ));
            }
            let states = States::load(start)?;
            let range = range.get();
            if let Some(stems_dir) = stems.as_deref() {
                render_stems(
                    &states,
                    range.as_ref(),
                    stems_dir,
                    *format,
                    source,
                    cache.offline,
                )
            } else {
                render(
                    &states,
                    range.as_ref(),
                    out.as_deref(),
                    track.as_deref(),
                    *format,
                    source,
                    cache.offline,
                )
            }
        }
        Command::Analyze {
            range,
            source,
            per_track,
            cache,
        } => {
            let states = States::load(start)?;
            let store = ChunkStore::new(&states.config, cache.offline)?;
            let state = states.pick(source);
            let end = audio::song_end(state);
            let range = range.get();
            let mut data = states.measure(state, state, range.as_ref(), end, *per_track, &store)?;
            data["source"] = json!(source.name());
            Ok(Output::tree(data))
        }
        Command::Compare {
            range,
            per_track,
            cache,
        } => {
            let states = States::load(start)?;
            let store = ChunkStore::new(&states.config, cache.offline)?;
            // One default range, so deleting the last clip still compares like with like.
            let end = audio::song_end(&states.synced).max(audio::song_end(&states.local));
            let range = range.get();
            // Resolve `--section` from `local` so newly edited/added markers work in compare.
            let measure = |state| {
                states.measure(
                    state,
                    &states.local,
                    range.as_ref(),
                    end,
                    *per_track,
                    &store,
                )
            };
            let synced = measure(&states.synced)?;
            let local = measure(&states.local)?;
            let delta = telemetry::delta(&synced, &local);
            let mut text = String::from("local - synced\n");
            crate::output::write_tree(&mut text, &delta, 1);
            let data = json!({
                "uncommitted_writes": states.write_count,
                "synced": synced,
                "local": local,
                "delta": delta,
            });
            Ok(Output::new(data, text))
        }
        Command::DetectOnsets { clip, grid, cache } => {
            timing::detect(start, clip, grid, cache.offline)
        }
        Command::Quantize {
            clip,
            mode: QuantizeMode::Slice,
            grid,
            swing,
            strength,
            crossfade_ms,
            push,
            cache,
        } => {
            let label = push.label(&format!("Quantize to {grid}"));
            timing::quantize(
                start,
                &QuantizeArgs {
                    clip,
                    grid,
                    swing: *swing,
                    strength: *strength,
                    crossfade_ms: *crossfade_ms,
                    push: label.as_deref(),
                    offline: cache.offline,
                },
            )
        }
    }
}

/// Synced and speculative states, loaded under a shared lock that is released before the
/// slow rendering starts.
struct States {
    config: Config,
    synced: SongState,
    local: SongState,
    write_count: usize,
}

impl States {
    fn load(start: &Path) -> Result<Self> {
        let root = require_root(start)?;
        let _lock = Workspace::lock(&root, false)?;
        let ws = Workspace::load(&root)?;
        let plan = ws.plan()?;
        Ok(Self {
            config: ws.config,
            write_count: plan.writes.len(),
            synced: plan.base,
            local: plan.desired,
        })
    }

    fn pick(&self, source: &SourceArgs) -> &SongState {
        debug_assert!(!(source.local && source.synced));
        if source.synced {
            &self.synced
        } else {
            &self.local
        }
    }

    fn measure(
        &self,
        state: &SongState,
        marker_state: &SongState,
        range: Option<&RangeArg>,
        default_end: u64,
        per_track: bool,
        store: &ChunkStore,
    ) -> Result<Value> {
        let range = audio::resolve_range_with_markers(state, marker_state, range, default_end)?;
        let mut meters = per_track.then(Meters::default);
        let tap = meters.as_mut().map(|m| m as &mut dyn TrackTap);
        let rendered = audio::render(state, Some(&self.synced), range, store, tap)?;
        Ok(telemetry::report(state, &rendered, meters.as_ref()))
    }
}

fn format_name(format: WavFormat) -> &'static str {
    match format {
        WavFormat::Wav16 => "wav16",
        WavFormat::Wav24 => "wav24",
        WavFormat::Wavf32 => "wavf32",
    }
}

fn render(
    states: &States,
    range: Option<&RangeArg>,
    out: Option<&Path>,
    track: Option<&str>,
    format: WavFormat,
    source: &SourceArgs,
    offline: bool,
) -> Result<Output> {
    let store = ChunkStore::new(&states.config, offline)?;
    let state = states.pick(source);
    let mut stem = match track {
        None => None,
        Some(name) => Some(StemTap {
            track_id: find_track(name, &project::view(state).tracks)?,
            left: Vec::new(),
            right: Vec::new(),
        }),
    };
    let range = audio::resolve_range(state, range, audio::song_end(state))?;
    let forced_state = stem
        .as_ref()
        .map(|s| daw_dsp::force_track_audible(state, s.track_id));
    let render_state = forced_state.as_ref().unwrap_or(state);
    let tap = stem.as_mut().map(|s| s as &mut dyn TrackTap);
    let rendered = audio::render(render_state, Some(&states.synced), range, &store, tap)?;
    let frames = (rendered.end - rendered.start) as usize;
    let track_id = stem.as_ref().map(|s| s.track_id);
    let (left, right) = match stem {
        // A track the compiler left out (e.g. past MAX_TRACKS) is never tapped: silence.
        Some(mut s) => {
            s.left.resize(frames, 0.0);
            s.right.resize(frames, 0.0);
            (s.left, s.right)
        }
        None => (rendered.audio.left, rendered.audio.right),
    };
    let sha256 = audio::render_sha256(&left, &right);
    if let Some(path) = out {
        audio::write_wav(path, format, &left, &right)?;
    }
    let data = json!({
        "source": source.name(),
        "track_id": track_id,
        "start_sample": rendered.start,
        "end_sample": rendered.end,
        "sample_rate_hz": CANONICAL_SAMPLE_RATE_HZ,
        "render_sha256": sha256,
        "nan_guard_faults": rendered.audio.nan_guard_faults,
        "pdc_master_latency": rendered.pdc_master_latency,
        "chunks_downloaded": rendered.chunks_downloaded,
        "compile_diagnostics": rendered.diagnostics,
        "out": out.map(|p| p.display().to_string()),
        "format": out.map(|_| format_name(format)),
    });
    let mut text = format!(
        "Rendered {:.2} s ({sha256})",
        frames as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ)
    );
    if let Some(path) = out {
        text.push_str(&format!(" to {}", safe(&path.display().to_string())));
    }
    for d in &rendered.diagnostics {
        text.push_str(&format!("\nwarning: {}", safe(&d.message)));
    }
    Ok(Output::new(data, text))
}

fn render_stems(
    states: &States,
    range: Option<&RangeArg>,
    dir: &Path,
    format: WavFormat,
    source: &SourceArgs,
    offline: bool,
) -> Result<Output> {
    let store = ChunkStore::new(&states.config, offline)?;
    let state = states.pick(source);
    let range = audio::resolve_range(state, range, audio::song_end(state))?;
    let rendered = audio::render_stems(state, Some(&states.synced), range, dir, format, &store)?;
    let frames = (rendered.end - rendered.start) as usize;
    let data = json!({
        "source": source.name(),
        "stems_dir": dir.display().to_string(),
        "format": format_name(format),
        "start_sample": rendered.start,
        "end_sample": rendered.end,
        "sample_rate_hz": CANONICAL_SAMPLE_RATE_HZ,
        "nan_guard_faults": rendered.nan_guard_faults,
        "pdc_master_latency": rendered.pdc_master_latency,
        "chunks_downloaded": rendered.chunks_downloaded,
        "clipping_stems": rendered.clipping_stems,
        "sends_to_master": rendered.sends_to_master,
        "compile_diagnostics": rendered.diagnostics,
        "files": rendered.files,
    });
    let mut text = format!(
        "Rendered {} files ({:.2} s) to {}",
        rendered.files.len(),
        frames as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ),
        safe(&dir.display().to_string()),
    );
    if rendered.clipping_stems == 1 {
        text.push_str("\nwarning: 1 stem clips");
    } else if rendered.clipping_stems > 1 {
        text.push_str(&format!(
            "\nwarning: {} stems clip",
            rendered.clipping_stems
        ));
    }
    if rendered.sends_to_master {
        text.push_str("\nwarning: Sends to Master not in stems");
    }
    for d in &rendered.diagnostics {
        text.push_str(&format!("\nwarning: {}", safe(&d.message)));
    }
    Ok(Output::new(data, text))
}

#[cfg(test)]
mod tests {
    use super::Cli;
    use clap::CommandFactory;
    use std::collections::BTreeSet;

    /// Agents that only have the site learn the commands from there.
    #[test]
    fn the_site_documents_every_command_and_no_other() {
        let page = include_str!("../../../workers/sync-server/src/llms.ts").replace("\\`", "`");
        let documented: BTreeSet<&str> = page
            .match_indices("`daw ")
            .filter_map(|(at, start)| {
                page[at + start.len()..]
                    .split(|c: char| !c.is_ascii_lowercase() && c != '-')
                    .next()
            })
            .filter(|name| !name.is_empty())
            .collect();
        let cli = Cli::command();
        let commands: BTreeSet<&str> = cli.get_subcommands().map(|c| c.get_name()).collect();
        assert_eq!(documented, commands);
    }
}
