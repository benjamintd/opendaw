import type { AudioEnginePort } from "../contracts/ports.ts";
import { BrowserAudioEngine } from "./engine.ts";

export { BrowserAudioEngine } from "./engine.ts";

/** The browser audio engine. Call `init()` before anything else. */
export function createAudioEngine(): AudioEnginePort {
  return new BrowserAudioEngine();
}
