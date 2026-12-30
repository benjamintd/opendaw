/**
 * Right Drawer `Export` tab (PRD 0011 Phases 1 & 2a).
 * Zero helper prose, strict ADR 0008 tokens, `tabular-nums` monospace readouts.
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
import { ticksPerBar, type DawController, type DawUiSnapshot } from "../state/dawStore";
import { formatLcdTime } from "./meters";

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
  const [barEnd, setBarEnd] = useState(9);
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
    if (!windowRange) return "--";
    const { time_sig_num, time_sig_den } = snapshot.song.meta;
    const t1 = controller.crdt.sampleToTick(windowRange.startSample);
    const t2 = controller.crdt.sampleToTick(windowRange.endSample);
    const fmt = (tick: number) => formatLcdTime(tick, time_sig_num, time_sig_den).slice(0, 5);
    return `${fmt(t1)}–${fmt(t2)}`;
  }, [windowRange, snapshot.song.meta, controller.crdt]);

  const songBars = useMemo(() => {
    if (contentEnd <= 0) return 1;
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
    <div className="daw-setup" data-testid="export-drawer">
      <div className="daw-row">
        <span>Range</span>
        <div className="daw-group">
          <select
            className="daw-select"
            aria-label="Export range"
            value={effectiveRange}
            disabled={isRendering}
            onChange={(e) => {
              const next = e.target.value as ExportRangeMode;
              setRangeMode(next);
              setTailEnabled(next === "entire");
              if (next === "bars") setBarEnd(songBars);
            }}
          >
            <option value="entire">Entire song</option>
            <option value="loop" disabled={!hasLoop}>
              Loop
            </option>
            <option value="bars">Custom bars</option>
          </select>
          <span className="daw-mono daw-secondary" data-testid="export-range-readout">
            {rangePreview}
          </span>
        </div>
      </div>

      {effectiveRange === "bars" && (
        <div className="daw-row">
          <span>Bars</span>
          <div className="daw-group">
            <input
              type="number"
              className="daw-input daw-export-bar-input daw-mono"
              aria-label="Start bar"
              min={1}
              value={barStart}
              disabled={isRendering}
              onChange={(e) => setBarStart(Math.max(1, Number(e.target.value) || 1))}
            />
            <span className="daw-secondary">–</span>
            <input
              type="number"
              className="daw-input daw-export-bar-input daw-mono"
              aria-label="End bar"
              min={barStart + 1}
              value={barEnd}
              disabled={isRendering}
              onChange={(e) => setBarEnd(Math.max(barStart + 1, Number(e.target.value) || barStart + 1))}
            />
          </div>
        </div>
      )}

      <div className="daw-row">
        <span>Source</span>
        <select
          className="daw-select"
          aria-label="Export source"
          value={effectiveSource}
          disabled={isRendering}
          onChange={(e) => setSourceMode(e.target.value as ExportSourceMode)}
        >
          <option value="master">Master mix</option>
          <option value="track" disabled={!canExportTrack}>
            {selectedTrack && canExportTrack ? `Track: ${selectedTrack.name}` : "Selected track"}
          </option>
          <option value="stems">All stems (.zip)</option>
        </select>
      </div>

      {effectiveSource === "stems" && (
        <div className="daw-row">
          <span />
          <span className="daw-mono daw-secondary" data-testid="export-stems-summary">
            {stemsPlan && stemsPlan.fileCount > 0
              ? `${stemsPlan.fileCount} files · ${formatByteSize(stemsPlan.totalZipBytes)}`
              : "Nothing to export"}
          </span>
        </div>
      )}

      <div className="daw-row">
        <span>Format</span>
        <div className="daw-group">
          <select
            className="daw-select"
            aria-label="Export format"
            value={format}
            disabled={isRendering}
            onChange={(e) => setFormat(e.target.value as ExportFormat)}
          >
            <option value="wav24">WAV 24-bit</option>
            <option value="wav16">WAV 16-bit (TPDF)</option>
            <option value="wavf32">WAV 32-bit float</option>
          </select>
          <span className="daw-mono daw-secondary">48 kHz</span>
        </div>
      </div>

      <label className="daw-row">
        <span>+2s tail</span>
        <input
          type="checkbox"
          checked={tailEnabled}
          disabled={isRendering}
          onChange={(e) => setTailEnabled(e.target.checked)}
        />
      </label>

      <div className="daw-row">
        <button
          type="button"
          className="daw-btn daw-btn--tab-active"
          data-testid="start-export-btn"
          data-tip={isEmpty ? "Nothing to export" : effectiveSource === "stems" ? "Render stems ZIP" : "Render WAV"}
          disabled={isEmpty || isRendering}
          onClick={() => void handleStartExport()}
        >
          Export
        </button>
        {isRendering && (
          <button type="button" className="daw-btn daw-btn--xs" data-testid="cancel-export-btn" onClick={handleCancel}>
            Cancel
          </button>
        )}
      </div>

      {isRendering && (
        <div className="daw-export-progress" data-testid="export-progress">
          <div className="daw-export-progress__bar">
            <div className="daw-export-progress__fill" style={{ width: `${uiState.percent}%` }} />
          </div>
          <span className="daw-mono daw-secondary">{uiState.percent}%</span>
        </div>
      )}

      {uiState.status === "error" && (
        <div className="daw-banner daw-banner--error" role="alert" data-testid="export-error">
          {uiState.message}
        </div>
      )}

      {uiState.status === "done" && metricsView && (
        <>
          <div className="daw-export-done" data-testid="export-done">
            <div className="daw-mono daw-export-metrics">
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
            <button
              type="button"
              className="daw-btn daw-btn--xs daw-btn--play-active"
              data-testid="save-export-btn"
              onClick={() => void uiState.result.save()}
            >
              Save
            </button>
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
        </>
      )}
    </div>
  );
};
