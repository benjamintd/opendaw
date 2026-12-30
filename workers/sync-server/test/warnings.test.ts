/** Rust/TypeScript parity on the warnings of PRD 0017 §3.6. */
import { describe, expect, it } from "vitest";
import * as L from "../src/limits";
import { type BatchWarning, type CellKey, type CellValue, type CellWrite } from "../src/protocol";
import { cellKeyString } from "../src/validator";
import { batchWarnings, type WarningCells } from "../src/warnings";
import file from "../../../crates/daw-crdt/tests/vectors/batch_warnings_v1.json";

const cases = file.cases as unknown as { name: string; before: CellWrite[]; batch: CellWrite[]; warnings: BatchWarning[] }[];

function cellsOf(writes: CellWrite[]): WarningCells {
  const cells = new Map<string, { key: CellKey; value: CellValue }>();
  for (const [key, value] of writes) {
    const f32 = value.type === "finite_f32" ? { ...value, value: Math.fround(value.value) } : value;
    cells.set(cellKeyString(key), { key, value: f32 });
  }
  return {
    value: (table, entity_id, field_id) => cells.get(cellKeyString({ table, entity_id, field_id }))?.value,
    table: (table) =>
      [...cells.values()]
        .filter(({ key }) => key.table === table)
        .map(({ key, value }) => ({ ...key, value }))
        .sort((a, b) => (a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : a.field_id - b.field_id)),
  };
}

describe("batch_warnings_v1.json parity", () => {
  it("has the instance limits of the engine", () => {
    expect(L.MAX_PLUGIN_INSTANCES).toEqual(file.max_plugin_instances);
  });

  it.each(cases)("$name", ({ before, batch, warnings }) => {
    const keys = batch.map(([key]) => key);
    expect(batchWarnings(cellsOf([...before, ...batch]), keys)).toEqual(warnings);
  });
});
