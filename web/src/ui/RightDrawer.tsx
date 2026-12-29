import React, { useEffect, useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ, type InputChannelMode, type Role } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { Icon } from "./controls";
import { ExportPanel } from "./ExportPanel";
import type { MeterRegistry } from "./meterRegistry";
import { formatMs } from "./meters";
import { INPUT_MODE_LABEL } from "./TrackHeaders";
import { rateMismatchText } from "./TransportBar";
import { Tuner } from "./Tuner";

const RTL_NUDGES_SAMPLES = [-16, -1, 1, 16] as const;
const INPUT_METER_WIDTH_PX = 246;

export interface RightDrawerProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
}

export const RightDrawer: React.FC<RightDrawerProps> = (props) => {
  const { controller, snapshot } = props;
  if (!snapshot.rightDrawerOpen) return null;
  const tab = snapshot.rightDrawerTab === "export" && snapshot.role !== "editor" ? "activity" : snapshot.rightDrawerTab;
  return (
    <aside className="daw-drawer" data-testid="right-drawer">
      <div className="daw-drawer__tabs" role="tablist">
        <TabButton active={tab === "activity"} onSelect={() => controller.toggleRightDrawerTab("activity")}>
          Activity
        </TabButton>
        {snapshot.role === "editor" && (
          <TabButton active={tab === "export"} testId="export-tab" onSelect={() => controller.toggleRightDrawerTab("export")}>
            Export
          </TabButton>
        )}
        <TabButton active={tab === "audio"} onSelect={() => controller.toggleRightDrawerTab("audio")}>
          Audio <Icon name="gear" />
        </TabButton>
      </div>
      <div className="daw-drawer__body">
        {tab === "activity" ? (
          <Activity {...props} />
        ) : tab === "export" ? (
          <ExportPanel controller={controller} snapshot={snapshot} />
        ) : (
          <AudioSetup {...props} />
        )}
      </div>
    </aside>
  );
};

/** Tabs select; closing the panel is what the transport bar's toggles do. */
const TabButton: React.FC<{ active: boolean; onSelect: () => void; testId?: string; children: React.ReactNode }> = ({
  active,
  onSelect,
  testId,
  children,
}) => (
  <button
    type="button"
    role="tab"
    aria-selected={active}
    className={`daw-btn daw-btn--xs ${active ? "daw-btn--tab-active" : ""}`}
    data-testid={testId}
    onClick={() => !active && onSelect()}
  >
    {children}
  </button>
);

