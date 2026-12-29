// Smoke-tests the generated daw-client bindings through their real JS boundary.
//
//   crates/daw-wasm/build.sh && node crates/daw-wasm/tests/client_bindings.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CrdtEngine, builtin_plugins_json, initSync } from "../../../web/src/wasm/daw_client/daw_client.js";

const out = new URL("../../../web/src/wasm/daw_client/", import.meta.url);
assert.doesNotMatch(readFileSync(new URL("daw_client.d.ts", out), "utf8"), /bigint/i);
initSync({ module: readFileSync(new URL("daw_client_bg.wasm", out)) });

const id = (n) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const [me, server, master, tempo] = [1, 2, 3, 4].map(id);
const now = 1_700_000_000_000;

assert.equal(JSON.parse(builtin_plugins_json()).length, 12);
assert.throws(() => new CrdtEngine("nope"), /actorId/);
assert.equal(new CrdtEngine(me).canUndo(), false);

const engine = CrdtEngine.seeded(me, server, master, tempo);
engine.setActorId(me);
engine.syncServerClock(now + 250, now);
assert.equal(engine.clockOffsetMs(), 250);

const gain = () => JSON.parse(engine.songStateJson()).tracks[master].gain_db;
const setGain = (value, n) =>
  engine.applyLocalBatch(JSON.stringify({
    batch_id: id(n),
    hlc: JSON.parse(engine.tickHlc(now)),
    label: "Set gain",
    assets: [],
    writes: [[{ table: 2, entity_id: master, field_id: 4 }, { type: "finite_f32", value }]],
  }));
setGain(-3.1, 10);
setGain(-6, 11);
assert.throws(() => setGain(99, 12), Error);
assert.equal(gain(), -6);

engine.applyLocalBatch(engine.buildSelectiveUndo(id(13), now));
assert.equal(gain(), -3.1);
engine.applyLocalBatch(engine.buildSelectiveRedo(id(14), now));
assert.equal(gain(), -6);
assert.equal(engine.buildSelectiveRedo(id(15), now), undefined);

setGain(-9, 16);
assert.equal(engine.discardLocalBatch(id(16)), true);
assert.equal(engine.discardLocalBatch(id(16)), false);
assert.equal(gain(), -6);
assert.equal(engine.ackLocalBatch(id(10)), true);
assert.equal(engine.discardLocalBatch(id(10)), false);

const revision = engine.revision();
const hlc = { wall_ms: now + 9_000, counter: 0, actor_id: server };
const cells = [{
  key: { table: 2, entity_id: master, field_id: 4 },
  value: { type: "finite_f32", value: 1 },
  hlc,
}];
const delta = { from_seq: 0, to_seq: 1, has_more: false, assets: [], cells };
assert.equal(engine.mergeDelta(JSON.stringify(delta), now), 1);
assert.notEqual(engine.revision(), revision);
assert.equal(engine.observeHlc(JSON.stringify({ ...hlc, wall_ms: now + 1e6 }), now), false);

assert.equal(engine.tickToSample(960), 24_000);
assert.equal(engine.sampleToTick(-24_000), -960);

const graph = engine.compileGraph(null);
assert.ok(graph instanceof Uint8Array);
assert.equal(Buffer.from(graph.subarray(0, 4)).toString(), "DGRF");
assert.deepEqual(JSON.parse(engine.trackSlotsJson()), { [master]: 0 });
assert.deepEqual(JSON.parse(engine.diagnosticsJson()), []);
assert.ok(engine.compileGraph(master) instanceof Uint8Array);
engine.free();
console.log("ok  daw-client bindings");
