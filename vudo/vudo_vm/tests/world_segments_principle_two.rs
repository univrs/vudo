//! RFC 0010 §3.4 on a DOL world with sound and recorded commands: Principle 2
//! (`demos/principle-two`, dol#195) cut into segments.
//!
//! dol#195 gives the room `restored()`, so a segment restores a snapshot and
//! runs on as the whole run did. Oracles, for a narrative without acts
//! (the-chord-holds, 599 ticks) and one with acts (feeling, 899 ticks, kind 4
//! commands): the segments chain, every segment replays alone from its
//! snapshot, and the segments' checkpoints and events, joined, are the whole
//! run's.
//!
//! Sound after a cut. A world defines an envelope (0x8101) or voice (0x8102)
//! once and then only plays notes (0x8103) that name it, so a segment's own
//! events may play notes whose definitions were recorded before its start.
//! A host that plays a segment alone carries over, for each envelope and
//! voice id, the last definition recorded in the earlier segments, and the
//! world is unchanged (VUDO session, 2026-12-29). The oracle is an offline
//! render that resolves notes the way `demos/_shared/sound.js` does: the
//! segments rendered with carried definitions are the whole run rendered.
//! Negative oracle: without the carry, the-chord-holds' later segments play
//! notes on voices they never define.

use std::collections::BTreeMap;
use std::path::PathBuf;

use vudo_vm::world::driver::{DriverConfig, WorldDriver, WorldScript};
use vudo_vm::world::record::{
    record_segments, replay_segment, verify_chain, RecordedEvent, RunCore, RunInputs, Segment,
};

const WASM: &str = "demos/principle-two/vendor/principle_two.wasm";
const VM: &str = "0123456789abcdef0123456789abcdef01234567";

const ENVELOPE: u16 = 0x8101;
const VOICE: u16 = 0x8102;
const NOTE: u16 = 0x8103;

