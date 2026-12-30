import rawFactoryGrooves from "../../../crates/daw-model/tests/vectors/factory_grooves_v1.json";
import type { GrooveDto } from "./types";

/** A groove that every song can copy into its pool. */
export interface FactoryGrooveDto extends Omit<GrooveDto, "id"> {
  /** Folder in a browser. */
  category: string;
}

/** Mirrors `daw_model::grooves::factory_grooves`; a Rust test keeps the file in step. */
export const FACTORY_GROOVES = rawFactoryGrooves as unknown as readonly FactoryGrooveDto[];
