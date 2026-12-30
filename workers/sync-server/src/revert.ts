/** What undoing a batch, or all batches of a group, has to write (ADR 0002 §2.6, PRD 0017 §3.4). */
import { utf8Length } from "./bytes";
import { DELETED_FIELD, OPTIONAL_FIELDS } from "./fields";
import * as L from "./limits";
import { TableId, compareHlc, type CellEntry, type CellKey, type CellValue, type CellWrite, type Hlc } from "./protocol";

/** One cell that a batch changed, as stored in `batch_history.undo_payload_json`. */
export interface UndoCell {
  key: CellKey;
  prev_value: CellValue | null;
  /** Missing in history from before groups, which has no use for it. */
  prev_hlc?: Hlc | null;
}

export interface UndoBatch {
  hlc: Hlc;
  cells: UndoCell[];
}

const cellId = ({ table, entity_id, field_id }: CellKey) => `${table}/${entity_id}/${field_id}`;

/** `batches` are newest first. A cell that someone else changed later stays, and is counted. */
export function revertWrites(
  batches: Iterable<UndoBatch>,
  readCell: (key: CellKey) => CellEntry | null,
): { writes: CellWrite[]; skippedConflicts: number } {
  const created = new Set<string>();
  /** `undo` is null for a cell that stays. Two batches of a group may have changed the same cell. */
  const cells = new Map<string, { undo: UndoCell | null; current: CellValue | null }>();
  for (const { hlc, cells: undo } of batches) {
    for (const cell of undo) {
      const { key, prev_value: prevValue } = cell;
      if (prevValue === null && key.field_id === DELETED_FIELD[key.table]) created.add(`${key.table}/${key.entity_id}`);
      const known = cells.get(cellId(key));
      if (known) {
        // Go on to before this batch, but not past an edit between the two by someone else.
        const prevHlc = known.undo?.prev_hlc;
        if (prevHlc && compareHlc(prevHlc, hlc) === 0) known.undo = cell;
        continue;
      }
      const current = readCell(key);
      const isOurs = current !== null && compareHlc(current.hlc, hlc) === 0;
      cells.set(cellId(key), { undo: isOurs ? cell : null, current: current?.value ?? null });
    }
  }

  const writes: CellWrite[] = [];
  let skippedConflicts = 0;
  for (const { undo, current } of cells.values()) {
    if (!undo) {
      skippedConflicts++;
      continue;
    }
    const { key, prev_value: prevValue } = undo;
    const defaultValue = OPTIONAL_FIELDS[key.table]?.get(key.field_id);
    if (created.has(`${key.table}/${key.entity_id}`)) {
      if (key.field_id === DELETED_FIELD[key.table]) writes.push([key, { type: "bool", value: true }]);
    } else if (prevValue !== null) writes.push([key, prevValue]);
    else if (key.table === TableId.PluginParam || key.table === TableId.PadSample) writes.push([key, { type: "unset" }]);
    else if (defaultValue) writes.push([key, defaultValue]);
    else if (current?.type === "note") writes.push([key, { type: "note", value: { ...current.value, deleted: true } }]);
    else skippedConflicts++;
  }
  return { writes, skippedConflicts };
}

/** Splits writes so that each part fits one batch, and so one `Delta` frame. At least one part. */
export function splitWrites(writes: readonly CellWrite[]): CellWrite[][] {
  const parts: CellWrite[][] = [[]];
  let bytes = 0;
  for (const write of writes) {
    const size = utf8Length(JSON.stringify(write)) + 1;
    const part = parts.at(-1)!;
    if (part.length >= L.MAX_WRITES_PER_BATCH || (part.length > 0 && bytes + size > L.MAX_BATCH_JSON_BYTES)) {
      parts.push([write]);
      bytes = size;
    } else {
      part.push(write);
      bytes += size;
    }
  }
  return parts;
}
