use daw_midi::{
    ExportScope, ImportPlan, ImportRequest, Instrument, MAX_FILE_BYTES, MidiError, MidiFile,
    export, parse, plan_import,
};
use daw_model::limits::{MAX_NOTES, MAX_NOTES_PER_CLIP, MAX_SONG_TICKS, MAX_TEMPO_EVENTS, PPQ};
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_SAMPLER, URI_BUILTIN_SYNTH};
use daw_model::{
    AutomationCurve, Clip, ClipKind, EntityId, FiniteF32, Note, PluginInstance, Rank, SongMeta,
    SongState, TempoEvent, TimelinePos, Track, TrackKind, validate_song,
};
use proptest::prelude::*;

const MASTER: EntityId = id(1);
const KEYS: EntityId = id(2);
const CLIP: EntityId = id(10);
const BEAT: u64 = PPQ as u64;

const fn id(n: u8) -> EntityId {
    let mut bytes = [0; 16];
    bytes[15] = n;
    EntityId(bytes)
}

fn id16(n: u32) -> EntityId {
    let mut bytes = [0; 16];
    bytes[0] = 9;
    bytes[12..].copy_from_slice(&n.to_be_bytes());
    EntityId(bytes)
}

fn track(name: &str, kind: TrackKind, rank: Rank) -> Track {
    Track {
        name: name.into(),
        kind,
        rank,
        color_rgb: 0,
        gain_db: FiniteF32::new(0.0).unwrap(),
        pan: FiniteF32::new(0.0).unwrap(),
        mute: false,
        solo: false,
        output_track_id: (kind != TrackKind::Master).then_some(MASTER),
        deleted: false,
        groove_mode: Default::default(),
    }
}

fn plugin(track_id: EntityId, uri: &str) -> PluginInstance {
    PluginInstance {
        track_id,
        slot_rank: Rank::first(),
        plugin_uri: uri.into(),
        bypass: false,
        deleted: false,
        sidechain_track_id: None,
        sidechain_pre_fader: false,
    }
}