const Activity: React.FC<RightDrawerProps> = ({ controller, snapshot }) => {
  const isEditor = snapshot.role === "editor";
  const showTokens = isEditor && snapshot.activitySubTab === "tokens";
  return (
    <>
      {isEditor && (
        <div className="daw-group" role="tablist">
          <TabButton active={!showTokens} onSelect={() => controller.setActivitySubTab("history")}>
            History
          </TabButton>
          <TabButton
            active={showTokens}
            testId="agent-tokens-tab"
            onSelect={() => controller.setActivitySubTab("tokens")}
          >
            Tokens
          </TabButton>
        </div>
      )}
      {showTokens ? (
        <AgentTokens controller={controller} snapshot={snapshot} />
      ) : (
        <div className="daw-list" data-testid="history-list">
          {snapshot.history.map((entry) => (
            <div
              key={entry.batch_id}
              className={`daw-list__row ${entry.actor_kind === "agent" ? "daw-list__row--agent" : ""}`}
            >
              {entry.actor_kind === "agent" && <span className="daw-peer-badge daw-peer-badge--agent">[A]</span>}
              <span className="daw-list__main daw-ellipsis" data-tip={entry.label}>
                {entry.label}
              </span>
              <span className="daw-mono daw-secondary">#{entry.server_seq}</span>
              <button
                type="button"
                className="daw-btn daw-btn--xs"
                data-tip="Revert batch"
                aria-label={`Revert ${entry.label}`}
                disabled={!isEditor}
                data-testid={`revert-btn-${entry.batch_id}`}
                onClick={() => void controller.revertBatch(entry.batch_id, `Revert: ${entry.label}`)}
              >
                Revert
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
};

/** All that an agent needs to start, except the site password: that one is for the person to pass on. */
export function agentInvite(origin: string, songId: string, secret: string): string {
  return `Please work on this song with me: ${origin}/#song=${songId}
Read ${origin}/llms.txt first. It explains how.
Token for this song: ${secret}
If the site asks for a password, ask me for it.`;
}

const AgentTokens: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const [label, setLabel] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const secret = snapshot.lastMintedToken?.secretToken;
  const [copied, setCopied] = useState<string | null>(null);
  const copyButton = (name: string, text: string) => (
    <button
      type="button"
      className="daw-btn daw-btn--xs"
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => setCopied(text),
          () => undefined, // the text is selectable
        )
      }
    >
      {copied === text ? "Copied" : name}
    </button>
  );
  const invite = secret && agentInvite(window.location.origin, controller.getExportSessionConfig().songId, secret);
  return (
    <div className="daw-list" data-testid="agent-tokens-drawer">
      <form
        className="daw-row"
        onSubmit={(e) => {
          e.preventDefault();
          void controller.createAgentToken(label, role);
          setLabel("");
        }}
      >
        <input
          className="daw-input"
          aria-label="Token label"
          placeholder="Label"
          maxLength={64}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <select
          className="daw-select"
          aria-label="Token role"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
        >
          <option value="editor">editor</option>
          <option value="viewer">viewer</option>
        </select>
        <button type="submit" className="daw-btn daw-btn--xs">
          + Token
        </button>
      </form>
      {secret && invite && (
        <div className="daw-secret-box">
          <div className="daw-secret-box__invite" data-testid="agent-invite">
            {invite}
          </div>
          <div className="daw-row">
            {copyButton("Copy invite", invite)}
            {copyButton("Copy token only", secret)}
          </div>
        </div>
      )}
      {snapshot.agentTokens.map((token) => (
        <div key={token.token_id} className="daw-list__row daw-list__row--agent">
          <span className="daw-list__main daw-ellipsis" data-tip={token.label}>
            {token.label}
          </span>
          <span className="daw-secondary">{token.role}</span>
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            aria-label={`Revoke ${token.label}`}
            disabled={token.revoked_at_ms !== null}
            onClick={() => void controller.revokeAgentToken(token.token_id)}
          >
            {token.revoked_at_ms === null ? "Revoke" : "Revoked"}
          </button>
        </div>
      ))}
    </div>
  );
};

/** Device names are blank until the microphone has been allowed once, so list again on arming. */
function useAudioDevices(refreshKey: unknown): MediaDeviceInfo[] {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const media = navigator.mediaDevices as MediaDevices | undefined;
    if (!media?.enumerateDevices) return;
    let cancelled = false;
    const refresh = () => {
      media.enumerateDevices().then(
        (list) => !cancelled && setDevices(list.filter((d) => d.deviceId && d.deviceId !== "default" && d.label)),
        () => undefined,
      );
    };
    refresh();
    media.addEventListener("devicechange", refresh);
    return () => {
      cancelled = true;
      media.removeEventListener("devicechange", refresh);
    };
  }, [refreshKey]);
  return devices;
}

const AudioSetup: React.FC<RightDrawerProps> = ({ controller, snapshot, meterRegistry }) => {
  const devices = useAudioDevices(snapshot.armedTrackId);
  const { inputDeviceId, outputDeviceId, calibration, rtlSamples } = snapshot;
  const mismatch = rateMismatchText(snapshot.sampleRateHz);
  const locked = snapshot.recordingPhase !== "idle";
  const deviceSelect = (label: string, kind: MediaDeviceKind, value: string, onSelect: (id: string) => void) => (
    <label className="daw-row">
      <span>{label}</span>
      <select
        className="daw-select daw-device-select"
        aria-label={`${label} device`}
        value={value}
        disabled={locked}
        onChange={(e) => onSelect(e.target.value)}
      >
        <option value="default">Default</option>
        {devices
          .filter((d) => d.kind === kind)
          .map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label}
            </option>
          ))}
      </select>
    </label>
  );
  return (
    <div className="daw-setup" data-testid="audio-setup-drawer">
      {controller.isTunerShowing() && <Tuner controller={controller} snapshot={snapshot} />}
      <canvas
        className="daw-input-meter"
        data-testid="prerecord-input-meter"
        data-tip="Clear clip"
        ref={(el) =>
          meterRegistry.register("input", el, {
            kind: "input",
            trackId: null,
            widthPx: INPUT_METER_WIDTH_PX,
            heightPx: 13,
          })
        }
        onClick={() => meterRegistry.clearClip(null)}
      />
      {deviceSelect("In", "audioinput", inputDeviceId, (id) => void controller.setAudioDevices(id, outputDeviceId))}
      {deviceSelect("Out", "audiooutput", outputDeviceId, (id) => void controller.setAudioDevices(inputDeviceId, id))}
      <div className="daw-row">
        <span>Ch</span>
        <div className="daw-group" role="group" aria-label="Input channels">
          {(Object.keys(INPUT_MODE_LABEL) as InputChannelMode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`daw-btn daw-btn--xs ${snapshot.inputChannelMode === mode ? "daw-btn--tab-active" : ""}`}
              aria-pressed={snapshot.inputChannelMode === mode}
              disabled={locked}
              onClick={() => controller.setInputChannelMode(mode)}
            >
              {INPUT_MODE_LABEL[mode]}
            </button>
          ))}
        </div>
      </div>
      <div className="daw-row">
        <span>Rate</span>
        <span className="daw-mono">{Number((snapshot.sampleRateHz / 1000).toFixed(1))} kHz</span>
      </div>
      {mismatch && <div className="daw-banner daw-banner--caution">{mismatch}</div>}
      <div className="daw-row">
        <span data-tip="Round-trip latency">RTL</span>
        <span className="daw-mono" data-testid="rtl-readout">
          {rtlSamples === null
            ? "Uncalibrated"
            : `${formatMs((rtlSamples / CANONICAL_SAMPLE_RATE_HZ) * 1000)} · ${rtlSamples} smp`}
        </span>
      </div>
      <div className="daw-row">
        <div className="daw-group" role="group" aria-label="Nudge RTL">
          {RTL_NUDGES_SAMPLES.map((delta) => (
            <button
              key={delta}
              type="button"
              className="daw-btn daw-btn--xs daw-mono"
              aria-label={`RTL ${delta > 0 ? "+" : ""}${delta} samples`}
              onClick={() => controller.nudgeRtlSamples(delta)}
            >
              {delta > 0 ? `+${delta}` : delta}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="daw-btn daw-btn--xs"
          aria-busy={snapshot.isCalibrating}
          disabled={snapshot.isCalibrating || locked}
          onClick={() => void controller.runLoopbackCalibration()}
        >
          Calibrate
        </button>
      </div>
      {calibration && (
        <div
          className={`daw-banner ${calibration.ok ? "daw-banner--ok" : "daw-banner--error"}`}
          role="status"
          data-testid="calibration-result"
        >
          {calibration.ok
            ? `SNR ${calibration.snrRatio?.toFixed(1)} · ${calibration.rtlSamples} smp`
            : calibration.reason}
        </div>
      )}
      <label className="daw-row">
        <span>Auto-mute overlapped clips</span>
        <input
          type="checkbox"
          checked={snapshot.autoMuteOverlappedClips}
          onChange={(e) => controller.setAutoMuteOverlappedClips(e.target.checked)}
        />
      </label>
    </div>
  );
};
