/** Rust/TypeScript parity on Chunk 2's golden vectors (ADR 0002 §2.7). */
import { describe, expect, it } from "vitest";
import { ProtocolError, type ChangeBatch } from "../src/protocol";
import { TsBatchValidator } from "../src/validator";

interface Vector {
  name: string;
  input_json: string;
  pad_trailing_spaces_to_bytes?: number;
  expect_ok: boolean;
  expected_canonical_json?: string;
  expected_error_code?: string;
}
interface VectorFile {
  version: number;
  master_track_id: string;
  expected_actor_id: string;
  server_now_ms: number;
  vectors: Vector[];
}

const files = import.meta.glob<VectorFile>("../../../crates/daw-crdt/tests/vectors/validation_v1.json", {
  eager: true,
  import: "default",
});
const file = Object.values(files)[0];

/** Rust prints the shortest decimal for an f32, which JSON.parse reads as a nearby f64. */
function parseCanonical(json: string): ChangeBatch {
  return JSON.parse(json, (_key, node: unknown) => {
    const cell = node as { type?: unknown; value?: unknown } | null;
    return cell?.type === "finite_f32" ? { ...cell, value: Math.fround(cell.value as number) } : node;
  }) as ChangeBatch;
}

describe("validation_v1.json parity", () => {
  it("finds version 1 of the vectors", () => {
    expect(file?.version).toBe(1);
    expect(file!.vectors.length).toBeGreaterThan(0);
  });

  it.each(file?.vectors ?? [])("$name", (vector) => {
    const validator = new TsBatchValidator();
    const run = () => {
      const json = vector.input_json.padEnd(vector.pad_trailing_spaces_to_bytes ?? 0, " ");
      const batch = validator.validateJson(json, { master_track_id: file!.master_track_id });
      validator.validateClock(batch.hlc, {
        actor_id: file!.expected_actor_id,
        server_now_ms: file!.server_now_ms,
        last_hlc: { wall_ms: 0, counter: 0 },
      });
      return batch;
    };
    if (vector.expect_ok) {
      expect(run()).toEqual(parseCanonical(vector.expected_canonical_json!));
    } else {
      let code = "accepted";
      try {
        run();
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        code = error.code;
      }
      expect(code).toBe(vector.expected_error_code);
    }
  });
});
