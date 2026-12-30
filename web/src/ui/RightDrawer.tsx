import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ, type InputChannelMode, type Role } from "../contracts";
import type { ActivitySubTab, DawController, DawUiSnapshot, RightDrawerTab } from "../state/dawStore";
import { ExportPanel } from "./ExportPanel";
import type { MeterRegistry } from "./meterRegistry";
import { formatMs } from "./meters";
import { rateMismatchText } from "./TransportBar";
import { Tuner } from "./Tuner";
import { Button } from "./controls/Button";
import { ButtonGroup } from "./controls/ButtonGroup";
import { SegmentedControl, type Segment } from "./controls/SegmentedControl";
import { Select } from "./controls/Select";
import { PanelCheckbox, PanelRow, PanelSection } from "./PanelSection";

const RTL_NUDGES_SAMPLES = [-16, -1, 1, 16] as const;
const INPUT_METER_WIDTH_PX = 176;
const TABS: readonly Segment<RightDrawerTab>[] = [
  { value: "activity", label: "Activity" },
  { value: "export", label: "Export", testId: "export-tab" },
  { value: "audio", label: "Audio" },
];
const VIEWER_TABS = TABS.filter((tab) => tab.value !== "export");
const ACTIVITY_TABS: readonly Segment<ActivitySubTab>[] = [
  { value: "history", label: "History" },
  { value: "tokens", label: "Tokens", testId: "agent-tokens-tab" },
];
const CHANNEL_SEGMENTS: readonly Segment<InputChannelMode>[] = [
  { value: "mono_ch0", label: "1" },
  { value: "mono_ch1", label: "2" },
  { value: "stereo", label: "Stereo" },
];

export interface RightDrawerProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
}

