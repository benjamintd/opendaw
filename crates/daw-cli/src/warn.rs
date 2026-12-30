//! What `diff` and `push` say about an edit beyond its writes (PRD 0017 §3.6).

use crate::output::safe;
use daw_crdt::BatchWarning;
use daw_model::{EntityId, SongState, TempoEvent};

pub fn warning(code: &str, message: String) -> BatchWarning {
    BatchWarning {
        code: code.to_string(),
        path: String::new(),
        message,
    }
}

pub fn lines(warnings: &[BatchWarning]) -> impl Iterator<Item = String> + '_ {
    warnings.iter().map(|w| {
        let at = if w.path.is_empty() { "" } else { ": " };
        format!("warning: {}{at}{}", safe(&w.path), safe(&w.message))
    })
}

/// New or moved tempo events on a tick that has one, as `(label, problem)`. Songs that already
/// have two on one tick stay editable.
pub fn duplicate_tempo_ticks(base: &SongState, wanted: &SongState) -> Vec<(String, String)> {
    let is_new = |id: &EntityId, e: &TempoEvent| {
        base.tempo_events
            .get(id)
            .is_none_or(|old| old.tick != e.tick)
    };
    let mut out = Vec::new();
    for (id, event) in wanted.tempo_events.iter().filter(|(id, e)| is_new(id, e)) {
        let same_tick =
            |(other, e): &(&EntityId, &TempoEvent)| *other != id && e.tick == event.tick;
        // One that was there before is the one to name. Of two new ones, only one is at fault.
        let others = || wanted.tempo_events.iter().filter(same_tick);
        let there = others().find(|(other, e)| !is_new(other, e));
        if let Some((other, e)) = there.or_else(|| others().find(|(other, _)| *other < id)) {
            let problem = format!(
                "tick {} already has tempo event {other} with {} BPM; change that one, or use another tick",
                e.tick,
                f64::from(e.bpm_milli) / 1_000.0
            );
            let bpm = f64::from(event.bpm_milli) / 1_000.0;
            out.push((format!("tempo event with {bpm} BPM"), problem));
        }
    }
    out
}
