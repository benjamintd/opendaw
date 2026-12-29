import React from "react";
import { createRoot } from "react-dom/client";
import { createPorts } from "./state/createPorts";
import { DawController } from "./state/dawStore";
import type { SessionConfig } from "./state/session";
import { openSession } from "./state/signIn";
import { DawApp } from "./ui/DawApp";
import { applyTokensToRoot } from "./ui/tokens";

applyTokensToRoot();

const demoSession: SessionConfig = { songId: "demo", apiBaseUrl: window.location.origin, token: "" };
const root = createRoot(document.getElementById("root")!);

async function start(): Promise<void> {
  const { location, history, localStorage: storage } = window;
  const session = await openSession({ location, history, storage });
  const ports = await createPorts(session);
  root.render(
    <React.StrictMode>
      <DawApp controller={new DawController(ports)} session={session ?? demoSession} />
    </React.StrictMode>,
  );
}

start().catch((err: unknown) => {
  console.error(err);
  root.render(
    <div className="daw-blocking-overlay" role="alert">
      Engine failed to load — reload
    </div>,
  );
});
