import React from "react";
import { createRoot } from "react-dom/client";
import { createPorts } from "./state/createPorts";
import { DawController } from "./state/dawStore";
import { readSession, type SessionConfig } from "./state/session";
import { DawApp } from "./ui/DawApp";
import { applyTokensToRoot } from "./ui/tokens";

applyTokensToRoot();

const session: SessionConfig | null = readSession({
  location: window.location,
  history: window.history,
  storage: window.localStorage,
});
const demoSession: SessionConfig = { songId: "demo", apiBaseUrl: window.location.origin, token: "" };
const root = createRoot(document.getElementById("root")!);

createPorts(session).then(
  (ports) =>
    root.render(
      <React.StrictMode>
        <DawApp controller={new DawController(ports)} session={session ?? demoSession} />
      </React.StrictMode>,
    ),
  (err: unknown) => {
    console.error(err);
    root.render(
      <div className="daw-blocking-overlay" role="alert">
        Engine failed to load — reload
      </div>,
    );
  },
);
