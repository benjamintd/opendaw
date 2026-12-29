import { useEffect, useReducer, useRef } from "react";
import { tempoMapOf } from "../../state/tempoChanges";
import { useLiveChoice, type EditorProps } from "./editorKit";

/** The tempo where the song is. It follows ramps while the song plays. */
function useBpm({ controller, timeline }: Pick<EditorProps, "controller" | "timeline">): number {
  const tickRef = useRef(controller.getSnapshot().tempoTick);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const bpmNow = () => tempoMapOf(controller.getSnapshot().song).getBpmMilliAtTick(tickRef.current) / 1000;
  const bpm = bpmNow();
  const shownRef = useRef(bpm);
  shownRef.current = bpm;
  const bpmNowRef = useRef(bpmNow);
  bpmNowRef.current = bpmNow;
  useEffect(() => {
    if (!timeline) return;
    const onFrame = ({ transportSample }: { transportSample: number }) => {
      tickRef.current = tempoMapOf(controller.getSnapshot().song).sampleToTick(transportSample);
      if (bpmNowRef.current() !== shownRef.current) redraw();
    };
    timeline.frameListeners.add(onFrame);
    return () => void timeline.frameListeners.delete(onFrame);
  }, [controller, timeline]);
  return bpm;
}

/** The tempo, and the choice of `sync` that sounds now. */
export function useTempoSync(props: EditorProps): { bpm: number; sync: number } {
  const bpm = useBpm(props);
  const param = props.descriptor.params.find((p) => p.key === "sync");
  const sync = useLiveChoice(props.controller, props.pluginId, param, param ? props.valueOf(param) : 0);
  return { bpm, sync };
}