export const RightDrawer: React.FC<RightDrawerProps> = (props) => {
  const { controller, snapshot } = props;
  const tab = snapshot.rightDrawerTab === "export" && snapshot.role !== "editor" ? "activity" : snapshot.rightDrawerTab;
  const bodyRef = useRef<HTMLDivElement>(null);
  const tunerShowing = controller.isTunerShowing();
  // Opening the tuner while scrolled down to calibration should reveal the reading.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [tab, tunerShowing]);
  if (!snapshot.rightDrawerOpen) return null;
  return (
    <aside className="daw-drawer" data-testid="right-drawer">
      <div className="daw-drawer__tabs">
        <SegmentedControl
          label="Right panel tabs"
          segments={snapshot.role === "editor" ? TABS : VIEWER_TABS}
          value={tab}
          // Tabs select; closing the panel is what the transport bar's toggles do.
          onChange={(next) => next !== tab && controller.toggleRightDrawerTab(next)}
        />
      </div>
      <div ref={bodyRef} className="daw-drawer__body">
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

const AgentDot: React.FC = () => (
  <span className="daw-list__agent" role="img" aria-label="Agent" data-tip="By an agent" />
);

const Activity: React.FC<RightDrawerProps> = ({ controller, snapshot }) => {
  const isEditor = snapshot.role === "editor";
  const showTokens = isEditor && snapshot.activitySubTab === "tokens";
  return (
    <PanelSection>
      {isEditor && (
        <SegmentedControl
          size="sm"
          label="Activity view"
          segments={ACTIVITY_TABS}
          value={snapshot.activitySubTab}
          onChange={(tab) => controller.setActivitySubTab(tab)}
        />
      )}
      {showTokens ? (
        <AgentTokens controller={controller} snapshot={snapshot} />
      ) : (
        <div className="daw-list" data-testid="history-list">
          {snapshot.history.map((entry) => (
            <div key={entry.batch_id} className="daw-list__row">
              {entry.actor_kind === "agent" && <AgentDot />}
              <span className="daw-list__main daw-ellipsis" data-tip={entry.label}>
                {entry.label}
              </span>
              <span className="daw-list__meta">#{entry.server_seq}</span>
              {isEditor && (
                <Button
                  size="sm"
                  quiet
                  tip="Revert batch"
                  aria-label={`Revert ${entry.label}`}
                  testId={`revert-btn-${entry.batch_id}`}
                  onClick={() => void controller.revertBatch(entry.batch_id, `Revert: ${entry.label}`)}
                >
                  Revert
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </PanelSection>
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
    <Button
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => setCopied(text),
          () => undefined, // the text is selectable
        )
      }
    >
      {copied === text ? "Copied" : name}
    </Button>
  );
  const invite = secret && agentInvite(window.location.origin, controller.getExportSessionConfig().songId, secret);
  return (
    <div className="daw-panel-section" data-testid="agent-tokens-drawer">
      <form
        className="daw-token-form"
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
        <Select<Role>
          label="Token role"
          value={role}
          onChange={setRole}
          options={[
            { value: "editor", label: "editor" },
            { value: "viewer", label: "viewer" },
          ]}
        />
        <Button type="submit">+ Token</Button>
      </form>
      {secret && invite && (
        <>
          <div className="daw-secret-box" data-testid="agent-invite">
            {invite}
          </div>
          <div className="daw-panel-section__actions">
            {copyButton("Copy invite", invite)}
            {copyButton("Copy token only", secret)}
          </div>
        </>
      )}
      <div className="daw-list">
        {snapshot.agentTokens.map((token) => (
          <div key={token.token_id} className="daw-list__row">
            <AgentDot />
            <span className="daw-list__main daw-ellipsis" data-tip={token.label}>
              {token.label}
            </span>
            <span className="daw-list__meta">{token.role}</span>
            <Button
              size="sm"
              quiet
              aria-label={`Revoke ${token.label}`}
              disabled={token.revoked_at_ms !== null}
              onClick={() => void controller.revokeAgentToken(token.token_id)}
            >
              {token.revoked_at_ms === null ? "Revoke" : "Revoked"}
            </Button>
          </div>
        ))}
      </div>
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
  const deviceSelect = (name: string, kind: MediaDeviceKind, value: string, onSelect: (id: string) => void) => (
    <PanelRow label="Device">
      <Select
        label={name}
        value={value}
        placeholder="Default"
        disabled={locked}
        onChange={onSelect}
        options={[
          { value: "default", label: "Default" },
          ...devices.filter((d) => d.kind === kind).map((d) => ({ value: d.deviceId, label: d.label })),
        ]}
      />
    </PanelRow>
  );
  return (
    <div className="daw-setup" data-testid="audio-setup-drawer">
      {controller.isTunerShowing() && <Tuner controller={controller} snapshot={snapshot} />}

      <PanelSection title="Input">
        {deviceSelect("In device", "audioinput", inputDeviceId, (id) => void controller.setAudioDevices(id, outputDeviceId))}
        <PanelRow label="Channel">
          <SegmentedControl
            size="sm"
            label="Input channels"
            segments={CHANNEL_SEGMENTS}
            value={snapshot.inputChannelMode}
            disabled={locked}
            onChange={(mode) => controller.setInputChannelMode(mode)}
          />
        </PanelRow>
      </PanelSection>

      <div className="daw-setup__meter">
        <PanelRow label="Input level">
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
        </PanelRow>
      </div>

      <PanelSection title="Output">
        {deviceSelect("Out device", "audiooutput", outputDeviceId, (id) => void controller.setAudioDevices(inputDeviceId, id))}
        <PanelRow label="Sample rate">
          <span className="daw-setting__value">{Number((snapshot.sampleRateHz / 1000).toFixed(1))} kHz</span>
        </PanelRow>
        {mismatch && <div className="daw-banner daw-banner--caution">{mismatch}</div>}
      </PanelSection>

      <PanelSection title="Recording">
        <PanelRow
          label="Latency"
          tip="Round-trip latency: how late a sound comes back through the inputs. Takes are moved earlier by this much."
          note="Round trip, output to input"
        >
          <span className="daw-setting__value" data-testid="rtl-readout">
            {rtlSamples === null
              ? "Uncalibrated"
              : `${formatMs((rtlSamples / CANONICAL_SAMPLE_RATE_HZ) * 1000)} · ${rtlSamples} smp`}
          </span>
        </PanelRow>
        <PanelRow label="Adjust" tip="In samples">
          <ButtonGroup label="Nudge RTL">
            {RTL_NUDGES_SAMPLES.map((delta) => (
              <Button
                key={delta}
                aria-label={`RTL ${delta > 0 ? "+" : ""}${delta} samples`}
                onClick={() => controller.nudgeRtlSamples(delta)}
              >
                {delta > 0 ? `+${delta}` : `−${-delta}`}
              </Button>
            ))}
          </ButtonGroup>
        </PanelRow>
        <div className="daw-panel-section__actions">
          <Button
            size="lg"
            aria-busy={snapshot.isCalibrating}
            disabled={snapshot.isCalibrating || locked}
            onClick={() => void controller.runLoopbackCalibration()}
          >
            Calibrate
          </Button>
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
        <PanelCheckbox
          label="Auto-mute overlapped clips"
          checked={snapshot.autoMuteOverlappedClips}
          onChange={(checked) => controller.setAutoMuteOverlappedClips(checked)}
        />
      </PanelSection>
    </div>
  );
};