/// A Master and one synth track, no clips.
fn empty_song() -> SongState {
    let mut song = SongState {
        meta: SongMeta {
            title: "Song é".into(),
            sample_rate_hz: 48_000,
            ppq: PPQ,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: MASTER,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: Default::default(),
        grooves: Default::default(),
        tracks: Default::default(),
        audio_assets: Default::default(),
        clips: Default::default(),
        plugins: Default::default(),
        plugin_params: Default::default(),
        automation_points: Default::default(),
        routes: Default::default(),
        notes: Default::default(),
        pad_samples: Default::default(),
        markers: Default::default(),
    };
    let first = Rank::first();
    let second = first.after().unwrap();
    let master = track("Master", TrackKind::Master, second);
    song.tracks.insert(MASTER, master);
    song.tracks
        .insert(KEYS, track("Keys", TrackKind::Midi, first));
    song.plugins.insert(id(3), plugin(KEYS, URI_BUILTIN_SYNTH));
    set_tempo(&mut song, id(4), 0, 120_000);
    song
}

fn set_tempo(song: &mut SongState, id: EntityId, tick: u64, bpm_milli: u32) {
    let event = TempoEvent {
        tick,
        bpm_milli,
        curve: AutomationCurve::Step,
        deleted: false,
    };
    song.tempo_events.insert(id, event);
}

fn add_clip(
    song: &mut SongState,
    id: EntityId,
    track_id: EntityId,
    start: u64,
    len: u64,
    skip: u64,
) {
    let clip = Clip {
        track_id,
        name: "Riff".into(),
        start: TimelinePos::Ticks(start),
        mute: false,
        kind: ClipKind::Midi {
            length_ticks: len,
            offset_ticks: skip,
        },
        deleted: false,
    };
    song.clips.insert(id, clip);
}

fn add_note(song: &mut SongState, clip_id: EntityId, start: u32, len: u32, pitch: u8, vel: u8) {
    let note = Note {
        clip_id,
        start_tick: start,
        length_ticks: len,
        pitch,
        velocity: vel,
        deleted: false,
    };
    song.notes.insert(id16(song.notes.len() as u32), note);
}

/// A file from raw track content; each gets an end-of-track event.
fn smf(format: u16, division: u16, tracks: &[&[u8]]) -> Vec<u8> {
    let mut out = b"MThd\0\0\0\x06".to_vec();
    for n in [format, tracks.len() as u16, division] {
        out.extend(n.to_be_bytes());
    }
    for content in tracks {
        out.extend(b"MTrk");
        out.extend((content.len() as u32 + 4).to_be_bytes());
        out.extend(*content);
        out.extend([0, 0xFF, 0x2F, 0]);
    }
    out
}

fn request(at_tick: u64) -> ImportRequest {
    ImportRequest {
        track_id: None,
        at_tick,
        file_name: "tune".into(),
        take_tempo: true,
    }
}

fn plan(bytes: &[u8], song: &SongState, request: &ImportRequest) -> Result<ImportPlan, MidiError> {
    plan_import(&parse(bytes)?, song, request)
}

/// Start, length, pitch, velocity.
fn notes_of(plan: &ImportPlan, part: usize) -> Vec<(u32, u32, u8, u8)> {
    let notes = plan.parts[part].notes.iter();
    notes
        .map(|n| (n.start_tick, n.length_ticks, n.pitch, n.velocity))
        .collect()
}

#[test]
fn format_0_becomes_a_track_per_channel() {
    let bytes = smf(
        0,
        960,
        &[&[
            0, 0xFF, 0x03, 4, b'J', b'a', b'm', b' ', // name
            0, 0x90, 60, 100, // piano on
            0, 0x99, 36, 110, // kick on
            0, 0x99, 60, 90, // a sound without a pad
            0x87, 0x40, 0x80, 60, 0, // 960 later: off
            0, 0x89, 36, 0, 0, 0x89, 60, 0,
        ]],
    );
    let plan = plan(&bytes, &empty_song(), &request(0)).unwrap();
    assert_eq!(plan.parts.len(), 2);
    assert_eq!(plan.parts[0].name, "Jam ch 1");
    assert_eq!(plan.parts[0].instrument, Instrument::Synth);
    assert_eq!(notes_of(&plan, 0), [(0, 960, 60, 100)]);
    assert_eq!(plan.parts[1].name, "Jam drums");
    assert_eq!(plan.parts[1].instrument, Instrument::Drums);
    assert_eq!(notes_of(&plan, 1), [(0, 960, 36, 110), (0, 960, 60, 90)]);
    assert_eq!(plan.notes_without_pad, 1);
    assert_eq!(plan.note_count, 3);
    assert_eq!(plan.parts[0].length_ticks, 960);
    assert_eq!((plan.tempos, plan.time_signature), (None, None));
}

#[test]
fn format_1_at_480_ppq_with_running_status() {
    let conductor = [
        0, 0xFF, 0x51, 3, 0x07, 0xA1, 0x20, // 120 BPM
        0, 0xFF, 0x58, 4, 6, 3, 24, 8, // 6/8
        0x83, 0x60, 0xFF, 0x51, 3, 0x0F, 0x42, 0x40, // at 480: 60 BPM
    ];
    let bass = [
        0, 0xFF, 0x03, 4, b'B', b'a', b's', b's', //
        0, 0xB0, 64, 127, // sustain
        0, 0x90, 40, 80, // on
        0x81, 0x70, 40, 0, // 240 later, running status, velocity 0: off
        0, 43, 81, // on
        0x81, 0x70, 43, 0, // off
    ];
    let lead = [0x83, 0x60, 0x91, 72, 99, 1, 0x81, 72, 0];
    let bytes = smf(1, 480, &[&conductor, &bass, &lead]);
    let song = empty_song();
    let plan1 = plan(&bytes, &song, &request(0)).unwrap();
    assert_eq!(plan1.tempos, Some(vec![(0, 120_000), (960, 60_000)]));
    assert_eq!(plan1.time_signature, Some((6, 8)));
    assert!(plan1.skipped_controllers);
    assert_eq!(plan1.parts[0].name, "Bass");
    assert_eq!(notes_of(&plan1, 0), [(0, 480, 40, 80), (480, 480, 43, 81)]);
    assert_eq!(plan1.parts[1].name, "tune 2");
    assert_eq!(notes_of(&plan1, 1), [(960, 2, 72, 99)]);
    // 962 ticks, rounded up to an eighth.
    assert_eq!(plan1.parts[1].length_ticks, 1_440);

    // Later in the song, the first tempo still holds from its start.
    let plan2 = plan(&bytes, &song, &request(4 * BEAT)).unwrap();
    assert_eq!(plan2.tempos, Some(vec![(0, 120_000), (5 * BEAT, 60_000)]));
    assert_eq!(plan2.parts[0].start_tick, 4 * BEAT);
}

#[test]
fn tempo_is_only_taken_into_a_song_without_clips() {
    let bytes = smf(
        0,
        960,
        &[&[0, 0xFF, 0x51, 3, 0x0F, 0x42, 0x40, 0, 0x90, 60, 1, 1, 60, 0]],
    );
    let mut song = empty_song();
    let mut no_tempo = request(0);
    no_tempo.take_tempo = false;
    assert_eq!(plan(&bytes, &song, &no_tempo).unwrap().tempos, None);
    assert!(plan(&bytes, &song, &request(0)).unwrap().tempos.is_some());
    add_clip(&mut song, CLIP, KEYS, 0, BEAT, 0);
    assert_eq!(plan(&bytes, &song, &request(0)).unwrap().tempos, None);
    song.clips.get_mut(&CLIP).unwrap().deleted = true;
    assert!(plan(&bytes, &song, &request(0)).unwrap().tempos.is_some());
}

#[test]
fn a_tempo_that_starts_late_is_at_120_before() {
    let mut content = vec![
        0x87, 0x40, 0xFF, 0x51, 3, 0x0F, 0x42, 0x40, 0, 0x90, 60, 1, 1, 60, 0,
    ];
    let song = empty_song();
    let plan1 = plan(&smf(0, 960, &[&content]), &song, &request(0)).unwrap();
    assert_eq!(plan1.tempos, Some(vec![(0, 120_000), (960, 60_000)]));

    // More changes than a song may have, some of them beyond its range.
    for i in 0..2 * MAX_TEMPO_EVENTS as u32 {
        let us = 400_000 + i * 997;
        content.extend([1, 0xFF, 0x51, 3]);
        content.extend(&us.to_be_bytes()[1..]);
    }
    content.extend([1, 0xFF, 0x51, 3, 0, 0, 1]);
    let tempos = plan(&smf(0, 960, &[&content]), &song, &request(0)).unwrap();
    assert_eq!(tempos.tempos.unwrap().len(), MAX_TEMPO_EVENTS);
}

#[test]
fn a_single_part_goes_on_the_instrument_track_it_is_dropped_on() {
    let one = smf(0, 960, &[&[0, 0x90, 60, 1, 1, 60, 0]]);
    let two = smf(
        1,
        960,
        &[&[0, 0x90, 60, 1, 1, 60, 0], &[0, 0x90, 60, 1, 1, 60, 0]],
    );
    let song = empty_song();
    let mut request = request(0);
    request.track_id = Some(KEYS);
    assert_eq!(
        plan(&one, &song, &request).unwrap().parts[0].track_id,
        Some(KEYS)
    );
    let parts = plan(&two, &song, &request).unwrap().parts;
    assert!(parts.iter().all(|p| p.track_id.is_none()));
    request.track_id = Some(MASTER);
    assert_eq!(plan(&one, &song, &request).unwrap().parts[0].track_id, None);
}

#[test]
fn notes_that_overlap_or_never_end() {
    let content = [
        0, 0x90, 60, 10, // first
        10, 60, 20, // second, same pitch
        10, 60, 0, // ends the first
        10, 60, 0, // ends the second
        0, 60, 0, // nothing to end
        0, 62, 30, // never released
        0x87, 0x40, 0xB0, 1, 1, // 960 later
        0, 0x90, 64, 40, // starts on the last tick, never released
    ];
    let plan = plan(&smf(0, 960, &[&content]), &empty_song(), &request(0)).unwrap();
    let expected = [
        (0, 20, 60, 10),
        (10, 20, 60, 20),
        (30, 960, 62, 30),
        (990, 240, 64, 40),
    ];
    assert_eq!(notes_of(&plan, 0), expected);
}

#[test]
fn a_note_without_length_gets_one_tick() {
    let bytes = smf(0, 0x7FFF, &[&[0, 0x90, 60, 1, 0, 60, 0]]);
    let plan = plan(&bytes, &empty_song(), &request(0)).unwrap();
    assert_eq!(notes_of(&plan, 0), [(0, 1, 60, 1)]);
}

#[test]
fn names_fit_the_song() {
    let mut content = vec![0, 0xFF, 0x03, 0x81, 0x48];
    content.extend("é".repeat(100).bytes());
    content.extend([0, 0x90, 60, 1, 1, 60, 0, 0, 0x91, 60, 1, 1, 60, 0]);
    let plan1 = plan(&smf(0, 960, &[&content]), &empty_song(), &request(0)).unwrap();
    assert_eq!(plan1.parts[0].name, format!("{} ch 1", "é".repeat(29)));

    let latin = [
        0, 0xFF, 0x03, 5, b'C', b'a', b'f', 0xE9, 0, 0, 0x90, 60, 1, 1, 60, 0,
    ];
    let plan2 = plan(&smf(0, 960, &[&latin]), &empty_song(), &request(0)).unwrap();
    assert_eq!(plan2.parts[0].name, "Café");
}

#[test]
fn refuses_what_it_cannot_read() {
    let song = empty_song();
    let note = [0, 0x90, 60, 1, 1, 60, 0];
    let error = |bytes: &[u8]| plan(bytes, &song, &request(0)).unwrap_err();
    assert_eq!(error(b""), MidiError::NotMidi);
    assert_eq!(error(b"RIFF\0\0\0\0WAVE"), MidiError::NotMidi);
    assert_eq!(error(&vec![0; MAX_FILE_BYTES + 1]), MidiError::TooLarge);
    assert_eq!(error(&smf(2, 960, &[&note])), MidiError::Format(2));
    assert_eq!(error(&smf(1, 0xE728, &[&note])), MidiError::SmpteDivision);
    assert!(matches!(error(&smf(1, 0, &[&note])), MidiError::Damaged(_)));
    assert_eq!(error(&smf(1, 960, &[&[]])), MidiError::NoNotes);
    // Data without a status, a data byte over 127, a number of 5 bytes, a length past the end.
    for content in [
        &[0, 60, 1][..],
        &[0, 0x90, 60, 200],
        &[0x80, 0x80, 0x80, 0x80, 0, 0x90, 60, 1],
        &[0, 0xFF, 0x01, 0xFF, 0xFF, 0xFF, 0x7F],
        &[0, 0xF4],
    ] {
        assert!(matches!(
            error(&smf(1, 960, &[content])),
            MidiError::Damaged(_)
        ));
    }
    // A chunk that says it is 4 GB.
    let mut huge = smf(1, 960, &[&note]);
    huge[18..22].copy_from_slice(&[0xFF; 4]);
    assert!(matches!(error(&huge), MidiError::Damaged(_)));
}

#[test]
fn keeps_to_the_limits_of_a_song() {
    let mut song = empty_song();
    let error = |bytes: &[u8], song: &SongState, at| plan(bytes, song, &request(at)).unwrap_err();
    let many = |count: usize| {
        let mut content = vec![0, 0x90, 60, 1];
        content.extend([0, 60, 1].repeat(count - 1));
        content
    };
    let over = many(MAX_NOTES_PER_CLIP + 1);
    assert_eq!(
        error(&smf(0, 960, &[&over]), &song, 0),
        MidiError::TooManyNotesInClip
    );
    let over = many(MAX_NOTES + 1);
    assert_eq!(
        error(&smf(0, 960, &[&over]), &song, 0),
        MidiError::TooManyNotes
    );

    let note: &[u8] = &[0, 0x90, 60, 1, 1, 60, 0];
    assert!(plan(&smf(1, 960, &[note; 62]), &song, &request(0)).is_ok());
    assert_eq!(
        error(&smf(1, 960, &[note; 63]), &song, 0),
        MidiError::TooManyTracks
    );

    let far = [0xFF, 0xFF, 0xFF, 0x7F, 0x90, 60, 1, 1, 60, 0];
    assert_eq!(error(&smf(0, 960, &[&far]), &song, 0), MidiError::TooLong);
    assert_eq!(
        error(&smf(0, 960, &[note]), &song, MAX_SONG_TICKS),
        MidiError::TooLong
    );
    assert_eq!(
        error(&smf(0, 960, &[note]), &song, u64::MAX),
        MidiError::TooLong
    );

    add_clip(&mut song, CLIP, KEYS, 0, BEAT, 0);
    for i in 0..MAX_NOTES as u32 {
        add_note(&mut song, CLIP, i, 1, 60, 1);
    }
    assert_eq!(
        error(&smf(0, 960, &[note]), &song, 0),
        MidiError::TooManyNotes
    );
    song.clips.get_mut(&CLIP).unwrap().deleted = true;
    assert!(plan(&smf(0, 960, &[note]), &song, &request(0)).is_ok());
}

#[test]
fn tracks_past_the_synths_get_a_piano() {
    let note: &[u8] = &[0, 0x90, 60, 1, 1, 60, 0];
    let plan = plan(&smf(1, 960, &[note; 30]), &empty_song(), &request(0)).unwrap();
    let count = |i| plan.parts.iter().filter(|p| p.instrument == i).count();
    // One synth is in the song already. What neither has room for is a synth, as in the app.
    assert_eq!(
        (count(Instrument::Synth), count(Instrument::Piano)),
        (22, 8)
    );
}

#[test]
fn a_clip_comes_back_as_it_was() {
    let mut song = empty_song();
    add_clip(&mut song, CLIP, KEYS, 7_777, 4 * BEAT, 0);
    let notes = [
        (0, 480, 60, 1),
        (0, 960, 64, 127),
        (480, 480, 60, 64),
        (961, 7, 60, 100),
    ];
    // Ends inside another note of its pitch.
    let nested = [(1_000, 2_000, 70, 50), (1_100, 100, 70, 60)];
    for (start, len, pitch, vel) in notes.into_iter().chain(nested) {
        add_note(&mut song, CLIP, start, len, pitch, vel);
    }
    let out = export(&song, ExportScope::Clip(CLIP)).unwrap();
    assert_eq!((out.tracks, out.notes), (1, 6));
    let back = plan(&out.bytes, &empty_song(), &request(0)).unwrap();
    assert_eq!(back.parts.len(), 1);
    assert_eq!(back.parts[0].name, "Riff");
    assert_eq!(back.parts[0].length_ticks, 4 * BEAT);
    let expected: Vec<_> = notes.into_iter().chain(nested).collect();
    assert_eq!(notes_of(&back, 0), expected);
    assert_eq!(back.tempos, Some(vec![(0, 120_000)]));
    assert_eq!(back.time_signature, Some((4, 4)));
}

#[test]
fn exports_what_plays() {
    let mut song = empty_song();
    let (drums, silent, muted_clip) = (id(20), id(21), id(11));
    let rank = Rank::first().after().unwrap();
    song.tracks
        .insert(drums, track("Kit", TrackKind::Midi, rank.after().unwrap()));
    song.plugins
        .insert(id(22), plugin(drums, URI_BUILTIN_DRUMS));
    song.tracks
        .insert(silent, track("Silent", TrackKind::Midi, rank));
    song.plugins
        .insert(id(23), plugin(silent, URI_BUILTIN_SAMPLER));
    song.tracks.get_mut(&silent).unwrap().mute = true;

    // Trimmed: skips the first beat, plays two.
    add_clip(&mut song, CLIP, KEYS, 4 * BEAT, 2 * BEAT, BEAT);
    add_note(&mut song, CLIP, 0, 1_920, 50, 90); // starts before the window
    add_note(&mut song, CLIP, 960, 480, 51, 91);
    add_note(&mut song, CLIP, 2_400, 4_800, 52, 92); // goes past the end
    add_note(&mut song, CLIP, 2_880, 480, 53, 93); // starts at the end
    add_clip(&mut song, muted_clip, KEYS, 0, BEAT, 0);
    add_note(&mut song, muted_clip, 0, 480, 40, 94);
    song.clips.get_mut(&muted_clip).unwrap().mute = true;
    add_clip(&mut song, id(12), drums, 0, BEAT, 0);
    add_note(&mut song, id(12), 0, 480, 36, 95);
    add_clip(&mut song, id(13), silent, 0, BEAT, 0);
    add_note(&mut song, id(13), 0, 480, 41, 96);
    set_tempo(&mut song, id(5), 5 * BEAT, 90_000);
    song.meta.time_sig_num = 3;
    validate_song(&song).unwrap();

    let read = |scope| -> MidiFile { parse(&export(&song, scope).unwrap().bytes).unwrap() };
    let all = |file: &MidiFile| -> Vec<(u64, u64, u8, u8)> {
        let notes = file.tracks.iter().flat_map(|t| &t.notes);
        notes
            .map(|n| (n.start_tick, n.end_tick, n.channel, n.pitch))
            .collect()
    };

    let file = read(ExportScope::Song);
    let names: Vec<_> = file
        .tracks
        .iter()
        .map(|t| t.name.as_deref().unwrap())
        .collect();
    assert_eq!(names, ["Song é", "Keys", "Kit"]);
    let window = [(3_840, 4_320, 0, 51), (5_280, 5_760, 0, 52)];
    assert_eq!(all(&file), [window[0], window[1], (0, 480, 9, 36)]);
    let tempos: Vec<_> = file
        .tempos
        .iter()
        .map(|t| (t.tick, t.us_per_quarter))
        .collect();
    assert_eq!(tempos, [(0, 500_000), (5 * BEAT, 666_667)]);
    assert_eq!(
        (file.time_signatures[0].num, file.time_signatures[0].den),
        (3, Some(4))
    );

    assert_eq!(all(&read(ExportScope::Track(KEYS))), window);
    assert_eq!(all(&read(ExportScope::Track(silent))), [(0, 480, 0, 41)]);
    assert_eq!(all(&read(ExportScope::Clip(muted_clip))), [(0, 480, 0, 40)]);
    let clip = read(ExportScope::Clip(CLIP));
    assert_eq!(all(&clip), [(0, 480, 0, 51), (1_440, 1_920, 0, 52)]);
    assert_eq!(clip.tempos.len(), 2);
    assert_eq!(clip.tempos[1].tick, BEAT);

    song.tracks.get_mut(&drums).unwrap().solo = true;
    let solo = export(&song, ExportScope::Song).unwrap();
    assert_eq!((solo.tracks, solo.notes), (1, 1));
    for gone in [
        ExportScope::Clip(id(99)),
        ExportScope::Track(id(99)),
        ExportScope::Track(MASTER),
    ] {
        assert_eq!(export(&song, gone), Err(MidiError::NothingThere));
    }
    let none = export(&empty_song(), ExportScope::Song);
    assert_eq!(none, Err(MidiError::NothingThere));
}

/// Whatever comes in, no panic, and a plan only within the limits.
fn check(bytes: &[u8], song: &SongState, at_tick: u64) {
    if let Ok(plan) = plan(bytes, song, &request(at_tick)) {
        assert!(plan.note_count <= MAX_NOTES && plan.parts.len() < 64);
        for part in &plan.parts {
            assert!(!part.name.is_empty() && part.name.len() <= 64);
            assert!(part.length_ticks > 0);
            assert!(part.start_tick + part.length_ticks <= MAX_SONG_TICKS);
            for note in &part.notes {
                assert!(note.length_ticks > 0 && (1..=127).contains(&note.velocity));
                assert!(note.pitch <= 127);
                let end = u64::from(note.start_tick) + u64::from(note.length_ticks);
                assert!(end <= part.length_ticks);
            }
        }
        for &(tick, bpm) in plan.tempos.iter().flatten() {
            assert!(tick <= MAX_SONG_TICKS && (20_000..=400_000).contains(&bpm));
        }
    }
}

fn sample_file() -> Vec<u8> {
    let mut song = empty_song();
    add_clip(&mut song, CLIP, KEYS, 0, 8 * BEAT, 0);
    for i in 0..40 {
        add_note(
            &mut song,
            CLIP,
            i * 77,
            300,
            40 + (i % 7) as u8,
            1 + i as u8,
        );
    }
    set_tempo(&mut song, id(5), BEAT, 90_000);
    export(&song, ExportScope::Song).unwrap().bytes
}

#[test]
fn a_file_cut_anywhere_is_refused() {
    let bytes = sample_file();
    for len in 0..bytes.len() {
        assert!(parse(&bytes[..len]).is_err(), "cut at {len}");
    }
}

#[test]
fn survives_a_file_of_the_largest_size() {
    let song = empty_song();
    let fill = |unit: &[u8]| unit.repeat((MAX_FILE_BYTES - 64) / unit.len());
    for unit in [
        &[0xFF, 0xFF, 0xFF, 0x7F, 0xB0, 1, 1][..], // as far away as possible
        &[0, 0xFF, 0x51, 3, 7, 0xA1, 0x20],
        &[1, 0x90, 60, 1, 1, 0x80, 60, 0],
        &[0, 0xF0, 0],
    ] {
        check(&smf(1, 1, &[&fill(unit)]), &song, 0);
    }
    // As many empty tracks as a header can declare.
    check(&smf(1, 960, &vec![&[][..]; 65_535]), &song, 0);
}

/// Events that are mostly well formed, with damage: this gets further into a track than noise.
#[test]
fn survives_noise() {
    const COMMON: [u8; 12] = [
        0, 0, 1, 0x90, 0x99, 0x80, 0xFF, 0x51, 0x58, 0x2F, 0xB0, 0xF0,
    ];
    let song = empty_song();
    for seed in 1..=20_000u64 {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut random = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 32) as usize
        };
        let mut content = Vec::new();
        for _ in 0..random() % 60 {
            match random() % 8 {
                0 => content.push(random() as u8),
                1 => content.push(COMMON[random() % COMMON.len()]),
                2 => content.extend([0, 0xFF, 0x51, 3, random() as u8, random() as u8, 1]),
                3 => content.extend([0, 0xFF, 0x58, 2, random() as u8, random() as u8 % 10]),
                4 => content.extend([0xFF, 0xFF, 0x7F, 0xE0, 0, 0]),
                n => content.extend([
                    random() as u8 & 0x7F,
                    if n == 5 { 0x80 } else { 0x90 } | (random() as u8 & 0x0F),
                    60 + random() as u8 % 4,
                    random() as u8 & 0x7F,
                ]),
            }
        }
        let division = random() as u16 >> (random() % 16);
        check(
            &smf((seed % 2) as u16, division, &[&content, &content]),
            &song,
            0,
        );
        check(&content, &song, 0);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(1_000))]

    #[test]
    fn survives_damage(
        edits in prop::collection::vec((any::<prop::sample::Index>(), any::<u8>()), 1..12),
        at_tick in prop_oneof![Just(0), Just(MAX_SONG_TICKS), any::<u64>()],
    ) {
        let mut bytes = sample_file();
        for (index, value) in edits {
            let at = index.index(bytes.len());
            bytes[at] = value;
        }
        check(&bytes, &empty_song(), at_tick);
    }

    #[test]
    fn any_clip_round_trips(
        notes in prop::collection::vec((0u32..4_000, 1u32..2_000, 58u8..62, 1u8..128), 1..14),
        bpm_milli in 20_000u32..=400_000,
    ) {
        let mut song = empty_song();
        song.tempo_events.clear();
        set_tempo(&mut song, id(4), 0, bpm_milli);
        add_clip(&mut song, CLIP, KEYS, 123, 8 * BEAT, 0);
        for &(start, len, pitch, vel) in &notes {
            add_note(&mut song, CLIP, start, len, pitch, vel);
        }
        let bytes = export(&song, ExportScope::Clip(CLIP)).unwrap().bytes;
        let mut request = request(0);
        request.track_id = Some(KEYS);
        // Notes of one clip may be spread over channels; the track is format 1, so they stay one.
        let plan = plan(&bytes, &empty_song(), &request).unwrap();
        prop_assert_eq!(plan.parts.len(), 1);
        let mut back = notes_of(&plan, 0);
        let mut notes = notes;
        back.sort_unstable();
        notes.sort_unstable();
        prop_assert_eq!(back, notes);
        let near = plan.tempos.unwrap()[0].1.abs_diff(bpm_milli);
        prop_assert!(near <= 2, "{} off", near);
    }
}
