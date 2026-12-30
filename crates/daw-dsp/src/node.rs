//! Internal zero-alloc `DspNode` trait (ADR 0004 §2.2), per-quantum parameter smoother,
//! and feature-gated `FixedLatency64Node` test plugin.

use crate::instruments::NoteEvent;
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::plugins::PluginDescriptor;

/// Zero-allocation stereo DSP processing node running at `CANONICAL_SAMPLE_RATE_HZ = 48_000`.
pub trait DspNode: Send {
    /// Returns descriptor by borrowed reference. Callers read latency strictly from
    /// `self.descriptor().latency_samples`.
    fn descriptor(&self) -> &PluginDescriptor;

    /// Clears internal DSP histories (biquads, delay/FDN lines, compressor envelopes)
    /// while PRESERVING current parameter targets.
    fn reset(&mut self);

    /// Sets target parameter value (smoothed across the next 128-sample quantum).
    /// MUST ignore non-finite values and unknown `param_id`s, and clamp to `[min, max]`.
    fn set_param(&mut self, param_id: u32, value: f32);

    /// Sets parameter immediately without smoothing ramp (used on initial hydration,
    /// seeks, and post-reset un-bypass so renders/seeks never emit a 2.67 ms chirp).
    fn set_param_immediate(&mut self, param_id: u32, value: f32);

    /// Starts or ends a note `offset` samples into the next processed quantum. Effects ignore it.
    fn note_event(&mut self, _offset: u8, _event: NoteEvent) {}

    /// The song's tempo in the next quantum, and where it starts in quarter notes while the song
    /// plays. Called before every quantum. Only nodes with a synced time or rate need it.
    fn set_tempo(&mut self, _bpm: f32, _beat: Option<f64>) {}

    /// Processes one fixed 128-sample stereo quantum in-place with zero heap allocations.
    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    );

    /// The same with another signal for the detector, aligned with the input. Nodes without a
    /// detector ignore it.
    fn process_stereo_sidechain(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
        _sc_left: &[f32; RENDER_QUANTUM_SAMPLES],
        _sc_right: &[f32; RENDER_QUANTUM_SAMPLES],
    ) {
        self.process_stereo(left, right);
    }
}

/// Linear 128-sample per-quantum parameter smoother.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct SmoothedParam {
    pub current: f32,
    pub target: f32,
}

impl SmoothedParam {
    pub const fn new(value: f32) -> Self {
        Self {
            current: value,
            target: value,
        }
    }

    #[inline]
    pub fn set_target(&mut self, value: f32) {
        self.target = value;
    }

    #[inline]
    pub fn set_immediate(&mut self, value: f32) {
        self.current = value;
        self.target = value;
    }

    #[inline]
    pub fn set(&mut self, value: f32, immediate: bool) {
        self.target = value;
        if immediate {
            self.current = value;
        }
    }

    /// Starts at the default of a parameter in `descriptor`.
    pub(crate) fn default_of(descriptor: &PluginDescriptor, param_id: u32) -> Self {
        Self::new(descriptor.param_by_id(param_id).map_or(0.0, |p| p.default))
    }

    #[inline]
    pub fn is_ramping(&self) -> bool {
        self.current != self.target
    }

    #[inline]
    pub fn step_per_sample(&self) -> f32 {
        (self.target - self.current) * (1.0 / RENDER_QUANTUM_SAMPLES as f32)
    }

    #[inline]
    pub fn finish_block(&mut self) {
        self.current = self.target;
    }
}

/// `value` within the range of the parameter, or `None` if either is not usable.
pub(crate) fn clamp_param(descriptor: &PluginDescriptor, param_id: u32, value: f32) -> Option<f32> {
    let param = descriptor.param_by_id(param_id)?;
    value.is_finite().then(|| value.clamp(param.min, param.max))
}

/// The choice that an enum parameter is nearest to, as automation can pass between them.
pub(crate) fn enum_choice(value: f32) -> u32 {
    (value + 0.5) as u32
}

/// The whole number that a value with a sign is nearest to.
pub(crate) fn whole(value: f32) -> i32 {
    libm::floorf(value + 0.5) as i32
}

/// Feature-gated exact 64-sample stereo delay plugin (`daw://test/fixed_latency_64`)
/// used to verify multi-tap PDC alignment in `pdc_parallel_bus` (ADR 0006 Pillar 3.3).
#[cfg(feature = "test-plugins")]
pub mod test_plugins {
    use super::DspNode;
    use daw_graph::URI_TEST_FIXED_LATENCY_64;
    use daw_model::limits::RENDER_QUANTUM_SAMPLES;
    use daw_model::plugins::{PluginCategory, PluginDescriptor};
    use std::borrow::Cow;

    pub const FIXED_LATENCY_64_SAMPLES: usize = 64;

    pub const DESCRIPTOR_FIXED_LATENCY_64: PluginDescriptor = PluginDescriptor {
        uri: Cow::Borrowed(URI_TEST_FIXED_LATENCY_64),
        name: Cow::Borrowed("Fixed Latency 64"),
        category: PluginCategory::Utility,
        latency_samples: FIXED_LATENCY_64_SAMPLES as u32,
        params: Cow::Borrowed(&[]),
    };

    /// Bit-exact 64-sample stereo delay line with `latency_samples = 64`.
    #[derive(Clone, Debug)]
    pub struct FixedLatency64Node {
        buf_l: [f32; FIXED_LATENCY_64_SAMPLES],
        buf_r: [f32; FIXED_LATENCY_64_SAMPLES],
        pos: usize,
    }

    impl Default for FixedLatency64Node {
        fn default() -> Self {
            Self::new()
        }
    }

    impl FixedLatency64Node {
        pub const fn new() -> Self {
            Self {
                buf_l: [0.0; FIXED_LATENCY_64_SAMPLES],
                buf_r: [0.0; FIXED_LATENCY_64_SAMPLES],
                pos: 0,
            }
        }
    }

    impl DspNode for FixedLatency64Node {
        fn descriptor(&self) -> &PluginDescriptor {
            &DESCRIPTOR_FIXED_LATENCY_64
        }

        fn reset(&mut self) {
            self.buf_l.fill(0.0);
            self.buf_r.fill(0.0);
            self.pos = 0;
        }

        fn set_param(&mut self, _param_id: u32, _value: f32) {}

        fn set_param_immediate(&mut self, _param_id: u32, _value: f32) {}

        fn process_stereo(
            &mut self,
            left: &mut [f32; RENDER_QUANTUM_SAMPLES],
            right: &mut [f32; RENDER_QUANTUM_SAMPLES],
        ) {
            let mut pos = self.pos;
            for i in 0..RENDER_QUANTUM_SAMPLES {
                let in_l = left[i];
                let in_r = right[i];
                left[i] = self.buf_l[pos];
                right[i] = self.buf_r[pos];
                self.buf_l[pos] = in_l;
                self.buf_r[pos] = in_r;
                pos = (pos + 1) & (FIXED_LATENCY_64_SAMPLES - 1);
            }
            self.pos = pos;
        }
    }
}