fn read(rel: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn config() -> DriverConfig {
    DriverConfig::granting(&WorldDriver::world_capabilities())
}

fn inputs() -> RunInputs {
    RunInputs {
        dol_source: None,
        compiler: "dol 0.9.0".into(),
        vm_commit: VM.into(),
        seed: None,
        parameters: BTreeMap::new(),
        checkpoint_every: 100,
    }
}

/// One narrative cut every `every` ticks: the module, its segments and the
/// whole-run core.
fn segments(narrative: &str, every: u64) -> (Vec<u8>, Vec<Segment>, RunCore) {
    let wasm = read(WASM);
    let script = WorldScript::from_json(
        &String::from_utf8(read(&format!(
            "demos/principle-two/scripts/{narrative}.script.json"
        )))
        .unwrap(),
    )
    .unwrap();
    let mut d = WorldDriver::new(&wasm, config()).unwrap();
    let out = d.run_script(&script).unwrap();
    let log = d.input_log().unwrap().unwrap();
    let whole = RunCore::from_run(&wasm, &log, &out, &inputs(), config()).unwrap();
    let segs = record_segments(&wasm, &log, &out, &inputs(), config(), every).unwrap();
    (wasm, segs, whole)
}

fn end(s: &Segment) -> u64 {
    s.core.checkpoints.last().unwrap().tick
}

/// The envelope and voice definitions a host holds, by id.
#[derive(Clone, Default)]
struct Defs {
    envelopes: BTreeMap<u32, [i32; 4]>,
    voices: BTreeMap<u32, (i32, u32)>,
}

/// A note as a host plays it: its definitions resolved at the note.
#[derive(Debug, PartialEq)]
struct Played {
    tick: u64,
    timbre: i32,
    /// Sustain ‰, attack, decay and release µs.
    envelope: [i32; 4],
    loudness: u16,
    pitch: i32,
    offset: i32,
    length: i32,
}

/// Plays `events` in log order on top of `defs`, as `sound.js` does: a
/// definition replaces the last one with its id, and a note takes its voice,
/// and that voice's envelope, as they stand when it plays.
fn render(defs: &mut Defs, events: &[RecordedEvent]) -> Result<Vec<Played>, String> {
    let mut played = Vec::new();
    for e in events {
        let [v0, v1, v2] = e.value;
        match e.kind {
            ENVELOPE => {
                defs.envelopes.insert(e.subject, [e.aux as i32, v0, v1, v2]);
            }
            VOICE => {
                defs.voices.insert(e.subject, (v0, v1 as u32));
            }
            NOTE => {
                let (timbre, env) = *defs.voices.get(&e.subject).ok_or_else(|| {
                    format!(
                        "tick {}: a note on voice {} with no definition",
                        e.tick, e.subject
                    )
                })?;
                let envelope = *defs.envelopes.get(&env).ok_or_else(|| {
                    format!(
                        "tick {}: voice {} names envelope {env} with no definition",
                        e.tick, e.subject
                    )
                })?;
                played.push(Played {
                    tick: e.tick,
                    timbre,
                    envelope,
                    loudness: e.aux,
                    pitch: v0,
                    offset: v1,
                    length: v2,
                });
            }
            _ => {}
        }
    }
    Ok(played)
}

#[test]
fn principle_two_segments_replay_alone_and_join_to_the_whole_run() {
    for (narrative, ends) in [
        ("the-chord-holds", &[200, 400, 599][..]),
        ("feeling", &[200, 400, 600, 800, 899][..]),
    ] {
        let (wasm, segs, whole) = segments(narrative, 200);
        let got: Vec<u64> = segs.iter().map(end).collect();
        assert_eq!(got, ends, "{narrative}: where the cuts fall");

        let cores: Vec<RunCore> = segs.iter().map(|s| s.core.clone()).collect();
        verify_chain(&cores).unwrap();
        let mut start = 0;
        for s in &segs {
            let out = replay_segment(&wasm, &s.core, s.snapshot.as_deref(), config(), VM)
                .unwrap_or_else(|e| panic!("{narrative}: segment after {start}: {e}"));
            assert_eq!(
                out.state_hash_hex(),
                s.core.checkpoints.last().unwrap().state_hash,
                "{narrative}: segment after {start} replays alone"
            );
            assert!(
                s.core
                    .events
                    .iter()
                    .all(|e| e.tick > start && e.tick <= end(s)),
                "{narrative}: a segment records only its own ticks"
            );
            start = end(s);
        }

        let last = *ends.last().unwrap();
        let joined: Vec<_> = segs
            .iter()
            .flat_map(|s| s.core.checkpoints.clone())
            .filter(|c| c.tick % 100 == 0 || c.tick == last)
            .collect();
        assert_eq!(joined, whole.checkpoints, "{narrative}: checkpoints");
        let joined: Vec<_> = segs.iter().flat_map(|s| s.core.events.clone()).collect();
        assert_eq!(joined, whole.events, "{narrative}: events, sound included");
        assert!(
            whole.events.iter().any(|e| e.kind == NOTE),
            "{narrative}: the run sings"
        );
    }
}

#[test]
fn sound_after_a_cut_renders_the_same_with_carried_definitions() {
    for narrative in ["the-chord-holds", "feeling"] {
        let (_, segs, whole) = segments(narrative, 200);
        let heard = render(&mut Defs::default(), &whole.events).unwrap();

        let mut carried = Defs::default();
        let mut joined = Vec::new();
        for s in &segs {
            // A host playing this segment alone starts from the definitions
            // the earlier segments recorded.
            let mut defs = carried.clone();
            joined.extend(render(&mut defs, &s.core.events).unwrap());
            carried = defs;
        }
        assert_eq!(
            joined, heard,
            "{narrative}: the same notes, played the same"
        );
    }

    // Without the carry, a segment after the first plays notes on voices it
    // never defines: the-chord-holds defines its voices at tick 1 only.
    let (_, segs, _) = segments("the-chord-holds", 200);
    for s in &segs[1..] {
        assert!(s.core.events.iter().any(|e| e.kind == NOTE));
        let err = render(&mut Defs::default(), &s.core.events).unwrap_err();
        assert!(err.contains("no definition"), "{err}");
    }
}
