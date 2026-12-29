//! Shapes of automation between two points, as compiled and evaluated (ADR 0012).

use daw_dsp::eval_automation_lane;
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::{
    AutomationCurve, AutomationPoint, AutomationTarget, EntityId, FiniteF32, SongState,
};

fn song() -> SongState {
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/golden/unity_passthrough.song.json"
    );
    serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap()
}

#[test]
fn every_curve_reaches_its_points_and_bends_its_own_way() {
    let mut middles = Vec::new();
    for curve in AutomationCurve::ALL {
        let mut song = song();
        let target = AutomationTarget::TrackGain(song.meta.master_track_id);
        song.automation_points.clear();
        for (n, tick, value) in [(1, 0, -20.0), (2, 3_840, 0.0)] {
            let point = AutomationPoint {
                target,
                tick,
                value: FiniteF32::new(value).unwrap(),
                curve,
                deleted: false,
            };
            song.automation_points
                .insert(EntityId::from_bytes([n; 16]), point);
        }
        let mut graph = CompiledGraph::new_boxed();
        compile_into(&song, CompileOptions::default(), &mut graph);
        let lane = &graph.automation_lanes()[0];
        let end = graph.lane_points(lane)[1].sample_frame;
        let at = |sample| eval_automation_lane(&graph, lane, sample).unwrap();
        assert_eq!(at(0), -20.0);
        assert_eq!(at(end), 0.0);
        let values: Vec<f32> = (0..=64).map(|i| at(end * i / 64)).collect();
        assert!(values.is_sorted(), "{curve:?}");
        middles.push(at(end / 2));
        if curve != AutomationCurve::Step {
            assert!(at(end - 1) > -0.01, "{curve:?} jumps at the end");
        }
    }
    assert_eq!(middles, [-10.0, -20.0, -17.5, -2.5, -10.0]);
}
