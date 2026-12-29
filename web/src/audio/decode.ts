/** Decodes an audio file to 48 kHz mono or stereo planes (main thread: Workers cannot decode). */
import { CANONICAL_SAMPLE_RATE_HZ, MAX_ASSET_SAMPLES } from "../contracts/types.ts";

export async function decodeTo48k(file: Blob): Promise<AudioBuffer> {
  // `decodeAudioData` resamples to the rate of its context.
  const decoder = new OfflineAudioContext(2, 1, CANONICAL_SAMPLE_RATE_HZ);
  const decoded = await decoder.decodeAudioData(await file.arrayBuffer());
  if (decoded.length === 0) throw new Error("The file contains no audio");
  if (decoded.length > MAX_ASSET_SAMPLES) throw new Error("The file is longer than one hour");
  if (decoded.numberOfChannels <= 2 && decoded.sampleRate === CANONICAL_SAMPLE_RATE_HZ) return decoded;

  const frames = Math.ceil((decoded.length * CANONICAL_SAMPLE_RATE_HZ) / decoded.sampleRate);
  const mixer = new OfflineAudioContext(Math.min(2, decoded.numberOfChannels), frames, CANONICAL_SAMPLE_RATE_HZ);
  const source = mixer.createBufferSource();
  source.buffer = decoded;
  source.connect(mixer.destination);
  source.start();
  return mixer.startRendering();
}
