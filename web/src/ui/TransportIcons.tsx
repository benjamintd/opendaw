/** The icons of the top bar and the track headers. They are drawn on a grid of 16 px. */

import React from "react";

const PATHS = {
  sounds: <path d="M4 3h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM6 3v10" />,
  rightPanel: <path d="M4 3h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM10 3v10" />,
  bottomPanel: <path d="M4 3h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM2 9h12" />,
  undo: <path d="M5.5 3.5l-3 3 3 3M2.5 6.5H10a3.2 3.2 0 0 1 0 6.4H7" />,
  redo: <path d="M10.5 3.5l3 3-3 3M13.5 6.5H6a3.2 3.2 0 0 0 0 6.4h3" />,
  start: <path className="daw-icon__solid" d="M4 3.5h1.5v9H4zM13 3.5v9L6.5 8z" />,
  stop: <rect className="daw-icon__solid" x="4" y="4" width="8" height="8" rx="1" />,
  play: (
    <path
      className="daw-icon__solid"
      d="M5 3.2v9.6a.5.5 0 0 0 .77.42l7.3-4.8a.5.5 0 0 0 0-.84l-7.3-4.8A.5.5 0 0 0 5 3.2z"
    />
  ),
  record: <circle className="daw-icon__solid" cx="8" cy="8" r="4.5" />,
  metronome: <path d="M6.3 2.5h3.4l2.8 11h-9zM8 10.5 12.5 5" />,
  loop: <path d="M3 7.5V7a2.5 2.5 0 0 1 2.5-2.5H13M11 2.5l2 2-2 2M13 8.5V9a2.5 2.5 0 0 1-2.5 2.5H3M5 13.5l-2-2 2-2" />,
  keys: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M6 3v10M10 3v10" />
      <path className="daw-icon__solid" d="M5 3h2v5H5zM9 3h2v5H9z" />
    </>
  ),
  grid: <path d="M4 3v10M8 3v10M12 3v10" />,
  pencil: <path d="M11.2 2.8a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3zM9.8 4.2l2 2" />,
  tuner: <path d="M5 2v4.5a3 3 0 0 0 6 0V2M8 9.5V14" />,
  export: <path d="M8 10V2.5M5 5l3-3 3 3M3 9.5v3a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  close: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
  automation: (
    <>
      <path d="M2.5 11.5 6 6l3.5 3.5 4-6" />
      <circle className="daw-icon__solid" cx="6" cy="6" r="1.2" />
    </>
  ),
  speaker: (
    <>
      <path className="daw-icon__solid" d="M2.5 6v4H5l3.5 3V3L5 6z" />
      <path d="M10.7 6a2.8 2.8 0 0 1 0 4M12.4 4a5.6 5.6 0 0 1 0 8" />
    </>
  ),
  rows: <path d="M3 4.5h10M3 8h10M3 11.5h10" />,
  microphone: <path d="M8 2a2 2 0 0 1 2 2v3a2 2 0 0 1-4 0V4a2 2 0 0 1 2-2zM3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2" />,
  more: (
    <path
      className="daw-icon__solid"
      d="M2.9 8a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 1 0-2.2 0M6.9 8a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 1 0-2.2 0M10.9 8a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 1 0-2.2 0"
    />
  ),
} as const;

/** 14 px in the top bar and panels, 12 in a track. */
export const TransportIcon: React.FC<{ name: keyof typeof PATHS; sizePx?: 12 | 14 }> = ({ name, sizePx = 14 }) => (
  <svg className="daw-icon daw-icon--bar" width={sizePx} height={sizePx} viewBox="0 0 16 16" aria-hidden="true">
    {PATHS[name]}
  </svg>
);
