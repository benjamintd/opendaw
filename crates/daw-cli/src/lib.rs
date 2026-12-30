//! `daw`: stateless agent CLI (ADR 0005). TOML workspace projection, HTTP sync, audio import,
//! headless rendering and telemetry. Every command supports `--json` and exits `0..=4`.

pub mod audio;
pub mod chunks;
pub mod cli;
pub mod diff;
pub mod duplicate;
pub mod error;
pub mod fsio;
pub mod groove;
pub mod group;
pub mod http;
pub mod import;
pub mod inspect;
pub mod midi;
pub mod output;
pub mod parse;
pub mod patch;
pub mod preset;
pub mod project;
pub mod shorthand;
pub mod summary;
pub mod sync;
pub mod telemetry;
pub mod timing;
pub mod warn;
pub mod workspace;
