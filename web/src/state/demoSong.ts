/** The song shown in demo mode and used by tests. */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  FULL_GROOVE_AMOUNT_BP,
  MASTER_DEFAULT_COLOR_RGB,
  PPQ,
  pluginParamKey,
  type SongStateDto,
} from "../contracts";
import { TRACK_PALETTE } from "../ui/tokens";

export function createDemoSongState(): SongStateDto {
  const masterId = "01940000-0000-7000-8000-000000000001";
  const drumsId = "01940000-0000-7000-8000-000000000002";
  const bassId = "01940000-0000-7000-8000-000000000003";
  const guitarId = "01940000-0000-7000-8000-000000000004";
  const verbBusId = "01940000-0000-7000-8000-000000000005";
  const tempoId = "01940000-0000-7000-8000-000000000010";

  const drumAssetHash = "a".repeat(64);
  const bassAssetHash = "b".repeat(64);
  const drumPeaksHash = "1".repeat(64);
  const bassPeaksHash = "2".repeat(64);

  const eqPluginId = "01940000-0000-7000-8000-000000000101";
  const compPluginId = "01940000-0000-7000-8000-000000000102";
  const verbPluginId = "01940000-0000-7000-8000-000000000103";

  const clip1Id = "01940000-0000-7000-8000-000000000201";
  const clip2Id = "01940000-0000-7000-8000-000000000202";
  const send1Id = "01940000-0000-7000-8000-000000000301";

  return {
    meta: {
      title: "Midnight Overdub Session",
      sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
      ppq: PPQ,
      time_sig_num: 4,
      time_sig_den: 4,
      master_track_id: masterId,
      default_groove_id: null,
      groove_amount_bp: FULL_GROOVE_AMOUNT_BP,
    },
    tempo_events: {
      [tempoId]: { id: tempoId, tick: 0, bpm_milli: 120_000, curve: "step", deleted: false },
    },
    tracks: {
      [drumsId]: {
        id: drumsId,
        name: "Drums",
        kind: "audio",
        rank: "V",
        color_rgb: TRACK_PALETTE[0].rgb24,
        gain_db: -2.5,
        pan: 0.0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      [bassId]: {
        id: bassId,
        name: "Bass",
        kind: "audio",
        rank: "W",
        color_rgb: TRACK_PALETTE[4].rgb24,
        gain_db: -4.0,
        pan: 0.0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      [guitarId]: {
        id: guitarId,
        name: "Guitar",
        kind: "audio",
        rank: "X",
        color_rgb: TRACK_PALETTE[1].rgb24,
        gain_db: 0.0,
        pan: -0.25,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      [verbBusId]: {
        id: verbBusId,
        name: "Room Bus",
        kind: "bus",
        rank: "Y",
        color_rgb: TRACK_PALETTE[6].rgb24,
        gain_db: -6.0,
        pan: 0.0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      [masterId]: {
        id: masterId,
        name: "Master",
        kind: "master",
        rank: "z",
        color_rgb: MASTER_DEFAULT_COLOR_RGB,
        gain_db: 0.0,
        pan: 0.0,
        mute: false,
        solo: false,
        output_track_id: null,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
    },
    audio_assets: {
      [drumAssetHash]: {
        hash: drumAssetHash,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 2,
        total_samples: 384_000, // 8 s = 4 bars @ 120 BPM
        chunk_hashes: ["c".repeat(64), "d".repeat(64), "e".repeat(64), "f".repeat(64)],
        peaks_hash: drumPeaksHash,
        codec: "pcm_f32_le",
      },
      [bassAssetHash]: {
        hash: bassAssetHash,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 1,
        total_samples: 384_000,
        chunk_hashes: ["9".repeat(64), "8".repeat(64), "7".repeat(64), "6".repeat(64)],
        peaks_hash: bassPeaksHash,
        codec: "pcm_f32_le",
      },
    },
    clips: {
      [clip1Id]: {
        id: clip1Id,
        track_id: drumsId,
        name: "Kit Loop A",
        start: { type: "ticks", value: 0 },
        mute: false,
        kind: "audio",
        asset_hash: drumAssetHash,
        asset_offset_samples: 0,
        length_samples: 384_000,
        gain_db: 0.0,
        fade_in_samples: 4_800,
        fade_out_samples: 9_600,
        deleted: false,
      },
      [clip2Id]: {
        id: clip2Id,
        track_id: bassId,
        name: "P-Bass Take 1",
        start: { type: "ticks", value: 0 },
        mute: false,
        kind: "audio",
        asset_hash: bassAssetHash,
        asset_offset_samples: 0,
        length_samples: 384_000,
        gain_db: -1.5,
        fade_in_samples: 2_400,
        fade_out_samples: 4_800,
        deleted: false,
      },
    },
    plugins: {
      [eqPluginId]: {
        id: eqPluginId,
        track_id: drumsId,
        slot_rank: "V",
        plugin_uri: "daw://builtin/eq4",
        bypass: false,
        deleted: false,
        sidechain_track_id: null,
        sidechain_pre_fader: false,
      },
      [compPluginId]: {
        id: compPluginId,
        track_id: drumsId,
        slot_rank: "W",
        plugin_uri: "daw://builtin/comp",
        bypass: false,
        deleted: false,
        sidechain_track_id: null,
        sidechain_pre_fader: false,
      },
      [verbPluginId]: {
        id: verbPluginId,
        track_id: verbBusId,
        slot_rank: "V",
        plugin_uri: "daw://builtin/reverb",
        bypass: false,
        deleted: false,
        sidechain_track_id: null,
        sidechain_pre_fader: false,
      },
    },
    pad_samples: {},
    markers: {},
    grooves: {},
    plugin_params: {
      [pluginParamKey(eqPluginId, 1)]: 1.0,
      [pluginParamKey(eqPluginId, 2)]: 60.0,
      [pluginParamKey(compPluginId, 1)]: -16.0,
      [pluginParamKey(compPluginId, 2)]: 4.0,
    },
    automation_points: {},
    routes: {
      [send1Id]: {
        id: send1Id,
        src_track_id: drumsId,
        dst_track_id: verbBusId,
        gain_db: -12.0,
        pre_fader: false,
        mute: false,
        deleted: false,
      },
    },
    notes: {},
  };
}
