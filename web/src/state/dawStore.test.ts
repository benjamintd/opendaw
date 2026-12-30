import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClipField,
  MAX_WRITES_PER_BATCH,
  TableId,
  TrackField,
  createTelemetryView,
  type AudioAssetDto,
  type ClipDto,
  type TelemetryView,
} from "../contracts";
import { createDemoSongState } from "./demoSong";
import { computeTrackAudibility } from "./sip";
import { TempoMap } from "./tempoMap";
import { TEST_SESSION, bootHarness, createHarness } from "./testHarness";

const telemetryWith = (partial: Partial<TelemetryView>): TelemetryView => ({ ...createTelemetryView(), ...partial });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("DawController & Three-Tier Client State (ADR 0007 §2.1–2.4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("blocks boot when crossOriginIsolated === false and NEVER calls audio.init()", async () => {
    const { audio, controller } = createHarness({ controller: { isCrossOriginIsolated: () => false } });
    expect(await controller.boot(TEST_SESSION)).toBe(false);
    expect(controller.getSnapshot().isolationBlocked).toBe(true);
    expect(audio.initCalled).toBe(false);
  });

  it("subscribes once when booted twice, as StrictMode does", async () => {
    const { audio, sync, controller, track } = createHarness();
    const init = vi.spyOn(audio, "init");
    const first = controller.boot(TEST_SESSION);
    controller.dispose();
    const second = controller.boot(TEST_SESSION);
    expect(await Promise.all([first, second])).toEqual([false, true]);
    expect(init).toHaveBeenCalledTimes(1);
    audio.emitRecordingFinalized({
      status: "ready",
      asset: Object.values(controller.getSnapshot().song.audio_assets)[0],
      trackId: track("Guitar").id,
      clipStartSample: 0,
      assetOffsetSamples: 0,
      lengthSamples: 100,
      overrunCount: 0,
    });
    await flush();
    expect(sync.appliedBatches).toHaveLength(1);
  });

  it("boots without waiting for the server", async () => {
    const { sync, controller } = createHarness();
    vi.spyOn(sync, "connect").mockReturnValue(new Promise(() => undefined));
    expect(await controller.boot(TEST_SESSION)).toBe(true);
    expect(controller.getSnapshot().booted).toBe(true);
  });

  it("overrides at 60 Hz during a drag and commits EXACTLY 1 batch at its end", async () => {
    const { audio, sync, controller, track } = await bootHarness();
    const target = { kind: "track_gain" as const, trackId: track("Drums").id };
    expect(controller.beginParamDrag(target)).toBe(true);
    for (let i = 1; i <= 20; i += 1) controller.updateParamDrag(target, -i * 0.5);
    expect(sync.appliedBatches).toHaveLength(0);
    expect(audio.commands.filter((c) => c.kind === "set_track_gain")).toHaveLength(20);
    expect(sync.livePreviewsSent).toHaveLength(20);

    // pointerup and lostpointercapture both fire
    await Promise.all([controller.endParamDrag(target), controller.endParamDrag(target)]);
    expect(sync.appliedBatches).toHaveLength(1);
    expect(sync.appliedBatches[0].writes).toEqual([
      [
        { table: TableId.Track, entity_id: target.trackId, field_id: TrackField.GainDb },
        { type: "finite_f32", value: -10 },
      ],
    ]);
    // The commit's own graph clears the override; an extra clear would snap back.
    expect(audio.commands.some((c) => c.kind === "clear_param_override")).toBe(false);
  });

  it("commits nothing for a press without movement", async () => {
    const { sync, controller, track } = await bootHarness();
    const target = { kind: "track_gain" as const, trackId: track("Drums").id };
    controller.beginParamDrag(target);
    await controller.endParamDrag(target);
    expect(sync.appliedBatches).toHaveLength(0);
  });

  it("re-sends the override when a remote edit swaps the graph mid-drag", async () => {
    const { audio, sync, controller, track } = await bootHarness();
    const target = { kind: "track_gain" as const, trackId: track("Drums").id };
    controller.beginParamDrag(target);
    controller.updateParamDrag(target, -7);
    audio.commands.length = 0;
    sync.emitIncomingDeltaSeq(40);
    expect(audio.commands).toEqual([{ kind: "set_track_gain", trackId: target.trackId, gainDb: -7 }]);
  });

  it("clears the override and shows the old value when the commit is rejected", async () => {
    const { audio, controller, track } = await bootHarness({ sync: { shouldRejectBatch: true } });
    const target = { kind: "track_pan" as const, trackId: track("Guitar").id };
    const seen: number[] = [];
    controller.subscribePreviewTarget(target, (v) => seen.push(v));
    controller.beginParamDrag(target);
    controller.updateParamDrag(target, 0.4);
    await controller.endParamDrag(target);
    expect(audio.commands).toContainEqual({ kind: "clear_param_override", target });
    expect(seen).toEqual([0.4, -0.25]);
    expect(controller.getSnapshot().notice?.text).toBe("Edit rejected");
  });

  it("lets a remote preview expire if its sender never commits", async () => {
    vi.useFakeTimers();
    const { sync, controller, track } = await bootHarness();
    const target = { kind: "track_gain" as const, trackId: track("Drums").id };
    const seen: number[] = [];
    controller.subscribePreviewTarget(target, (v) => seen.push(v));
    sync.emitRemoteLivePreview("peer", { target, value: -30 });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(seen).toEqual([-30, -2.5]);
  });

  it("records: arms, counts in one bar at the punch-in tempo, and broadcasts the range", async () => {
    const { audio, sync, controller, track } = await bootHarness();
    const guitar = track("Guitar");
    await controller.toggleArmTrack(guitar.id);
    controller.seekToSample(96_000);
    await controller.toggleRecord();
    expect(audio.commands.at(-1)).toMatchObject({
      kind: "start_record",
      punchInSample: 96_000,
      countInSamples: 96_000,
      autoPunchOutSample: -1,
    });
    expect(controller.getSnapshot().recordingPhase).toBe("recording");
    expect(sync.presenceSent.at(-1)).toMatchObject({
      is_recording: true,
      armed_track_id: guitar.id,
      recording_range: [96_000, 96_000],
    });
    await controller.toggleArmTrack(guitar.id); // ignored while recording
    expect(controller.getSnapshot().armedTrackId).toBe(guitar.id);

    controller.togglePlayStop();
    expect(audio.commands.at(-1)).toEqual({ kind: "stop_record" });
    expect(controller.getSnapshot().recordingPhase).toBe("finalizing");
    controller.onTelemetrySample(telemetryWith({ captureState: 0 }));
    expect(controller.getSnapshot().recordingPhase).toBe("idle");
    expect(controller.getSnapshot().liveTakeTrackId).toBe(guitar.id); // until it is a clip
    audio.emitRecordingFinalized({ status: "error", message: "R2 upload failed after five attempts and gave up" });
    expect(controller.getSnapshot().liveTakeTrackId).toBeNull();
    expect(controller.getSnapshot().notice?.text).toBe("Recording failed");
    expect(sync.appliedBatches).toHaveLength(0);
  });

  it("stays in control of take 2 while take 1 is still uploading", async () => {
    const { crdt, audio, controller, track } = await bootHarness();
    await controller.toggleArmTrack(track("Guitar").id);
    await controller.toggleRecord();
    controller.onTelemetrySample(telemetryWith({ captureState: 2 }));
    controller.stopRecording();
    controller.onTelemetrySample(telemetryWith({ captureState: 3 }));
    expect(controller.getSnapshot().recordingPhase).toBe("finalizing");
    controller.onTelemetrySample(telemetryWith({ captureState: 0 }));

    await controller.toggleArmTrack(track("Bass").id);
    await controller.toggleRecord();
    controller.onTelemetrySample(telemetryWith({ captureState: 2 }));
    audio.emitRecordingFinalized({
      status: "ready",
      asset: Object.values(createDemoSongState().audio_assets)[0],
      trackId: track("Guitar").id,
      clipStartSample: 0,
      assetOffsetSamples: 0,
      lengthSamples: 48_000,
      overrunCount: 0,
    });
    const take = Object.values(crdt.getSongState().clips).find((c) => c.name.startsWith("Take "));
    expect(take?.track_id).toBe(track("Guitar").id);
    expect(controller.getSnapshot()).toMatchObject({ recordingPhase: "recording", liveTakeTrackId: track("Bass").id });
    controller.togglePlayStop();
    expect(audio.commands.at(-1)).toEqual({ kind: "stop_record" });
  });

  it("notices when the engine ends a take by itself, but not before it has begun", async () => {
    const { controller, track } = await bootHarness();
    await controller.toggleArmTrack(track("Guitar").id);
    await controller.toggleRecord();
    controller.onTelemetrySample(telemetryWith({ captureState: 0 }));
    expect(controller.getSnapshot().recordingPhase).toBe("recording");
    controller.onTelemetrySample(telemetryWith({ captureState: 2 }));
    controller.onTelemetrySample(telemetryWith({ captureState: 0 }));
    expect(controller.getSnapshot().recordingPhase).toBe("idle");
  });

  it("sends -1 for an uncalibrated device pair, and a stored 0 as 0", async () => {
    const { audio, controller, track } = await bootHarness();
    expect(controller.getSnapshot().rtlSamples).toBeNull();
    await controller.toggleArmTrack(track("Guitar").id);
    await controller.toggleRecord();
    expect(audio.commands.at(-1)).toMatchObject({ kind: "start_record", rtlSamples: -1 });

    controller.nudgeRtlSamples(-1);
    const next = await bootHarness();
    expect(next.controller.getSnapshot().rtlSamples).toBe(0);
    await next.controller.toggleArmTrack(next.track("Guitar").id);
    await next.controller.toggleRecord();
    expect(next.audio.commands.at(-1)).toMatchObject({ rtlSamples: 0 });
  });

  it("hands the engine assets that arrive from others, and only when they change", async () => {
    const { crdt, audio, sync, controller } = await bootHarness();
    const syncAssets = vi.spyOn(audio, "syncSongAssets");
    const asset = { ...Object.values(crdt.getSongState().audio_assets)[0], hash: "5".repeat(64) };
    crdt.mergeDelta({ from_seq: 1, to_seq: 2, has_more: false, cells: [], assets: [asset] });
    sync.emitIncomingDeltaSeq(2);
    sync.emitIncomingDeltaSeq(3);
    await controller.toggleTrackMute(controller.getSnapshot().selectedTrackId!);
    expect(syncAssets).toHaveBeenCalledTimes(1);
    expect(syncAssets.mock.calls[0][0]).toContainEqual(asset);
  });

  it("turns Low-Latency on with Monitor, and arms the track for it", async () => {
    const { audio, controller, track } = await bootHarness();
    expect(controller.getSnapshot().lowLatencyMode).toBe(false);
    await controller.toggleInputMonitor(track("Guitar").id);
    expect(controller.getSnapshot()).toMatchObject({ inputMonitorEnabled: true, lowLatencyMode: true });
    expect(audio.inputStreamOpen).toBe(true);
  });

  it("does not arm when the microphone is refused", async () => {
    const { audio, controller, track } = await bootHarness();
    vi.spyOn(audio, "openInputStream").mockRejectedValue(new Error("NotAllowedError"));
    await controller.toggleArmTrack(track("Guitar").id);
    expect(controller.getSnapshot().armedTrackId).toBeNull();
    expect(controller.getSnapshot().notice?.level).toBe("error");
  });

  it("fails calibration below an SNR of 5 and keeps the old RTL", async () => {
    const { controller } = await bootHarness({
      audio: { calibrationResult: { ok: true, rtlSamples: 900, snrRatio: 4.9 } },
    });
    const before = controller.getSnapshot().rtlSamples;
    await controller.runLoopbackCalibration();
    expect(controller.getSnapshot().calibration).toMatchObject({ ok: false, reason: "Loopback SNR too low — check input" });
    expect(controller.getSnapshot().rtlSamples).toBe(before);
  });

  it("splits a clip at the snapped playhead into two gapless halves", async () => {
    const { crdt, sync, controller } = await bootHarness();
    const clip = Object.values(crdt.getSongState().clips).find((c) => c.name === "Kit Loop A")!;
    controller.selectClip(clip.id);
    controller.seekToSample(96_100);
    await controller.splitSelectedClipAtPlayhead();
    expect(sync.appliedBatches).toHaveLength(1);
    const [left, right] = Object.values(crdt.getSongState().clips)
      .filter((c) => c.kind === "audio" && c.name === "Kit Loop A")
      .sort((a, b) => controller.clipStartSample(a) - controller.clipStartSample(b));
    expect(left).toMatchObject({ length_samples: 96_000, fade_in_samples: 4_800, fade_out_samples: 0 });
    expect(right).toMatchObject({
      start: { type: "samples", value: 96_000 },
      asset_offset_samples: 96_000,
      length_samples: 288_000,
      fade_in_samples: 0,
      fade_out_samples: 9_600,
    });
  });

  it("adds, edits and removes a send", async () => {
    const { crdt, controller, track } = await bootHarness();
    const sends = () =>
      Object.values(crdt.getSongState().routes).filter((r) => r.src_track_id === track("Bass").id && !r.deleted);
    await controller.addRoute(track("Bass").id, track("Room Bus").id);
    expect(sends()).toHaveLength(1);
    await controller.editRoute(sends()[0].id, "pre_fader");
    expect(sends()[0].pre_fader).toBe(true);
    await controller.editRoute(sends()[0].id, "delete");
    expect(sends()).toHaveLength(0);
    await controller.addRoute(track("Room Bus").id, track("Bass").id); // not a bus
    expect(Object.values(crdt.getSongState().routes).filter((r) => !r.deleted)).toHaveLength(1);
  });

  it("refuses every edit for a viewer", async () => {
    const { sync, controller, track } = await bootHarness({ sync: { role: "viewer" } });
    const drums = track("Drums").id;
    expect(controller.beginParamDrag({ kind: "track_gain", trackId: drums })).toBe(false);
    controller.selectClip(Object.keys(controller.getSnapshot().song.clips)[0]);
    await Promise.all([
      controller.toggleTrackMute(drums),
      controller.addTrack(),
      controller.deleteTrack(drums),
      controller.deleteSelectedClips(),
      controller.addPlugin(drums, "daw://builtin/eq4"),
      controller.toggleArmTrack(drums),
      controller.revertBatch("x"),
    ]);
    expect(sync.appliedBatches).toHaveLength(0);
    expect(controller.getSnapshot().armedTrackId).toBeNull();
  });

  it("forgets a minted agent secret when the drawer closes", async () => {
    const { controller } = await bootHarness();
    controller.toggleRightDrawerTab("activity");
    await controller.createAgentToken("Bot", "editor");
    expect(controller.getSnapshot().lastMintedToken).not.toBeNull();
    controller.toggleRightDrawerTab("activity");
    expect(controller.getSnapshot().lastMintedToken).toBeNull();
  });

  it("handles RecordingFinalizedEvent: ignores discarded/error, tracks overrunCount > 0, and auto-mutes half-open overlaps with MAX_WRITES_PER_BATCH split", async () => {
    const song = createDemoSongState();
    const audioTrack = Object.values(song.tracks).find((t) => t.kind === "audio")!;
    const assetHash = "a".repeat(64);

    // Clear existing clips on audioTrack and add:
    // - 1 non-overlapping touching clip [0, 48_000) -> MUST NOT mute!
    // - 1_050 overlapping clips inside [48_000, 144_000) -> MUST mute across 2 batches (12 + 1012 = 1024, then 38)!
    song.clips = {};
    const touchingId = "01940000-0000-7000-8000-000000000000";
    song.clips[touchingId] = {
      id: touchingId,
      track_id: audioTrack.id,
      name: "Touching",
      start: { type: "samples", value: 0 },
      mute: false,
      kind: "audio",
      asset_hash: assetHash,
      asset_offset_samples: 0,
      length_samples: 48_000, // half-open [0, 48_000) does NOT overlap [48_000, 144_000)
      gain_db: 0,
      fade_in_samples: 0,
      fade_out_samples: 0,
      deleted: false,
    };

    for (let i = 1; i <= 1_050; i += 1) {
      const id = `01940000-0000-7000-8000-${String(i).padStart(12, "0")}`;
      const clip: ClipDto = {
        id,
        track_id: audioTrack.id,
        name: `Overlap ${i}`,
        start: { type: "samples", value: 48_000 + (i % 100) },
        mute: false,
        kind: "audio",
        asset_hash: assetHash,
        asset_offset_samples: 0,
        length_samples: 24_000,
        gain_db: 0,
        fade_in_samples: 0,
        fade_out_samples: 0,
        deleted: false,
      };
      song.clips[id] = clip;
    }

    const { sync, controller } = await bootHarness({ song });

    // Discarded take must commit nothing
    await controller.handleRecordingFinalized({ status: "discarded", reason: "empty_take" });
    expect(sync.appliedBatches).toHaveLength(0);

    const newAsset: AudioAssetDto = {
      hash: "f".repeat(64),
      sample_rate_hz: 48_000,
      channels: 1,
      total_samples: 96_000,
      chunk_hashes: ["e".repeat(64)],
      peaks_hash: "d".repeat(64),
      codec: "pcm_f32_le",
    };

    await controller.handleRecordingFinalized({
      status: "ready",
      asset: newAsset,
      trackId: audioTrack.id,
      clipStartSample: 48_000,
      assetOffsetSamples: 0,
      lengthSamples: 96_000,
      overrunCount: 3,
    });

    // Overrun badge tracked
    expect(controller.getSnapshot().lastTakeOverrun).toBe(true);
    expect(controller.getSnapshot().overrunClipIds.size).toBe(1);

    // Exactly 2 batches: batch 1 has 12 new clip writes + 1012 mutes = 1024; batch 2 has 38 mutes
    expect(sync.appliedBatches).toHaveLength(2);
    expect(sync.appliedBatches[0].assets).toEqual([newAsset]);
    expect(sync.appliedBatches[0].writes.length).toBe(MAX_WRITES_PER_BATCH);
    expect(sync.appliedBatches[1].writes.length).toBe(1_050 - (MAX_WRITES_PER_BATCH - 12));

    // Touching clip [0, 48_000) was NOT muted!
    const allMutedIds = new Set(
      sync.appliedBatches
        .flatMap((b) => b.writes)
        .filter(([k, v]) => k.table === TableId.Clip && k.field_id === ClipField.Mute && v.type === "bool" && v.value)
        .map(([k]) => k.entity_id),
    );
    expect(allMutedIds.has(touchingId)).toBe(false);
    expect(allMutedIds.size).toBe(1_050);
  });

  it("debounces the /history refresh when Deltas advance past the last known one", async () => {
    vi.useFakeTimers();
    const { sync, controller } = await bootHarness({ controller: { historyDebounceMs: 200 } });
    await vi.runOnlyPendingTimersAsync();
    const before = sync.fetchHistoryCalls;
    for (const seq of [10, 11, 12]) sync.emitIncomingDeltaSeq(seq);
    expect(sync.fetchHistoryCalls).toBe(before);
    await vi.advanceTimersByTimeAsync(220);
    expect(sync.fetchHistoryCalls).toBe(before + 1);
    controller.dispose();
  });

  it("maintains exact TempoMap Galois inverse and SIP audibility rules", () => {
    const tm = TempoMap.fromEvents([
      { id: "01", tick: 0, bpm_milli: 120_000, curve: "step", deleted: false },
      { id: "02", tick: 3840, bpm_milli: 137_500, curve: "step", deleted: false },
    ]);
    for (const tick of [0, 1, 240, 960, 3840, 5000, 100_000]) {
      expect(tm.sampleToTick(tm.tickToSample(tick))).toBe(tick);
    }

    const song = createDemoSongState();
    const drums = Object.values(song.tracks).find((t) => t.name === "Drums")!;
    const bass = Object.values(song.tracks).find((t) => t.name === "Bass")!;
    const roomBus = Object.values(song.tracks).find((t) => t.name === "Room Bus")!;
    drums.solo = true;
    const aud = computeTrackAudibility(song);
    expect(aud.anySoloActive).toBe(true);
    expect(aud.audibleByTrackId.get(drums.id)).toBe(true);
    expect(aud.audibleByTrackId.get(roomBus.id)).toBe(true); // descendant via active send
    expect(aud.audibleByTrackId.get(bass.id)).toBe(false);
    expect(aud.soloDimmedByTrackId.get(bass.id)).toBe(true);
  });

  describe("multiplayer presence throttling & Follow Mode (PRD 0023)", () => {
    const LEADER_ID = "01940000-0000-4000-8000-0000000000cc";
    const basePresence = (overrides: Partial<import("../contracts").PresenceDto> = {}): import("../contracts").PresenceDto => ({
      playhead_sample: 0,
      is_playing: false,
      is_recording: false,
      armed_track_id: null,
      recording_range: null,
      cursor: null,
      ...overrides,
    });

    it("throttles cursor broadcasts to <= 15 Hz, sends 0 when idle, clears on leave, and flushes immediately on transport transitions", async () => {
      vi.useFakeTimers();
      const { sync, controller, track } = await bootHarness();
      const drumsId = track("Drums").id;
      sync.presenceSent.length = 0;

      // Idle: 0 packets sent even as time passes.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sync.presenceSent).toHaveLength(0);

      // Rapid 60 Hz pointer moves over 320 ms should be capped at <= 15 Hz (<= 6 packets).
      for (let i = 0; i < 20; i += 1) {
        controller.setLocalCursor({ track_id: drumsId, sample: i * 1_000, surface: "timeline" });
        await vi.advanceTimersByTimeAsync(16);
      }
      await vi.advanceTimersByTimeAsync(80);
      expect(sync.presenceSent.length).toBeLessThanOrEqual(7);
      expect(sync.presenceSent.at(-1)?.cursor).toEqual({
        track_id: drumsId,
        sample: 19_000,
        surface: "timeline",
      });

      // Idle again after trailing flush: 0 additional packets.
      const countAfterTrail = sync.presenceSent.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(sync.presenceSent).toHaveLength(countAfterTrail);

      // Pointer leave flushes cursor: null immediately.
      controller.clearLocalCursor("timeline");
      expect(sync.presenceSent).toHaveLength(countAfterTrail + 1);
      expect(sync.presenceSent.at(-1)?.cursor).toBeNull();

      // Immediate flush on Play, Seek, Loop toggle, and Stop even right after a cursor update.
      controller.setLocalCursor({ track_id: drumsId, sample: 5_000, surface: "timeline" });
      const beforeTransport = sync.presenceSent.length;
      controller.togglePlayStop();
      expect(sync.presenceSent).toHaveLength(beforeTransport + 1);
      expect(sync.presenceSent.at(-1)?.is_playing).toBe(true);

      controller.seekToSample(48_000);
      expect(sync.presenceSent).toHaveLength(beforeTransport + 2);
      expect(sync.presenceSent.at(-1)?.playhead_sample).toBe(48_000);

      controller.toggleLoop();
      expect(sync.presenceSent).toHaveLength(beforeTransport + 3);
      expect(sync.presenceSent.at(-1)?.loop?.enabled).toBe(true);

      controller.togglePlayStop();
      expect(sync.presenceSent).toHaveLength(beforeTransport + 4);
      expect(sync.presenceSent.at(-1)?.is_playing).toBe(false);
      controller.dispose();
    });

    it("mirrors leader playback, loop wrap, > 150 ms drift guard, scrub debounce, and view state", async () => {
      vi.useFakeTimers();
      const { audio, sync, controller, track } = await bootHarness();
      const resumeSpy = vi.spyOn(audio, "resume");
      const bassId = track("Bass").id;
      const eqId = Object.keys(controller.getSnapshot().song.plugins)[0];
      const selfId = sync.getAssignedActorId()!;
      const viewportEvents: Array<{ sample: number; mode: string }> = [];
      controller.subscribeFollowViewport((req) => viewportEvents.push(req));

      const emitLeader = (presence: import("../contracts").PresenceDto) => {
        sync.emitPeers([
          { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
          { actor_id: LEADER_ID, actor_kind: "human", display_name: "Alex", role: "editor", presence },
        ]);
      };

      // Leader is playing near end of loop [48_000, 96_000]
      emitLeader(
        basePresence({
          playhead_sample: 94_000,
          is_playing: true,
          loop: { enabled: true, start_sample: 48_000, end_sample: 96_000 },
          selected_track_id: bassId,
          dock_tab: "fx",
          focused_plugin_id: eqId,
        }),
      );

      // 100 ms elapses before follower clicks Follow -> 4_800 samples elapsed -> wraps 94_000 + 4_800 = 98_800 -> 50_800
      await vi.advanceTimersByTimeAsync(100);
      audio.commands.length = 0;

      expect(controller.followPeer(LEADER_ID)).toBe(true);
      expect(resumeSpy).toHaveBeenCalled();
      expect(controller.getSnapshot()).toMatchObject({
        followingActorId: LEADER_ID,
        isPlaying: true,
        loopEnabled: true,
        loopStartSample: 48_000,
        loopEndSample: 96_000,
        selectedTrackId: bassId,
        dockOpen: true,
        dockTab: "fx",
        focusedPluginId: eqId,
      });
      expect(audio.commands).toEqual([
        { kind: "set_loop", enabled: true, startSample: 48_000, endSample: 96_000 },
        { kind: "seek", sample: 50_800 },
        { kind: "play" },
      ]);
      expect(viewportEvents.at(-1)).toEqual({ sample: 50_800, mode: "center" });

      // Small jitter (100 ms = 4,800 samples <= 7,200 drift guard) MUST NOT trigger a seek.
      audio.commands.length = 0;
      controller.onTelemetrySample(telemetryWith({ isPlaying: true, transportSample: 55_000 }));
      emitLeader(
        basePresence({
          playhead_sample: 59_800,
          is_playing: true,
          loop: { enabled: true, start_sample: 48_000, end_sample: 96_000 },
        }),
      );
      expect(audio.commands.filter((c) => c.kind === "seek")).toHaveLength(0);

      // Large drift (> 150 ms = 7,200 samples) triggers seek; rapid scrubs within 60 ms are debounced.
      await vi.advanceTimersByTimeAsync(80);
      emitLeader(
        basePresence({
          playhead_sample: 80_000,
          is_playing: true,
          loop: { enabled: true, start_sample: 48_000, end_sample: 192_000 },
        }),
      );
      emitLeader(
        basePresence({
          playhead_sample: 110_000,
          is_playing: true,
          loop: { enabled: true, start_sample: 48_000, end_sample: 192_000 },
        }),
      );
      emitLeader(
        basePresence({
          playhead_sample: 140_000,
          is_playing: true,
          loop: { enabled: true, start_sample: 48_000, end_sample: 192_000 },
        }),
      );
      expect(audio.commands.filter((c) => c.kind === "seek")).toEqual([{ kind: "seek", sample: 80_000 }]);
      await vi.advanceTimersByTimeAsync(70);
      expect(audio.commands.filter((c) => c.kind === "seek")).toEqual([
        { kind: "seek", sample: 80_000 },
        { kind: "seek", sample: 140_000 },
      ]);

      // Leader stops -> follower stops and lands on leader's stopped playhead.
      audio.commands.length = 0;
      emitLeader(basePresence({ playhead_sample: 88_000, is_playing: false }));
      expect(controller.getSnapshot().isPlaying).toBe(false);
      expect(audio.commands).toEqual([
        { kind: "stop" },
        { kind: "seek", sample: 88_000 },
      ]);
      controller.dispose();
    });

    it("prevents circular follow and exits cleanly on local transport or leader disconnect", async () => {
      const { sync, controller } = await bootHarness();
      const selfId = sync.getAssignedActorId()!;

      // Peer is already following us -> refuse follow to prevent cycle.
      sync.emitPeers([
        { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
        {
          actor_id: LEADER_ID,
          actor_kind: "human",
          display_name: "Alex",
          role: "editor",
          presence: basePresence({ following_actor_id: selfId }),
        },
      ]);
      expect(controller.followPeer(LEADER_ID)).toBe(false);
      expect(controller.getSnapshot().followingActorId).toBeNull();

      // Peer stops following us -> now we can follow them.
      sync.emitPeers([
        { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
        {
          actor_id: LEADER_ID,
          actor_kind: "human",
          display_name: "Alex",
          role: "editor",
          presence: basePresence({ is_playing: true, playhead_sample: 12_000 }),
        },
      ]);
      expect(controller.followPeer(LEADER_ID)).toBe(true);
      expect(controller.getSnapshot().followingActorId).toBe(LEADER_ID);

      // Simultaneous race: leader starts following us -> cycle broken automatically.
      sync.emitPeers([
        { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
        {
          actor_id: LEADER_ID,
          actor_kind: "human",
          display_name: "Alex",
          role: "editor",
          presence: basePresence({ following_actor_id: selfId }),
        },
      ]);
      expect(controller.getSnapshot().followingActorId).toBeNull();

      // Re-follow, then local seek exits Follow Mode cleanly.
      sync.emitPeers([
        { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
        {
          actor_id: LEADER_ID,
          actor_kind: "human",
          display_name: "Alex",
          role: "editor",
          presence: basePresence({ is_playing: true, playhead_sample: 24_000 }),
        },
      ]);
      expect(controller.followPeer(LEADER_ID)).toBe(true);
      controller.seekToSample(0);
      expect(controller.getSnapshot().followingActorId).toBeNull();

      // Re-follow, then leader disconnects -> pauses transport and notifies "<Name> left".
      expect(controller.followPeer(LEADER_ID)).toBe(true);
      expect(controller.getSnapshot().isPlaying).toBe(true);
      sync.emitPeers([{ actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" }]);
      expect(controller.getSnapshot().followingActorId).toBeNull();
      expect(controller.getSnapshot().isPlaying).toBe(false);
      expect(controller.getSnapshot().notice?.text).toBe("Alex left");
      controller.dispose();
    });
  });
});
