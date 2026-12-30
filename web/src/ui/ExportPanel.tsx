/**
 * Right Drawer `Export` tab (PRD 0011 Phases 1 & 2a).
 * Shares the settings layout with Audio (ADR 0008).
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  checkExportStorageSpace,
  computeExportChunkNeeds,
  computeExportWindow,
  formatByteSize,
  formatExportMetrics,
  planBrowserStems,
  readPdcMasterLatency,
  sanitizeExportSlug,
  songContentEndSample,
  startBrowserExport,
  type ActiveExportJob,
  type ExportFormat,
  type ExportRangeMode,
  type ExportResultHandle,
  type ExportSourceMode,
} from "../audio/export/exportJob";
import { saveMidiFile } from "../audio/export/clipExport";
import { ticksPerBar, type DawController, type DawUiSnapshot } from "../state/dawStore";
import { formatLcdTime } from "./meters";
import { Button } from "./controls/Button";
import { Select } from "./controls/Select";
import { PanelCheckbox, PanelRow, PanelSection } from "./PanelSection";

export interface ExportPanelProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

type ExportUiState =
  | { status: "idle" }
  | { status: "rendering"; percent: number }
  | { status: "done"; result: ExportResultHandle }
  | { status: "error"; message: string };

export const ExportPanel: React.FC<ExportPanelProps> = ({ controller, snapshot }) => {
  const [rangeMode, setRangeMode] = useState<ExportRangeMode>("entire");
  const [sourceMode, setSourceMode] = useState<ExportSourceMode>("master");
  const [format, setFormat] = useState<ExportFormat>("wav24");
  const [tailEnabled, setTailEnabled] = useState(true);
  const [barStart, setBarStart] = useState(1);
  const [requestedBarEnd, setBarEnd] = useState(9);
  // The renderer always exports at least one bar, including on an empty song.
  const barEnd = Math.max(barStart + 1, requestedBarEnd);
  const [uiState, setUiState] = useState<ExportUiState>({ status: "idle" });

  const activeJobRef = useRef<ActiveExportJob | null>(null);
  const lastResultRef = useRef<ExportResultHandle | null>(null);

  useEffect(() => {
    return () => {
      activeJobRef.current?.cancel();
      void lastResultRef.current?.cleanup();
    };
  }, []);

  const hasLoop = snapshot.loopEndSample > snapshot.loopStartSample;
  const selectedTrack = snapshot.selectedTrackId ? snapshot.song.tracks[snapshot.selectedTrackId] : undefined;
  const canExportTrack = Boolean(selectedTrack && !selectedTrack.deleted && selectedTrack.kind !== "master");
  const effectiveSource: ExportSourceMode =
    sourceMode === "track" ? (canExportTrack ? "track" : "master") : sourceMode;
  const effectiveRange: ExportRangeMode = rangeMode === "loop" && !hasLoop ? "entire" : rangeMode;

  const contentEnd = useMemo(
    () => songContentEndSample(snapshot.song, controller.crdt),
    [snapshot.song, controller.crdt],
  );
  const windowRange = useMemo(
    () =>
      computeExportWindow(snapshot.song, controller.crdt, {
        mode: effectiveRange,
        loopStartSample: snapshot.loopStartSample,
        loopEndSample: snapshot.loopEndSample,
        barStart,
        barEnd,
        tailEnabled,
      }),
    [
      snapshot.song,
      controller.crdt,
      effectiveRange,
      snapshot.loopStartSample,
      snapshot.loopEndSample,
      barStart,
      barEnd,
      tailEnabled,
    ],
  );

  const stemsPlan = useMemo(() => {
    if (effectiveSource !== "stems" || !windowRange) return null;
    return planBrowserStems(snapshot.song, controller.crdt, windowRange.startSample, windowRange.endSample, format);
  }, [effectiveSource, windowRange, snapshot.song, controller.crdt, format]);

  const rangePreview = useMemo(() => {
    if (!windowRange) return "Nothing to export";
    const { time_sig_num, time_sig_den } = snapshot.song.meta;
    const t1 = controller.crdt.sampleToTick(windowRange.startSample);
    const t2 = controller.crdt.sampleToTick(windowRange.endSample);
    const fmt = (tick: number) => formatLcdTime(tick, time_sig_num, time_sig_den).split(".").slice(0, 2).join(".");
    return `Bars ${fmt(t1)}–${fmt(t2)}`;
  }, [windowRange, snapshot.song.meta, controller.crdt]);

  const songBars = useMemo(() => {
    if (contentEnd <= 0) return 2;
    const endTick = controller.crdt.sampleToTick(contentEnd);
    return Math.max(2, Math.ceil(endTick / ticksPerBar(snapshot.song)) + 1);
  }, [contentEnd, controller.crdt, snapshot.song]);

  const isEmpty = windowRange === null || (effectiveSource === "stems" && (!stemsPlan || stemsPlan.fileCount === 0));
  const isRendering = uiState.status === "rendering";

  const handleStartExport = async () => {
    if (!windowRange || isRendering) return;
    if (effectiveSource === "stems" && (!stemsPlan || stemsPlan.fileCount === 0)) return;
    void lastResultRef.current?.cleanup();
    lastResultRef.current = null;

    if (effectiveSource === "stems" && stemsPlan) {
      const space = await checkExportStorageSpace(stemsPlan.totalZipBytes);
      if (!space.ok) {
        setUiState({ status: "error", message: space.error });
        return;
      }
    }

    const compiled = controller.crdt.compileGraph({ lowLatencyArmedTrackId: null });
    const targetTrackId = effectiveSource === "track" && selectedTrack ? selectedTrack.id : null;
    const needsRes = computeExportChunkNeeds(
      snapshot.song,
      controller.crdt,
      windowRange.startSample,
      windowRange.endSample,
      readPdcMasterLatency(compiled.binaryGraph),
      targetTrackId,
    );
    if (!needsRes.ok) {
      setUiState({ status: "error", message: needsRes.error });
      return;
    }

    const baseSlug = sanitizeExportSlug(snapshot.song.meta.title, "mix");
    const trackSlug = targetTrackId && selectedTrack ? `-${sanitizeExportSlug(selectedTrack.name, "track")}` : "";
    const filename =
      effectiveSource === "stems" && stemsPlan ? stemsPlan.filename : `${baseSlug}${trackSlug}.wav`;
    const session = controller.getExportSessionConfig();

    setUiState({ status: "rendering", percent: 0 });
    const job = startBrowserExport({
      mode: effectiveSource,
      graphBytes: compiled.binaryGraph,
      startSample: windowRange.startSample,
      endSample: windowRange.endSample,
      format,
      selectedTrackId: targetTrackId,
      songStateJson: effectiveSource === "track" ? JSON.stringify(snapshot.song) : undefined,
      stems:
        effectiveSource === "stems" && stemsPlan
          ? {
              archiveName: stemsPlan.archiveName,
              entries: stemsPlan.stems.map((s) => ({ trackId: s.trackId, relativePath: s.relativePath })),
              sendsToMaster: stemsPlan.sendsToMaster,
            }
          : undefined,
      chunkNeeds: needsRes.needs,
      filename,
      apiBaseUrl: session.apiBaseUrl,
      songId: session.songId,
      token: session.token,
      onProgress: (percent) => setUiState({ status: "rendering", percent }),
    });
    activeJobRef.current = job;
    job.promise.then(
      (result) => {
        activeJobRef.current = null;
        lastResultRef.current = result;
        setUiState({ status: "done", result });
      },
      (err: unknown) => {
        activeJobRef.current = null;
        const msg = err instanceof Error ? err.message : "Export failed — retry";
        if (msg === "Export cancelled") setUiState({ status: "idle" });
        else setUiState({ status: "error", message: msg });
      },
    );
  };

  const handleCancel = () => {
    activeJobRef.current?.cancel();
  };

  const metricsView = uiState.status === "done" ? formatExportMetrics(uiState.result.metrics) : null;

  return (
    <div data-testid="export-drawer">
      <PanelSection>
        <PanelRow label="Range" note={rangePreview} noteTestId="export-range-readout">
          <Select<ExportRangeMode>
            label="Export range"
            value={effectiveRange}
            disabled={isRendering}
            onChange={(next) => {
              setRangeMode(next);
              setTailEnabled(next === "entire");
              if (next === "bars") setBarEnd(songBars);
            }}
            options={[
              { value: "entire", label: "Entire song" },
              { value: "loop", label: "Loop", disabled: !hasLoop },
              { value: "bars", label: "Custom bars" },
            ]}
          />
        </PanelRow>

        {effectiveRange === "bars" && (
          <PanelRow label="Bars">
            <input
              type="number"
              className="daw-input daw-export-bar-input daw-mono"
              aria-label="Start bar"
              min={1}
              value={barStart}
              disabled={isRendering}
              onChange={(e) => setBarStart(Math.max(1, Math.floor(e.target.valueAsNumber || 1)))}
            />
            <span className="daw-setting__label">–</span>
            <input
              type="number"
              className="daw-input daw-export-bar-input daw-mono"
              aria-label="End bar"
              min={barStart + 1}
              value={barEnd}
              disabled={isRendering}
              onChange={(e) => setBarEnd(Math.max(barStart + 1, Math.floor(e.target.valueAsNumber || 1)))}
            />
          </PanelRow>
        )}

        <PanelRow
          label="Source"
          noteTestId="export-stems-summary"
          note={
            effectiveSource !== "stems"
              ? undefined
              : stemsPlan && stemsPlan.fileCount > 0
                ? `${stemsPlan.fileCount} files · ${formatByteSize(stemsPlan.totalZipBytes)}`
                : "Nothing to export"
          }
        >
          <Select<ExportSourceMode>
            label="Export source"
            value={effectiveSource}
            disabled={isRendering}
            onChange={setSourceMode}
            options={[
              { value: "master", label: "Master mix" },
              {
                value: "track",
                label: selectedTrack && canExportTrack ? `Track: ${selectedTrack.name}` : "Selected track",
                disabled: !canExportTrack,
              },
              { value: "stems", label: "All stems (.zip)" },
            ]}
          />
        </PanelRow>

        <PanelRow label="Format" note="48 kHz">
          <Select<ExportFormat>
            label="Export format"
            value={format}
            disabled={isRendering}
            onChange={setFormat}
            options={[
              { value: "wav24", label: "WAV 24-bit" },
              { value: "wav16", label: "WAV 16-bit (TPDF)" },
              { value: "wavf32", label: "WAV 32-bit float" },
            ]}
          />
        </PanelRow>

        <PanelCheckbox label="+2s tail" checked={tailEnabled} disabled={isRendering} onChange={setTailEnabled} />

        <div className="daw-panel-section__actions">
          <Button
            size="lg"
            testId="start-export-btn"
            tip={isEmpty ? "Nothing to export" : effectiveSource === "stems" ? "Render stems ZIP" : "Render WAV"}
            disabled={isEmpty || isRendering}
            onClick={() => void handleStartExport()}
          >
            Export
          </Button>
          {isRendering && (
            <Button size="lg" testId="cancel-export-btn" onClick={handleCancel}>
              Cancel
            </Button>
          )}
        </div>

        {isRendering && (
          <div className="daw-export-progress" data-testid="export-progress">
            <div className="daw-export-progress__bar">
              <div className="daw-export-progress__fill" style={{ width: `${uiState.percent}%` }} />
            </div>
            <span>{uiState.percent}%</span>
          </div>
        )}

        {uiState.status === "error" && (
          <div className="daw-banner daw-banner--error" role="alert" data-testid="export-error">
            {uiState.message}
          </div>
        )}

        {uiState.status === "done" && metricsView && (
          <>
            <div className="daw-export-metrics" data-testid="export-done">
              <span>{metricsView.lufsText}</span>
              <span>·</span>
              <span className={metricsView.isClipping ? "daw-export-alert" : ""}>{metricsView.dbtpText}</span>
              {metricsView.faultsText && (
                <>
                  <span>·</span>
                  <span className="daw-export-alert">{metricsView.faultsText}</span>
                </>
              )}
            </div>
            {metricsView.clippingStemsText && (
              <div className="daw-banner daw-banner--warn" data-testid="export-clipping-warning">
                {metricsView.clippingStemsText}
              </div>
            )}
            {metricsView.sendsToMasterText && (
              <div className="daw-banner daw-banner--warn" data-testid="export-sends-warning">
                {metricsView.sendsToMasterText}
              </div>
            )}
            <div className="daw-panel-section__actions">
              <Button size="lg" testId="save-export-btn" onClick={() => void uiState.result.save()}>
                Save
              </Button>
            </div>
          </>
        )}
      </PanelSection>
      <PanelSection title="MIDI">
        <div className="daw-panel-section__actions">
          <Button
            size="lg"
            testId="export-midi-btn"
            tip="Notes of all unmuted tracks"
            onClick={() => void saveMidiFile(controller, { type: "song" })}
          >
            Export MIDI
          </Button>
        </div>
      </PanelSection>
    </div>
  );
};
